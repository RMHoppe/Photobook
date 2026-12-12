// Document-wide pre-export checks ("preflight"). Rules come from the selected
// print-shop spec on the TS side; the report is shown before export starts so
// problems are fixed before a print shop rejects the file.

use wasm_bindgen::prelude::*;
use serde::{Deserialize, Serialize};
use crate::grid_resolver::resolve_frames_mm;
use crate::utils::image_cover_factors;
use crate::page::SpreadKind;
use crate::grid_layout::ImageContent;
use crate::page_numbers::page_number_elements;
use crate::PhotobookEditor;

#[derive(Deserialize, Default)]
pub struct PreflightRules {
    /// Minimum acceptable effective image resolution in dpi. 0 disables the check.
    #[serde(default)]
    pub min_effective_dpi: f32,
    /// Minimum interior page count (2 per content spread). 0 disables.
    #[serde(default)]
    pub min_interior_pages: u32,
    /// Maximum interior page count. 0 disables.
    #[serde(default)]
    pub max_interior_pages: u32,
    /// Interior page count must be a multiple of this. 0/1 disables.
    #[serde(default)]
    pub page_count_multiple_of: u32,
    /// Check the safe zone along the gutter (page fold) of content spreads.
    /// Layflat books open flat, so their specs need no inner margin.
    #[serde(default = "default_true")]
    pub check_gutter: bool,
}

fn default_true() -> bool { true }

#[derive(Serialize)]
struct PreflightIssue {
    severity: &'static str, // "error" | "warning"
    code: &'static str,
    message: String,
    spread_idx: Option<usize>,
    face_id: Option<u32>,
}

/// Natural image resolution assumed when computing effective dpi — matches
/// the convention used by `get_low_dpi_frames` and the PDF placement math.
const NAT_DPI: f32 = 300.0;

/// Print resolution of `image` (natural size `size` px) cover-fitted into a
/// `w × h` mm rect at its zoom and rotation; None for degenerate input.
fn effective_dpi((img_w, img_h): (u32, u32), w: f32, h: f32, image: &ImageContent) -> Option<f32> {
    if img_w == 0 || img_h == 0 || w <= 0.0 || h <= 0.0 { return None; }
    let nat_w_mm = img_w as f32 / NAT_DPI * 25.4;
    let nat_h_mm = img_h as f32 / NAT_DPI * 25.4;
    let (_, _, total_scale) = image_cover_factors(w, h, nat_w_mm, nat_h_mm, image.rotation_deg, image.scale);
    Some(NAT_DPI / total_scale)
}

