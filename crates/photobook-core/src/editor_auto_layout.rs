//! WASM exports: auto-layout planning and insertion of planned spreads.
//!
//! The planner (`auto_layout.rs`) is pure; this module maps a `Plan` onto the
//! document — page trim coordinates → spread-normalised grid splits, gaps and
//! margins → edge `half_gap`s — and inserts the resulting content spreads, or
//! re-lays out an existing spread (re-flow), overflowing into new spreads.

use wasm_bindgen::prelude::*;
use serde::Deserialize;
use crate::auto_layout::{self, PageGeom, Plan, PlanNode, PlanRequest};
use crate::editor_page_layouts::PageRegion;
use crate::grid_layout::{FaceId, GridLayout, ImageContent, Orientation, EPS};
use crate::layout::SplitAxis;
use crate::page::{Spread, SpreadKind};
use crate::PhotobookEditor;

/// Maps page trim coordinates (mm) to spread-normalised layout coordinates.
/// The layout's unit square spans the two-page spread including bleed.
struct SpreadMap {
    page_w: f32,
    bleed: f32,
    norm_w: f32,
    norm_h: f32,
}

impl SpreadMap {
    fn new(geom: PageGeom) -> Self {
        SpreadMap {
            page_w: geom.page_w_mm,
            bleed: geom.bleed_mm,
            norm_w: 2.0 * geom.page_w_mm + 2.0 * geom.bleed_mm,
            norm_h: geom.page_h_mm + 2.0 * geom.bleed_mm,
        }
    }
    fn x(&self, x_mm: f32, is_left: bool) -> f32 {
        let page_off = if is_left { 0.0 } else { self.page_w };
        (x_mm + page_off + self.bleed) / self.norm_w
    }
    fn y(&self, y_mm: f32) -> f32 {
        (y_mm + self.bleed) / self.norm_h
    }
}

/// Recursively realise a planned page node inside `face_id`.
fn build_page(layout: &mut GridLayout, face_id: FaceId, node: &PlanNode, map: &SpreadMap, is_left: bool, plan: &Plan) {
    match node {
        PlanNode::Leaf { image_id, pan_x, pan_y, .. } => {
            if let Some(f) = layout.faces.get_mut(&face_id) {
                f.image = ImageContent {
                    image_id: Some(image_id.clone()),
                    pan_x: *pan_x,
                    pan_y: *pan_y,
                    ..ImageContent::default()
                };
            }
        }
        PlanNode::Split { axis, children, .. } => {
            // Cut at the centre of each inter-child gap; `split_face` keeps
            // the leading part in the original face.
            let mut current = face_id;
            let mut ids = vec![];
            for pair in children.windows(2) {
                let (a, b) = (node_rect(&pair[0]), node_rect(&pair[1]));
                let pos = match axis {
                    SplitAxis::Vertical   => map.x((a.x + a.w + b.x) * 0.5, is_left),
                    SplitAxis::Horizontal => map.y((a.y + a.h + b.y) * 0.5),
                };
                let Some(next) = layout.split_face(current, pos, *axis) else { break };
                ids.push(current);
                current = next;
            }
            ids.push(current);
            for (id, child) in ids.into_iter().zip(children) {
                build_page(layout, id, child, map, is_left, plan);
            }
        }
        // A library template fills the whole page face with its own tiling;
        // `build_spread_layout` sets every edge's gap afterwards.
        PlanNode::Free { children, .. } => {
            let geom = PageGeom { page_w_mm: plan.page_w_mm, page_h_mm: plan.page_h_mm, bleed_mm: plan.bleed_mm };
            let region = PageRegion::two_page(geom, is_left, plan.margin_mm, plan.gap_mm);
            let frames: Vec<_> = children.iter().filter_map(|c| match c {
                PlanNode::Leaf { image_id, rect, pan_x, pan_y, .. } => {
                    let mut f = region.frame_of_cell(*rect);
                    f.image = ImageContent {
                        image_id: Some(image_id.clone()),
                        pan_x: *pan_x,
                        pan_y: *pan_y,
                        ..ImageContent::default()
                    };
                    Some(f)
                }
                _ => None,
            }).collect();
            layout.replace_faces(&[face_id], &frames);
        }
    }
}

