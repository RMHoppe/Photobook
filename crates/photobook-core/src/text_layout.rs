//! Text layout: the one place text is measured. Canvas and PDF both draw the
//! lines this computes, so they agree on line breaks, alignment, baselines and
//! underline extents. Pure: a `TextElement` plus the font registry in, a
//! `TextLayout` (derived, never stored) out.
//!
//! Coordinates are mm in the element's local, unrotated frame: origin at the
//! element's top-left (`x_mm`, `y_mm`), y down. Rotation is applied by the
//! renderers about the box centre.

use crate::font_registry::{FontFace, FontRegistry, Glyph};
use crate::page::TextElement;
use serde::Serialize;

/// Default line height as a multiple of the font size (`TextElement::line_height`
/// of new elements and of projects saved before it existed).
pub const DEFAULT_LINE_HEIGHT: f32 = 1.2;

pub const PT_TO_MM: f32 = 25.4 / 72.0;

/// Tolerance when comparing a line's width against the wrap width, so a line
/// that fits exactly is not broken by float noise.
const WRAP_EPS_MM: f32 = 1e-4;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct TextLine {
    pub text: String,
    /// Left edge of the line (alignment offset within the box).
    pub x_mm: f32,
    /// Baseline, from the top of the box.
    pub baseline_mm: f32,
    pub width_mm: f32,
    /// Shaped glyphs for PDF output (`kern_before` of the first glyph is 0).
    #[serde(skip)]
    pub glyphs: Vec<Glyph>,
}

/// One underline stroke: `y_mm` is the centre of the stroke.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct UnderlineSegment {
    pub x_mm: f32,
    pub y_mm: f32,
    pub w_mm: f32,
    pub thickness_mm: f32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct TextLayout {
    /// Family the text is drawn with: the element's own when its bytes are
    /// registered, else the Noto Sans fallback. Renderers use this, never
    /// `TextElement::font_family` directly.
    pub font_family: String,
    pub font_size_mm: f32,
    /// Box size (the selection box): the element's `width_mm` when set, else
    /// the widest line.
    pub w_mm: f32,
    pub h_mm: f32,
    pub lines: Vec<TextLine>,
    pub underlines: Vec<UnderlineSegment>,
    #[serde(skip)]
    pub units_per_em: f32,
}

/// Metrics used when no font at all is registered (Noto Sans proportions), so
/// the editor stays usable; PDF export always has the real font.
struct Metrics<'a> {
    face: Option<&'a FontFace>,
    upem: f32,
    ascender: f32,
    descender: f32,
    ul_pos: f32,
    ul_thick: f32,
}

impl Metrics<'_> {
    fn shape(&self, text: &str) -> Vec<Glyph> {
        match self.face {
            Some(f) => f.shape(text),
            None => text.chars()
                .map(|_| Glyph { gid: 0, advance: 0.55 * self.upem, kern_before: 0.0 })
                .collect(),
        }
    }
}

