use wasm_bindgen::prelude::*;
use crate::layout::SplitAxis;
use crate::grid_layout::{EdgeId, FaceId, OUTER_FACE};
use crate::PhotobookEditor;
use crate::tiling::cut_ratios;

/// The cut tool's cut positions for the canvas preview; see `tiling::cut_ratios`.
#[wasm_bindgen]
pub fn cut_tool_ratios(cuts: u32, drag: f32, squeeze: bool) -> Vec<f32> {
    cut_ratios(cuts, drag, squeeze)
}

#[wasm_bindgen]
impl PhotobookEditor {
    // -----------------------------------------------------------------------
    // Selection
    // -----------------------------------------------------------------------

    /// Replace the face selection with a single face (or clear if OUTER_FACE).
    /// Also clears segment selection (plain-click behaviour).
    pub fn select_face(&mut self, id: u32) {
        self.selected_segments.clear();
        if id == OUTER_FACE {
            self.selection.clear();
        } else if self.doc.current_spread().layout.faces.contains_key(&id) {
            self.selection = vec![id];
        }
        self.mark_structure_dirty();
    }

    /// Toggle a face in/out of the selection without touching segment selection.
    /// (cmd/ctrl-click behaviour.)
    pub fn toggle_selection(&mut self, id: u32) {
        if id == OUTER_FACE { return; }
        if !self.doc.current_spread().layout.faces.contains_key(&id) { return; }
        if let Some(pos) = self.selection.iter().position(|&x| x == id) {
            self.selection.remove(pos);
        } else {
            self.selection.push(id);
        }
        self.mark_structure_dirty();
    }

    // -----------------------------------------------------------------------
    // Edge (divider) selection
    // -----------------------------------------------------------------------

    /// Replace the segment selection with a single edge, clearing face selection.
    /// Passing OUTER_FACE clears segment selection only.
    pub fn select_segment(&mut self, segment_id: u32) {
        self.selection.clear();
        self.selected_segments.clear();
        if segment_id != OUTER_FACE {
            let valid = self.doc.current_spread().layout.contains_edge(segment_id);
            if valid { self.selected_segments.push(segment_id); }
        }
        self.mark_structure_dirty();
    }

    /// Toggle a segment in/out of the selection without touching face selection.
    /// (cmd/ctrl-click behaviour.)
    pub fn toggle_segment(&mut self, segment_id: u32) {
        if segment_id == OUTER_FACE { return; }
        let valid = self.doc.current_spread().layout.contains_edge(segment_id);
        if !valid { return; }
        if let Some(pos) = self.selected_segments.iter().position(|&x| x == segment_id) {
            self.selected_segments.remove(pos);
        } else {
            self.selected_segments.push(segment_id);
        }
        self.mark_structure_dirty();
    }

    /// Returns the first selected segment ID, or OUTER_FACE if none.
    pub fn get_selected_segment(&self) -> u32 {
        self.selected_segments.first().copied().unwrap_or(OUTER_FACE)
    }

    pub fn get_selected_segment_count(&self) -> u32 {
        self.selected_segments.len() as u32
    }

    pub fn is_segment_selected(&self, segment_id: u32) -> bool {
        self.selected_segments.contains(&segment_id)
    }

    /// Delete all currently selected segments.
    pub fn delete_selected_segment(&mut self) -> bool {
        if self.selected_segments.is_empty() { return false; }
        let ids: Vec<EdgeId> = self.selected_segments.drain(..).collect();
        let mut any = false;
        for id in ids {
            if self.doc.current_spread_mut().layout.delete_twin_pair(id).is_some() {
                any = true;
            }
        }
        if any { self.mark_structure_dirty(); }
        any
    }

    /// True when the first selected segment is a boundary edge.
    pub fn is_selected_segment_boundary(&self) -> bool {
        self.selected_segments.first()
            .map(|&eid| self.doc.current_spread().layout.is_boundary_edge(eid))
            .unwrap_or(false)
    }

    pub fn is_selected(&self, id: u32) -> bool {
        self.selection.contains(&id)
    }

    pub fn get_selection_count(&self) -> u32 {
        self.selection.len() as u32
    }

    pub fn get_all_selected(&self) -> String {
        serde_json::to_string(&self.selection).unwrap_or_else(|_| "[]".into())
    }