fn node_rect(node: &PlanNode) -> auto_layout::PlanRect {
    match node { PlanNode::Leaf { rect, .. } | PlanNode::Split { rect, .. } | PlanNode::Free { rect, .. } => *rect }
}

/// Build a two-page spread layout from a left and right planned page.
fn build_spread_layout(plan: &Plan, left: Option<&PlanNode>, right: Option<&PlanNode>) -> GridLayout {
    let geom = PageGeom { page_w_mm: plan.page_w_mm, page_h_mm: plan.page_h_mm, bleed_mm: plan.bleed_mm };
    let map = SpreadMap::new(geom);
    let mut layout = GridLayout::new();
    let left_face = *layout.faces.keys().next().unwrap();
    let right_face = layout.split_face(left_face, 0.5, SplitAxis::Vertical).unwrap();
    if let Some(n) = left  { build_page(&mut layout, left_face,  n, &map, true, plan); }
    if let Some(n) = right { build_page(&mut layout, right_face, n, &map, false, plan); }

    // Margins: measured from the trim, so boundary edges (at the bleed edge)
    // add the bleed; 0 = full bleed. The fold takes the margin as-is.
    let (outer, fold) = if plan.margin_mm > 0.0 {
        (plan.margin_mm + plan.bleed_mm, plan.margin_mm)
    } else {
        (0.0, 0.0)
    };
    let half_gap = plan.gap_mm * 0.5;
    for e in layout.edges.values_mut() {
        e.half_gap = if e.is_boundary {
            outer
        } else if e.orientation == Orientation::Vertical && (e.offset - 0.5).abs() < EPS {
            fold
        } else {
            half_gap
        };
    }
    layout
}

/// `plan_auto_layout` input: a `PlanRequest` plus how many existing spreads
/// the plan will replace (1 for a re-flow), which the page-limit check credits.
#[derive(Deserialize)]
struct EditorPlanRequest {
    #[serde(flatten)]
    req: PlanRequest,
    #[serde(default)]
    replace_spreads: usize,
}

impl PhotobookEditor {
    /// Content spreads a plan's pages, two per spread, with the given
    /// background colours.
    fn spreads_from_plan(&mut self, plan: &Plan, bg: Option<(String, String)>) -> Vec<Spread> {
        plan.pages.chunks(2).map(|pair| {
            let left = pair.first().and_then(|p| p.root.as_ref());
            let right = pair.get(1).and_then(|p| p.root.as_ref());
            let mut spread = Spread::new(self.doc.alloc_spread_id(), SpreadKind::Content);
            spread.layout = build_spread_layout(plan, left, right);
            if let Some((l, r)) = &bg {
                spread.left_bg = l.clone();
                spread.right_bg = r.clone();
            }
            spread
        }).collect()
    }

    fn after_auto_layout_edit(&mut self, current: usize) {
        self.doc.current_spread = current;
        self.selection.clear();
        self.selected_segments.clear();
        self.adjust_endpaper_layouts();
        // New spreads get their thumbnails anyway; a re-flowed spread is the
        // current one, which mark_structure_dirty marks.
        self.mark_strip_changed();
        self.mark_structure_dirty();
    }
}