#[wasm_bindgen]
impl PhotobookEditor {
    /// Run document-wide pre-export checks and return the issues as JSON.
    /// `rules_json` is a `PreflightRules` object (unknown fields ignored).
    pub fn get_preflight_report(&self, rules_json: &str) -> String {
        let rules: PreflightRules = serde_json::from_str(rules_json).unwrap_or_default();
        let doc = &self.doc;
        let ph     = doc.page_size.height_mm;
        let page_w = doc.page_size.width_mm;
        let safe   = doc.safe_zone_mm;
        let mut issues: Vec<PreflightIssue> = Vec::new();

        // --- Page-count rules -------------------------------------------------
        let pages = doc.interior_page_count();
        if rules.min_interior_pages > 0 && pages < rules.min_interior_pages {
            issues.push(PreflightIssue {
                severity: "error", code: "page-count-min",
                message: format!("Book has {pages} interior pages; the shop requires at least {}.",
                                 rules.min_interior_pages),
                spread_idx: None, face_id: None,
            });
        }
        if rules.max_interior_pages > 0 && pages > rules.max_interior_pages {
            issues.push(PreflightIssue {
                severity: "error", code: "page-count-max",
                message: format!("Book has {pages} interior pages; the shop allows at most {}.",
                                 rules.max_interior_pages),
                spread_idx: None, face_id: None,
            });
        }
        if rules.page_count_multiple_of > 1 && pages % rules.page_count_multiple_of != 0 {
            issues.push(PreflightIssue {
                severity: "error", code: "page-count-multiple",
                message: format!("Book has {pages} interior pages; the shop requires a multiple of {}.",
                                 rules.page_count_multiple_of),
                spread_idx: None, face_id: None,
            });
        }

        // --- Per-spread checks ------------------------------------------------
        for (i, spread) in doc.spreads.iter().enumerate() {
            let spread_w = doc.spread_width_mm(spread);
            let endpaper_side = doc.endpaper_side(i);
            let (layout_w, layout_offset_x) = match endpaper_side {
                Some("left")  => (page_w, page_w),
                Some("right") => (page_w, 0.0),
                _             => (spread_w, 0.0),
            };
            let _ = layout_offset_x; // frames are checked in layout-local coords

            let mut empty_frame_ids: Vec<u32> = Vec::new();
            // (effective_dpi_rounded, face_id — None for a background photo)
            let mut worst_dpi: Option<(u32, Option<u32>)> = None;
            let mut note_dpi = |image: &ImageContent, rect_w: f32, rect_h: f32, face_id: Option<u32>| {
                if rules.min_effective_dpi <= 0.0 { return; }
                let Some(image_id) = image.image_id.as_deref() else { return };
                let Some(&size) = self.image_sizes.get(image_id) else { return };
                let Some(dpi) = effective_dpi(size, rect_w, rect_h, image) else { return };
                if dpi < rules.min_effective_dpi {
                    let rounded = dpi.round() as u32;
                    if worst_dpi.is_none_or(|(d, _)| rounded < d) {
                        worst_dpi = Some((rounded, face_id));
                    }
                }
            };

            for (face_id, rect) in resolve_frames_mm(&spread.layout, layout_w, ph, doc.bleed_mm) {
                let Some(face) = spread.layout.faces.get(&face_id) else { continue };
                if face.image.image_id.is_none() {
                    empty_frame_ids.push(face_id);
                    continue;
                }
                note_dpi(&face.image, rect.w, rect.h, Some(face_id));
            }
            // A background photo is stretched over a whole page (or spread),
            // so it is often the lowest-resolution image on the page.
            for bg in &spread.bg_images {
                if doc.bg_on_endpaper(i, bg.span) || bg.opacity <= 0.0 { continue; }
                let rect = doc.bg_rect_mm(spread, bg.span, doc.bleed_mm);
                note_dpi(&bg.image, rect.w, rect.h, None);
            }

            // One empty-frame warning per spread (avoids a wall of identical messages).
            if !empty_frame_ids.is_empty() {
                let count = empty_frame_ids.len();
                let msg = if count == 1 {
                    format!("{}: 1 frame has no image.", spread.label)
                } else {
                    format!("{}: {} frames have no image.", spread.label, count)
                };
                issues.push(PreflightIssue {
                    severity: "warning", code: "empty-frame",
                    message: msg,
                    spread_idx: Some(i),
                    face_id: if count == 1 { Some(empty_frame_ids[0]) } else { None },
                });
            }

            // One low-DPI warning per spread (show the worst offender).
            if let Some((dpi, face_id)) = worst_dpi {
                let what = if face_id.is_some() { "an image" } else { "the background photo" };
                issues.push(PreflightIssue {
                    severity: "warning", code: "low-dpi",
                    message: format!("{}: {} prints at ~{} dpi (shop minimum {} dpi).",
                                     spread.label, what, dpi, rules.min_effective_dpi.round() as u32),
                    spread_idx: Some(i), face_id,
                });
            }

            // Characters the text's font lacks print as empty boxes (.notdef);
            // the canvas may hide this by borrowing a glyph from another font.
            for t in &spread.text_elements {
                let l = crate::text_layout::layout_text(t, &self.fonts);
                let missing = l.lines.iter().flat_map(|line| &line.glyphs).filter(|g| g.gid == 0).count();
                if missing > 0 {
                    let snippet: String = t.content.chars().take(20).collect();
                    issues.push(PreflightIssue {
                        severity: "warning", code: "text-missing-glyphs",
                        message: format!("{}: text \u{201c}{}\u{201d} uses {} character{} missing from {}, printed as empty boxes.",
                                         spread.label, snippet, missing, if missing == 1 { "" } else { "s" },
                                         l.font_family),
                        spread_idx: Some(i), face_id: None,
                    });
                }
            }

            // Text boxes (as laid out, rotation included) reaching into the
            // safe zone at the trim edges or the spine.
            if safe > 0.0 {
                // Vertical trim/fold boundaries in spread space.
                let mut boundaries = vec![0.0, spread_w];
                match spread.kind {
                    // The spine zone of the cover is always critical — it is
                    // folded or replaced by a generated spine.
                    SpreadKind::Cover => {
                        boundaries.push(page_w);
                        boundaries.push(spread_w - page_w);
                    }
                    SpreadKind::Content => {
                        if rules.check_gutter {
                            boundaries.push(page_w);
                        }
                    }
                    // Standalone cover pages have no fold or spine; the trim
                    // edges (0 / spread_w) are already in the list.
                    SpreadKind::CoverFront | SpreadKind::CoverBack => {}
                }
                for t in &spread.text_elements {
                    // Axis-aligned extent of the laid-out (possibly rotated) box.
                    let l = crate::text_layout::layout_text(t, &self.fonts);
                    let (sin, cos) = t.rotation_deg.to_radians().sin_cos();
                    let half_w = (l.w_mm * cos.abs() + l.h_mm * sin.abs()) / 2.0;
                    let half_h = (l.w_mm * sin.abs() + l.h_mm * cos.abs()) / 2.0;
                    let (cx, cy) = (t.x_mm + l.w_mm / 2.0, t.y_mm + l.h_mm / 2.0);
                    let near_x = boundaries.iter().any(|b| (cx - b).abs() < half_w + safe);
                    let near_y = cy - half_h < safe || cy + half_h > ph - safe;
                    if near_x || near_y {
                        let snippet: String = t.content.chars().take(20).collect();
                        issues.push(PreflightIssue {
                            severity: "warning", code: "text-safe-zone",
                            message: format!("{}: text \u{201c}{}\u{201d} reaches into the safe zone and may be trimmed.",
                                             spread.label, snippet),
                            spread_idx: Some(i), face_id: None,
                        });
                    }
                }
            }
        }

        // --- Page numbers -----------------------------------------------------
        // One document-wide warning: every number shares the same margin, so
        // the first page whose number box (as laid out) reaches into the safe
        // zone stands for all. The fold side only counts with `check_gutter`.
        if safe > 0.0 && doc.page_numbers.is_some() {
            let offending = (0..doc.spreads.len()).find(|&i| {
                page_number_elements(doc, i, &self.fonts).iter().any(|t| {
                    let l = crate::text_layout::layout_text(t, &self.fonts);
                    let is_left = t.x_mm < page_w;
                    let page_x = if is_left { 0.0 } else { page_w };
                    let (x0, x1) = (t.x_mm - page_x, t.x_mm - page_x + l.w_mm);
                    let (outer_ok, inner_ok) = if is_left {
                        (x0 >= safe, x1 <= page_w - safe)
                    } else {
                        (x1 <= page_w - safe, x0 >= safe)
                    };
                    let y_ok = t.y_mm >= safe && t.y_mm + l.h_mm <= ph - safe;
                    !(outer_ok && y_ok && (inner_ok || !rules.check_gutter))
                })
            });
            if let Some(i) = offending {
                issues.push(PreflightIssue {
                    severity: "warning", code: "page-numbers-safe-zone",
                    message: format!("Page numbers reach into the {safe} mm safe zone and may be trimmed; increase their margin."),
                    spread_idx: Some(i), face_id: None,
                });
            }
        }

        serde_json::to_string(&issues).unwrap_or_else(|_| "[]".into())
    }

    pub fn get_print_spec_id(&self) -> String {
        self.doc.print_spec_id.clone()
    }

    pub fn set_print_spec_id(&mut self, id: &str) {
        self.doc.print_spec_id = id.to_string();
    }
}
