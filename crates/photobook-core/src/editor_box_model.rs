use wasm_bindgen::prelude::*;
use serde::{Deserialize, Serialize};
use crate::layout::BorderPosition;
use crate::grid_layout::{EdgeId, Facing, FaceId, Orientation, EPS};
use crate::PhotobookEditor;

/// A side can border several shorter sides at a T-junction. Exact twins alone
/// cannot distinguish the selection perimeter from a fully shared side.
fn selection_outer_edge(
    layout: &crate::grid_layout::GridLayout,
    selected: &std::collections::HashSet<FaceId>,
    eid: EdgeId,
) -> bool {
    if !layout.edges.contains_key(&eid) { return false }
    let Some((lo, hi)) = layout.edge_extent(eid) else { return false };
    let mut covered: Vec<_> = layout.opposite_neighbours(eid)
        .filter(|other| selected.contains(&other.face_id))
        .filter_map(|other| layout.edge_extent(other.id)).collect();
    covered.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut end = lo;
    for (a, b) in covered {
        if a > end + EPS { return true; }
        end = end.max(b);
    }
    end < hi - EPS
}

/// Remove a background border (widths 0, back to the default position);
/// a coloured border is left as it is.
fn clear_background_border(b: &mut crate::layout::Border) {
    if !b.background { return; }
    let d = crate::layout::Border::default();
    [b.width_top, b.width_right, b.width_bottom, b.width_left] = [0.0; 4];
    b.position = d.position;
    b.background = false;
}

// ---------------------------------------------------------------------------
// DTO used at the WASM JSON boundary — mirrors the TS BoxModel interface.
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct MarginInsets {
    pub top:    Option<f32>,
    pub right:  Option<f32>,
    pub bottom: Option<f32>,
    pub left:   Option<f32>,
    /// Writing only: the values count from the trim edge, so a side on the
    /// page boundary gets the bleed added (layout space spans trim + bleed,
    /// where 0 = the bleed edge). Sides facing other frames are unaffected.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub from_trim: bool,
}

impl Default for MarginInsets {
    fn default() -> Self {
        MarginInsets { top: Some(0.0), right: Some(0.0), bottom: Some(0.0), left: Some(0.0), from_trim: false }
    }
}

/// Wire DTO for the box-model editor panel. Every field is optional with one
/// uniform meaning: reading, `null` = the multi-selection disagrees ("mixed");
/// writing, `null` = leave the stored value unchanged. The stored model
/// (`layout::Border` / `layout::BoxModel`) never carries these sentinels.
#[derive(Clone, Default, Serialize, Deserialize)]
struct BorderJson {
    #[serde(default)] pub width_top: Option<f32>,
    #[serde(default)] pub width_right: Option<f32>,
    #[serde(default)] pub width_bottom: Option<f32>,
    #[serde(default)] pub width_left: Option<f32>,
    #[serde(default)] pub color: Option<String>,
    #[serde(default)] pub position: Option<BorderPosition>,
    #[serde(default)] pub radius_tl: Option<f32>,
    #[serde(default)] pub radius_tr: Option<f32>,
    #[serde(default)] pub radius_br: Option<f32>,
    #[serde(default)] pub radius_bl: Option<f32>,
    /// The ring shows the page background (`Border::background`).
    #[serde(default)] pub background: Option<bool>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct ShadowJson {
    #[serde(default)] pub distance: Option<f32>,
    #[serde(default)] pub angle: Option<f32>,
    #[serde(default)] pub blur: Option<f32>,
    #[serde(default)] pub color: Option<String>,
    #[serde(default)] pub opacity: Option<f32>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct BoxModelJson {
    #[serde(default)]
    pub border: BorderJson,
    #[serde(default)]
    pub face_rotation_deg: Option<f32>,
    #[serde(default)]
    pub shadow: ShadowJson,
    #[serde(default)]
    pub opacity: Option<f32>,
}

impl BoxModelJson {
    fn from_box_model(bm: &crate::layout::BoxModel) -> Self {
        let b = &bm.border;
        BoxModelJson {
            border: BorderJson {
                width_top:    Some(b.width_top),
                width_right:  Some(b.width_right),
                width_bottom: Some(b.width_bottom),
                width_left:   Some(b.width_left),
                color:        Some(b.color.clone()),
                position:     Some(b.position),
                radius_tl:    Some(b.radius_tl),
                radius_tr:    Some(b.radius_tr),
                radius_br:    Some(b.radius_br),
                radius_bl:    Some(b.radius_bl),
                background:   Some(b.background),
            },
            face_rotation_deg: Some(bm.face_rotation_deg),
            shadow: ShadowJson {
                distance: Some(bm.shadow.distance),
                angle:    Some(bm.shadow.angle),
                blur:     Some(bm.shadow.blur),
                color:    Some(bm.shadow.color.clone()),
                opacity:  Some(bm.shadow.opacity),
            },
            opacity: Some(bm.opacity),
        }
    }
}

#[wasm_bindgen]
impl PhotobookEditor {
    // -----------------------------------------------------------------------
    // Box model reads
    // -----------------------------------------------------------------------

    pub fn get_box_model(&self) -> String {
        let layout = &self.doc.current_spread().layout;
        if self.selection.is_empty() {
            return serde_json::to_string(&BoxModelJson::from_box_model(&Default::default()))
                .unwrap_or_default();
        }
        let bms: Vec<BoxModelJson> = self.selection.iter()
            .filter_map(|&id| layout.faces.get(&id))
            .map(|face| BoxModelJson::from_box_model(&face.box_model))
            .collect();
        Self::merge_box_models_json(&bms)
    }

    // -----------------------------------------------------------------------
    // Box model writes
    // -----------------------------------------------------------------------

    pub fn set_face_box_model(&mut self, json: &str) {
        let bm: BoxModelJson = match serde_json::from_str(json) { Ok(v) => v, Err(_) => return };
        if self.selection.is_empty() { return; }
        for id in self.selection.clone() {
            self.apply_box_model_to_node(id, &bm);
        }
        self.mark_structure_dirty();
    }

    // -----------------------------------------------------------------------
    // Outer margin helpers (selection-group perimeter)
    // -----------------------------------------------------------------------

    /// Returns `{top, right, bottom, left}` for the outer edges of the current
    /// frame selection. An edge is "outer" if it borders a non-selected face or
    /// the spread boundary. `null` in any slot means the outer edges on that
    /// axis have mixed values.
    pub fn get_selection_outer_margins(&self) -> String {
        if self.selection.is_empty() {
            return serde_json::to_string(&MarginInsets::default()).unwrap_or_default();
        }
        let layout = &self.doc.current_spread().layout;
        let sel: std::collections::HashSet<crate::grid_layout::FaceId> =
            self.selection.iter().copied().collect();

        let mut tops:    Vec<f32> = Vec::new();
        let mut rights:  Vec<f32> = Vec::new();
        let mut bottoms: Vec<f32> = Vec::new();
        let mut lefts:   Vec<f32> = Vec::new();

        for &face_id in &self.selection {
            let Some(face) = layout.faces.get(&face_id) else { continue };
            let is_outer = |eid| selection_outer_edge(layout, &sel, eid);
            if is_outer(face.top_edge_id) {
                if let Some(v) = layout.get_half_gap(face.top_edge_id) { tops.push(v); }
            }
            if is_outer(face.right_edge_id) {
                if let Some(v) = layout.get_half_gap(face.right_edge_id) { rights.push(v); }
            }
            if is_outer(face.bottom_edge_id) {
                if let Some(v) = layout.get_half_gap(face.bottom_edge_id) { bottoms.push(v); }
            }
            if is_outer(face.left_edge_id) {
                if let Some(v) = layout.get_half_gap(face.left_edge_id) { lefts.push(v); }
            }
        }

        let agree = |vals: &[f32]| -> Option<f32> {
            vals.first().copied().filter(|&first|
                vals.iter().all(|&v| (v - first).abs() < crate::grid_layout::EPS))
        };

        serde_json::to_string(&MarginInsets {
            top:    agree(&tops),
            right:  agree(&rights),
            bottom: agree(&bottoms),
            left:   agree(&lefts),
            from_trim: false,
        }).unwrap_or_default()
    }