#[wasm_bindgen]
impl PhotobookEditor {
    /// Plan auto-layout pages for a `PlanRequest` JSON (optionally with
    /// `replace_spreads`). Returns the `Plan` JSON extended with
    /// `spread_count` and `fits_page_limit`, or `{"error": …}` on malformed
    /// input.
    pub fn plan_auto_layout(&self, request_json: &str) -> String {
        let EditorPlanRequest { req, replace_spreads } = match serde_json::from_str(request_json) {
            Ok(r) => r,
            Err(e) => return serde_json::json!({ "error": e.to_string() }).to_string(),
        };
        let geom = PageGeom {
            page_w_mm: self.doc.page_size.width_mm,
            page_h_mm: self.doc.page_size.height_mm,
            bleed_mm: self.doc.bleed_mm,
        };
        // Whole spreads, and whole spec steps so the page multiple holds.
        let multiple = 2 * self.doc.spread_step() as u32;
        let plan = auto_layout::plan(&req, geom, multiple);
        let spread_count = plan.pages.len().div_ceil(2);
        let mut v = serde_json::to_value(&plan).unwrap_or_default();
        v["spread_count"] = spread_count.into();
        v["fits_page_limit"] = self.doc.can_add_spreads(spread_count.saturating_sub(replace_spreads)).into();
        v.to_string()
    }

    /// Insert the spreads of a `Plan` (as returned by `plan_auto_layout`)
    /// before spread index `insert_at`. The index is clamped to the content
    /// range (after the cover, before the back cover, and inside the endpaper
    /// spreads when endpapers are on). Returns
    /// `{"ok":true,"first":idx,"count":n}` or `{"ok":false,"error":…}`.
    /// Callers snapshot undo first, so the whole insert is one undo step.
    pub fn insert_auto_layout_spreads(&mut self, plan_json: &str, insert_at: u32) -> String {
        let fail = |e: &str| serde_json::json!({ "ok": false, "error": e }).to_string();
        let plan: Plan = match serde_json::from_str(plan_json) {
            Ok(p) => p,
            Err(_) => return fail("invalid"),
        };
        let count = plan.pages.len().div_ceil(2);
        if count == 0 { return fail("empty"); }
        if !self.doc.can_add_spreads(count) { return fail("page_limit"); }

        let (lo, hi) = self.doc.content_insert_range();
        let at = (insert_at as usize).clamp(lo, hi);

        // New spreads take their background colours from the spread before
        // the insertion point (or after it, at the start of the book).
        let neighbour = self.doc.spreads[..at].iter().rev()
            .chain(self.doc.spreads[at..].iter())
            .find(|s| s.kind == SpreadKind::Content)
            .map(|s| (s.left_bg.clone(), s.right_bg.clone()));

        let new = self.spreads_from_plan(&plan, neighbour);
        self.doc.spreads.splice(at..at, new);
        self.after_auto_layout_edit(at);
        serde_json::json!({ "ok": true, "first": at, "count": count }).to_string()
    }

    /// True when `spread_idx` can be re-laid out by `reflow_auto_layout_spread`:
    /// a two-page content spread that is not an endpaper spread.
    pub fn can_reflow_spread(&self, spread_idx: u32) -> bool {
        let idx = spread_idx as usize;
        self.doc.spreads.get(idx).is_some_and(|s| s.kind == SpreadKind::Content)
            && self.doc.endpaper_side(idx).is_none()
    }

    /// Photos placed on a spread, for re-flow: JSON `[{id, width, height}]`
    /// with registered pixel sizes (0 when unknown), each id once.
    pub fn get_spread_images(&self, spread_idx: u32) -> String {
        let Some(spread) = self.doc.spreads.get(spread_idx as usize) else { return "[]".into() };
        let mut faces: Vec<_> = spread.layout.faces.values().collect();
        faces.sort_by_key(|f| f.id);
        let mut seen = std::collections::HashSet::new();
        let out: Vec<serde_json::Value> = faces.into_iter()
            .filter_map(|f| f.image.image_id.as_deref())
            .filter(|id| seen.insert(*id))
            .map(|id| {
                let (w, h) = self.image_sizes.get(id).copied().unwrap_or((0, 0));
                serde_json::json!({ "id": id, "width": w, "height": h })
            })
            .collect();
        serde_json::Value::Array(out).to_string()
    }

