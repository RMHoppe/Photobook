use wasm_bindgen::prelude::*;
use crate::layout::SplitAxis;
use crate::grid_layout::FaceId;
use crate::grid_resolver::GridResolver;
use crate::utils::effective_dpi;
use crate::PhotobookEditor;

#[wasm_bindgen]
impl PhotobookEditor {
    // -----------------------------------------------------------------------
    // Image assignment and transform
    // -----------------------------------------------------------------------

    pub fn swap_images(&mut self, node_a: u32, node_b: u32) {
        if node_a == node_b { return; }
        let layout = &self.doc.current_spread().layout;
        let (Some(a_leaf), Some(b_leaf)) = (
            layout.faces.get(&node_a).map(|f| f.image.clone()),
            layout.faces.get(&node_b).map(|f| f.image.clone()),
        ) else { return };
        let layout = &mut self.doc.current_spread_mut().layout;
        if let Some(f) = layout.faces.get_mut(&node_a) { f.image = b_leaf; }
        if let Some(f) = layout.faces.get_mut(&node_b) { f.image = a_leaf; }
        self.mark_structure_dirty();
    }

    /// Split `face_id` on the current spread in half toward `zone` (`"left"`,
    /// `"right"`, `"top"`, `"bottom"`) and return the new, empty frame on that
    /// side; the frame's photo stays in the other half. `u32::MAX` when the
    /// frame does not exist, the zone is unknown or the frame cannot be split.
    /// The image drop's edge zones, the new-frame tool and `move_photo` share it.
    pub fn insert_frame_at_edge(&mut self, face_id: u32, zone: &str) -> u32 {
        let (axis, leading) = match zone {
            "left"   => (SplitAxis::Vertical, true),
            "right"  => (SplitAxis::Vertical, false),
            "top"    => (SplitAxis::Horizontal, true),
            "bottom" => (SplitAxis::Horizontal, false),
            _ => return u32::MAX,
        };
        let layout = &mut self.doc.current_spread_mut().layout;
        let Some((rx, ry, rw, rh)) = layout.face_rect(face_id) else { return u32::MAX };
        let pos = match axis {
            SplitAxis::Vertical   => rx + rw / 2.0,
            SplitAxis::Horizontal => ry + rh / 2.0,
        };
        // The original face keeps the left/top half and the photo.
        let Some(second) = layout.split_face(face_id, pos, axis) else { return u32::MAX };
        let new_id = if leading {
            let image = layout.faces.get_mut(&face_id).map(|f| std::mem::take(&mut f.image)).unwrap_or_default();
            if let Some(f) = layout.faces.get_mut(&second) { f.image = image; }
            face_id
        } else {
            second
        };
        self.mark_structure_dirty();
        new_id
    }

    /// Move the photo of frame `src_face` on the spread with id `src_spread_id`
    /// (any spread) to frame `target_face` on the current spread, as an image
    /// drop does: `zone` `"center"` swaps the two frames' photos (pan, zoom and
    /// turn travel with them); an edge zone splits the target toward that edge
    /// (`insert_frame_at_edge`), moves the photo into the new half and leaves
    /// the source frame empty. Returns the frame that now holds the photo, or
    /// `u32::MAX` when nothing changed (a frame missing, source = target).
    pub fn move_photo(&mut self, src_spread_id: u32, src_face: u32, target_face: u32, zone: &str) -> u32 {
        let Some(src_idx) = self.doc.spreads.iter().position(|s| s.id == src_spread_id) else { return u32::MAX };
        let cur = self.doc.current_spread;
        if src_idx == cur && src_face == target_face { return u32::MAX; }
        if !self.doc.spreads[src_idx].layout.faces.contains_key(&src_face)
            || !self.doc.spreads[cur].layout.faces.contains_key(&target_face) {
            return u32::MAX;
        }
        let dest = if zone == "center" {
            target_face
        } else {
            let id = self.insert_frame_at_edge(target_face, zone);
            if id == u32::MAX { return u32::MAX; }
            id
        };
        let photo = std::mem::take(&mut self.doc.spreads[src_idx].layout.faces.get_mut(&src_face).unwrap().image);
        let dest_face = self.doc.spreads[cur].layout.faces.get_mut(&dest).unwrap();
        let displaced = std::mem::replace(&mut dest_face.image, photo);
        // A centre drop swaps; a split's new frame was empty anyway.
        self.doc.spreads[src_idx].layout.faces.get_mut(&src_face).unwrap().image = displaced;
        if src_idx != cur {
            let id = self.doc.spreads[src_idx].id;
            self.mark_thumb_dirty(id);
        }
        self.mark_structure_dirty();
        dest
    }