    /// Set the half-gap on the outer edges of the current frame selection.
    /// Outer edges are those bordering a non-selected face or the spread boundary.
    /// `null` fields in the JSON are skipped. With `from_trim`, a boundary
    /// edge gets the value plus the bleed.
    ///
    /// After applying outer-edge margins, a second pass adjusts concave corners:
    /// if a selected frame has a corner where BOTH edges are interior (facing other
    /// selected frames), and those adjacent frames each have an outer edge on the same
    /// side at that vertex, the inner frame shrinks and the outer frames expand so the
    /// gap wraps cleanly around the corner without gaps or overlaps.
    pub fn set_selection_outer_margins(&mut self, json: &str) {
        let insets: MarginInsets = match serde_json::from_str(json) {
            Ok(v) => v, Err(_) => return,
        };
        if self.selection.is_empty() { return; }

        let sel: std::collections::HashSet<crate::grid_layout::FaceId> =
            self.selection.iter().copied().collect();

        let margin_for_dir = |dir: usize| -> Option<f32> {
            match dir { 0 => insets.top, 1 => insets.right, 2 => insets.bottom, 3 => insets.left, _ => None }
        };
        let trim_bleed = if insets.from_trim { self.doc.bleed_mm } else { 0.0 };

        let updates: Vec<(crate::grid_layout::EdgeId, f32)> = {
            let layout = &self.doc.current_spread().layout;
            let mut updates: Vec<(crate::grid_layout::EdgeId, f32)> = Vec::new();

            // Collinear opposite-facing edges overlapping `eid` (more than a
            // shared point), as (EdgeId, FaceId) pairs.
            let collinear_opposite_neighbors = |eid: EdgeId| -> Vec<(EdgeId, FaceId)> {
                layout.opposite_neighbours(eid).map(|nb| (nb.id, nb.face_id)).collect()
            };

            // ── Phase 1: positive half_gap on every outer edge ───────────────
            for &face_id in &self.selection {
                let Some(face) = layout.faces.get(&face_id) else { continue };
                for (dir, eid) in face.edge_ids().into_iter().enumerate() {
                    let is_outer = selection_outer_edge(layout, &sel, eid);
                    if is_outer {
                        if let Some(v) = margin_for_dir(dir) {
                            let v = if layout.is_boundary_edge(eid) { v + trim_bleed } else { v };
                            updates.push((eid, v));
                        }
                    }
                }
            }

            // ── Phase 2: propagate each outer half_gap to touching inner edges ─
            // An inner edge is one that lies on an interior divider of the selection:
            // its own face is selected AND at least one collinear opposite-facing
            // neighbor is also selected (handles mismatched extents, e.g. a wide
            // frame [A] above narrower children [B][C] where twin() returns None).
            //
            // Propagation follows chains: if outer → inner_A → inner_B all share
            // the same offset and each consecutive pair overlaps in extent, inner_B
            // is adjusted too. BFS per outer edge; visited set prevents duplicates.
            //
            // Facing rule (Facing::Start = top/left, Facing::End = bottom/right):
            //   same facing as original outer  → same (positive) gap
            //   opposite facing                → existing seam gap minus outer gap
            // Stable precedence when opposite perimeter directions meet the same
            // interior chain (e.g. an S). Never depend on selection/HashMap order.
            updates.sort_by_key(|(eid, _)| {
                let e = &layout.edges[eid];
                (if e.facing == Facing::Start { 0 } else { 1 }, *eid)
            });
            let outer_count = updates.len();
            // Never overwrite a perimeter side through propagation, including
            // an unchanged (null) side that also borders a selected neighbor.
            let mut phase2_visited: std::collections::HashSet<crate::grid_layout::EdgeId> =
                layout.edges.values()
                    .filter(|e| sel.contains(&e.face_id) && selection_outer_edge(layout, &sel, e.id))
                    .map(|e| e.id).collect();

            for i in 0..outer_count {
                let (outer_eid, outer_gap) = updates[i];
                let Some(outer_e)  = layout.edges.get(&outer_eid) else { continue };
                let outer_facing   = outer_e.facing.clone();
                let outer_offset   = outer_e.offset;
                let outer_orient   = outer_e.orientation.clone();

                // BFS queue: (edge_id, lo, hi) of the current frontier node.
                let mut queue: Vec<(crate::grid_layout::EdgeId, f32, f32)> = Vec::new();
                if let Some((lo, hi)) = layout.edge_extent(outer_eid) {
                    queue.push((outer_eid, lo, hi));
                }
                let mut qi = 0;
                while qi < queue.len() {
                    let (_cur_eid, cur_lo, cur_hi) = queue[qi];
                    qi += 1;

                    for (&inner_eid, inner_e) in &layout.edges {
                        if phase2_visited.contains(&inner_eid) { continue; }
                        if inner_e.orientation != outer_orient { continue; }
                        if (inner_e.offset - outer_offset).abs() >= crate::grid_layout::EPS { continue; }
                        // Own face must be selected; boundary edges are never inner.
                        if !sel.contains(&inner_e.face_id) { continue; }
                        if inner_e.is_boundary { continue; }
                        // Inner check: at least one collinear opposite-facing neighbor
                        // belongs to a selected face.
                        let neighbors = collinear_opposite_neighbors(inner_eid);
                        if !neighbors.iter().any(|(_, fid)| sel.contains(fid)) { continue; }
                        // Ranges must overlap or share an endpoint with the current frontier node.
                        let Some((inner_lo, inner_hi)) = layout.edge_extent(inner_eid) else { continue };
                        if inner_lo > cur_hi + crate::grid_layout::EPS { continue; }
                        if inner_hi < cur_lo - crate::grid_layout::EPS { continue; }
                        // Facing rule is always relative to the original outer edge.
                        let gap = if inner_e.facing == outer_facing {
                            outer_gap
                        } else {
                            // Translation moves the two sides of a seam together:
                            // their half-gap sum must remain the original gap.
                            let total = neighbors.iter().filter(|(_, fid)| sel.contains(fid))
                                .min_by_key(|(eid, _)| *eid)
                                .map(|(eid, _)| inner_e.half_gap + layout.edges[eid].half_gap)
                                .unwrap_or(0.0);
                            total - outer_gap
                        };
                        updates.push((inner_eid, gap));
                        phase2_visited.insert(inner_eid);
                        queue.push((inner_eid, inner_lo, inner_hi));
                    }
                }
            }

            updates
        };

        let layout = &mut self.doc.current_spread_mut().layout;
        for (eid, v) in updates {
            layout.set_half_gap(eid, v);
        }
        self.mark_structure_dirty();
    }

