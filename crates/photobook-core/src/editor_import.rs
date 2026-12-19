//! WASM exports: import content spreads from another project.
//!
//! The source is another project's document JSON (the `document` of its
//! `.photobook` file). Picked content spreads are copied in with fresh spread
//! and text ids; face ids stay, since every `GridLayout` numbers its own.
//! Photo ids can be renamed on the way in (the caller knows where the source
//! project's photos are). A spread that was an endpaper spread in the source
//! has its layout in one page's window; it is widened to the whole spread,
//! with an empty frame on the blank page. Different page sizes need nothing
//! for the frames (grid offsets are fractions of the spread); text positions
//! scale per axis and font sizes and box widths by the smaller factor.

use std::collections::{HashMap, HashSet};
use wasm_bindgen::prelude::*;
use serde::Deserialize;
use crate::grid_layout::{FaceId, GridLayout, ImageContent, NewFrame};
use crate::layout::BoxModel;
use crate::page::{PhotobookDocument, Spread, SpreadKind};
use crate::PhotobookEditor;

/// `import_spreads` request.
#[derive(Deserialize)]
struct ImportRequest {
    /// Source spread ids, in any order (inserted in source order).
    spread_ids: Vec<u32>,
    /// Insertion index in this document, clamped to `content_insert_range`.
    insert_at: u32,
    /// Keep the source pages' colours; else take the neighbour's, like a new spread.
    #[serde(default = "yes")]
    colours: bool,
    /// Keep background photos.
    #[serde(default = "yes")]
    backgrounds: bool,
    /// Keep text elements.
    #[serde(default = "yes")]
    text: bool,
    /// Photo id renames, old → new; ids not listed stay.
    #[serde(default)]
    image_ids: HashMap<String, String>,
}

fn yes() -> bool { true }

/// Parse a project document the way `load_state` does.
fn parse_source(json: &str) -> Result<PhotobookDocument, &'static str> {
    let mut doc: PhotobookDocument = serde_json::from_str(json).map_err(|_| "invalid")?;
    if doc.schema_version > 1 { return Err("version_too_new"); }
    doc.normalize_cover_structure();
    Ok(doc)
}

/// An endpaper spread's layout (drawn in one page's window) spread over the
/// whole two-page spread: the faces on the printable half, one empty face on
/// the blank half. Returns the layout and the pinwheel centres' new ids.
fn widen_endpaper_layout(layout: &GridLayout, printable_left: bool, pinwheels: &[FaceId]) -> (GridLayout, Vec<FaceId>) {
    let x0 = if printable_left { 0.0 } else { 0.5 };
    let map = |x: f32| x0 + 0.5 * x;
    let mut faces: Vec<_> = layout.faces.values().collect();
    faces.sort_by_key(|f| f.id);
    let mut frames: Vec<NewFrame> = faces.iter().filter_map(|f| {
        let (left, top, w, h) = layout.face_rect(f.id)?;
        let gap = |id| layout.edges.get(&id).map_or(0.0, |e| e.half_gap);
        Some(NewFrame {
            left: map(left), top, right: map(left + w), bottom: top + h,
            half_gaps: [gap(f.top_edge_id), gap(f.right_edge_id), gap(f.bottom_edge_id), gap(f.left_edge_id)],
            image: f.image.clone(),
            box_model: f.box_model.clone(),
            z_index: f.z_index,
        })
    }).collect();
    let (bl, br) = if printable_left { (0.5, 1.0) } else { (0.0, 0.5) };
    frames.push(NewFrame {
        left: bl, top: 0.0, right: br, bottom: 1.0,
        half_gaps: [0.0; 4],
        image: ImageContent::default(),
        box_model: BoxModel::default(),
        z_index: 0,
    });
    let mut out = GridLayout::new();
    let root: Vec<FaceId> = out.faces.keys().copied().collect();
    let ids = out.replace_faces(&root, &frames);
    let pinwheels = faces.iter().zip(&ids)
        .filter(|(f, _)| pinwheels.contains(&f.id))
        .map(|(_, &id)| id)
        .collect();
    (out, pinwheels)
}