/// Lay out `el`. A box width (`width_mm > 0`) enables greedy word wrapping:
/// lines break at spaces, a word longer than the line breaks between
/// characters, and alignment is relative to the box. Explicit `\n` always
/// starts a new line.
pub fn layout_text(el: &TextElement, fonts: &FontRegistry) -> TextLayout {
    let st = &el.style;
    let max_width_mm = (el.width_mm > 0.0).then_some(el.width_mm);
    let face = fonts.resolve(&st.font_family, st.bold, st.italic).map(|f| f.as_ref());
    let m = match face {
        Some(f) => Metrics {
            face: Some(f), upem: f.units_per_em, ascender: f.ascender, descender: f.descender,
            ul_pos: f.underline_position, ul_thick: f.underline_thickness,
        },
        None => Metrics { face: None, upem: 1000.0, ascender: 1069.0, descender: -293.0,
                          ul_pos: -100.0, ul_thick: 50.0 },
    };
    let font_family = face.map_or_else(|| st.font_family.clone(), |f| f.family.clone());
    let size_mm = st.font_size_pt.max(0.0) * PT_TO_MM;
    let scale = size_mm / m.upem;
    let line_factor = if el.line_height > 0.0 { el.line_height } else { DEFAULT_LINE_HEIGHT };
    let line_h = size_mm * line_factor;
    // CSS half-leading model: the content area (ascender − descender) is
    // centred in the line box, which is where the inline editor's textarea
    // puts its baseline too.
    let first_baseline = (line_h - (m.ascender - m.descender) * scale) / 2.0 + m.ascender * scale;

    // (text, glyphs, width) per visual line.
    let mut raw: Vec<(String, Vec<Glyph>, f32)> = Vec::new();
    for para in el.content.split('\n') {
        let para = para.strip_suffix('\r').unwrap_or(para);
        let chars: Vec<char> = para.chars().collect();
        let glyphs = m.shape(para);
        let ranges = match max_width_mm {
            Some(w) => wrap_ranges(&chars, &glyphs, scale, w),
            None => vec![(0, chars.len())],
        };
        for (s, e) in ranges {
            let mut line_glyphs = glyphs[s..e].to_vec();
            if let Some(first) = line_glyphs.first_mut() { first.kern_before = 0.0; }
            let width = run_width(&line_glyphs) * scale;
            raw.push((chars[s..e].iter().collect(), line_glyphs, width));
        }
    }

    let widest = raw.iter().map(|l| l.2).fold(0.0_f32, f32::max);
    // An empty element still needs a grabbable box: at least one space wide.
    let min_w = run_width(&m.shape(" ")) * scale;
    let w_mm = max_width_mm.unwrap_or(widest.max(min_w));
    let h_mm = raw.len() as f32 * line_h;

    let ul_thickness = m.ul_thick * scale;
    let ul_offset = -m.ul_pos * scale + ul_thickness / 2.0;
    let mut lines = Vec::with_capacity(raw.len());
    let mut underlines = Vec::new();
    for (i, (text, glyphs, width)) in raw.into_iter().enumerate() {
        let x_mm = match el.align.as_str() {
            "center" => (w_mm - width) / 2.0,
            "right"  => w_mm - width,
            _        => 0.0,
        };
        let baseline_mm = first_baseline + i as f32 * line_h;
        if st.underline && width > 0.0 {
            underlines.push(UnderlineSegment {
                x_mm, y_mm: baseline_mm + ul_offset, w_mm: width, thickness_mm: ul_thickness,
            });
        }
        lines.push(TextLine { text, x_mm, baseline_mm, width_mm: width, glyphs });
    }

    TextLayout {
        font_family, font_size_mm: size_mm, w_mm, h_mm, lines, underlines,
        units_per_em: m.upem,
    }
}

/// Width of a glyph run in font units (advances plus inner kerning).
fn run_width(glyphs: &[Glyph]) -> f32 {
    glyphs.iter().enumerate()
        .map(|(i, g)| g.advance + if i > 0 { g.kern_before } else { 0.0 })
        .sum()
}