    pub fn assign_image(&mut self, node_id: u32, image_id: &str) {
        if let Some(face) = self.doc.current_spread_mut().layout.faces.get_mut(&node_id) {
            face.image.place(image_id);
        }
        self.mark_leaf_dirty(node_id);
    }

    pub fn set_image_transform(
        &mut self,
        node_id: u32,
        pan_x: f32,
        pan_y: f32,
        scale: f32,
        rotation_deg: f32,
        flip_h: bool,
        flip_v: bool,
    ) {
        if let Some(face) = self.doc.current_spread_mut().layout.faces.get_mut(&node_id) {
            face.image.set_transform(pan_x, pan_y, scale, rotation_deg, flip_h, flip_v);
        }
        self.mark_leaf_dirty(node_id);
    }

    pub fn get_frame_transform(&self, face_id: u32) -> String {
        let t = self.doc.current_spread().layout.faces.get(&face_id)
            .map(|f| f.image.transform())
            .unwrap_or_else(|| crate::grid_layout::ImageContent::default().transform());
        serde_json::to_string(&t).unwrap_or_default()
    }

    pub fn set_face_frame_rotation(&mut self, face_id: u32, rotation_deg: f32) {
        if let Some(face) = self.doc.current_spread_mut().layout.faces.get_mut(&face_id) {
            face.box_model.face_rotation_deg = rotation_deg;
        }
        self.mark_structure_dirty();
    }

    // -----------------------------------------------------------------------
    // DPI checks
    // -----------------------------------------------------------------------

    pub fn register_image_size(&mut self, image_id: &str, width_px: u32, height_px: u32) {
        self.image_sizes.insert(image_id.to_string(), (width_px, height_px));
        // Affects only the revision-tagged low-DPI report, not the canvas delta.
        self.touch();
    }

