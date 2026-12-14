use wasm_bindgen::prelude::*;
use crate::page::TextElement;
use crate::page_numbers::{page_number_elements, PageNumbering};
use crate::text_layout::{layout_text, TextLayout};
use crate::PhotobookEditor;

/// A text element as the frontend sees it: the stored fields plus its derived
/// layout (never stored; recomputed from the font registry on every read).
#[derive(serde::Serialize)]
struct ResolvedTextElement<'a> {
    #[serde(flatten)]
    el: &'a TextElement,
    layout: TextLayout,
}

/// Narrowest box a side-handle drag can make (mm).
const MIN_TEXT_WIDTH_MM: f32 = 1.0;

/// Spread-space offset of local point (`lx`, `ly`) from the top-left `x_mm`,
/// `y_mm` of a `w × h` box rotated counter-clockwise by `rot_deg` about its
/// centre — the transform both renderers apply.
fn rotated_offset(w: f32, h: f32, lx: f32, ly: f32, rot_deg: f32) -> (f32, f32) {
    let (sin, cos) = rot_deg.to_radians().sin_cos();
    let (dx, dy) = (lx - w / 2.0, ly - h / 2.0);
    (w / 2.0 + dx * cos + dy * sin, h / 2.0 - dx * sin + dy * cos)
}

#[derive(serde::Serialize, PartialEq)]
struct FontFaceRef<'a> {
    family: &'a str,
    bold: bool,
    italic: bool,
}

#[wasm_bindgen]
impl PhotobookEditor {
    /// Add a new text element at (x_mm, y_mm) on the current spread.
    /// Returns the new element's unique ID.
    pub fn add_text_element(&mut self, x_mm: f32, y_mm: f32) -> u32 {
        let id = self.doc.next_text_id;
        self.doc.next_text_id += 1;
        let el = TextElement::new(id, x_mm, y_mm);
        self.doc.current_spread_mut().text_elements.push(el);
        self.touch();
        id
    }

    /// Return JSON array of all text elements on the current spread, each with
    /// its resolved `layout` (mm, element-local frame) for drawing and hit-testing.
    pub fn get_text_elements(&self) -> String {
        let resolved: Vec<ResolvedTextElement> = self.doc.current_spread().text_elements.iter()
            .map(|el| ResolvedTextElement { el, layout: layout_text(el, &self.fonts) })
            .collect();
        serde_json::to_string(&resolved).unwrap_or_else(|_| "[]".into())
    }

    /// JSON array of the current spread's page numbers, shaped like
    /// `get_text_elements` (id 0). Derived from the document's numbering
    /// setting; the canvas draws them but they are not selectable or stored.
    pub fn get_page_number_elements(&self) -> String {
        let els = page_number_elements(&self.doc, self.doc.current_spread, &self.fonts);
        let resolved: Vec<ResolvedTextElement> = els.iter()
            .map(|el| ResolvedTextElement { el, layout: layout_text(el, &self.fonts) })
            .collect();
        serde_json::to_string(&resolved).unwrap_or_else(|_| "[]".into())
    }

    /// The document's page-numbering settings as JSON, or "null" when off.
    pub fn get_page_numbers(&self) -> String {
        serde_json::to_string(&self.doc.page_numbers).unwrap_or_else(|_| "null".into())
    }

    /// Settings a newly enabled numbering starts from.
    pub fn get_default_page_numbers(&self) -> String {
        serde_json::to_string(&PageNumbering::default()).unwrap_or_default()
    }

    /// Install page-numbering settings ("null" = off). Returns false (and
    /// changes nothing) for JSON that is not a `PageNumbering`.
    pub fn set_page_numbers(&mut self, json: &str) -> bool {
        let Ok(mut pn) = serde_json::from_str::<Option<PageNumbering>>(json) else { return false };
        if let Some(p) = &mut pn {
            p.margin_mm = p.margin_mm.max(0.0);
            p.style.font_size_pt = p.style.font_size_pt.max(1.0);
        }
        self.doc.page_numbers = pn;
        self.touch();
        true
    }

