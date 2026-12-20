use std::collections::HashSet;

use wasm_bindgen::prelude::*;

use crate::grid_layout::{FaceId, GridLayout, LayoutPatch};
use crate::PhotobookEditor;

#[wasm_bindgen]
impl PhotobookEditor {
    /// Capture the current rectangular frame selection as an opaque JSON
    /// clipboard payload. The outer response lets the UI report invalid
    /// selections without having to understand the payload format.
    pub fn copy_selected_layout(&self) -> String {
        let spread = self.doc.current_spread();
        match spread.layout.make_layout_patch(&self.selection, &spread.pinwheel_centers) {
            Ok(patch) => serde_json::json!({
                "ok": true,
                "clipboard": serde_json::to_string(&patch).unwrap_or_default(),
            }).to_string(),
            Err(error) => serde_json::json!({
                "ok": false,
                "error": error,
            }).to_string(),
        }
    }

    /// Empty means compatible; otherwise the returned text is suitable for a
    /// toast. Kept separate from paste so failed actions do not add no-op undo
    /// snapshots in the TypeScript undo manager.
    pub fn get_layout_paste_error(&self, clipboard: &str) -> String {
        let patch: LayoutPatch = match serde_json::from_str(clipboard) {
            Ok(value) => value,
            Err(_) => return "The copied layout is invalid.".into(),
        };
        if let Err(error) = GridLayout::validate_layout_patch(&patch) {
            return error;
        }
        self.doc.current_spread().layout
            .rectangular_selection_bounds(&self.selection)
            .err()
            .unwrap_or_default()
    }

    /// Replace the selected rectangular region while preserving its outline.
    /// The caller must create the undo snapshot immediately before this call.
    pub fn paste_layout(&mut self, clipboard: &str) -> bool {
        if !self.get_layout_paste_error(clipboard).is_empty() {
            return false;
        }
        let Ok(patch) = serde_json::from_str::<LayoutPatch>(clipboard) else {
            return false;
        };
        let old_selection = self.selection.clone();
        let Ok(face_ids) = self.replace_region(self.doc.current_spread, &old_selection, &patch) else {
            return false;
        };
        self.selection = face_ids;
        self.selected_segments.clear();
        self.mark_structure_dirty();
        true
    }

    /// Why the frames `src_faces` on the spread with id `src_spread_id` cannot
    /// swap with the current selection (`swap_regions`); empty when they can.
    /// Both must be rectangular selections, and on one spread they must not
    /// share a frame. Separate from the swap so a refused swap adds no undo step.
    pub fn get_swap_regions_error(&self, src_spread_id: u32, src_faces: Vec<u32>) -> String {
        match self.swap_region_patches(src_spread_id, &src_faces) {
            Ok(_) => String::new(),
            Err(error) => error,
        }
    }

    /// Swap the rectangular region `src_faces` on the spread with id
    /// `src_spread_id` (any spread) with the current rectangular selection:
    /// each region's frames, photos and styling are fitted into the other's
    /// outline, as a layout paste does. The current selection becomes the
    /// frames that arrived. The caller snapshots for undo first.
    pub fn swap_regions(&mut self, src_spread_id: u32, src_faces: Vec<u32>) -> bool {
        let Ok((src_idx, src_patch, here_patch)) = self.swap_region_patches(src_spread_id, &src_faces) else {
            return false;
        };
        let cur = self.doc.current_spread;
        let here = self.selection.clone();
        // The two regions share no frame, so replacing one keeps the other's ids.
        let Ok(arrived) = self.replace_region(cur, &here, &src_patch) else { return false };
        if self.replace_region(src_idx, &src_faces, &here_patch).is_err() { return false; }
        self.selection = arrived;
        self.selected_segments.clear();
        if src_idx != cur {
            let id = self.doc.spreads[src_idx].id;
            self.mark_thumb_dirty(id);
        }
        self.mark_structure_dirty();
        true
    }
}

impl PhotobookEditor {
    /// The source spread's index and both regions as layout patches.
    fn swap_region_patches(&self, src_spread_id: u32, src_faces: &[FaceId]) -> Result<(usize, LayoutPatch, LayoutPatch), String> {
        let src_idx = self.doc.spreads.iter().position(|s| s.id == src_spread_id)
            .ok_or("The marked frames no longer exist.")?;
        let src = &self.doc.spreads[src_idx];
        if src_faces.is_empty() || src_faces.iter().any(|id| !src.layout.faces.contains_key(id)) {
            return Err("The marked frames no longer exist.".into());
        }
        if src_idx == self.doc.current_spread && src_faces.iter().any(|id| self.selection.contains(id)) {
            return Err("The two selections overlap.".into());
        }
        let src_patch = src.layout.make_layout_patch(src_faces, &src.pinwheel_centers)
            .map_err(|e| format!("The marked frames: {e}"))?;
        let cur = self.doc.current_spread();
        let here_patch = cur.layout.make_layout_patch(&self.selection, &cur.pinwheel_centers)?;
        Ok((src_idx, src_patch, here_patch))
    }

    /// Replace the rectangular region `selection` on spread `spread_idx` with
    /// `patch`, carrying pinwheel centres; returns the new frames' ids.
    fn replace_region(&mut self, spread_idx: usize, selection: &[FaceId], patch: &LayoutPatch) -> Result<Vec<FaceId>, String> {
        let old_set: HashSet<FaceId> = selection.iter().copied().collect();
        let spread = &mut self.doc.spreads[spread_idx];
        let replacement = spread.layout.replace_selection_with_patch(selection, patch)?;
        spread.pinwheel_centers.retain(|id| !old_set.contains(id));
        spread.pinwheel_centers.extend(replacement.pinwheel_centers.iter().copied());
        Ok(replacement.face_ids)
    }
}