    /// Re-lay out spread `spread_idx` from a `Plan`: its first two pages
    /// replace the spread's frames — keeping the spread's id, label,
    /// backgrounds and text — and any further pages become new spreads right
    /// after it (same backgrounds). Returns `{"ok":true,"first","count"}`
    /// (count = spreads now holding the plan) or `{"ok":false,"error":…}`.
    /// Callers snapshot undo first, so the re-flow is one undo step.
    pub fn reflow_auto_layout_spread(&mut self, plan_json: &str, spread_idx: u32) -> String {
        let fail = |e: &str| serde_json::json!({ "ok": false, "error": e }).to_string();
        let plan: Plan = match serde_json::from_str(plan_json) {
            Ok(p) => p,
            Err(_) => return fail("invalid"),
        };
        let idx = spread_idx as usize;
        if !self.can_reflow_spread(spread_idx) { return fail("not_reflowable"); }
        let count = plan.pages.len().div_ceil(2);
        if count == 0 { return fail("empty"); }
        if !self.doc.can_add_spreads(count - 1) { return fail("page_limit"); }

        let target = &self.doc.spreads[idx];
        let bg = Some((target.left_bg.clone(), target.right_bg.clone()));
        let mut new = self.spreads_from_plan(&plan, bg).into_iter();
        let first = new.next().expect("count > 0");
        let target = &mut self.doc.spreads[idx];
        target.layout = first.layout;
        target.pinwheel_centers.clear();
        self.doc.spreads.splice(idx + 1..idx + 1, new);
        self.after_auto_layout_edit(idx);
        serde_json::json!({ "ok": true, "first": idx, "count": count }).to_string()
    }

    /// Spacing of an existing spread, for prefilling the auto-layout dialog:
    /// `{"margin_mm": …, "gap_mm": …, "has_images": …}` (page margin from the
    /// trim, 0 = full bleed; widest interior gap excluding the fold;
    /// `has_images` tells callers whether the spread was designed at all).
    pub fn get_spread_spacing(&self, spread_idx: u32) -> String {
        let (margin, gap, has_images) = self.spread_spacing(spread_idx as usize);
        serde_json::json!({ "margin_mm": margin, "gap_mm": gap, "has_images": has_images }).to_string()
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(any(test, all(target_arch = "wasm32", feature = "wasm-test")))]
pub(crate) mod test_impls {
    use crate::PhotobookEditor;
    use crate::page::SpreadKind;
    use crate::grid_resolver::resolve_frames_mm;

    fn request(n: usize, min: u32, max: u32, margin: f32, gap: f32) -> String {
        let images: Vec<serde_json::Value> = (0..n).map(|i| serde_json::json!({
            "id": format!("img{i:02}"),
            "width": if i % 3 == 0 { 3000 } else { 4500 },
            "height": if i % 3 == 0 { 4500 } else { 3000 },
            "timestamp_ms": i as f64 * 60_000.0,
        })).collect();
        serde_json::json!({
            "images": images,
            "options": { "min_per_page": min, "max_per_page": max, "gap_mm": gap, "margin_mm": margin },
        }).to_string()
    }

    fn placed_ids(ed: &PhotobookEditor) -> Vec<String> {
        let mut ids: Vec<String> = ed.doc.spreads.iter()
            .flat_map(|s| s.layout.faces.values().filter_map(|f| f.image.image_id.clone()))
            .collect();
        ids.sort();
        ids
    }

    pub fn insert_auto_layout_places_all_images() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let plan = ed.plan_auto_layout(&request(9, 1, 3, 10.0, 4.0));
        let v: serde_json::Value = serde_json::from_str(&plan).unwrap();
        assert!(v.get("error").is_none(), "{plan}");
        let spreads = v["spread_count"].as_u64().unwrap() as usize;
        let before = ed.doc.spreads.len();
        let res: serde_json::Value = serde_json::from_str(&ed.insert_auto_layout_spreads(&plan, 1)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(ed.doc.spreads.len(), before + spreads);
        assert_eq!(ed.doc.current_spread, 1);
        let expected: Vec<String> = (0..9).map(|i| format!("img{i:02}")).collect();
        assert_eq!(placed_ids(&ed), expected);
    }