    /// Whether the selected frames' grid cells exactly fill their bounding
    /// box (one frame, a row, a block — not an L or a scattered set). The
    /// margin edit tool works on these only. Cells never overlap, so equal
    /// areas mean no holes.
    pub fn selection_is_rectangle(&self) -> bool {
        let layout = &self.doc.current_spread().layout;
        let cells: Vec<_> = self.selection.iter().filter_map(|&id| layout.face_rect(id)).collect();
        if cells.is_empty() { return false; }
        let x0 = cells.iter().map(|c| c.0).fold(f32::INFINITY, f32::min);
        let y0 = cells.iter().map(|c| c.1).fold(f32::INFINITY, f32::min);
        let x1 = cells.iter().map(|c| c.0 + c.2).fold(f32::NEG_INFINITY, f32::max);
        let y1 = cells.iter().map(|c| c.1 + c.3).fold(f32::NEG_INFINITY, f32::max);
        let area: f32 = cells.iter().map(|c| c.2 * c.3).sum();
        ((x1 - x0) * (y1 - y0) - area).abs() < 1e-4
    }

    /// Clamp proposed outer margins (`MarginInsets` JSON as for
    /// `set_selection_outer_margins`, null = unchanged) so that no selected
    /// frame with an outer side on an axis gets shorter than `min_mm` along
    /// it. Only the proposed sides give way (both evenly when both are
    /// proposed); the inner dividers are not moved, so this is what a margin
    /// drag needs instead of `set_selection_outer_margins_and_adjust`.
    /// Returns the clamped `MarginInsets` JSON.
    pub fn fit_selection_outer_margins(&self, json: &str, min_mm: f32) -> String {
        let Ok(mut m) = serde_json::from_str::<MarginInsets>(json) else { return json.to_string() };
        let idx = self.doc.current_spread;
        let layout = &self.doc.current_spread().layout;
        let sel: std::collections::HashSet<FaceId> = self.selection.iter().copied().collect();
        let (_, win_w) = self.doc.layout_window_mm(idx);
        let page_h = self.doc.page_size.height_mm;
        for &fid in &self.selection {
            let Some(face) = layout.faces.get(&fid) else { continue };
            let Some((_, _, fw, fh)) = layout.face_rect(fid) else { continue };
            // (side a, side b, cell length in mm) per axis: left/right, top/bottom.
            let axes = [
                (face.left_edge_id, face.right_edge_id, fw * win_w, 3usize, 1usize),
                (face.top_edge_id, face.bottom_edge_id, fh * page_h, 0, 2),
            ];
            for (ea, eb, len, ka, kb) in axes {
                let slot = |m: &MarginInsets, k: usize| match k { 0 => m.top, 1 => m.right, 2 => m.bottom, _ => m.left };
                let proposed = |m: &MarginInsets, e: EdgeId, k: usize| {
                    selection_outer_edge(layout, &sel, e).then(|| slot(m, k)).flatten()
                };
                let (pa, pb) = (proposed(&m, ea, ka), proposed(&m, eb, kb));
                if pa.is_none() && pb.is_none() { continue }
                let hg = |e: EdgeId| layout.get_half_gap(e).unwrap_or(0.0);
                let excess = pa.unwrap_or(hg(ea)) + pb.unwrap_or(hg(eb)) - (len - min_mm);
                if excess <= 0.0 { continue }
                let share = if pa.is_some() && pb.is_some() { excess / 2.0 } else { excess };
                for (p, k) in [(pa, ka), (pb, kb)] {
                    let Some(v) = p else { continue };
                    let target = match k { 0 => &mut m.top, 1 => &mut m.right, 2 => &mut m.bottom, _ => &mut m.left };
                    *target = Some(target.unwrap_or(v).min(v - share));
                }
            }
        }
        serde_json::to_string(&m).unwrap_or_default()
    }

    // -----------------------------------------------------------------------
    // Outer-margin layout adjustment
    // -----------------------------------------------------------------------

    /// Returns a JSON object `{id: offset, …}` for every non-boundary edge in
    /// the current spread.  Call this *before* applying outer margins so the
    /// original offsets can be passed back to
    /// `set_selection_outer_margins_and_adjust` on each live update, avoiding
    /// cumulative drift.
    pub fn get_inner_edge_offsets(&self) -> String {
        let layout = &self.doc.current_spread().layout;
        let map: std::collections::HashMap<u32, f32> = layout.edges.values()
            .filter(|e| !e.is_boundary)
            .map(|e| (e.id, e.offset))
            .collect();
        serde_json::to_string(&map).unwrap_or_else(|_| "{}".into())
    }