    /// Split `face_id` into `count` leaf faces using recursive binary halving with
    /// alternating axes, then return the leaf face IDs as a JSON array in traversal
    /// order (first half before second half at each level).
    ///
    /// `prefer_vertical` selects the axis of the first cut:
    ///   true  → vertical (left / right)
    ///   false → horizontal (top / bottom)
    ///
    /// Subsequent levels alternate the axis automatically.
    pub fn split_face_for_multi_drop(&mut self, face_id: u32, count: u32, prefer_vertical: bool) -> String {
        if count <= 1 {
            return serde_json::json!([face_id]).to_string();
        }
        let ids = self.split_recursive_binary(face_id, count, prefer_vertical);
        self.mark_structure_dirty();
        serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into())
    }

    /// Returns a JSON array of all image IDs that are placed in at least one
    /// frame or page background across all spreads in the document — the one
    /// list export, missing-image detection/re-link and the sidebar's "used"
    /// badges read.
    pub fn get_used_image_ids(&self) -> String {
        let mut ids: std::collections::HashSet<&str> = Default::default();
        for spread in &self.doc.spreads {
            for image in spread.images() {
                if let Some(id) = &image.image_id {
                    ids.insert(id.as_str());
                }
            }
        }
        let ids_vec: Vec<&str> = ids.into_iter().collect();
        serde_json::to_string(&ids_vec).unwrap_or_else(|_| "[]".into())
    }

    pub fn get_low_dpi_frames(&mut self, canvas_w: f32, canvas_h: f32) -> String {
        let spread_idx = self.doc.current_spread;
        let w_bits = canvas_w.to_bits();
        let h_bits = canvas_h.to_bits();
        if let Some(ref c) = self.low_dpi_cache {
            if c.revision == self.revision
                && c.canvas_w_bits == w_bits && c.canvas_h_bits == h_bits
                && c.spread_idx == spread_idx {
                return c.json.clone();
            }
        }
        let spread = self.doc.current_spread();
        let mm_to_px = self.mm_to_px(canvas_w);
        let root_rect = self.root_rect_with_bleed(canvas_w, canvas_h);
        let frames = GridResolver::new(&spread.layout, &[], mm_to_px)
            .resolve_frames(root_rect);
        let print_dpi = self.doc.print_dpi;

        #[derive(serde::Serialize)]
        struct LowDpiFrame { id: FaceId, effective_dpi: u32 }

        let low_dpi: Vec<LowDpiFrame> = frames.iter().filter_map(|frame| {
            let image_id = frame.image_id.as_ref()?;
            let &size = self.image_sizes.get(image_id.as_str())?;
            let effective_dpi = effective_dpi(
                size, frame.rect.w / mm_to_px, frame.rect.h / mm_to_px, frame.rotation_deg, frame.scale,
            )?;
            if effective_dpi < print_dpi {
                Some(LowDpiFrame { id: frame.id, effective_dpi: effective_dpi.round() as u32 })
            } else {
                None
            }
        }).collect();

        let json = serde_json::to_string(&low_dpi).unwrap_or_else(|_| "[]".into());
        self.low_dpi_cache = Some(crate::LowDpiCache {
            revision: self.revision,
            canvas_w_bits: w_bits,
            canvas_h_bits: h_bits,
            spread_idx,
            json: json.clone(),
        });
        json
    }

    /// Placement metadata for the image in `face_id` on the current spread, as
    /// JSON (`FrameImageInfo` in types.ts), or `"null"` when the face has no
    /// image. `effective_dpi` is `null` until the image's natural size has been
    /// registered via `register_image_size`. Uses the same cover-factor maths as
    /// `get_low_dpi_frames` so the panel agrees with the canvas warning badge.
    pub fn get_frame_image_info(&self, face_id: u32, canvas_w: f32, canvas_h: f32) -> String {
        #[derive(serde::Serialize)]
        struct FrameImageInfo<'a> {
            image_id: &'a str,
            frame_w_mm: f32,
            frame_h_mm: f32,
            image_w_px: Option<u32>,
            image_h_px: Option<u32>,
            scale: f32,
            rotation_deg: f32,
            effective_dpi: Option<u32>,
            print_dpi: f32,
        }

        let spread = self.doc.current_spread();
        let mm_to_px = self.mm_to_px(canvas_w);
        let root_rect = self.root_rect_with_bleed(canvas_w, canvas_h);
        let frames = GridResolver::new(&spread.layout, &[], mm_to_px)
            .resolve_frames(root_rect);
        let Some(frame) = frames.iter().find(|f| f.id == face_id) else { return "null".into() };
        let Some(image_id) = frame.image_id.as_deref() else { return "null".into() };

        let frame_w_mm = frame.rect.w / mm_to_px;
        let frame_h_mm = frame.rect.h / mm_to_px;
        let size = self.image_sizes.get(image_id).copied().filter(|&(w, h)| w > 0 && h > 0);

        let effective_dpi = size
            .and_then(|s| effective_dpi(s, frame_w_mm, frame_h_mm, frame.rotation_deg, frame.scale))
            .map(|dpi| dpi.round() as u32);

        let info = FrameImageInfo {
            image_id,
            frame_w_mm,
            frame_h_mm,
            image_w_px: size.map(|s| s.0),
            image_h_px: size.map(|s| s.1),
            scale: frame.scale,
            rotation_deg: frame.rotation_deg,
            effective_dpi,
            print_dpi: self.doc.print_dpi,
        };
        serde_json::to_string(&info).unwrap_or_else(|_| "null".into())
    }
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

impl PhotobookEditor {
    /// Recursively split `face_id` into `count` leaves using binary halving.
    /// At each level the current axis is used, then flipped for both children.
    /// Returns the leaf IDs in traversal order (first subtree before second).
    fn split_recursive_binary(&mut self, face_id: FaceId, count: u32, vertical: bool) -> Vec<FaceId> {
        if count <= 1 { return vec![face_id]; }

        let layout = &self.doc.current_spread().layout;
        let Some((rx, ry, rw, rh)) = layout.face_rect(face_id) else { return vec![face_id]; };

        let left_count  = count / 2;
        let right_count = count - left_count;
        let ratio = left_count as f32 / count as f32;

        let (axis, pos) = if vertical {
            (SplitAxis::Vertical,   rx + ratio * rw)
        } else {
            (SplitAxis::Horizontal, ry + ratio * rh)
        };

        // Perform the split. The original face_id retains the first (left/top) half.
        let split_ok = {
            let layout = &mut self.doc.current_spread_mut().layout;
            layout.split_face(face_id, pos, axis).is_some()
        };
        if !split_ok { return vec![face_id]; }

        // Probe the centre of the second (right/bottom) half to find its ID.
        let second_probe = if vertical {
            ((pos + rx + rw) / 2.0, ry + rh * 0.5)
        } else {
            (rx + rw * 0.5, (pos + ry + rh) / 2.0)
        };
        let layout = &self.doc.current_spread().layout;
        let second_id = match layout.face_at(second_probe.0, second_probe.1) {
            Some(id) if id != face_id => id,
            _ => return vec![face_id], // probe hit the wrong face — bail gracefully
        };

        let mut result = self.split_recursive_binary(face_id,  left_count,  !vertical);
        result.extend(self.split_recursive_binary(second_id, right_count, !vertical));
        result
    }
}