    /// Side-handle drag: set the box width of text `id` to `width_mm`
    /// (an auto-width element becomes fixed-width). The opposite edge stays
    /// put — its top corner, so the text re-wraps downwards — in spread space,
    /// rotation included: `keep_right` for the left handle, else the left edge.
    pub fn resize_text_width(&mut self, id: u32, width_mm: f32, keep_right: bool) {
        let fonts = &self.fonts;
        let spread = &mut self.doc.spreads[self.doc.current_spread];
        let Some(el) = spread.text_elements.iter_mut().find(|e| e.id == id) else { return };
        let old = layout_text(el, fonts);
        let (ax, ay) = rotated_offset(old.w_mm, old.h_mm, if keep_right { old.w_mm } else { 0.0 }, 0.0, el.rotation_deg);
        let anchor = (el.x_mm + ax, el.y_mm + ay);
        el.width_mm = width_mm.max(MIN_TEXT_WIDTH_MM);
        let new = layout_text(el, fonts);
        let (bx, by) = rotated_offset(new.w_mm, new.h_mm, if keep_right { new.w_mm } else { 0.0 }, 0.0, el.rotation_deg);
        el.x_mm = anchor.0 - bx;
        el.y_mm = anchor.1 - by;
        self.touch();
    }

    /// Register a font file for text layout and PDF export under
    /// "family:bold:italic". Returns false if the bytes are not a readable
    /// TTF/OTF. Text re-lays out on the next read, so callers just redraw.
    pub fn register_font(&mut self, family: &str, bold: bool, italic: bool, bytes: Vec<u8>) -> bool {
        let ok = self.fonts.register(family, bold, italic, bytes);
        if ok { self.touch(); }
        ok
    }

    /// JSON array of the `{family, bold, italic}` faces used by text anywhere
    /// in the document that have no registered bytes (they currently fall
    /// back to Noto Sans). The frontend fetches these lazily.
    pub fn get_missing_font_faces(&self) -> String {
        let mut out: Vec<FontFaceRef> = Vec::new();
        let styles = self.doc.spreads.iter().flat_map(|s| &s.text_elements).map(|el| &el.style)
            .chain(self.doc.page_numbers.as_ref().map(|p| &p.style));
        for st in styles {
            let face = FontFaceRef { family: &st.font_family, bold: st.bold, italic: st.italic };
            if !self.fonts.contains(face.family, face.bold, face.italic) && !out.contains(&face) {
                out.push(face);
            }
        }
        serde_json::to_string(&out).unwrap_or_else(|_| "[]".into())
    }

    /// Update a text element by full replacement (matched by id field in JSON).
    pub fn update_text_element(&mut self, json: &str) {
        let el: TextElement = match serde_json::from_str(json) {
            Ok(v) => v,
            Err(_) => return,
        };
        let spread = self.doc.current_spread_mut();
        if let Some(existing) = spread.text_elements.iter_mut().find(|e| e.id == el.id) {
            *existing = el;
            self.touch();
        }
    }

    /// Delete the text element with `id` from the current spread.
    pub fn delete_text_element(&mut self, id: u32) {
        let spread = self.doc.current_spread_mut();
        let before = spread.text_elements.len();
        spread.text_elements.retain(|e| e.id != id);
        if spread.text_elements.len() != before { self.touch(); }
    }