    /// Apply outer margins, keeping perimeter-connected divider chains aligned
    /// at concave corners. Other internal dividers retain their relative position
    /// within the margin-inset content area.  The mapping is from the *original* content area
    /// (defined by `original_margins_json`, captured before the first drag
    /// update) to the new content area (defined by `margins_json`), so that
    /// inner edges are stationary when the margins haven't actually changed.
    ///
    /// `original_offsets_json` is the verbatim output of `get_inner_edge_offsets`
    /// captured before the first margin was applied for this tool activation.
    /// `original_margins_json` is the verbatim output of `get_selection_outer_margins`
    /// captured at the same moment.
    pub fn set_selection_outer_margins_and_adjust(
        &mut self,
        margins_json: &str,
        original_offsets_json: &str,
        original_margins_json: &str,
    ) {
        let insets: MarginInsets =
            match serde_json::from_str(margins_json) { Ok(v) => v, Err(_) => return };
        let original: std::collections::HashMap<EdgeId, f32> =
            match serde_json::from_str(original_offsets_json) { Ok(v) => v, Err(_) => return };

        // Reconstruct activation geometry before classifying edges. A previous
        // live update may have moved an internal divider away from its baseline.
        let selected: std::collections::HashSet<_> = self.selection.iter().copied().collect();
        let layout = &mut self.doc.current_spread_mut().layout;
        for (&eid, &offset) in &original {
            if let Some(edge) = layout.edges.get_mut(&eid) {
                if selected.contains(&edge.face_id) { edge.offset = offset; }
            }
        }
        let current: MarginInsets = serde_json::from_str(&self.get_selection_outer_margins()).unwrap_or_default();
        self.set_selection_outer_margins(margins_json);
        let orig_insets: MarginInsets =
            serde_json::from_str(original_margins_json).unwrap_or_default();

        let spread_w = self.doc.spread_width_mm(self.doc.current_spread());
        let spread_h = self.doc.page_size.height_mm;
        if spread_w <= 0.0 || spread_h <= 0.0 { return; }

        // The bounding box's sides as they will stand: with `from_trim`, a
        // side on the page boundary also holds the bleed (added before the
        // clamp, so −bleed from the trim is full bleed, not zero).
        let mut at = [false; 4]; // left, right, top, bottom
        if insets.from_trim {
            let layout = &self.doc.current_spread().layout;
            for &fid in &self.selection {
                let Some(face) = layout.faces.get(&fid) else { continue };
                for (i, e) in [face.left_edge_id, face.right_edge_id, face.top_edge_id, face.bottom_edge_id].into_iter().enumerate() {
                    at[i] |= layout.is_boundary_edge(e);
                }
            }
        }
        let bleed = self.doc.bleed_mm;
        let side = |new: Option<f32>, cur: Option<f32>, at_edge: bool| -> f32 {
            let extra = if at_edge && new.is_some() { bleed } else { 0.0 };
            (new.or(cur).unwrap_or(0.0) + extra).max(0.0)
        };
        let left   = side(insets.left,   current.left,   at[0]);
        let right  = side(insets.right,  current.right,  at[1]);
        let top    = side(insets.top,    current.top,    at[2]);
        let bottom = side(insets.bottom, current.bottom, at[3]);

        let orig_left   = orig_insets.left.unwrap_or(0.0).max(0.0);
        let orig_right  = orig_insets.right.unwrap_or(0.0).max(0.0);
        let orig_top    = orig_insets.top.unwrap_or(0.0).max(0.0);
        let orig_bottom = orig_insets.bottom.unwrap_or(0.0).max(0.0);

        let adjustments: Vec<(EdgeId, f32)> = {
            let layout = &self.doc.current_spread().layout;
            let sel: std::collections::HashSet<FaceId> = self.selection.iter().copied().collect();

            // Perimeter-connected collinear chains are already positioned by
            // margin propagation. Rescaling them again breaks concave corners.
            let mut pinned: std::collections::HashSet<EdgeId> = layout.edges.values()
                .filter(|e| sel.contains(&e.face_id) && selection_outer_edge(layout, &sel, e.id))
                .map(|e| e.id).collect();
            let mut queue: Vec<_> = pinned.iter().copied().collect();
            while let Some(eid) = queue.pop() {
                let edge = &layout.edges[&eid];
                let Some((lo, hi)) = layout.edge_extent(eid) else { continue };
                for other in layout.edges.values() {
                    if pinned.contains(&other.id) || !sel.contains(&other.face_id)
                        || other.orientation != edge.orientation
                        || (other.offset - edge.offset).abs() >= EPS { continue; }
                    if layout.edge_extent(other.id).is_some_and(|(a, b)| a <= hi + EPS && b >= lo - EPS) {
                        pinned.insert(other.id);
                        queue.push(other.id);
                    }
                }
            }

            // Bounding box of the selection in normalized [0,1] offset coordinates.
            // Edge offsets are not affected by half_gap mutations, so reading them
            // from the current layout is safe even after set_selection_outer_margins ran.
            let mut bb_left   = f32::INFINITY;
            let mut bb_right  = f32::NEG_INFINITY;
            let mut bb_top    = f32::INFINITY;
            let mut bb_bottom = f32::NEG_INFINITY;
            for &fid in &self.selection {
                let Some(face) = layout.faces.get(&fid) else { continue };
                if let Some(e) = layout.edges.get(&face.left_edge_id)   { bb_left   = bb_left.min(e.offset);   }
                if let Some(e) = layout.edges.get(&face.right_edge_id)  { bb_right  = bb_right.max(e.offset);  }
                if let Some(e) = layout.edges.get(&face.top_edge_id)    { bb_top    = bb_top.min(e.offset);    }
                if let Some(e) = layout.edges.get(&face.bottom_edge_id) { bb_bottom = bb_bottom.max(e.offset); }
            }
            let bb_w = bb_right - bb_left;
            let bb_h = bb_bottom - bb_top;
            if bb_w <= 0.0 || bb_h <= 0.0 { return; }

            // Only shift edges that are strictly interior to the selection (both
            // sides belong to selected faces). Perimeter edges that border
            // non-selected faces define the bounding box and must not be moved.
            let is_selection_inner = |eid: EdgeId| layout.is_inner_edge(eid, &sel);

            original.iter().filter_map(|(&eid, &orig)| {
                if pinned.contains(&eid) || !is_selection_inner(eid) { return None; }
                let edge = layout.edges.get(&eid)?;
                let new_offset = match edge.orientation {
                    Orientation::Vertical => {
                        let prev_left_frac  = orig_left  / spread_w;
                        let prev_right_frac = orig_right / spread_w;
                        let left_frac       = left  / spread_w;
                        let right_frac      = right / spread_w;
                        let prev_content_w  = (bb_w - prev_left_frac - prev_right_frac).max(EPS);
                        let rel = ((orig - (bb_left + prev_left_frac)) / prev_content_w).clamp(0.0, 1.0);
                        bb_left + left_frac + rel * (bb_w - left_frac - right_frac).max(0.0)
                    }
                    Orientation::Horizontal => {
                        let prev_top_frac    = orig_top    / spread_h;
                        let prev_bottom_frac = orig_bottom / spread_h;
                        let top_frac         = top    / spread_h;
                        let bottom_frac      = bottom / spread_h;
                        let prev_content_h   = (bb_h - prev_top_frac - prev_bottom_frac).max(EPS);
                        let rel = ((orig - (bb_top + prev_top_frac)) / prev_content_h).clamp(0.0, 1.0);
                        bb_top + top_frac + rel * (bb_h - top_frac - bottom_frac).max(0.0)
                    }
                };
                Some((eid, new_offset.clamp(0.0, 1.0)))
            }).collect()
        };

        let layout = &mut self.doc.current_spread_mut().layout;
        for (eid, new_offset) in adjustments {
            if let Some(e) = layout.edges.get_mut(&eid) { e.offset = new_offset; }
        }
        // mark_structure_dirty already called by set_selection_outer_margins above.
    }

    // -----------------------------------------------------------------------
    // Inner gaps (gaps between selected frames)
    // -----------------------------------------------------------------------

    /// Set half_gap on all inner edges of the current selection.
    /// `json` = `{h?: number|null, v?: number|null}`.
    /// `h` applies to Vertical inner edges; `v` applies to Horizontal inner edges.
    /// `null` fields are skipped.
    pub fn set_selection_inner_gaps(&mut self, json: &str) {
        #[derive(Deserialize)]
        struct InnerGapsInput { h: Option<f32>, v: Option<f32> }
        let gaps: InnerGapsInput = match serde_json::from_str(json) {
            Ok(v) => v, Err(_) => return,
        };
        if gaps.h.is_none() && gaps.v.is_none() { return; }
        if self.selection.is_empty() { return; }

        let sel: std::collections::HashSet<crate::grid_layout::FaceId> =
            self.selection.iter().copied().collect();

        let updates: Vec<(crate::grid_layout::EdgeId, f32)> = {
            let layout = &self.doc.current_spread().layout;

            let is_inner = |eid: EdgeId| layout.is_inner_edge(eid, &sel);

            let mut updates = Vec::new();
            for &face_id in &self.selection {
                let Some(face) = layout.faces.get(&face_id) else { continue };
                for eid in face.edge_ids() {
                    if !is_inner(eid) { continue }
                    let Some(e) = layout.edges.get(&eid) else { continue };
                    // Dialog value is the total visual gap; each side gets half.
                    let gap = match e.orientation {
                        crate::grid_layout::Orientation::Horizontal => gaps.v,
                        crate::grid_layout::Orientation::Vertical   => gaps.h,
                    };
                    if let Some(g) = gap { updates.push((eid, g / 2.0)); }
                }
            }
            updates
        };

        let layout = &mut self.doc.current_spread_mut().layout;
        for (eid, g) in updates {
            layout.set_half_gap(eid, g);
        }
        self.mark_structure_dirty();
    }

    // -----------------------------------------------------------------------
    // Transformation presence check
    // -----------------------------------------------------------------------