    pub fn inserted_frames_match_plan_geometry() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let plan_json = ed.plan_auto_layout(&request(4, 2, 2, 10.0, 4.0));
        let plan: crate::auto_layout::Plan = serde_json::from_str(&plan_json).unwrap();
        ed.insert_auto_layout_spreads(&plan_json, 1);
        let spread = &ed.doc.spreads[1];
        let frames = resolve_frames_mm(&spread.layout, 420.0, 297.0, 3.0);
        // Every planned leaf (page trim coords) appears as a resolved frame
        // (spread mm) with the same rect.
        let mut planned = Vec::new();
        for (pi, p) in plan.pages.iter().take(2).enumerate() {
            let mut stack: Vec<&crate::auto_layout::PlanNode> = p.root.iter().collect();
            while let Some(n) = stack.pop() {
                match n {
                    crate::auto_layout::PlanNode::Leaf { image_id, rect, .. } =>
                        planned.push((image_id.clone(), rect.x + pi as f32 * 210.0, rect.y, rect.w, rect.h)),
                    crate::auto_layout::PlanNode::Split { children, .. }
                    | crate::auto_layout::PlanNode::Free { children, .. } => stack.extend(children.iter()),
                }
            }
        }
        assert_eq!(planned.len(), 4);
        for (id, x, y, w, h) in planned {
            let face_id = spread.layout.faces.values()
                .find(|f| f.image.image_id.as_deref() == Some(id.as_str())).unwrap().id;
            let r = frames.iter().find(|(fid, _)| *fid == face_id).unwrap().1;
            for (a, b) in [(r.x, x), (r.y, y), (r.w, w), (r.h, h)] {
                assert!((a - b).abs() < 0.05, "{id}: frame {r:?} vs plan ({x},{y},{w},{h})");
            }
        }
    }