fn rename_image(image: &mut ImageContent, renames: &HashMap<String, String>) {
    if let Some(new) = image.image_id.as_ref().and_then(|id| renames.get(id)) {
        image.image_id = Some(new.clone());
    }
}

/// Photo ids placed on `spread` (frames, then backgrounds), each once, in a stable order.
fn spread_image_ids<'a>(spread: &'a Spread, seen: &mut HashSet<&'a str>, out: &mut Vec<&'a str>) {
    let mut faces: Vec<_> = spread.layout.faces.values().collect();
    faces.sort_by_key(|f| f.id);
    let images = faces.into_iter().map(|f| &f.image).chain(spread.bg_images.iter().map(|b| &b.image));
    for id in images.filter_map(|i| i.image_id.as_deref()) {
        if seen.insert(id) { out.push(id); }
    }
}

#[wasm_bindgen]
impl PhotobookEditor {
    /// The document as `save_state` writes it, with photo ids renamed
    /// (`renames_json`: JSON object old → new; ids not listed stay) in frames
    /// and background photos. The open document is unchanged. Used by the
    /// project package export, whose copy names its photos `photos/<name>`.
    pub fn save_state_with_image_ids(&self, renames_json: &str) -> String {
        let renames: HashMap<String, String> = serde_json::from_str(renames_json).unwrap_or_default();
        let mut doc = self.doc.clone();
        for spread in &mut doc.spreads {
            for image in spread.images_mut() { rename_image(image, &renames); }
        }
        serde_json::to_string(&doc).unwrap_or_default()
    }

    /// Rename photo ids in place (`renames_json`: JSON object old → new; ids
    /// not listed stay) in frames and background photos, in the undo and redo
    /// history too and in the registered pixel sizes, so undo never brings an
    /// old id back. Not an undo step itself: the desktop app calls it when a
    /// missing photo is found at another path, so the project saves the path
    /// the photo is at now. Returns how many places changed.
    pub fn rename_image_ids(&mut self, renames_json: &str) -> u32 {
        let renames: HashMap<String, String> = serde_json::from_str(renames_json).unwrap_or_default();
        let renames: HashMap<String, String> = renames.into_iter().filter(|(a, b)| a != b).collect();
        if renames.is_empty() { return 0; }
        let mut rename_doc = |doc: &mut PhotobookDocument| -> u32 {
            let mut n = 0;
            for spread in &mut doc.spreads {
                for image in spread.images_mut() {
                    if image.image_id.as_ref().is_some_and(|id| renames.contains_key(id)) {
                        rename_image(image, &renames);
                        n += 1;
                    }
                }
            }
            n
        };
        let changed = rename_doc(&mut self.doc);
        for doc in self.undo_stack.iter_mut().chain(self.redo_stack.iter_mut()) { rename_doc(doc); }
        for (old, new) in &renames {
            if let Some(size) = self.image_sizes.remove(old) {
                self.image_sizes.entry(new.clone()).or_insert(size);
            }
        }
        if changed > 0 {
            self.touch();
            self.structure_dirty = true;
            self.leaf_dirty.clear();
            self.low_dpi_cache = None;
            self.mark_all_thumbs_dirty();
        }
        changed
    }

    /// Photo ids on the spreads with ids `spread_ids_json` (JSON `[u32]`):
    /// frames and background photos, each once. Used on a source project
    /// loaded for import, to resolve its photos before importing.
    pub fn get_spreads_image_ids(&self, spread_ids_json: &str) -> String {
        let ids: Vec<u32> = serde_json::from_str(spread_ids_json).unwrap_or_default();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for spread in self.doc.spreads.iter().filter(|s| ids.contains(&s.id)) {
            spread_image_ids(spread, &mut seen, &mut out);
        }
        serde_json::to_string(&out).unwrap_or_else(|_| "[]".into())
    }