    /// Returns true if any selected frame has a non-zero half_gap on any of
    /// its four edges, a non-zero face rotation or a background border.
    pub fn selection_has_transformations(&self) -> bool {
        if self.selection.is_empty() { return false; }
        let layout = &self.doc.current_spread().layout;
        for &fid in &self.selection {
            let Some(face) = layout.faces.get(&fid) else { continue };
            if face.box_model.face_rotation_deg.abs() > EPS { return true; }
            if face.box_model.border.background && face.box_model.border.any_nonzero() { return true; }
            for eid in face.edge_ids() {
                if let Some(e) = layout.edges.get(&eid) {
                    if e.half_gap.abs() > EPS { return true; }
                }
            }
        }
        false
    }

    // -----------------------------------------------------------------------
    // Clear all gaps in selection
    // -----------------------------------------------------------------------

    /// Zero out the half_gap on every edge belonging to a selected face.
    pub fn clear_selection_gaps(&mut self) {
        if self.selection.is_empty() { return; }
        let edge_ids: Vec<crate::grid_layout::EdgeId> = {
            let layout = &self.doc.current_spread().layout;
            self.selection.iter()
                .filter_map(|&fid| layout.faces.get(&fid))
                .flat_map(|f| f.edge_ids())
                .collect()
        };
        let selection = self.selection.clone();
        let layout = &mut self.doc.current_spread_mut().layout;
        for eid in edge_ids {
            layout.set_half_gap(eid, 0.0);
        }
        // Background borders go with the margins that called for them;
        // coloured borders are styling and stay.
        for fid in selection {
            if let Some(f) = layout.faces.get_mut(&fid) { clear_background_border(&mut f.box_model.border); }
        }
        self.mark_structure_dirty();
    }

    // -----------------------------------------------------------------------
    // Automatic background border (margin edit tool)
    // -----------------------------------------------------------------------

    /// Remove the selected frames' background borders (the margin edit
    /// tool's toggle switched off); coloured borders stay. Returns whether
    /// any frame changed.
    pub fn clear_selection_background_borders(&mut self) -> bool {
        let selection = self.selection.clone();
        let layout = &mut self.doc.current_spread_mut().layout;
        let mut changed = false;
        for fid in selection {
            let Some(f) = layout.faces.get_mut(&fid) else { continue };
            changed |= f.box_model.border.background;
            clear_background_border(&mut f.box_model.border);
        }
        if changed { self.mark_structure_dirty(); }
        changed
    }

    /// Set the background borders of the selected frames from their margins.
    /// A frame *grows* when an outer side that faces other frames has a
    /// negative margin: it reaches over its neighbours, so it gets an outer
    /// background border that keeps the grid's gaps visible around it —
    /// - a side with a negative margin: the gap there (twice the widest
    ///   neighbouring half-gap);
    /// - every other side that faces frames, inner sides included: the whole
    ///   gap there (its own half-gap plus the neighbour's). Beside its
    ///   neighbour the border just fills the gap; where the frame has grown
    ///   past it (the gap between two grown selected frames, a pinwheel arm
    ///   that ends early) it keeps the gap open over the frame below. Two
    ///   selected neighbours' borders overlap in their gap, so there is no
    ///   antialiased seam between them;
    /// - a side on the spread boundary: none.
    /// A frame that does not grow gets no background border. Frames with a
    /// coloured border are left alone. Frames that get a background border
    /// are brought to the front (keeping their order), since the border must
    /// lie over the frames it cuts into. Returns whether any frame changed.
    pub fn apply_auto_background_borders(&mut self) -> bool {
        let plans = self.auto_border_plans();

        let mut changed = false;
        let mut to_front: Vec<FaceId> = Vec::new();
        let layout = &mut self.doc.current_spread_mut().layout;
        for (fid, widths) in plans {
            let Some(face) = layout.faces.get_mut(&fid) else { continue };
            let b = &mut face.box_model.border;
            let before = b.clone();
            [b.width_top, b.width_right, b.width_bottom, b.width_left] = widths;
            if b.any_nonzero() {
                b.background = true;
                b.position = crate::layout::BorderPosition::Outer;
                to_front.push(fid);
            } else {
                clear_background_border(b);
            }
            changed |= *b != before;
        }
        if changed {
            to_front.sort_by_key(|id| (layout.faces[id].z_index, *id));
            for id in to_front { crate::layout_ops::move_face_z(layout, id, "front"); }
            self.mark_structure_dirty();
        }
        changed
    }

    /// Whether `apply_auto_background_borders` would change a selected frame
    /// (so switching the tool's toggle on takes an undo step only then).
    pub fn auto_background_borders_pending(&self) -> bool {
        let layout = &self.doc.current_spread().layout;
        self.auto_border_plans().into_iter().any(|(fid, w)| {
            let b = &layout.faces[&fid].box_model.border;
            if w.iter().all(|&v| v == 0.0) { return b.background; }
            !b.background || b.position != crate::layout::BorderPosition::Outer
                || [b.width_top, b.width_right, b.width_bottom, b.width_left] != w
        })
    }

    // -----------------------------------------------------------------------
    // Divider half-gaps (per-side)
    // -----------------------------------------------------------------------

    /// Returns `{ h: {a,b}|null, v: {a,b}|null }` aggregated across all selected segments.
    /// Each axis key is `null` when no selected segment has that orientation.
    /// `a`/`b` inside an axis block are `null` when values disagree across segments.
    pub fn get_selected_segment_half_gaps(&self) -> String {
        fn merge(acc: Option<f32>, new: Option<f32>, seen: bool) -> Option<f32> {
            if !seen { return new; }
            match (acc, new) {
                (Some(a), Some(b)) if (a - b).abs() < 1e-4 => Some(a),
                _ => None,
            }
        }
        let layout = &self.doc.current_spread().layout;
        let (mut h_a, mut h_b, mut h_seen) = (None::<f32>, None::<f32>, false);
        let (mut v_a, mut v_b, mut v_seen) = (None::<f32>, None::<f32>, false);

        for &eid in &self.selected_segments {
            let Some(edge) = layout.edges.get(&eid) else { continue };
            if edge.is_boundary { continue; }
            let chain = layout.chain_for_edge(eid);
            let uniform = |it: Vec<f32>| -> Option<f32> {
                if it.is_empty() { return Some(0.0); }
                if it.iter().all(|&v| (v - it[0]).abs() < 1e-4) { Some(it[0]) } else { None }
            };
            let end_vals: Vec<f32> = chain.iter()
                .filter_map(|&id| layout.edges.get(&id))
                .filter(|e| !e.is_boundary && e.facing == Facing::End)
                .map(|e| e.half_gap).collect();
            let start_vals: Vec<f32> = chain.iter()
                .filter_map(|&id| layout.edges.get(&id))
                .filter(|e| !e.is_boundary && e.facing == Facing::Start)
                .map(|e| e.half_gap).collect();
            let seg_a = uniform(end_vals);
            let seg_b = uniform(start_vals);
            match edge.orientation {
                Orientation::Horizontal => {
                    h_a = merge(h_a, seg_a, h_seen);
                    h_b = merge(h_b, seg_b, h_seen);
                    h_seen = true;
                }
                Orientation::Vertical => {
                    v_a = merge(v_a, seg_a, v_seen);
                    v_b = merge(v_b, seg_b, v_seen);
                    v_seen = true;
                }
            }
        }
        let h = if h_seen { serde_json::json!({"a": h_a, "b": h_b}) } else { serde_json::Value::Null };
        let v = if v_seen { serde_json::json!({"a": v_a, "b": v_b}) } else { serde_json::Value::Null };
        serde_json::json!({ "h": h, "v": v }).to_string()
    }

