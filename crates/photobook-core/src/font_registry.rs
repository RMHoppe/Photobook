//! Font registry: the parsed font files text layout measures with and PDF
//! export embeds. The frontend registers bytes (the bundled Noto Sans at
//! startup, local fonts lazily when a text element uses them); the registry
//! never stores anything in the document.
//!
//! Faces are keyed "family:bold:italic" (bold/italic as 0/1), the same key the
//! PDF font cache uses. A face that was never registered resolves to Noto Sans
//! in the same style, so canvas and PDF agree on metrics even for old projects
//! whose "Helvetica" or "Times New Roman" never had bytes.

use std::collections::HashMap;
use std::rc::Rc;
use ttf_parser::opentype_layout::LayoutTable;
use ttf_parser::gpos::{PairAdjustment, PositioningSubtable};
use ttf_parser::{Face, GlyphId, Tag};

/// Family every unregistered face falls back to (bundled in `web/fonts/`).
pub const DEFAULT_FAMILY: &str = "Noto Sans";

pub fn font_key(family: &str, bold: bool, italic: bool) -> String {
    format!("{}:{}:{}", family, bold as u8, italic as u8)
}

/// One registered font file plus the face-wide metrics layout needs. Metrics
/// are in font units; divide by `units_per_em` for em fractions.
pub struct FontFace {
    pub family: String,
    pub bold: bool,
    pub italic: bool,
    pub bytes: Vec<u8>,
    pub units_per_em: f32,
    /// Ascender/descender as CSS uses them (typo metrics when the font sets
    /// USE_TYPO_METRICS, hhea otherwise); descender is negative.
    pub ascender: f32,
    pub descender: f32,
    pub underline_position: f32,
    pub underline_thickness: f32,
    /// GPOS lookups of the `kern` feature, in lookup order.
    kern_lookups: Vec<u16>,
}

/// A glyph of shaped text: id, advance and the kerning applied between the
/// previous glyph and this one (both in font units).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Glyph {
    pub gid: u16,
    pub advance: f32,
    pub kern_before: f32,
}

impl FontFace {
    fn parse(family: &str, bold: bool, italic: bool, bytes: Vec<u8>) -> Option<FontFace> {
        let face = Face::parse(&bytes, 0).ok()?;
        let units_per_em = face.units_per_em() as f32;
        if units_per_em <= 0.0 { return None; }
        let (underline_position, underline_thickness) = face.underline_metrics()
            .map(|m| (m.position as f32, m.thickness as f32))
            .unwrap_or((-0.1 * units_per_em, 0.05 * units_per_em));
        let kern_lookups = face.tables().gpos.map(kern_lookup_indices).unwrap_or_default();
        let (ascender, descender) = (face.ascender() as f32, face.descender() as f32);
        drop(face);
        Some(FontFace {
            family: family.to_string(), bold, italic,
            units_per_em, ascender, descender,
            underline_position, underline_thickness: underline_thickness.max(1.0),
            kern_lookups, bytes,
        })
    }

    /// Map `text` to glyphs (one per char, no substitution) with advances and
    /// pair kerning. A char the font lacks becomes .notdef (gid 0) so it still
    /// takes space, and the PDF shows the same gap the layout measured.
    pub fn shape(&self, text: &str) -> Vec<Glyph> {
        let Ok(face) = Face::parse(&self.bytes, 0) else { return Vec::new(); };
        let gpos = face.tables().gpos;
        let mut out: Vec<Glyph> = Vec::with_capacity(text.len());
        for c in text.chars() {
            let gid = face.glyph_index(c).unwrap_or(GlyphId(0));
            let advance = face.glyph_hor_advance(gid).unwrap_or(0) as f32;
            let kern_before = match (out.last(), gpos) {
                (Some(prev), Some(table)) =>
                    pair_kerning(&table, &self.kern_lookups, GlyphId(prev.gid), gid),
                _ => 0.0,
            };
            out.push(Glyph { gid: gid.0, advance, kern_before });
        }
        out
    }
}

/// Lookup indices of every `kern` feature record (all scripts), sorted the
/// way OpenType applies them.
fn kern_lookup_indices(table: LayoutTable) -> Vec<u16> {
    let kern = Tag::from_bytes(b"kern");
    let mut idx: Vec<u16> = table.features.into_iter()
        .filter(|f| f.tag == kern)
        .flat_map(|f| f.lookup_indices.into_iter())
        .collect();
    idx.sort_unstable();
    idx.dedup();
    idx
}