    /// Select all faces and all interior edges in the current spread.
    pub fn select_all(&mut self) {
        let layout = &self.doc.current_spread().layout;
        self.selection = layout.faces.keys().copied().collect();
        self.selected_segments = layout.edges.values()
            .filter(|e| !e.is_boundary)
            .map(|e| e.id)
            .collect();
        self.mark_structure_dirty();
    }

    pub fn select_all_in_rect(&mut self, rx: f32, ry: f32, rw: f32, rh: f32, canvas_w: f32, canvas_h: f32) {
        self.selection.clear();
        self.selected_segments.clear();
        for id in self.collect_faces_in_rect(rx, ry, rw, rh, canvas_w, canvas_h) {
            self.selection.push(id);
        }
        self.mark_structure_dirty();
    }

    pub fn toggle_all_in_rect(&mut self, rx: f32, ry: f32, rw: f32, rh: f32, canvas_w: f32, canvas_h: f32) {
        for id in self.collect_faces_in_rect(rx, ry, rw, rh, canvas_w, canvas_h) {
            self.toggle_selection(id);
        }
        self.mark_structure_dirty();
    }

    pub fn get_selected(&self) -> u32 {
        self.selected_one().unwrap_or(OUTER_FACE)
    }

    // -----------------------------------------------------------------------
    // Layout mutation
    // -----------------------------------------------------------------------

    pub fn split_face_at(&mut self, id: u32, axis: &str, ratio: f32) -> bool {
        self.split_face_inner(id, axis, ratio.clamp(0.05, 0.95))
    }

    pub fn split_face_into_n(&mut self, id: u32, axis: &str, n: u32) -> bool {
        if n == 0 { return false; }
        self.split_face_cuts(id, axis, n - 1, 0.0, false)
    }

    pub fn split_face_into_quadrant_n(&mut self, id: u32, n: u32) -> bool {
        if n == 0 { return false; }
        self.split_face_grid_cuts(id, n - 1, 0.0, 0.0, false)
    }

    /// The cut tool's multi-cut: `cuts` cuts along `axis`, placed by
    /// `tiling::cut_ratios` for a drag of `drag` frame lengths (`squeeze`:
    /// graded instead of shifted). Selects the first piece.
    pub fn split_face_cuts(&mut self, id: u32, axis: &str, cuts: u32, drag: f32, squeeze: bool) -> bool {
        if cuts == 0 { return true; }
        let split_axis = if axis == "h" { SplitAxis::Horizontal } else { SplitAxis::Vertical };
        let faces = self.split_at_ratios_collect(id, split_axis, &cut_ratios(cuts, drag, squeeze));
        if let Some(&first) = faces.first() {
            self.selection = vec![first];
        }
        self.mark_structure_dirty();
        true
    }

    /// The cut tool's grid (quadrant) mode: `cuts` cuts on each axis, placed
    /// by `tiling::cut_ratios` for a drag of (`drag_x`, `drag_y`) frame lengths.
    /// Columns first, then each column is cut at the same rows.
    pub fn split_face_grid_cuts(&mut self, id: u32, cuts: u32, drag_x: f32, drag_y: f32, squeeze: bool) -> bool {
        let xs = cut_ratios(cuts, drag_x, squeeze);
        let ys = cut_ratios(cuts, drag_y, squeeze);
        let v_faces = self.split_at_ratios_collect(id, SplitAxis::Vertical, &xs);
        let first = v_faces.first().copied();
        for face in v_faces {
            self.split_at_ratios_collect(face, SplitAxis::Horizontal, &ys);
        }
        if let Some(first_id) = first {
            self.selection = vec![first_id];
        }
        self.mark_structure_dirty();
        true
    }

    /// Take the photos out of the selected frames, keeping the frames and
    /// their styling. Returns false (and changes nothing) when no selected
    /// frame holds a photo, so Delete can fall back to `delete_selected`.
    pub fn clear_selected_images(&mut self) -> bool {
        let selection = self.selection.clone();
        let mut cleared = Vec::new();
        let layout = &mut self.doc.current_spread_mut().layout;
        for id in selection {
            let Some(face) = layout.faces.get_mut(&id) else { continue };
            if face.image.image_id.is_none() { continue; }
            face.image.clear();
            cleared.push(id);
        }
        for &id in &cleared { self.mark_leaf_dirty(id); }
        !cleared.is_empty()
    }