    /// Set half_gap on the Facing::End side of selected chains with the given orientation ("h"/"v").
    pub fn set_selected_segment_half_gap_a_axis(&mut self, axis: &str, v: f32) {
        self.set_selected_half_gap(Facing::End, Some(axis_orientation(axis)), v);
    }

    /// Set half_gap on the Facing::Start side of selected chains with the given orientation ("h"/"v").
    pub fn set_selected_segment_half_gap_b_axis(&mut self, axis: &str, v: f32) {
        self.set_selected_half_gap(Facing::Start, Some(axis_orientation(axis)), v);
    }
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

impl PhotobookEditor {
    /// Set half_gap on the `facing` side of every selected chain, optionally
    /// only the chains of one orientation (boundary chains are skipped then).
    pub(crate) fn set_selected_half_gap(&mut self, facing: Facing, only: Option<Orientation>, v: f32) {
        let layout = &self.doc.current_spread().layout;
        let eids: Vec<EdgeId> = self.selected_segments.iter().copied()
            .filter(|eid| match &only {
                None => true,
                Some(o) => layout.edges.get(eid).map_or(false, |e| e.orientation == *o && !e.is_boundary),
            })
            .collect();
        for eid in eids { self.set_chain_half_gap(eid, facing.clone(), v); }
    }

    /// Set half_gap on the non-boundary `facing` edges of the chain through
    /// `edge_id` (End = left/top side of the gap, Start = right/bottom).
    pub(crate) fn set_chain_half_gap(&mut self, edge_id: EdgeId, facing: Facing, v: f32) {
        let layout = &self.doc.current_spread().layout;
        let ids: Vec<EdgeId> = layout.chain_for_edge(edge_id).into_iter()
            .filter(|eid| layout.edges.get(eid).map_or(false, |e| !e.is_boundary && e.facing == facing))
            .collect();
        let layout = &mut self.doc.current_spread_mut().layout;
        for eid in ids { layout.set_half_gap(eid, v); }
        self.mark_structure_dirty();
    }

    fn apply_box_model_to_node(&mut self, id: FaceId, bm: &BoxModelJson) {
        let layout = &mut self.doc.current_spread_mut().layout;
        let Some(face) = layout.faces.get_mut(&id) else { return };
        let r = &mut face.box_model;
        if let Some(v) = bm.border.width_top    { r.border.width_top    = v.max(0.0); }
        if let Some(v) = bm.border.width_right  { r.border.width_right  = v.max(0.0); }
        if let Some(v) = bm.border.width_bottom { r.border.width_bottom = v.max(0.0); }
        if let Some(v) = bm.border.width_left   { r.border.width_left   = v.max(0.0); }
        if let Some(v) = bm.border.radius_tl { r.border.radius_tl = v.max(0.0); }
        if let Some(v) = bm.border.radius_tr { r.border.radius_tr = v.max(0.0); }
        if let Some(v) = bm.border.radius_br { r.border.radius_br = v.max(0.0); }
        if let Some(v) = bm.border.radius_bl { r.border.radius_bl = v.max(0.0); }
        if let Some(ref c) = bm.border.color { r.border.color = c.clone(); }
        if let Some(p) = bm.border.position { r.border.position = p; }
        if let Some(b) = bm.border.background { r.border.background = b; }
        if let Some(deg) = bm.face_rotation_deg { r.face_rotation_deg = deg; }
        let sh = &bm.shadow;
        if let Some(v) = sh.distance { r.shadow.distance = v.max(0.0); }
        if let Some(v) = sh.angle    { r.shadow.angle = v.rem_euclid(360.0); }
        if let Some(v) = sh.blur     { r.shadow.blur = v.max(0.0); }
        if let Some(ref c) = sh.color { r.shadow.color = c.clone(); }
        if let Some(v) = sh.opacity  { r.shadow.opacity = v.clamp(0.0, 1.0); }
        if let Some(v) = bm.opacity  { r.opacity = v.clamp(0.0, 1.0); }
    }