    /// Import content spreads of another project (`source_json`, its document
    /// JSON) as described by `request_json` (`ImportRequest`). Returns
    /// `{"ok":true,"first","count","image_ids":[…],"warnings":[…]}` (the
    /// imported photo ids after renaming) or `{"ok":false,"error"}` with error
    /// `invalid` | `version_too_new` | `empty` | `page_limit`. Covers are never
    /// imported. Callers snapshot undo first, so the import is one undo step.
    pub fn import_spreads(&mut self, source_json: &str, request_json: &str) -> String {
        let fail = |e: &str| serde_json::json!({ "ok": false, "error": e }).to_string();
        let source = match parse_source(source_json) {
            Ok(doc) => doc,
            Err(e) => return fail(e),
        };
        let Ok(req) = serde_json::from_str::<ImportRequest>(request_json) else { return fail("invalid") };

        let picked: Vec<usize> = source.spreads.iter().enumerate()
            .filter(|(_, s)| s.kind == SpreadKind::Content && req.spread_ids.contains(&s.id))
            .map(|(i, _)| i)
            .collect();
        if picked.is_empty() { return fail("empty"); }
        if !self.doc.can_add_spreads(picked.len()) { return fail("page_limit"); }

        let (lo, hi) = self.doc.content_insert_range();
        let at = (req.insert_at as usize).clamp(lo, hi);
        let neighbour = self.doc.spreads[..at].iter().rev()
            .chain(self.doc.spreads[at..].iter())
            .find(|s| s.kind == SpreadKind::Content)
            .map(|s| (s.left_bg.clone(), s.right_bg.clone()))
            .unwrap_or_default();

        // Page size: text keeps its place relative to the page and scales
        // uniformly so it still fits.
        let sx = self.doc.page_size.width_mm / source.page_size.width_mm.max(1.0);
        let sy = self.doc.page_size.height_mm / source.page_size.height_mm.max(1.0);
        let resized = (sx - 1.0).abs() > 1e-3 || (sy - 1.0).abs() > 1e-3;
        let s = sx.min(sy);

        let mut warnings: Vec<String> = Vec::new();
        if resized {
            warnings.push(format!(
                "The spreads were made for {:.0} × {:.0} mm pages and were fitted to {:.0} × {:.0} mm. Margins, gaps and borders keep their size.",
                source.page_size.width_mm, source.page_size.height_mm,
                self.doc.page_size.width_mm, self.doc.page_size.height_mm,
            ));
        }

        let mut new_spreads = Vec::with_capacity(picked.len());
        for idx in picked {
            let mut spread = source.spreads[idx].clone();
            if let Some(side) = source.endpaper_side(idx) {
                let (layout, pins) = widen_endpaper_layout(&spread.layout, side == "right", &spread.pinwheel_centers);
                spread.layout = layout;
                spread.pinwheel_centers = pins;
            }
            spread.id = self.doc.alloc_spread_id();
            spread.label = format!("Spread {}", spread.id);
            if !req.colours {
                (spread.left_bg, spread.right_bg) = neighbour.clone();
            }
            if !req.backgrounds { spread.bg_images.clear(); }
            if req.text {
                for t in &mut spread.text_elements {
                    t.id = self.doc.next_text_id;
                    self.doc.next_text_id += 1;
                    if resized {
                        t.x_mm *= sx;
                        t.y_mm *= sy;
                        t.width_mm *= s;
                        t.style.font_size_pt *= s;
                    }
                }
            } else {
                spread.text_elements.clear();
            }
            for image in spread.images_mut() {
                rename_image(image, &req.image_ids);
            }
            new_spreads.push(spread);
        }

        let mut seen = HashSet::new();
        let mut ids = Vec::new();
        for spread in &new_spreads { spread_image_ids(spread, &mut seen, &mut ids); }
        let image_ids: Vec<String> = ids.into_iter().map(String::from).collect();

        let count = new_spreads.len();
        self.doc.spreads.splice(at..at, new_spreads);
        self.after_spread_list_change(at);
        serde_json::json!({
            "ok": true, "first": at, "count": count, "image_ids": image_ids, "warnings": warnings,
        }).to_string()
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(any(test, all(target_arch = "wasm32", feature = "wasm-test")))]
pub(crate) mod test_impls {
    use crate::PhotobookEditor;
    use crate::page::{SpreadKind, TextElement};
    use crate::grid_layout::GridLayout;
    use crate::layout::SplitAxis;

