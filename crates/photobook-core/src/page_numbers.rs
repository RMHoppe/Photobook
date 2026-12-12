//! Page numbers: a document setting, never stored on spreads. The numbers and
//! their positions are derived from the document on every read, so inserting,
//! removing or reordering spreads renumbers by itself. Both renderers draw the
//! text elements `page_number_elements` produces (canvas as non-interactive
//! items, PDF through `draw_text_elements`).

use serde::{Deserialize, Serialize};
use crate::font_registry::FontRegistry;
use crate::page::{PhotobookDocument, SpreadKind, TextElement, TextStyle};
use crate::text_layout::{layout_text, DEFAULT_LINE_HEIGHT};

/// Horizontal place of the number on its page. Outer = the edge away from
/// the fold (left on a left page, right on a right page).
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PageNumberPosition { Outer, Center, Inner }

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PageNumberVertical { Bottom, Top }

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PageNumbering {
    pub style: TextStyle,
    pub position: PageNumberPosition,
    pub vertical: PageNumberVertical,
    /// Distance of the number's box from the trim edge, in mm — from the top
    /// or bottom edge, and from the side edge unless centred.
    pub margin_mm: f32,
    /// Text of a number; `{n}` is replaced by the page number.
    #[serde(default = "default_format")]
    pub format: String,
    /// Number of the first numbered page.
    #[serde(default = "default_start")]
    pub start: i32,
}

fn default_format() -> String { "{n}".into() }
fn default_start() -> i32 { 1 }

impl Default for PageNumbering {
    fn default() -> Self {
        PageNumbering {
            style: TextStyle::with_size(10.0),
            position: PageNumberPosition::Outer,
            vertical: PageNumberVertical::Bottom,
            margin_mm: 10.0,
            format: default_format(),
            start: default_start(),
        }
    }
}

/// Numbers of the left and right page of `spread_idx`. Interior pages are
/// counted in reading order from `start`; covers and the non-printable
/// endpaper halves are neither numbered nor counted, so the first printed
/// interior page gets `start`.
pub fn spread_page_numbers(doc: &PhotobookDocument, spread_idx: usize) -> [Option<i32>; 2] {
    let Some(pn) = &doc.page_numbers else { return [None, None] };
    let mut n = pn.start;
    for (i, spread) in doc.spreads.iter().enumerate().take(spread_idx + 1) {
        if spread.kind != SpreadKind::Content { continue; }
        let ep = doc.endpaper_side(i);
        let mut nums = [None, None];
        for (slot, side) in ["left", "right"].into_iter().enumerate() {
            if ep == Some(side) { continue; }
            nums[slot] = Some(n);
            n += 1;
        }
        if i == spread_idx { return nums; }
    }
    [None, None]
}