/// Horizontal pair-adjustment kerning between `a` and `b` (font units): the
/// sum over the kern lookups of the first matching pair subtable, as a shaper
/// applies the `kern` feature to a two-glyph run. Contextual lookups are not
/// evaluated (only used for rare mark sequences).
fn pair_kerning(table: &LayoutTable, lookups: &[u16], a: GlyphId, b: GlyphId) -> f32 {
    let mut total = 0.0;
    for &li in lookups {
        let Some(lookup) = table.lookups.get(li) else { continue };
        for st in lookup.subtables.into_iter::<PositioningSubtable>() {
            let PositioningSubtable::Pair(pair) = st else { continue };
            match pair {
                PairAdjustment::Format1 { coverage, sets } => {
                    let Some(ci) = coverage.get(a) else { continue };
                    if let Some((v1, _)) = sets.get(ci).and_then(|s| s.get(b)) {
                        total += v1.x_advance as f32;
                        break;
                    }
                }
                PairAdjustment::Format2 { coverage, classes, matrix } => {
                    if coverage.get(a).is_none() { continue; }
                    if let Some((v1, _)) = matrix.get((classes.0.get(a), classes.1.get(b))) {
                        total += v1.x_advance as f32;
                    }
                    break;
                }
            }
        }
    }
    total
}

/// Registered faces by key. Cloning is cheap (faces are shared), so the PDF
/// export state takes its own copy.
#[derive(Clone, Default)]
pub struct FontRegistry {
    faces: HashMap<String, Rc<FontFace>>,
}

impl FontRegistry {
    pub fn new() -> Self { Self::default() }

    /// Parse and register a font file. Returns false (and keeps any previous
    /// face) when the bytes are not a font ttf-parser can read.
    pub fn register(&mut self, family: &str, bold: bool, italic: bool, bytes: Vec<u8>) -> bool {
        match FontFace::parse(family, bold, italic, bytes) {
            Some(face) => { self.faces.insert(font_key(family, bold, italic), Rc::new(face)); true }
            None => false,
        }
    }

    pub fn contains(&self, family: &str, bold: bool, italic: bool) -> bool {
        self.faces.contains_key(&font_key(family, bold, italic))
    }

    /// The face to measure and embed for a text element: the registered face,
    /// else Noto Sans in the same style, else any Noto Sans face. `None` only
    /// when Noto Sans itself was never registered.
    pub fn resolve(&self, family: &str, bold: bool, italic: bool) -> Option<&Rc<FontFace>> {
        self.faces.get(&font_key(family, bold, italic))
            .or_else(|| self.faces.get(&font_key(DEFAULT_FAMILY, bold, italic)))
            .or_else(|| [(false, false), (true, false), (false, true), (true, true)].iter()
                .find_map(|&(b, i)| self.faces.get(&font_key(DEFAULT_FAMILY, b, i))))
    }
}

/// The bundled Noto Sans faces, for unit tests.
#[cfg(test)]
pub(crate) fn test_registry() -> FontRegistry {
    let mut r = FontRegistry::new();
    let files: [(bool, bool, &[u8]); 4] = [
        (false, false, include_bytes!("../../../web/fonts/NotoSans-Regular.ttf")),
        (true,  false, include_bytes!("../../../web/fonts/NotoSans-Bold.ttf")),
        (false, true,  include_bytes!("../../../web/fonts/NotoSans-Italic.ttf")),
        (true,  true,  include_bytes!("../../../web/fonts/NotoSans-BoldItalic.ttf")),
    ];
    for (b, i, bytes) in files {
        assert!(r.register(DEFAULT_FAMILY, b, i, bytes.to_vec()));
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noto_sans_metrics() {
        let r = test_registry();
        let f = r.resolve(DEFAULT_FAMILY, false, false).unwrap();
        assert_eq!(f.units_per_em, 1000.0);
        assert_eq!(f.ascender, 1069.0);
        assert_eq!(f.descender, -293.0);
    }

    #[test]
    fn unknown_family_falls_back_to_noto_sans_same_style() {
        let r = test_registry();
        let f = r.resolve("Helvetica", true, false).unwrap();
        assert_eq!((f.family.as_str(), f.bold, f.italic), (DEFAULT_FAMILY, true, false));
        assert!(!r.contains("Helvetica", true, false));
    }

    #[test]
    fn rejects_non_font_bytes() {
        let mut r = FontRegistry::new();
        assert!(!r.register("X", false, false, b"not a font".to_vec()));
        assert!(r.resolve("X", false, false).is_none());
    }

    #[test]
    fn shape_applies_pair_kerning() {
        let r = test_registry();
        let f = r.resolve(DEFAULT_FAMILY, false, false).unwrap();
        let g = f.shape("AV");
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].kern_before, 0.0);
        assert!(g[1].kern_before < 0.0, "A-V should kern tighter, got {}", g[1].kern_before);
        // Missing glyphs map to .notdef but still advance.
        let notdef = f.shape("\u{4E2D}");
        assert_eq!(notdef[0].gid, 0);
        assert!(notdef[0].advance > 0.0);
    }
}