    fn res(json: &str) -> serde_json::Value { serde_json::from_str(json).unwrap() }

    /// A source book: cover + two content spreads; the first content spread
    /// has a photo in its left frame and one text element.
    fn source() -> PhotobookEditor {
        let mut src = PhotobookEditor::new(210.0, 297.0, 3.0);
        src.add_page();
        let idx = src.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        let spread = &mut src.doc.spreads[idx];
        let mut faces: Vec<_> = spread.layout.faces.keys().copied().collect();
        faces.sort();
        spread.layout.faces.get_mut(&faces[0]).unwrap().image.image_id = Some("a.jpg".into());
        spread.text_elements.push(TextElement::new(500_000_000, 20.0, 30.0));
        src
    }

    fn content_ids(ed: &PhotobookEditor) -> Vec<u32> {
        ed.doc.spreads.iter().filter(|s| s.kind == SpreadKind::Content).map(|s| s.id).collect()
    }

    fn request(ids: &[u32], at: usize) -> String {
        serde_json::json!({ "spread_ids": ids, "insert_at": at }).to_string()
    }

    pub fn import_spreads_reissues_ids() {
        let src = source();
        let json = src.save_state();
        let ids = content_ids(&src);
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let before = ed.doc.spreads.len();
        for _ in 0..2 {
            let r = res(&ed.import_spreads(&json, &request(&ids, 99)));
            assert_eq!(r["ok"], true, "{r}");
            assert_eq!(r["count"], 2);
            assert_eq!(r["image_ids"], serde_json::json!(["a.jpg"]));
        }
        assert_eq!(ed.doc.spreads.len(), before + 4);
        let mut spread_ids: Vec<u32> = ed.doc.spreads.iter().map(|s| s.id).collect();
        spread_ids.sort();
        spread_ids.dedup();
        assert_eq!(spread_ids.len(), ed.doc.spreads.len(), "spread ids are unique");
        let mut text_ids: Vec<u32> = ed.doc.spreads.iter()
            .flat_map(|s| s.text_elements.iter().map(|t| t.id)).collect();
        assert_eq!(text_ids.len(), 2);
        text_ids.dedup();
        assert_eq!(text_ids.len(), 2, "text ids are unique");
        assert_eq!(ed.doc.spreads.iter().filter(|s| s.kind == SpreadKind::Cover).count(), 1,
            "covers are never imported");
    }

    pub fn import_spreads_options_and_renames() {
        let src = source();
        let ids = content_ids(&src);
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let req = serde_json::json!({
            "spread_ids": [ids[0]], "insert_at": 1, "text": false,
            "image_ids": { "a.jpg": "Trip/a.jpg" },
        }).to_string();
        let r = res(&ed.import_spreads(&src.save_state(), &req));
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["image_ids"], serde_json::json!(["Trip/a.jpg"]));
        let spread = &ed.doc.spreads[r["first"].as_u64().unwrap() as usize];
        assert!(spread.text_elements.is_empty());
        assert!(spread.layout.faces.values().any(|f| f.image.image_id.as_deref() == Some("Trip/a.jpg")));
        assert_eq!(ed.doc.current_spread, r["first"].as_u64().unwrap() as usize);
    }