/// The page-number text elements of `spread_idx`, positioned in spread mm
/// from their laid-out boxes. Empty when numbering is off or the spread has
/// no numbered page. The elements carry id 0 and are never stored.
pub fn page_number_elements(doc: &PhotobookDocument, spread_idx: usize, fonts: &FontRegistry) -> Vec<TextElement> {
    let Some(pn) = &doc.page_numbers else { return Vec::new() };
    let page_w = doc.page_size.width_mm;
    let ph = doc.page_size.height_mm;
    let m = pn.margin_mm.max(0.0);
    let mut out = Vec::new();
    for (slot, num) in spread_page_numbers(doc, spread_idx).into_iter().enumerate() {
        let Some(num) = num else { continue };
        let content = pn.format.replace("{n}", &num.to_string());
        if content.trim().is_empty() { continue; }
        let is_left = slot == 0;
        let page_x = if is_left { 0.0 } else { page_w };
        // Attached to the page's left edge, right edge, or centred.
        let edge = match (pn.position, is_left) {
            (PageNumberPosition::Center, _) => "center",
            (PageNumberPosition::Outer, true) | (PageNumberPosition::Inner, false) => "left",
            _ => "right",
        };
        let mut el = TextElement {
            id: 0,
            content,
            x_mm: 0.0,
            y_mm: 0.0,
            style: pn.style.clone(),
            rotation_deg: 0.0,
            align: edge.into(),
            width_mm: 0.0,
            line_height: DEFAULT_LINE_HEIGHT,
        };
        let l = layout_text(&el, fonts);
        el.x_mm = page_x + match edge {
            "left"   => m,
            "right"  => page_w - m - l.w_mm,
            _        => (page_w - l.w_mm) / 2.0,
        };
        el.y_mm = match pn.vertical {
            PageNumberVertical::Top    => m,
            PageNumberVertical::Bottom => ph - m - l.h_mm,
        };
        out.push(el);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::font_registry::test_registry;

    /// Cover + `n` content spreads, numbering on with defaults.
    fn doc(n: usize) -> PhotobookDocument {
        let mut d = PhotobookDocument::new(200.0, 250.0, 3.0);
        for _ in 1..n { d.add_spread(); }
        d.page_numbers = Some(PageNumbering::default());
        d
    }

    fn texts(d: &PhotobookDocument, i: usize) -> Vec<String> {
        page_number_elements(d, i, &test_registry()).into_iter().map(|e| e.content).collect()
    }

    #[test]
    fn old_documents_have_no_page_numbers() {
        let mut d = doc(2);
        d.page_numbers = None;
        let mut v = serde_json::to_value(&d).unwrap();
        v.as_object_mut().unwrap().remove("page_numbers");
        let back: PhotobookDocument = serde_json::from_value(v).unwrap();
        assert_eq!(back.page_numbers, None);
        assert!(texts(&back, 1).is_empty());
    }

    #[test]
    fn interior_pages_are_numbered_in_reading_order_covers_skipped() {
        let d = doc(3);
        assert!(texts(&d, 0).is_empty(), "the cover is never numbered");
        assert_eq!(texts(&d, 1), ["1", "2"]);
        assert_eq!(texts(&d, 3), ["5", "6"]);
    }

    #[test]
    fn endpaper_halves_are_neither_numbered_nor_counted() {
        let mut d = doc(3);
        d.endpapers = true;
        // First content spread: left page is the pastedown → only "1" on the right.
        let first = page_number_elements(&d, 1, &test_registry());
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].content, "1");
        assert!(first[0].x_mm >= 200.0, "on the right page");
        assert_eq!(texts(&d, 2), ["2", "3"]);
        let last = page_number_elements(&d, 3, &test_registry());
        assert_eq!(last.len(), 1);
        assert_eq!(last[0].content, "4");
        assert!(last[0].x_mm < 200.0, "on the left page");
    }

    #[test]
    fn cover_pages_mode_skips_front_and_back_cover() {
        let mut d = doc(2);
        d.set_cover_pages_mode(true);
        let last = d.spreads.len() - 1;
        assert!(texts(&d, 0).is_empty() && texts(&d, last).is_empty());
        assert_eq!(texts(&d, 1), ["1", "2"]);
        assert_eq!(texts(&d, 2), ["3", "4"]);
    }

    #[test]
    fn start_offset_and_format() {
        let mut d = doc(2);
        let pn = d.page_numbers.as_mut().unwrap();
        pn.start = 7;
        pn.format = "– {n} –".into();
        assert_eq!(texts(&d, 1), ["– 7 –", "– 8 –"]);
        assert_eq!(texts(&d, 2), ["– 9 –", "– 10 –"]);
        d.page_numbers.as_mut().unwrap().format = "  ".into();
        assert!(texts(&d, 1).is_empty(), "a blank format draws nothing");
    }

    #[test]
    fn horizontal_positions_on_left_and_right_pages() {
        let fonts = test_registry();
        let mut d = doc(1);
        let (pw, m) = (200.0, 10.0);
        let at = |d: &PhotobookDocument| -> Vec<(f32, f32, String)> {
            page_number_elements(d, 1, &fonts).into_iter()
                .map(|e| { let w = layout_text(&e, &fonts).w_mm; (e.x_mm, w, e.align) }).collect()
        };
        let close = |a: f32, b: f32| (a - b).abs() < 1e-3;

        let v = at(&d); // outer (default)
        assert!(close(v[0].0, m) && v[0].2 == "left", "{v:?}");
        assert!(close(v[1].0 + v[1].1, 2.0 * pw - m) && v[1].2 == "right", "{v:?}");

        d.page_numbers.as_mut().unwrap().position = PageNumberPosition::Inner;
        let v = at(&d);
        assert!(close(v[0].0 + v[0].1, pw - m), "{v:?}");
        assert!(close(v[1].0, pw + m), "{v:?}");

        d.page_numbers.as_mut().unwrap().position = PageNumberPosition::Center;
        let v = at(&d);
        assert!(close(v[0].0 + v[0].1 / 2.0, pw / 2.0), "{v:?}");
        assert!(close(v[1].0 + v[1].1 / 2.0, pw * 1.5), "{v:?}");
    }

    #[test]
    fn vertical_positions_top_and_bottom() {
        let fonts = test_registry();
        let mut d = doc(1);
        let (ph, m) = (250.0, 10.0);
        for e in page_number_elements(&d, 1, &fonts) {
            let h = layout_text(&e, &fonts).h_mm;
            assert!((e.y_mm + h - (ph - m)).abs() < 1e-3);
        }
        d.page_numbers.as_mut().unwrap().vertical = PageNumberVertical::Top;
        for e in page_number_elements(&d, 1, &fonts) {
            assert!((e.y_mm - m).abs() < 1e-3);
        }
    }

    #[test]
    fn numbers_follow_insert_remove_and_reorder() {
        let mut d = doc(3);
        let id_of = |d: &PhotobookDocument, i: usize| d.spreads[i].id;
        let third = id_of(&d, 3);
        assert_eq!(texts(&d, 3), ["5", "6"]);
        // Move the last spread to the front of the interior.
        let s = d.spreads.remove(3);
        d.spreads.insert(1, s);
        assert_eq!(id_of(&d, 1), third);
        assert_eq!(texts(&d, 1), ["1", "2"]);
        assert_eq!(texts(&d, 3), ["5", "6"]);
        // Insert two blank spreads at the start: everything shifts by four.
        d.insert_blank_spreads(1, 2);
        assert_eq!(texts(&d, 1), ["1", "2"]);
        assert_eq!(texts(&d, 3), ["5", "6"]);
        assert_eq!(d.spreads[3].id, third);
        d.remove_spread(1);
        assert_eq!(texts(&d, 2), ["3", "4"]);
        assert_eq!(d.spreads[2].id, third);
    }
}