    /// Merge per-face DTOs into the selection aggregate: each field stays
    /// concrete when every face agrees and becomes `null` ("mixed") otherwise.
    fn merge_box_models_json(bms: &[BoxModelJson]) -> String {
        fn agree<T: PartialEq + Clone>(
            bms: &[BoxModelJson],
            get: impl Fn(&BoxModelJson) -> Option<T>,
        ) -> Option<T> {
            let first = get(&bms[0])?;
            bms[1..].iter()
                .all(|b| get(b).as_ref() == Some(&first))
                .then_some(first)
        }

        if bms.is_empty() {
            return serde_json::to_string(&BoxModelJson::from_box_model(&Default::default()))
                .unwrap_or_default();
        }
        let merged = BoxModelJson {
            border: BorderJson {
                width_top:    agree(bms, |b| b.border.width_top),
                width_right:  agree(bms, |b| b.border.width_right),
                width_bottom: agree(bms, |b| b.border.width_bottom),
                width_left:   agree(bms, |b| b.border.width_left),
                color:        agree(bms, |b| b.border.color.clone()),
                position:     agree(bms, |b| b.border.position),
                radius_tl:    agree(bms, |b| b.border.radius_tl),
                radius_tr:    agree(bms, |b| b.border.radius_tr),
                radius_br:    agree(bms, |b| b.border.radius_br),
                radius_bl:    agree(bms, |b| b.border.radius_bl),
                background:   agree(bms, |b| b.border.background),
            },
            face_rotation_deg: agree(bms, |b| b.face_rotation_deg),
            shadow: ShadowJson {
                distance: agree(bms, |b| b.shadow.distance),
                angle:    agree(bms, |b| b.shadow.angle),
                blur:     agree(bms, |b| b.shadow.blur),
                color:    agree(bms, |b| b.shadow.color.clone()),
                opacity:  agree(bms, |b| b.shadow.opacity),
            },
            opacity: agree(bms, |b| b.opacity),
        };
        serde_json::to_string(&merged).unwrap_or_default()
    }
}

fn axis_orientation(axis: &str) -> Orientation {
    if axis == "h" { Orientation::Horizontal } else { Orientation::Vertical }
}

impl PhotobookEditor {
    /// The background border widths (top, right, bottom, left) of each
    /// selected frame it applies to, by the rule of
    /// `apply_auto_background_borders`.
    fn auto_border_plans(&self) -> Vec<(FaceId, [f32; 4])> {
        if self.selection.is_empty() { return Vec::new(); }
        let sel: std::collections::HashSet<FaceId> = self.selection.iter().copied().collect();
        let layout = &self.doc.current_spread().layout;
        self.selection.iter().filter_map(|&fid| {
            let face = layout.faces.get(&fid)?;
            let b = &face.box_model.border;
            if b.any_nonzero() && !b.background { return None; }
            let edges = face.edge_ids().map(|eid| layout.edges.get(&eid));
            let grows = face.edge_ids().into_iter().zip(edges).any(|(eid, e)| e.is_some_and(|e|
                !e.is_boundary && e.half_gap < 0.0 && selection_outer_edge(layout, &sel, eid)));
            let widths = std::array::from_fn(|k| {
                let Some(e) = edges[k] else { return 0.0 };
                if !grows || e.is_boundary { return 0.0; }
                let outer = selection_outer_edge(layout, &sel, e.id);
                let nb = |only_selected: bool| layout.opposite_neighbours(e.id)
                    .filter(|o| !only_selected || sel.contains(&o.face_id))
                    .map(|o| o.half_gap).fold(0.0f32, f32::max);
                if outer && e.half_gap < 0.0 {
                    2.0 * nb(false)
                } else {
                    // The whole gap, not just this side's half: where the
                    // frame has grown past its neighbour along this side (a
                    // pinwheel arm ending early) it faces another frame,
                    // which keeps no half-gap of its own here. Beside the
                    // neighbour the border ends at the neighbour's edge.
                    (e.half_gap + nb(!outer)).max(0.0)
                }
            });
    Some((fid, widths))
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    use crate::PhotobookEditor;
    use crate::grid_layout::{FaceId, GridLayout};
    use crate::layout::BorderPosition;

    /// Two frames side by side with a 4 mm gap; returns (editor, left, right)
    /// with the left frame selected.
    fn pair() -> (PhotobookEditor, FaceId, FaceId) {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 0.0);
        ed.doc.current_spread_mut().layout = GridLayout::new();
        let root = *ed.doc.current_spread().layout.faces.keys().next().unwrap();
        assert!(ed.split_face_at(root, "v", 0.5));
        let layout = &ed.doc.current_spread().layout;
        let mut ids: Vec<FaceId> = layout.faces.keys().copied().collect();
        ids.sort_by(|a, b| layout.face_rect(*a).unwrap().0.total_cmp(&layout.face_rect(*b).unwrap().0));
        let (left, right) = (ids[0], ids[1]);
        ed.select_face(left);
        ed.toggle_selection(right);
        ed.set_selection_inner_gaps(r#"{"h":4,"v":4}"#);
        ed.select_face(left);
        (ed, left, right)
    }

    /// A 3 × 3 grid with even 4 mm gaps; frames in reading order.
    fn grid3() -> (PhotobookEditor, Vec<FaceId>) {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 0.0);
        ed.doc.current_spread_mut().layout = GridLayout::new();
        let root = *ed.doc.current_spread().layout.faces.keys().next().unwrap();
        assert!(ed.split_face_into_n(root, "v", 3));
        let cols: Vec<FaceId> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        for c in cols { assert!(ed.split_face_into_n(c, "h", 3)); }
        let layout = &ed.doc.current_spread().layout;
        let mut ids: Vec<FaceId> = layout.faces.keys().copied().collect();
        ids.sort_by(|a, b| {
            let (ra, rb) = (layout.face_rect(*a).unwrap(), layout.face_rect(*b).unwrap());
            (ra.1, ra.0).partial_cmp(&(rb.1, rb.0)).unwrap()
        });
        ed.select_face(ids[0]);
        for &id in &ids[1..] { ed.toggle_selection(id); }
        ed.set_selection_inner_gaps(r#"{"h":4,"v":4}"#);
        (ed, ids)
    }

    /// Dragging the top-right corner of the box around the middle row's
    /// left and centre frames moves only the outer sides: the divider
    /// between them and its gaps stay put.
    #[test]
    fn margin_drag_keeps_inner_dividers() {
        let (mut ed, ids) = grid3();
        let (ml, mc) = (ids[3], ids[4]);
        ed.select_face(ml);
        ed.toggle_selection(mc);
        let layout = &ed.doc.current_spread().layout;
        let inner = layout.faces[&ml].right_edge_id;
        let before = (layout.edges[&inner].offset, layout.edges[&inner].half_gap);
        for step in [1.0, 0.5, 0.0, -1.0, -3.0] {
            let fitted = ed.fit_selection_outer_margins(
                &format!(r#"{{"top":{step},"right":{step},"bottom":null,"left":null}}"#), 2.0);
            ed.set_selection_outer_margins(&fitted);
            let layout = &ed.doc.current_spread().layout;
            assert_eq!((layout.edges[&inner].offset, layout.edges[&inner].half_gap), before, "step {step}");
            assert_eq!(layout.get_half_gap(layout.faces[&mc].right_edge_id), Some(step));
            assert_eq!(layout.get_half_gap(layout.faces[&ml].top_edge_id), Some(step));
        }
    }

    /// A pinwheel's centre grown down over the bottom arm: its left side
    /// keeps a margin ≥ 0, but past the end of the left arm it faces the
    /// bottom arm, so its border must be the whole gap, not its own half.
    #[test]
    fn grown_pinwheel_centre_keeps_the_whole_gap_beside_a_short_arm() {
        use crate::grid_layout::NewFrame;
        let mut ed = PhotobookEditor::new(210.0, 297.0, 0.0);
        let (a, b) = (1.0 / 3.0, 2.0 / 3.0);
        let layout = &mut ed.doc.current_spread_mut().layout;
        *layout = GridLayout::new();
        let f0 = *layout.faces.keys().next().unwrap();
        let frames: Vec<NewFrame> = [
            (a, a, b, b),       // centre
            (0.0, 0.0, b, a),   // top-left arm
            (b, 0.0, 1.0, b),   // top-right arm
            (a, b, 1.0, 1.0),   // bottom-right arm
            (0.0, a, a, 1.0),   // bottom-left arm
        ].iter().map(|&(left, top, right, bottom)| NewFrame {
            left, top, right, bottom, half_gaps: [2.0; 4],
            image: Default::default(), box_model: Default::default(), z_index: 0,
        }).collect();
        let ids = layout.replace_faces(&[f0], &frames);
        let centre = ids[0];
        ed.select_face(centre);
        ed.set_selection_outer_margins(r#"{"top":null,"right":null,"bottom":-10,"left":null}"#);
        assert!(ed.apply_auto_background_borders());
        let b = &ed.doc.current_spread().layout.faces[&centre].box_model.border;
        assert_eq!([b.width_top, b.width_right, b.width_bottom, b.width_left], [4.0; 4]);
    }

    /// `from_trim` adds the bleed on the page-boundary sides only: a frame's
    /// side facing another frame keeps the plain value.
    #[test]
    fn outer_margins_from_trim_add_bleed_on_boundary_sides() {
        use crate::grid_layout::NewFrame;
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let layout = &mut ed.doc.current_spread_mut().layout;
        *layout = GridLayout::new();
        let f0 = *layout.faces.keys().next().unwrap();
        let frames: Vec<NewFrame> = [(0.0, 0.0, 0.5, 1.0), (0.5, 0.0, 1.0, 1.0)].iter()
            .map(|&(left, top, right, bottom)| NewFrame {
                left, top, right, bottom, half_gaps: [0.0; 4],
                image: Default::default(), box_model: Default::default(), z_index: 0,
            }).collect();
        let ids = layout.replace_faces(&[f0], &frames);
        ed.select_face(ids[0]);
        let offsets = ed.get_inner_edge_offsets();
        let original = ed.get_selection_outer_margins();
        ed.set_selection_outer_margins_and_adjust(
            r#"{"top":5,"right":5,"bottom":5,"left":5,"from_trim":true}"#, &offsets, &original);
        let layout = &ed.doc.current_spread().layout;
        let f = &layout.faces[&ids[0]];
        let hg = |e| layout.get_half_gap(e).unwrap();
        assert_eq!([hg(f.top_edge_id), hg(f.right_edge_id), hg(f.bottom_edge_id), hg(f.left_edge_id)],
                   [8.0, 5.0, 8.0, 8.0]);
        // −bleed from the trim is full bleed: the page-edge sides reach the bleed edge.
        let offsets = ed.get_inner_edge_offsets();
        let original = ed.get_selection_outer_margins();
        ed.set_selection_outer_margins_and_adjust(
            r#"{"top":-3,"right":null,"bottom":-3,"left":-3,"from_trim":true}"#, &offsets, &original);
        let layout = &ed.doc.current_spread().layout;
        let f = &layout.faces[&ids[0]];
        let hg = |e| layout.get_half_gap(e).unwrap();
        assert_eq!([hg(f.top_edge_id), hg(f.right_edge_id), hg(f.bottom_edge_id), hg(f.left_edge_id)],
                   [0.0, 5.0, 0.0, 0.0]);
        // Without the flag the values are taken as they are.
        ed.set_selection_outer_margins(r#"{"top":5,"right":null,"bottom":null,"left":null}"#);
        let layout = &ed.doc.current_spread().layout;
        assert_eq!(layout.get_half_gap(layout.faces[&ids[0]].top_edge_id), Some(5.0));
    }

    #[test]
    fn rectangular_selections() {
        let (mut ed, ids) = grid3();
        ed.select_face(ids[4]);
        assert!(ed.selection_is_rectangle(), "one frame");
        ed.toggle_selection(ids[3]);
        assert!(ed.selection_is_rectangle(), "a row of two");
        ed.toggle_selection(ids[0]);
        assert!(!ed.selection_is_rectangle(), "an L");
        ed.toggle_selection(ids[1]);
        assert!(ed.selection_is_rectangle(), "a 2 × 2 block");
        ed.select_face(ids[0]);
        ed.toggle_selection(ids[8]);
        assert!(!ed.selection_is_rectangle(), "two apart");
    }

    /// A margin dragged far inwards stops before a frame on that side
    /// collapses.
    #[test]
    fn fit_outer_margins_keeps_frames_open() {
        let (mut ed, ids) = grid3();
        ed.select_face(ids[3]);
        ed.toggle_selection(ids[4]);
        let fitted: serde_json::Value = serde_json::from_str(
            &ed.fit_selection_outer_margins(r#"{"top":null,"right":500,"bottom":null,"left":null}"#, 2.0)).unwrap();
        let right = fitted["right"].as_f64().unwrap() as f32;
        // Centre column of a 420 mm spread: 140 mm cell, 2 mm half-gap on its
        // left, 2 mm minimum → at most 136 mm.
        assert!((right - 136.0).abs() < 0.01, "{right}");
        assert!(fitted["top"].is_null() && fitted["left"].is_null());
    }

    #[test]
    fn negative_margin_gets_a_background_border_as_wide_as_the_gap() {
        let (mut ed, left, right) = pair();
        ed.set_selection_outer_margins(r#"{"top":null,"right":-6,"bottom":null,"left":null}"#);
        assert!(ed.apply_auto_background_borders());
        let layout = &ed.doc.current_spread().layout;
        let b = &layout.faces[&left].box_model.border;
        assert!(b.background);
        assert_eq!(b.position, BorderPosition::Outer);
        assert!((b.width_right - 4.0).abs() < 1e-4, "gap width: {}", b.width_right);
        assert_eq!([b.width_top, b.width_bottom, b.width_left], [0.0; 3], "boundary sides get none");
        assert!(layout.faces[&left].z_index > layout.faces[&right].z_index, "brought to the front");
        assert!(!layout.faces[&right].box_model.border.any_nonzero());

        // Back to a positive margin: the border goes away again.
        ed.set_selection_outer_margins(r#"{"top":null,"right":1,"bottom":null,"left":null}"#);
        assert!(ed.apply_auto_background_borders());
        let b = &ed.doc.current_spread().layout.faces[&left].box_model.border;
        assert!(!b.background && !b.any_nonzero());
        assert_eq!(b.position, BorderPosition::Centered);
    }

    /// Middle row's left and centre frames grown upwards: every side facing
    /// frames gets a background border as wide as the gap there, so the gap
    /// between them stays open over the top row.
    #[test]
    fn grown_selection_borders_its_inner_sides_too() {
        let (mut ed, ids) = grid3();
        let (ml, mc, tc) = (ids[3], ids[4], ids[1]);
        ed.select_face(ml);
        ed.toggle_selection(mc);
        ed.set_selection_outer_margins(r#"{"top":-3,"right":null,"bottom":null,"left":null}"#);
        assert!(ed.apply_auto_background_borders());
        let layout = &ed.doc.current_spread().layout;
        let w = |id: FaceId| { let b = &layout.faces[&id].box_model.border; [b.width_top, b.width_right, b.width_bottom, b.width_left] };
        assert_eq!(w(ml), [4.0, 4.0, 4.0, 0.0], "top, right (inner), bottom: the gap; left: page edge");
        assert_eq!(w(mc), [4.0; 4]);
        assert!(!layout.faces[&tc].box_model.border.any_nonzero());

        // Back to positive margins: nothing grows, the borders go.
        ed.set_selection_outer_margins(r#"{"top":2,"right":null,"bottom":null,"left":null}"#);
        assert!(ed.apply_auto_background_borders());
        let layout = &ed.doc.current_spread().layout;
        assert!(!layout.faces[&ml].box_model.border.any_nonzero() && !layout.faces[&mc].box_model.border.any_nonzero());
    }

    #[test]
    fn switching_auto_border_off_removes_the_selections_background_borders() {
        let (mut ed, left, _) = pair();
        ed.set_selection_outer_margins(r#"{"top":null,"right":-6,"bottom":null,"left":null}"#);
        ed.apply_auto_background_borders();
        assert!(ed.clear_selection_background_borders());
        let b = &ed.doc.current_spread().layout.faces[&left].box_model.border;
        assert!(!b.background && !b.any_nonzero());
        assert!(!ed.clear_selection_background_borders(), "nothing left to remove");
        assert!(ed.auto_background_borders_pending(), "switching on again would add it");
        ed.apply_auto_background_borders();
        assert!(!ed.auto_background_borders_pending());
    }

    #[test]
    fn auto_background_border_leaves_coloured_borders_alone() {
        let (mut ed, left, _) = pair();
        ed.doc.current_spread_mut().layout.faces.get_mut(&left).unwrap().box_model.border.width_right = 1.0;
        ed.set_selection_outer_margins(r#"{"top":null,"right":-6,"bottom":null,"left":null}"#);
        assert!(!ed.apply_auto_background_borders());
        let b = &ed.doc.current_spread().layout.faces[&left].box_model.border;
        assert!(!b.background && b.width_right == 1.0);
    }

    #[test]
    fn clear_removes_background_borders_only() {
        let (mut ed, left, right) = pair();
        ed.set_selection_outer_margins(r#"{"top":null,"right":-6,"bottom":null,"left":null}"#);
        ed.apply_auto_background_borders();
        ed.doc.current_spread_mut().layout.faces.get_mut(&right).unwrap().box_model.border.width_left = 2.0;
        assert!(ed.selection_has_transformations());
        ed.toggle_selection(right);
        ed.clear_selection_gaps();
        let layout = &ed.doc.current_spread().layout;
        assert!(!layout.faces[&left].box_model.border.any_nonzero(), "background border removed");
        assert!(!layout.faces[&left].box_model.border.background);
        assert_eq!(layout.faces[&right].box_model.border.width_left, 2.0, "coloured border kept");
    }
}