    pub fn import_spreads_scales_text_to_page_size() {
        let src = source();
        let ids = content_ids(&src);
        let mut ed = PhotobookEditor::new(105.0, 297.0, 3.0); // half as wide
        let r = res(&ed.import_spreads(&src.save_state(), &request(&ids[..1], 1)));
        assert_eq!(r["ok"], true);
        assert_eq!(r["warnings"].as_array().unwrap().len(), 1);
        let t = &ed.doc.spreads[1].text_elements[0];
        assert!((t.x_mm - 10.0).abs() < 1e-3 && (t.y_mm - 30.0).abs() < 1e-3);
        assert!((t.style.font_size_pt - 12.0).abs() < 1e-3);
    }

    pub fn import_spreads_respects_page_limit() {
        let src = source();
        let ids = content_ids(&src);
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.set_page_count_rules(0, 4, 0); // room for one more spread
        let before = ed.save_state();
        assert_eq!(res(&ed.import_spreads(&src.save_state(), &request(&ids, 1)))["error"], "page_limit");
        assert_eq!(ed.save_state(), before, "nothing imported");
        assert_eq!(res(&ed.import_spreads(&src.save_state(), &request(&[], 1)))["error"], "empty");
        assert_eq!(res(&ed.import_spreads("{", &request(&ids, 1)))["error"], "invalid");
        assert_eq!(res(&ed.import_spreads(&src.save_state(), &request(&ids[..1], 1)))["ok"], true);
    }

    pub fn import_spreads_is_one_undo_step() {
        let src = source();
        let ids = content_ids(&src);
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let before = ed.save_state();
        ed.snapshot_undo();
        assert_eq!(res(&ed.import_spreads(&src.save_state(), &request(&ids, 1)))["ok"], true);
        assert!(ed.undo());
        assert_eq!(ed.save_state(), before);
    }

    pub fn import_spreads_widens_endpaper_spreads() {
        let mut src = source();
        src.set_endpapers(true);
        let first = src.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        assert_eq!(src.doc.endpaper_side(first), Some("left"));
        // Two frames on the printable (right) page, the right one a photo.
        let spread = &mut src.doc.spreads[first];
        spread.layout = GridLayout::new();
        let root = *spread.layout.faces.keys().next().unwrap();
        spread.layout.split_face(root, 0.5, SplitAxis::Vertical);
        let right = spread.layout.face_at(0.9, 0.5).unwrap();
        spread.layout.faces.get_mut(&right).unwrap().image.image_id = Some("b.jpg".into());
        let id = spread.id;

        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.add_page();
        let r = res(&ed.import_spreads(&src.save_state(), &request(&[id], 1)));
        assert_eq!(r["ok"], true, "{r}");
        let layout = &ed.doc.spreads[1].layout;
        assert_eq!(layout.faces.len(), 3, "two frames + the blank page");
        let blank = layout.face_at(0.25, 0.5).unwrap();
        assert!(layout.faces[&blank].image.image_id.is_none());
        let (x, _, w, _) = layout.face_rect(blank).unwrap();
        assert!(x.abs() < 1e-4 && (w - 0.5).abs() < 1e-4, "the blank half is one frame");
        let photo = layout.face_at(0.9, 0.5).unwrap();
        assert_eq!(layout.faces[&photo].image.image_id.as_deref(), Some("b.jpg"));
        let (x, _, w, _) = layout.face_rect(photo).unwrap();
        assert!((x - 0.75).abs() < 1e-4 && (w - 0.25).abs() < 1e-4, "printable page maps onto the right half");
    }

    pub fn import_spreads_keeps_pinwheel_centres() {
        let mut src = source();
        let idx = src.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        let face = *src.doc.spreads[idx].layout.faces.keys().max().unwrap();
        src.doc.spreads[idx].pinwheel_centers = vec![face];
        let id = src.doc.spreads[idx].id;
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let r = res(&ed.import_spreads(&src.save_state(), &request(&[id], 1)));
        let spread = &ed.doc.spreads[r["first"].as_u64().unwrap() as usize];
        assert_eq!(spread.pinwheel_centers, vec![face]);
        assert!(spread.layout.faces.contains_key(&face));
    }