/// Greedy line breaking of one paragraph into `[start, end)` char ranges.
/// Spaces may overhang the line end; the space a line breaks at belongs to
/// neither line, and trailing spaces of a wrapped line don't count towards
/// its width (so alignment uses the visible text).
fn wrap_ranges(chars: &[char], glyphs: &[Glyph], scale: f32, max_w: f32) -> Vec<(usize, usize)> {
    let n = chars.len();
    let mut out = Vec::new();
    let mut start = 0;
    if n == 0 { return vec![(0, 0)]; }
    while start < n {
        let mut w = 0.0;
        let mut last_space: Option<usize> = None;
        let mut brk: Option<(usize, usize)> = None;
        for i in start..n {
            let gw = (glyphs[i].advance + if i > start { glyphs[i].kern_before } else { 0.0 }) * scale;
            if chars[i] == ' ' {
                if i > start { last_space = Some(i); }
            } else if i > start && w + gw > max_w + WRAP_EPS_MM {
                brk = Some(match last_space { Some(sp) => (sp, sp + 1), None => (i, i) });
                break;
            }
            w += gw;
        }
        match brk {
            None => { out.push((start, n)); break; }
            Some((mut end, next)) => {
                while end > start && chars[end - 1] == ' ' { end -= 1; }
                out.push((start, end));
                start = next;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::font_registry::{test_registry, DEFAULT_FAMILY};

    fn el(content: &str, align: &str) -> TextElement {
        let mut e = TextElement::new(1, 10.0, 20.0);
        e.content = content.into();
        e.align = align.into();
        e.style.font_size_pt = 72.0; // 1 em = 25.4 mm: easy to reason about
        e
    }

    fn boxed(content: &str, align: &str, width_mm: f32) -> TextElement {
        let mut e = el(content, align);
        e.width_mm = width_mm;
        e
    }

    /// Width of `s` measured independently from the font, in mm at 72 pt.
    fn measured(s: &str) -> f32 {
        let r = test_registry();
        let f = r.resolve(DEFAULT_FAMILY, false, false).unwrap();
        run_width(&f.shape(s)) * 25.4 / f.units_per_em
    }

    fn close(a: f32, b: f32) -> bool { (a - b).abs() < 1e-3 }

    #[test]
    fn alignment_offsets_follow_measured_widths() {
        let r = test_registry();
        let (wide, narrow) = ("Wide line", "ab");
        let (ww, wn) = (measured(wide), measured(narrow));
        for (align, want) in [("left", 0.0), ("center", (ww - wn) / 2.0), ("right", ww - wn)] {
            let l = layout_text(&el(&format!("{wide}\n{narrow}"), align), &r);
            assert!(close(l.w_mm, ww), "{align}: box {} vs {ww}", l.w_mm);
            assert!(close(l.lines[0].x_mm, 0.0));
            assert!(close(l.lines[1].width_mm, wn));
            assert!(close(l.lines[1].x_mm, want), "{align}: x {} vs {want}", l.lines[1].x_mm);
        }
    }

    #[test]
    fn baselines_step_by_line_height() {
        let r = test_registry();
        let l = layout_text(&el("a\nb\nc", "left"), &r);
        let em = 25.4;
        let lh = em * DEFAULT_LINE_HEIGHT;
        // Noto Sans: ascender 1.069 em, descender −0.293 em → half-leading model.
        let first = (lh - 1.362 * em) / 2.0 + 1.069 * em;
        assert_eq!(l.lines.len(), 3);
        for (i, line) in l.lines.iter().enumerate() {
            assert!(close(line.baseline_mm, first + i as f32 * lh), "line {i}");
        }
        assert!(close(l.h_mm, 3.0 * lh));
    }

    #[test]
    fn wraps_at_spaces() {
        let r = test_registry();
        let max = measured("alpha beta") + 0.01;
        let l = layout_text(&boxed("alpha beta gamma", "left", max), &r);
        let texts: Vec<&str> = l.lines.iter().map(|x| x.text.as_str()).collect();
        assert_eq!(texts, ["alpha beta", "gamma"]);
        assert!(close(l.w_mm, max));
        assert!(l.lines.iter().all(|x| x.width_mm <= max + 1e-3));
    }

    #[test]
    fn long_word_breaks_by_character() {
        let r = test_registry();
        let max = measured("nnn") + 0.01;
        let l = layout_text(&boxed("nnnnnnn nn", "left", max), &r);
        let texts: Vec<&str> = l.lines.iter().map(|x| x.text.as_str()).collect();
        assert_eq!(texts, ["nnn", "nnn", "n", "nn"]);
        // Even a line narrower than one glyph makes progress.
        let tiny = layout_text(&boxed("abc", "left", 0.1), &r);
        assert_eq!(tiny.lines.len(), 3);
    }

    #[test]
    fn explicit_newline_splits_even_when_wrapping() {
        let r = test_registry();
        let l = layout_text(&boxed("one\ntwo", "left", 1000.0), &r);
        assert_eq!(l.lines.iter().map(|x| x.text.as_str()).collect::<Vec<_>>(), ["one", "two"]);
        let empty = layout_text(&boxed("a\n\nb", "left", 1000.0), &r);
        assert_eq!(empty.lines.len(), 3);
        assert_eq!(empty.lines[1].width_mm, 0.0);
    }

    #[test]
    fn wrapped_line_drops_trailing_spaces_for_alignment() {
        let r = test_registry();
        let max = measured("alpha") + 0.01;
        let l = layout_text(&boxed("alpha  beta", "right", max), &r);
        assert_eq!(l.lines[0].text, "alpha");
        assert!(close(l.lines[0].x_mm + l.lines[0].width_mm, max));
    }

    #[test]
    fn box_width_wraps_and_aligns_within_the_box() {
        let r = test_registry();
        // Box wider than "alpha beta": the box is `width_mm`, not the longest line.
        let box_w = measured("alpha beta").max(measured("gamma delta")) + 5.0;
        assert!(box_w < measured("alpha beta gamma"));
        for (align, frac) in [("left", 0.0), ("center", 0.5), ("right", 1.0)] {
            let l = layout_text(&boxed("alpha beta gamma delta", align, box_w), &r);
            let texts: Vec<&str> = l.lines.iter().map(|x| x.text.as_str()).collect();
            assert_eq!(texts, ["alpha beta", "gamma delta"], "{align}");
            assert!(close(l.w_mm, box_w), "{align}: box {} vs {box_w}", l.w_mm);
            for line in &l.lines {
                assert!(close(line.x_mm, (box_w - line.width_mm) * frac),
                    "{align}: {:?} at {} in a {box_w} mm box", line.text, line.x_mm);
            }
        }
        // Auto width (0) never wraps.
        let auto = layout_text(&boxed("alpha beta gamma delta", "left", 0.0), &r);
        assert_eq!(auto.lines.len(), 1);
    }

    #[test]
    fn line_height_sets_the_baseline_step() {
        let r = test_registry();
        let em = 25.4;
        let mut e = el("a\nb\nc", "left");
        let base = layout_text(&e, &r);
        e.line_height = 2.0;
        let tall = layout_text(&e, &r);
        let step = |l: &TextLayout| l.lines[1].baseline_mm - l.lines[0].baseline_mm;
        assert!(close(step(&base), em * DEFAULT_LINE_HEIGHT));
        assert!(close(step(&tall), em * 2.0));
        assert!(close(tall.h_mm, 3.0 * em * 2.0));
        // Half-leading: the extra leading is split above and below each line.
        assert!(close(tall.lines[0].baseline_mm - base.lines[0].baseline_mm,
                      em * (2.0 - DEFAULT_LINE_HEIGHT) / 2.0));
    }

    #[test]
    fn underline_spans_each_line() {
        let r = test_registry();
        let mut e = el("Wide line\nab", "center");
        e.style.underline = true;
        let l = layout_text(&e, &r);
        assert_eq!(l.underlines.len(), 2);
        for (u, line) in l.underlines.iter().zip(&l.lines) {
            assert!(close(u.x_mm, line.x_mm) && close(u.w_mm, line.width_mm));
            assert!(u.y_mm > line.baseline_mm, "underline sits below the baseline");
            assert!(u.thickness_mm > 0.0);
        }
        // Empty lines get no underline.
        e.content = "a\n\nb".into();
        assert_eq!(layout_text(&e, &r).underlines.len(), 2);
    }

    #[test]
    fn unknown_family_falls_back_to_noto_sans() {
        let r = test_registry();
        let mut e = el("Hello", "left");
        e.style.font_family = "Helvetica".into();
        let l = layout_text(&e, &r);
        assert_eq!(l.font_family, DEFAULT_FAMILY);
        assert!(close(l.w_mm, measured("Hello")));
    }

    #[test]
    fn non_ascii_text_has_real_widths() {
        let r = test_registry();
        let s = "Zoë – Ωμέγα – Привет – €";
        let l = layout_text(&el(s, "left"), &r);
        assert_eq!(l.lines[0].text, s);
        assert!(l.lines[0].glyphs.iter().all(|g| g.gid != 0 && g.advance > 0.0),
            "every char has a real glyph");
        assert!(close(l.w_mm, measured(s)));
        // Each non-Latin-1 char contributes width (no '?' substitution).
        assert!(measured("Ω") > 0.0 && measured("П") > 0.0 && measured("€") > 0.0);
        assert!((measured("Ω") - measured("?")).abs() > 1e-3);
    }

    #[test]
    fn without_any_font_layout_still_works() {
        let l = layout_text(&el("abc", "left"), &FontRegistry::new());
        assert!(l.w_mm > 0.0 && l.h_mm > 0.0);
    }
}