    /// Delete all currently selected faces.
    /// Pinwheel centre faces are dissolved (restoring the X-junction) rather than deleted.
    pub fn delete_selected(&mut self) -> bool {
        if self.selection.is_empty() { return false; }
        let ids: Vec<FaceId> = self.selection.drain(..).collect();
        let mut any_deleted = false;
        for id in ids {
            if self.doc.current_spread().pinwheel_centers.contains(&id) {
                if self.doc.current_spread_mut().layout.dissolve_pinwheel_center(id) {
                    self.doc.current_spread_mut().pinwheel_centers.retain(|&c| c != id);
                    any_deleted = true;
                }
            } else {
                let spread = self.doc.current_spread_mut();
                if spread.layout.face_rect(id).is_none() { continue; }
                let centres: Vec<_> = spread.pinwheel_centers.iter()
                    .map(|&c| (c, spread.layout.face_rect(c)))
                    .collect();
                if spread.layout.delete_face(id) {
                    any_deleted = true;
                    // A centre that neighbours grew into is no longer a
                    // pinwheel centre (dissolving it would misplace edges).
                    spread.pinwheel_centers = centres.into_iter()
                        .filter(|&(c, rect)| rect.is_some() && spread.layout.face_rect(c) == rect)
                        .map(|(c, _)| c)
                        .collect();
                }
            }
        }
        if any_deleted { self.mark_structure_dirty(); }
        any_deleted
    }

    // -----------------------------------------------------------------------
    // Z-order
    // -----------------------------------------------------------------------

    pub fn get_face_z_index(&self, id: u32) -> i32 {
        self.doc.current_spread().layout.faces.get(&id)
            .map(|f| f.z_index)
            .unwrap_or(0)
    }

    pub fn move_face_z_order(&mut self, id: u32, direction: &str) {
        if !crate::layout_ops::move_face_z(&mut self.doc.current_spread_mut().layout, id, direction) { return; }
        self.mark_structure_dirty();
    }

}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

impl PhotobookEditor {
    /// Split face `id` along `axis` at `ratio` (relative to the face's own extent).
    pub(crate) fn split_face_inner(&mut self, id: FaceId, axis: &str, ratio: f32) -> bool {
        let layout = &self.doc.current_spread().layout;
        let Some((rx, ry, rw, rh)) = layout.face_rect(id) else { return false };
        let pos = match axis {
            "h" => ry + ratio * rh,
            _   => rx + ratio * rw,
        };
        let layout = &mut self.doc.current_spread_mut().layout;
        let ok = match axis {
            "h" => layout.split_face(id, pos, SplitAxis::Horizontal).is_some(),
            _   => layout.split_face(id, pos, SplitAxis::Vertical).is_some(),
        };
        if ok { self.mark_structure_dirty(); }
        ok
    }

    /// Split face `id` along `axis` at `ratios` (ascending fractions of the
    /// face). Returns the resulting face IDs in order (top→bottom or left→right).
    pub(crate) fn split_at_ratios_collect(&mut self, id: FaceId, axis: SplitAxis, ratios: &[f32]) -> Vec<FaceId> {
        let Some((rx, ry, rw, rh)) = self.doc.current_spread().layout.face_rect(id) else { return vec![id] };
        let mut current_id = id;
        let mut faces = Vec::with_capacity(ratios.len() + 1);
        for &ratio in ratios {
            let layout = &self.doc.current_spread().layout;
            let Some((cx, cy, cw, ch)) = layout.face_rect(current_id) else { break };
            let pos = match axis {
                SplitAxis::Horizontal => ry + ratio * rh,
                SplitAxis::Vertical   => rx + ratio * rw,
            };
            let ok = {
                let layout = &mut self.doc.current_spread_mut().layout;
                layout.split_face(current_id, pos, axis).is_some()
            };
            if !ok { break; }
            faces.push(current_id);
            let layout = &self.doc.current_spread().layout;
            let probe = match axis {
                SplitAxis::Horizontal => (cx + cw * 0.5, (pos + cy + ch) / 2.0),
                SplitAxis::Vertical   => ((pos + cx + cw) / 2.0, cy + ch * 0.5),
            };
            current_id = layout.face_at(probe.0, probe.1).unwrap_or(current_id);
        }
        faces.push(current_id);
        faces
    }
}