    pub fn spreads_image_ids_lists_frames_and_backgrounds() {
        let mut src = source();
        let idx = src.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        src.set_current_spread(idx as u32);
        src.set_bg_image("left", "bg.jpg");
        let id = src.doc.spreads[idx].id;
        assert_eq!(src.get_spreads_image_ids(&format!("[{id}]")), r#"["a.jpg","bg.jpg"]"#);
        assert_eq!(src.get_spreads_image_ids("[]"), "[]");
    }

    pub fn save_state_with_image_ids_renames_a_copy() {
        let mut src = source();
        let idx = src.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        src.set_current_spread(idx as u32);
        src.set_bg_image("left", "bg.heic");
        let json = src.save_state_with_image_ids(r#"{"a.jpg":"photos/a.jpg","bg.heic":"photos/bg.jpg"}"#);
        let mut copy = PhotobookEditor::new(210.0, 297.0, 3.0);
        assert!(copy.load_state(&json));
        let mut ids: Vec<String> = serde_json::from_str(&copy.get_used_image_ids()).unwrap();
        ids.sort();
        assert_eq!(ids, ["photos/a.jpg", "photos/bg.jpg"]);
        assert!(src.get_used_image_ids().contains("\"a.jpg\""), "the open document keeps its ids");
    }

    pub fn rename_image_ids_renames_document_and_history() {
        let mut src = source();
        let idx = src.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        src.set_current_spread(idx as u32);
        src.register_image_size("a.jpg", 4000, 3000);
        src.snapshot_undo();
        src.set_bg_image("left", "bg.heic");
        assert_eq!(src.rename_image_ids(r#"{"a.jpg":"D:/new/a.jpg","bg.heic":"D:/new/bg.heic","x.jpg":"y.jpg"}"#), 2);
        let mut ids: Vec<String> = serde_json::from_str(&src.get_used_image_ids()).unwrap();
        ids.sort();
        assert_eq!(ids, ["D:/new/a.jpg", "D:/new/bg.heic"]);
        assert_eq!(src.image_sizes.get("D:/new/a.jpg"), Some(&(4000, 3000)));
        assert!(!src.image_sizes.contains_key("a.jpg"));
        assert!(src.undo());
        let ids: Vec<String> = serde_json::from_str(&src.get_used_image_ids()).unwrap();
        assert_eq!(ids, ["D:/new/a.jpg"], "the undo history is renamed too");
        assert_eq!(src.rename_image_ids(r#"{"a.jpg":"z.jpg"}"#), 0, "an id no longer used changes nothing");
    }
}

#[cfg(test)]
mod tests {
    use super::test_impls as t;
    #[test] fn import_spreads_reissues_ids() { t::import_spreads_reissues_ids(); }
    #[test] fn import_spreads_options_and_renames() { t::import_spreads_options_and_renames(); }
    #[test] fn import_spreads_scales_text_to_page_size() { t::import_spreads_scales_text_to_page_size(); }
    #[test] fn import_spreads_respects_page_limit() { t::import_spreads_respects_page_limit(); }
    #[test] fn import_spreads_is_one_undo_step() { t::import_spreads_is_one_undo_step(); }
    #[test] fn import_spreads_widens_endpaper_spreads() { t::import_spreads_widens_endpaper_spreads(); }
    #[test] fn import_spreads_keeps_pinwheel_centres() { t::import_spreads_keeps_pinwheel_centres(); }
    #[test] fn spreads_image_ids_lists_frames_and_backgrounds() { t::spreads_image_ids_lists_frames_and_backgrounds(); }
    #[test] fn save_state_with_image_ids_renames_a_copy() { t::save_state_with_image_ids_renames_a_copy(); }
    #[test] fn rename_image_ids_renames_document_and_history() { t::rename_image_ids_renames_document_and_history(); }
}