    /// Quick position update for a text element (used during drag, avoids full JSON round-trip).
    pub fn move_text_element(&mut self, id: u32, x_mm: f32, y_mm: f32) {
        let spread = self.doc.current_spread_mut();
        if let Some(el) = spread.text_elements.iter_mut().find(|e| e.id == id) {
            el.x_mm = x_mm;
            el.y_mm = y_mm;
            self.touch();
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::font_registry::{test_registry, DEFAULT_FAMILY};
    use crate::page::TextElement;
    use crate::text_layout::layout_text;
    use crate::PhotobookEditor;

    fn editor_with_fonts() -> PhotobookEditor {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.fonts = test_registry();
        ed.set_current_spread(1);
        ed
    }

    fn elements(ed: &PhotobookEditor) -> Vec<serde_json::Value> {
        serde_json::from_str(&ed.get_text_elements()).unwrap()
    }

    #[test]
    fn every_text_edit_bumps_the_revision() {
        // The save icon (noteDocumentChange) only re-checks when the revision moves.
        let mut ed = editor_with_fonts();
        let mut rev = ed.revision();
        let mut bumped = |ed: &PhotobookEditor, what: &str| {
            assert!(ed.revision() > rev, "{what} must bump the revision");
            rev = ed.revision();
        };
        let id = ed.add_text_element(10.0, 10.0);
        bumped(&ed, "add");
        ed.move_text_element(id, 20.0, 25.0);
        bumped(&ed, "move");
        let mut el = ed.doc.current_spread().text_elements[0].clone();
        el.content = "Hello".into();
        ed.update_text_element(&serde_json::to_string(&el).unwrap());
        bumped(&ed, "update");
        ed.resize_text_width(id, 40.0, false);
        bumped(&ed, "resize");
        ed.delete_text_element(id);
        bumped(&ed, "delete");
        let before = ed.revision();
        ed.delete_text_element(id);
        ed.move_text_element(id, 1.0, 1.0);
        assert_eq!(ed.revision(), before, "no-ops on a missing id change nothing");
    }

    #[test]
    fn text_elements_carry_their_layout() {
        let mut ed = editor_with_fonts();
        ed.add_text_element(10.0, 10.0);
        let els = elements(&ed);
        assert_eq!(els[0]["font_family"], DEFAULT_FAMILY, "new text defaults to Noto Sans");
        let layout = &els[0]["layout"];
        assert_eq!(layout["font_family"], DEFAULT_FAMILY);
        assert!(layout["w_mm"].as_f64().unwrap() > 0.0);
        assert_eq!(layout["lines"][0]["text"], "Text");
        assert!(layout["lines"][0].get("glyphs").is_none(), "glyphs stay internal");
    }

    #[test]
    fn old_family_falls_back_until_its_bytes_are_registered() {
        let mut ed = editor_with_fonts();
        let id = ed.add_text_element(10.0, 10.0);
        ed.doc.current_spread_mut().text_elements.iter_mut().find(|t| t.id == id).unwrap()
            .style.font_family = "Helvetica".into();
        // Text on another spread counts too (export needs every face).
        ed.set_current_spread(0);
        let other = ed.add_text_element(5.0, 5.0);
        ed.doc.current_spread_mut().text_elements.iter_mut().find(|t| t.id == other).unwrap()
            .style.bold = true;
        ed.set_current_spread(1);

        let missing: Vec<serde_json::Value> = serde_json::from_str(&ed.get_missing_font_faces()).unwrap();
        assert_eq!(missing, vec![serde_json::json!({"family": "Helvetica", "bold": false, "italic": false})]);
        let els = elements(&ed);
        assert_eq!(els[0]["font_family"], "Helvetica", "stored family is never rewritten");
        assert_eq!(els[0]["layout"]["font_family"], DEFAULT_FAMILY);

        // Any readable font registered under the name is used from then on.
        let bold = include_bytes!("../../../web/fonts/NotoSans-Bold.ttf").to_vec();
        assert!(!ed.register_font("Helvetica", false, false, b"junk".to_vec()));
        assert!(ed.register_font("Helvetica", false, false, bold));
        assert_eq!(ed.get_missing_font_faces(), "[]");
        let els = elements(&ed);
        assert_eq!(els[0]["layout"]["font_family"], "Helvetica");
    }

    #[test]
    fn preflight_warns_about_characters_the_font_lacks() {
        let mut ed = editor_with_fonts();
        let id = ed.add_text_element(50.0, 50.0);
        ed.doc.current_spread_mut().text_elements.iter_mut().find(|t| t.id == id).unwrap()
            .content = "Zoë → 中".into();
        let issues: serde_json::Value = serde_json::from_str(&ed.get_preflight_report("{}")).unwrap();
        let hits: Vec<_> = issues.as_array().unwrap().iter()
            .filter(|i| i["code"] == "text-missing-glyphs").collect();
        assert_eq!(hits.len(), 1, "{issues}");
        assert!(hits[0]["message"].as_str().unwrap().contains("2 characters"), "{issues}");
    }

    /// A text element saved before `TextStyle`, `width_mm` and `line_height`
    /// existed loads with auto width and the default line height, and saves
    /// back in the same flat shape (plus the two new fields).
    #[test]
    fn old_text_json_round_trips_flat() {
        let old = serde_json::json!({
            "id": 7, "content": "Hi", "x_mm": 1.5, "y_mm": 2.0,
            "font_family": "Georgia", "font_size_pt": 18, "color": "#112233",
            "rotation_deg": 0, "bold": true, "italic": false, "align": "center"
        });
        let el: TextElement = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(el.width_mm, 0.0);
        assert_eq!(el.line_height, crate::text_layout::DEFAULT_LINE_HEIGHT);
        assert_eq!(el.style.font_family, "Georgia");
        assert!(el.style.bold && !el.style.underline);
        let mut expected = old;
        let obj = expected.as_object_mut().unwrap();
        obj.insert("underline".into(), false.into());
        obj.insert("width_mm".into(), 0.0.into());
        obj.insert("line_height".into(), serde_json::to_value(1.2_f32).unwrap());
        let mut saved = serde_json::to_value(&el).unwrap();
        // Integer fields come back as floats; compare numerically.
        for v in [&mut saved, &mut expected] {
            for (_, x) in v.as_object_mut().unwrap().iter_mut() {
                if let Some(f) = x.as_f64() { *x = serde_json::json!(f as f32); }
            }
        }
        assert_eq!(saved, expected);
    }

    fn rotated_point(el: &TextElement, l: &crate::text_layout::TextLayout, lx: f32, ly: f32) -> (f32, f32) {
        let (ox, oy) = super::rotated_offset(l.w_mm, l.h_mm, lx, ly, el.rotation_deg);
        (el.x_mm + ox, el.y_mm + oy)
    }

    #[test]
    fn side_handle_width_keeps_the_opposite_edge_under_rotation() {
        let mut ed = editor_with_fonts();
        let id = ed.add_text_element(60.0, 80.0);
        let get = |ed: &PhotobookEditor| ed.doc.current_spread().text_elements.iter()
            .find(|t| t.id == id).unwrap().clone();
        {
            let el = ed.doc.current_spread_mut().text_elements.iter_mut().find(|t| t.id == id).unwrap();
            el.content = "alpha beta gamma delta epsilon".into();
            el.rotation_deg = 30.0;
        }
        let close = |a: (f32, f32), b: (f32, f32)| (a.0 - b.0).abs() < 1e-3 && (a.1 - b.1).abs() < 1e-3;

        // Right handle on an auto-width element: becomes fixed, wraps, and
        // the left edge's top corner stays where it was.
        let el = get(&ed);
        let l0 = layout_text(&el, &ed.fonts);
        assert_eq!(el.width_mm, 0.0);
        let tl = rotated_point(&el, &l0, 0.0, 0.0);
        ed.resize_text_width(id, l0.w_mm / 2.0, false);
        let el = get(&ed);
        let l1 = layout_text(&el, &ed.fonts);
        assert!((el.width_mm - l0.w_mm / 2.0).abs() < 1e-4);
        assert!(l1.lines.len() > 1 && l1.h_mm > l0.h_mm, "text wraps into more lines");
        assert!(close(rotated_point(&el, &l1, 0.0, 0.0), tl), "top-left corner moved");

        // Left handle: the right edge's top corner stays.
        let tr = rotated_point(&el, &l1, l1.w_mm, 0.0);
        ed.resize_text_width(id, l0.w_mm * 0.3, true);
        let el = get(&ed);
        let l2 = layout_text(&el, &ed.fonts);
        assert!(close(rotated_point(&el, &l2, l2.w_mm, 0.0), tr), "top-right corner moved");

        // Never narrower than the minimum.
        ed.resize_text_width(id, -5.0, false);
        assert_eq!(get(&ed).width_mm, super::MIN_TEXT_WIDTH_MM);
    }

    #[test]
    fn page_numbers_are_read_only_items_and_need_their_font() {
        let mut ed = editor_with_fonts();
        assert_eq!(ed.get_page_numbers(), "null");
        assert_eq!(ed.get_page_number_elements(), "[]");
        let mut pn: serde_json::Value = serde_json::from_str(&ed.get_default_page_numbers()).unwrap();
        pn["style"]["font_family"] = "Garamond".into();
        assert!(ed.set_page_numbers(&pn.to_string()));
        assert!(!ed.set_page_numbers("{\"bogus\": 1}"), "invalid JSON changes nothing");
        let nums: Vec<serde_json::Value> = serde_json::from_str(&ed.get_page_number_elements()).unwrap();
        assert_eq!(nums.len(), 2);
        assert_eq!(nums[0]["content"], "1");
        assert!(nums[0]["layout"]["w_mm"].as_f64().unwrap() > 0.0);
        assert!(elements(&ed).is_empty(), "not among the spread's text elements");
        assert!(!ed.save_state().contains("\"content\":\"1\""), "numbers are never stored");
        let missing: Vec<serde_json::Value> = serde_json::from_str(&ed.get_missing_font_faces()).unwrap();
        assert_eq!(missing, vec![serde_json::json!({"family": "Garamond", "bold": false, "italic": false})]);
        assert!(ed.set_page_numbers("null"));
        assert_eq!(ed.get_page_number_elements(), "[]");
    }

    #[test]
    fn preflight_warns_when_page_numbers_reach_into_the_safe_zone() {
        let mut ed = editor_with_fonts();
        let report = |ed: &PhotobookEditor| -> Vec<serde_json::Value> {
            let v: serde_json::Value = serde_json::from_str(&ed.get_preflight_report("{}")).unwrap();
            v.as_array().unwrap().iter().filter(|i| i["code"] == "page-numbers-safe-zone").cloned().collect()
        };
        // The safe zone is 5 mm.
        let mut pn = crate::page_numbers::PageNumbering { margin_mm: 8.0, ..Default::default() };
        ed.set_page_numbers(&serde_json::to_string(&pn).unwrap());
        assert!(report(&ed).is_empty());
        pn.margin_mm = 3.0;
        ed.set_page_numbers(&serde_json::to_string(&pn).unwrap());
        let hits = report(&ed);
        assert_eq!(hits.len(), 1, "one warning for the whole book");
        assert_eq!(hits[0]["spread_idx"], 1);
        // Centred numbers only need the vertical margin.
        pn.position = crate::page_numbers::PageNumberPosition::Center;
        pn.margin_mm = 6.0;
        ed.set_page_numbers(&serde_json::to_string(&pn).unwrap());
        assert!(report(&ed).is_empty());
    }

    /// The text safe-zone check uses the wrapped box: a long line that would
    /// run off the page fits once the box has a width.
    #[test]
    fn text_safe_zone_check_uses_the_wrapped_box() {
        let mut ed = editor_with_fonts();
        let id = ed.add_text_element(230.0, 50.0); // right page of a 210 mm book
        let set = |ed: &mut PhotobookEditor, w: f32| {
            let el = ed.doc.current_spread_mut().text_elements.iter_mut().find(|t| t.id == id).unwrap();
            el.content = "a long line of text that runs well past the right trim edge of the page".into();
            el.width_mm = w;
        };
        let hits = |ed: &PhotobookEditor| -> usize {
            let v: serde_json::Value = serde_json::from_str(&ed.get_preflight_report("{}")).unwrap();
            v.as_array().unwrap().iter().filter(|i| i["code"] == "text-safe-zone").count()
        };
        set(&mut ed, 0.0);
        assert_eq!(hits(&ed), 1);
        set(&mut ed, 60.0);
        assert_eq!(hits(&ed), 0);
    }
}