    pub fn template_pages_match_plan_geometry() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let mut req: serde_json::Value = serde_json::from_str(&request(10, 5, 5, 10.0, 4.0)).unwrap();
        let third = 1.0 / 3.0;
        req["options"]["templates"] = serde_json::json!([{ "id": "pinwheel", "cells": [
            { "x": 0.0, "y": 0.0, "w": 2.0 * third, "h": third },
            { "x": 2.0 * third, "y": 0.0, "w": third, "h": 2.0 * third },
            { "x": third, "y": third, "w": third, "h": third },
            { "x": 0.0, "y": third, "w": third, "h": 2.0 * third },
            { "x": third, "y": 2.0 * third, "w": 2.0 * third, "h": third },
        ]}]);
        req["options"]["generated"] = false.into();
        let plan_json = ed.plan_auto_layout(&req.to_string());
        let plan: crate::auto_layout::Plan = serde_json::from_str(&plan_json).unwrap();
        assert!(matches!(plan.pages[0].root, Some(crate::auto_layout::PlanNode::Free { .. })));
        ed.insert_auto_layout_spreads(&plan_json, 1);
        let spread = &ed.doc.spreads[1];
        assert_eq!(spread.layout.faces.len(), 10);
        let frames = resolve_frames_mm(&spread.layout, 420.0, 297.0, 3.0);
        for (pi, p) in plan.pages.iter().enumerate() {
            let Some(crate::auto_layout::PlanNode::Free { children, .. }) = &p.root else { panic!() };
            for c in children {
                let crate::auto_layout::PlanNode::Leaf { image_id, rect, .. } = c else { panic!() };
                let face = spread.layout.faces.values().find(|f| f.image.image_id.as_ref() == Some(image_id)).unwrap();
                let r = frames.iter().find(|(id, _)| *id == face.id).unwrap().1;
                let x = rect.x + pi as f32 * 210.0;
                for (a, b) in [(r.x, x), (r.y, rect.y), (r.w, rect.w), (r.h, rect.h)] {
                    assert!((a - b).abs() < 0.05, "{image_id}: frame {r:?} vs plan {rect:?}");
                }
            }
        }
    }

    pub fn auto_layout_respects_page_limit() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.set_page_count_rules(0, 6, 0); // 1 content spread exists → room for 2 more
        let plan = ed.plan_auto_layout(&request(12, 1, 1, 10.0, 4.0));
        let v: serde_json::Value = serde_json::from_str(&plan).unwrap();
        assert_eq!(v["fits_page_limit"], false);
        let res: serde_json::Value = serde_json::from_str(&ed.insert_auto_layout_spreads(&plan, 1)).unwrap();
        assert_eq!(res["error"], "page_limit");
        assert_eq!(ed.doc.content_spread_count(), 1);
    }

    pub fn auto_layout_insert_index_clamped_to_content_range() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.add_page(); // 2 content spreads (needed for endpapers)
        ed.set_endpapers(true);
        let plan = ed.plan_auto_layout(&request(2, 1, 1, 10.0, 4.0));
        // Index 0 (before the cover) and the end (after the closing endpaper)
        // both clamp inside the endpaper spreads.
        let res: serde_json::Value = serde_json::from_str(&ed.insert_auto_layout_spreads(&plan, 0)).unwrap();
        assert_eq!(res["first"], 2);
        let end = ed.doc.spreads.len() as u32;
        let res: serde_json::Value = serde_json::from_str(&ed.insert_auto_layout_spreads(&plan, end)).unwrap();
        assert_eq!(res["first"].as_u64().unwrap() as usize, ed.doc.last_content_idx() - 1);
        assert_eq!(ed.doc.spreads[0].kind, SpreadKind::Cover);
    }

    pub fn spread_spacing_roundtrips_through_insert() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let plan = ed.plan_auto_layout(&request(6, 3, 3, 12.0, 5.0));
        ed.insert_auto_layout_spreads(&plan, 1);
        let v: serde_json::Value = serde_json::from_str(&ed.get_spread_spacing(1)).unwrap();
        assert!((v["margin_mm"].as_f64().unwrap() - 12.0).abs() < 1e-4, "{v}");
        assert!((v["gap_mm"].as_f64().unwrap() - 5.0).abs() < 1e-4, "{v}");
        assert_eq!(v["has_images"], true);
        // A fresh spread reports full bleed and no gap.
        let v: serde_json::Value = serde_json::from_str(&ed.get_spread_spacing(ed.doc.last_content_idx() as u32)).unwrap();
        assert_eq!(v["margin_mm"], 0.0);
        assert_eq!(v["gap_mm"], 0.0);
        assert_eq!(v["has_images"], false);
    }

    pub fn reflow_keeps_spread_style_and_overflows() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.add_page();
        ed.add_page(); // content spreads at 1, 2, 3
        let (target_id, after_id) = (ed.doc.spreads[1].id, ed.doc.spreads[2].id);
        {
            let s = &mut ed.doc.spreads[1];
            s.left_bg = "#112233".into();
            s.right_bg = "#445566".into();
            s.label = "Holiday".into();
            let face = *s.layout.faces.keys().next().unwrap();
            s.layout.faces.get_mut(&face).unwrap().image.image_id = Some("old".into());
        }
        ed.doc.current_spread = 1;
        ed.add_text_element(50.0, 50.0);
        ed.set_bg_image("left", "paper");
        ed.register_image_size("old", 4000, 3000);
        let imgs: serde_json::Value = serde_json::from_str(&ed.get_spread_images(1)).unwrap();
        assert_eq!(imgs, serde_json::json!([{ "id": "old", "width": 4000, "height": 3000 }]));
        assert!(ed.can_reflow_spread(1));
        assert!(!ed.can_reflow_spread(0)); // cover

        // 6 photos at 1 per page → 3 spreads: the target plus 2 new ones.
        let req: serde_json::Value = serde_json::from_str(&request(6, 1, 1, 8.0, 4.0)).unwrap();
        let mut req = req.as_object().unwrap().clone();
        req.insert("replace_spreads".into(), 1.into());
        let plan = ed.plan_auto_layout(&serde_json::Value::Object(req).to_string());
        let before = ed.doc.spreads.len();
        let res: serde_json::Value = serde_json::from_str(&ed.reflow_auto_layout_spread(&plan, 1)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(res["count"], 3);
        assert_eq!(ed.doc.spreads.len(), before + 2);

        let s = &ed.doc.spreads[1];
        assert_eq!((s.id, s.label.as_str(), s.left_bg.as_str()), (target_id, "Holiday", "#112233"));
        assert_eq!(s.text_elements.len(), 1);
        assert_eq!(s.bg_images.len(), 1, "re-flow keeps the background photo");
        assert_eq!(s.bg_images[0].image.image_id.as_deref(), Some("paper"));
        for new in &ed.doc.spreads[2..4] {
            assert_eq!((new.left_bg.as_str(), new.right_bg.as_str()), ("#112233", "#445566"));
            // Overflow spreads take the colours only — never a copy of the photo.
            assert!(new.bg_images.is_empty());
        }
        assert_eq!(ed.doc.spreads[4].id, after_id);
        assert!(!placed_ids(&ed).contains(&"old".to_string()), "plan replaces the old frames");
        assert_eq!(placed_ids(&ed).len(), 6);
        assert_eq!(ed.doc.current_spread, 1);
    }

    pub fn reflow_page_limit_credits_replaced_spread() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.set_page_count_rules(0, 2, 0); // exactly the one content spread
        let plan = ed.plan_auto_layout(&request(2, 1, 1, 10.0, 4.0));
        let v: serde_json::Value = serde_json::from_str(&plan).unwrap();
        assert_eq!(v["fits_page_limit"], false, "inserting a spread exceeds the limit");
        let mut req: serde_json::Value = serde_json::from_str(&request(2, 1, 1, 10.0, 4.0)).unwrap();
        req["replace_spreads"] = 1.into();
        let plan = ed.plan_auto_layout(&req.to_string());
        let v: serde_json::Value = serde_json::from_str(&plan).unwrap();
        assert_eq!(v["fits_page_limit"], true, "re-flowing the spread does not");
        let res: serde_json::Value = serde_json::from_str(&ed.reflow_auto_layout_spread(&plan, 1)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let res: serde_json::Value = serde_json::from_str(&ed.reflow_auto_layout_spread(&plan, 0)).unwrap();
        assert_eq!(res["error"], "not_reflowable");
    }
}

#[cfg(test)]
mod tests {
    use super::test_impls as t;
    #[test] fn insert_auto_layout_places_all_images() { t::insert_auto_layout_places_all_images(); }
    #[test] fn template_pages_match_plan_geometry() { t::template_pages_match_plan_geometry(); }
    #[test] fn inserted_frames_match_plan_geometry() { t::inserted_frames_match_plan_geometry(); }
    #[test] fn auto_layout_respects_page_limit() { t::auto_layout_respects_page_limit(); }
    #[test] fn auto_layout_insert_index_clamped_to_content_range() { t::auto_layout_insert_index_clamped_to_content_range(); }
    #[test] fn spread_spacing_roundtrips_through_insert() { t::spread_spacing_roundtrips_through_insert(); }
    #[test] fn reflow_keeps_spread_style_and_overflows() { t::reflow_keeps_spread_style_and_overflows(); }
    #[test] fn reflow_page_limit_credits_replaced_spread() { t::reflow_page_limit_credits_replaced_spread(); }
}
