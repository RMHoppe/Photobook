//! Canvas render pipeline backed by `GridLayout`.

use crate::layout::{
    EdgeInsets, Rect, ResolvedDivider, ResolvedFrame,
    ResolvedSpread, ResolvedTwinHandle, SplitAxis,
};
use crate::grid_layout::{EdgeId, Facing, FaceId, GridFace, GridLayout, Orientation};

// ---------------------------------------------------------------------------
// GridResolver
// ---------------------------------------------------------------------------

pub struct GridResolver<'a> {
    layout:           &'a GridLayout,
    selection:        std::collections::HashSet<FaceId>,
    mm_to_px:         f32,
    /// Bleed extent in canvas px that is currently visible (0 when hidden).
    /// Controls where boundary-edge dividers are positioned for hit-testing and drawing.
    visible_bleed_px: f32,
}

impl<'a> GridResolver<'a> {
    pub fn new(layout: &'a GridLayout, selection: &[FaceId], mm_to_px: f32) -> Self {
        GridResolver {
            layout,
            selection: selection.iter().copied().collect(),
            mm_to_px,
            visible_bleed_px: 0.0,
        }
    }

    /// Set visible bleed extent in canvas px (bleed_mm * mm_to_px when bleed display is on).
    pub fn with_visible_bleed(mut self, px: f32) -> Self {
        self.visible_bleed_px = px;
        self
    }

    // -----------------------------------------------------------------------
    // Combined resolver
    // -----------------------------------------------------------------------

    pub fn resolve_all(&self, root_rect: Rect) -> ResolvedSpread {
        ResolvedSpread {
            frames:       self.resolve_frames(root_rect),
            dividers:     self.resolve_dividers(root_rect),
            twin_handles: self.resolve_twin_handles(root_rect),
            backgrounds:  Vec::new(),
            fills:        Vec::new(),
        }
    }

    // -----------------------------------------------------------------------
    // Frames
    // -----------------------------------------------------------------------

    pub fn resolve_frames(&self, root_rect: Rect) -> Vec<ResolvedFrame> {
        let mut frames: Vec<(i32, FaceId, ResolvedFrame)> = self.layout.faces.values()
            .filter_map(|face| {
                let frame = self.resolve_one_frame(face, root_rect)?;
                Some((face.z_index, face.id, frame))
            })
            .collect();

        frames.sort_by_key(|(z, id, _)| (*z, *id));
        frames.into_iter().map(|(_, _, f)| f).collect()
    }

    /// Resolve only the frames for the given face ids — the incremental render
    /// path. O(k) in the number of dirty faces rather than O(n) over the whole
    /// layout. Order is irrelevant: the TS geometry cache updates frames in
    /// place by id, so no z-sort is needed here.
    pub fn resolve_frames_for(
        &self,
        root_rect: Rect,
        ids: &std::collections::HashSet<FaceId>,
    ) -> Vec<ResolvedFrame> {
        ids.iter()
            .filter_map(|id| {
                let face = self.layout.faces.get(id)?;
                self.resolve_one_frame(face, root_rect)
            })
            .collect()
    }

    /// Resolve a single face into a `ResolvedFrame`. Each face is independent —
    /// its rect, gap inset, and box model don't depend on sibling *frames* — so
    /// this is safe to call for an arbitrary subset.
    fn resolve_one_frame(&self, face: &GridFace, root_rect: Rect) -> Option<ResolvedFrame> {
        let layout   = self.layout;
        let mm_to_px = self.mm_to_px;
        let (fx, fy, fw, fh) = layout.face_rect(face.id)?;
        let raw   = norm_to_px(fx, fy, fw, fh, root_rect);
        let gi    = self.gap_inset_px(face.id);
        let inner = raw.inset(&gi);
        let (sdx, sdy) = face.box_model.shadow.offset_mm();
        let shapes = face.box_model.shapes(inner, mm_to_px);
        Some(ResolvedFrame {
            id:               face.id,
            rect:             inner,
            face_rect:        raw,
            image_id:         face.image.image_id.clone(),
            object_fit:       face.image.object_fit.clone(),
            pan_x:            face.image.pan_x,
            pan_y:            face.image.pan_y,
            scale:            face.image.scale,
            rotation_deg:     face.image.rotation_deg,
            flip_h:           face.image.flip_h,
            flip_v:           face.image.flip_v,
            is_selected:      self.selection.contains(&face.id),
            border_color:     face.box_model.border.color.clone(),
            clip:             shapes.clip,
            border:           shapes.border,
            outline:          shapes.outline,
            border_background: face.box_model.border.background,
            face_rotation_deg: face.box_model.face_rotation_deg,
            shadow_dx:        sdx * mm_to_px,
            shadow_dy:        sdy * mm_to_px,
            shadow_blur:      face.box_model.shadow.blur * mm_to_px,
            shadow_color:     face.box_model.shadow.color.clone(),
            shadow_opacity:   face.box_model.shadow.opacity,
            opacity:          face.box_model.opacity,
        })
    }

    // -----------------------------------------------------------------------
    // Chain iteration helper
    // -----------------------------------------------------------------------

    /// Calls `f(is_horizontal, chain_edge_ids)` once per connected chain of edges,
    /// processing horizontal chains before vertical, each chain visited only once.
    fn for_each_chain<F>(&self, mut f: F)
    where F: FnMut(bool, &[EdgeId]) {
        let layout = self.layout;
        let mut visited: std::collections::HashSet<EdgeId> = std::collections::HashSet::new();
        for target_orientation in [Orientation::Horizontal, Orientation::Vertical] {
            let is_h = target_orientation == Orientation::Horizontal;
            let mut ids: Vec<EdgeId> = layout.edges.values()
                .filter(|e| e.orientation == target_orientation)
                .map(|e| e.id)
                .collect();
            ids.sort_unstable();
            for eid in ids {
                if visited.contains(&eid) { continue; }
                let chain = layout.chain_for_edge(eid);
                for &e in &chain { visited.insert(e); }
                f(is_h, &chain);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Dividers — one per chain
    // -----------------------------------------------------------------------

    /// For an all-boundary chain, build the divider at the bleed edge when
    /// bleed is visible, otherwise at the printable (visible) edge. Returns
    /// None for chains with interior edges — the caller handles those.
    fn boundary_chain_divider(&self, is_h: bool, chain: &[EdgeId], root_rect: &Rect) -> Option<ResolvedDivider> {
        let layout = self.layout;
        if chain.iter().any(|&e| !layout.is_boundary_edge(e)) { return None; }
        let e = chain.first().and_then(|&eid| layout.edges.get(&eid))?;
        // Printable dimensions in layout space (0 = visible printable edge).
        let pw = root_rect.w + 2.0 * root_rect.x;
        let ph = root_rect.h + 2.0 * root_rect.y;
        let bp = self.visible_bleed_px;
        let gap_px = chain.iter()
            .filter_map(|&eid| layout.edges.get(&eid))
            .map(|e| e.half_gap)
            .fold(0.0_f32, f32::max) * self.mm_to_px;
        Some(if is_h {
            let y = if e.offset < 0.5 { -bp } else { ph + bp };
            ResolvedDivider {
                segment_id: chain[0], x: -bp, y, length: pw + 2.0 * bp,
                axis: SplitAxis::Horizontal, half_gap: gap_px, is_boundary: true,
            }
        } else {
            let x = if e.offset < 0.5 { -bp } else { pw + bp };
            ResolvedDivider {
                segment_id: chain[0], x, y: -bp, length: ph + 2.0 * bp,
                axis: SplitAxis::Vertical, half_gap: gap_px, is_boundary: true,
            }
        })
    }

    pub fn resolve_dividers(&self, root_rect: Rect) -> Vec<ResolvedDivider> {
        let layout = self.layout;
        let (sw, sh) = (root_rect.w, root_rect.h);
        let (ox, oy) = (root_rect.x, root_rect.y);
        let mut dividers = Vec::new();

        self.for_each_chain(|is_h, chain| {
            if let Some(d) = self.boundary_chain_divider(is_h, chain, &root_rect) {
                dividers.push(d);
                return;
            }

            let mut span_lo = f32::INFINITY;
            let mut span_hi = f32::NEG_INFINITY;
            let mut offset  = 0.0_f32;
            let mut max_gap = 0.0_f32;
            let mut rep     = chain[0];

            for &e_id in chain {
                if let Some(e) = layout.edges.get(&e_id) {
                    offset = e.offset;
                    if let Some((lo, hi)) = layout.edge_extent(e_id) {
                        span_lo = span_lo.min(lo);
                        span_hi = span_hi.max(hi);
                    }
                    if !e.is_boundary && e.half_gap > max_gap {
                        max_gap = e.half_gap;
                        rep = e_id;
                    }
                }
            }

            let gap_px = max_gap * self.mm_to_px;
            if is_h {
                dividers.push(ResolvedDivider {
                    segment_id: rep,
                    x:        ox + span_lo * sw,
                    y:        oy + offset  * sh,
                    length:   (span_hi - span_lo) * sw,
                    axis:     SplitAxis::Horizontal,
                    half_gap: gap_px,
                    is_boundary: false,
                });
            } else {
                dividers.push(ResolvedDivider {
                    segment_id: rep,
                    x:        ox + offset  * sw,
                    y:        oy + span_lo * sh,
                    length:   (span_hi - span_lo) * sh,
                    axis:     SplitAxis::Vertical,
                    half_gap: gap_px,
                    is_boundary: false,
                });
            }
        });

        dividers
    }

    // -----------------------------------------------------------------------
    // Dividers for hit-testing — one entry per interior twin pair so each
    // segment uses its own half_gap rather than the chain-wide maximum.
    // `segment_id` on every entry still points to the chain representative.
    // -----------------------------------------------------------------------

    pub fn resolve_divider_hits(&self, root_rect: Rect) -> Vec<ResolvedDivider> {
        let layout = self.layout;
        let (sw, sh) = (root_rect.w, root_rect.h);
        let (ox, oy) = (root_rect.x, root_rect.y);
        let mut hits = Vec::new();

        self.for_each_chain(|is_h, chain| {
            if let Some(d) = self.boundary_chain_divider(is_h, chain, &root_rect) {
                hits.push(d);
                return;
            }

            // Chain rep: same rule as resolve_dividers (edge with max half_gap).
            let mut max_gap = 0.0_f32;
            let mut rep = chain[0];
            for &eid in chain {
                if let Some(e) = layout.edges.get(&eid) {
                    if !e.is_boundary && e.half_gap > max_gap {
                        max_gap = e.half_gap;
                        rep = eid;
                    }
                }
            }

            // One hit zone per interior twin pair (process only Facing::End to
            // visit each pair exactly once; use max of both sides for the radius).
            for &e_id in chain {
                let e = match layout.edges.get(&e_id) {
                    Some(e) if !e.is_boundary && e.facing == Facing::End => e,
                    _ => continue,
                };
                let Some((lo, hi)) = layout.edge_extent(e_id) else { continue };
                let twin_gap = layout.twin(e_id)
                    .and_then(|tid| layout.edges.get(&tid))
                    .map(|t| t.half_gap)
                    .unwrap_or(0.0);
                let seg_gap_px = e.half_gap.max(twin_gap) * self.mm_to_px;

                if is_h {
                    hits.push(ResolvedDivider {
                        segment_id: rep,
                        x:        ox + lo      * sw,
                        y:        oy + e.offset * sh,
                        length:   (hi - lo)    * sw,
                        axis:     SplitAxis::Horizontal,
                        half_gap: seg_gap_px,
                        is_boundary: false,
                    });
                } else {
                    hits.push(ResolvedDivider {
                        segment_id: rep,
                        x:        ox + e.offset * sw,
                        y:        oy + lo       * sh,
                        length:   (hi - lo)     * sh,
                        axis:     SplitAxis::Vertical,
                        half_gap: seg_gap_px,
                        is_boundary: false,
                    });
                }
            }
        });

        hits
    }

    // -----------------------------------------------------------------------
    // Twin handles — one per segment (`GridLayout::chain_segments`) of a
    // chain with more than one, so the TS can show a handle to select / drag /
    // delete an individual segment. A one-segment chain is its own divider.
    // -----------------------------------------------------------------------

    pub fn resolve_twin_handles(&self, root_rect: Rect) -> Vec<ResolvedTwinHandle> {
        let layout = self.layout;
        let (sw, sh) = (root_rect.w, root_rect.h);
        let (ox, oy) = (root_rect.x, root_rect.y);
        let mut handles = Vec::new();

        self.for_each_chain(|is_h, chain| {
            if chain.iter().any(|&e| layout.is_boundary_edge(e)) { return; }
            let segments = layout.chain_segments(chain[0]);
            if segments.len() < 2 { return; }

            for seg in segments {
                let Some(offset) = layout.edges.get(&seg[0]).map(|e| e.offset) else { continue };
                let (lo, hi) = seg.iter().filter_map(|&e| layout.edge_extent(e))
                    .fold((f32::INFINITY, f32::NEG_INFINITY), |(lo, hi), (a, b)| (lo.min(a), hi.max(b)));
                let mid = (lo + hi) / 2.0;
                handles.push(if is_h {
                    ResolvedTwinHandle {
                        edge_id: seg[0],
                        x:      ox + mid    * sw,
                        y:      oy + offset * sh,
                        length: (hi - lo)   * sw,
                        axis:   SplitAxis::Horizontal,
                    }
                } else {
                    ResolvedTwinHandle {
                        edge_id: seg[0],
                        x:      ox + offset * sw,
                        y:      oy + mid    * sh,
                        length: (hi - lo)   * sh,
                        axis:   SplitAxis::Vertical,
                    }
                });
            }
        });

        handles
    }

    // -----------------------------------------------------------------------
    // Gap inset in canvas px for a face
    // -----------------------------------------------------------------------

    fn gap_inset_px(&self, face_id: FaceId) -> EdgeInsets {
        let layout = self.layout;
        let mm_px  = self.mm_to_px;
        let face   = match layout.faces.get(&face_id) { Some(f) => f, None => return EdgeInsets::default() };

        let top    = layout.edges.get(&face.top_edge_id)   .map(|e| e.half_gap * mm_px).unwrap_or(0.0);
        let bottom = layout.edges.get(&face.bottom_edge_id).map(|e| e.half_gap * mm_px).unwrap_or(0.0);
        let left   = layout.edges.get(&face.left_edge_id)  .map(|e| e.half_gap * mm_px).unwrap_or(0.0);
        let right  = layout.edges.get(&face.right_edge_id) .map(|e| e.half_gap * mm_px).unwrap_or(0.0);

        EdgeInsets { top, bottom, left, right }
    }
}

// ---------------------------------------------------------------------------
// Coordinate utility
// ---------------------------------------------------------------------------

fn norm_to_px(nx: f32, ny: f32, nw: f32, nh: f32, root: Rect) -> Rect {
    Rect::new(root.x + nx * root.w, root.y + ny * root.h, nw * root.w, nh * root.h)
}

// ---------------------------------------------------------------------------
// PDF helpers (mm-coordinate variants)
// ---------------------------------------------------------------------------

pub fn resolve_frames_mm(
    layout: &GridLayout,
    spread_w_mm: f32,
    spread_h_mm: f32,
    bleed_mm: f32,
) -> Vec<(FaceId, Rect)> {
    let root = Rect::new(
        -bleed_mm,
        -bleed_mm,
        spread_w_mm + 2.0 * bleed_mm,
        spread_h_mm + 2.0 * bleed_mm,
    );
    GridResolver::new(layout, &[], 1.0)
        .resolve_frames(root)
        .into_iter()
        .map(|f| (f.id, f.rect))
        .collect()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(any(test, all(target_arch = "wasm32", feature = "wasm-test")))]
pub(crate) mod test_impls {
    use super::*;
    use crate::grid_layout::GridLayout;

    fn root() -> Rect { Rect::new(0.0, 0.0, 1000.0, 500.0) }

    pub fn single_room_produces_one_frame() {
        let layout = GridLayout::new();
        let r = GridResolver::new(&layout, &[], 1.0);
        let frames = r.resolve_frames(root());
        assert_eq!(frames.len(), 1);
        let frame = &frames[0];
        assert_eq!(frame.rect.x, 0.0);
        assert_eq!(frame.rect.y, 0.0);
        assert_eq!(frame.rect.w, 1000.0);
        assert_eq!(frame.rect.h, 500.0);
    }

    pub fn h_split_produces_two_frames_and_one_divider() {
        let mut layout = GridLayout::new();
        let f0 = layout.faces.keys().copied().next().unwrap();
        layout.split_face(f0, 0.5, crate::layout::SplitAxis::Horizontal).unwrap();
        let r = GridResolver::new(&layout, &[], 1.0);
        let frames   = r.resolve_frames(root());
        let dividers = r.resolve_dividers(root());
        assert_eq!(frames.len(), 2, "expected 2 frames");
        let interior: Vec<_> = dividers.iter().filter(|d| !d.is_boundary).collect();
        assert_eq!(interior.len(), 1, "expected 1 interior divider");
        let d = &interior[0];
        assert!((d.y - 250.0).abs() < 1.0, "H-divider y should be 250 px, got {}", d.y);
        assert_eq!(d.axis, SplitAxis::Horizontal);
    }

    pub fn gap_shrinks_frame_rect() {
        let mut layout = GridLayout::new();
        let f0 = layout.faces.keys().copied().next().unwrap();
        layout.split_face(f0, 0.5, crate::layout::SplitAxis::Horizontal).unwrap();

        let interior_eid = layout.edges.values()
            .find(|e| e.orientation == Orientation::Horizontal && !e.is_boundary)
            .map(|e| e.id)
            .unwrap();
        layout.set_half_gap(interior_eid, 2.0);
        if let Some(twin_id) = layout.twin(interior_eid) {
            layout.set_half_gap(twin_id, 2.0);
        }

        // mm_to_px=10 → half_gap_px=20
        let r = GridResolver::new(&layout, &[], 10.0);
        let frames = r.resolve_frames(root());
        assert_eq!(frames.len(), 2);
        let top = frames.iter().find(|f| f.rect.y < 10.0).unwrap();
        assert!((top.rect.h - 230.0).abs() < 1.0, "top h = {} (expected 230)", top.rect.h);
    }

    /// Horizontal segment handles as (x, y), in order along the divider.
    fn h_handles(layout: &GridLayout) -> Vec<(f32, f32)> {
        let mut hs: Vec<(f32, f32)> = GridResolver::new(layout, &[], 1.0)
            .resolve_twin_handles(root()).iter()
            .filter(|h| h.axis == SplitAxis::Horizontal)
            .map(|h| (h.x, h.y))
            .collect();
        hs.sort_by(|a, b| a.0.total_cmp(&b.0));
        hs
    }

    fn at(hs: &[(f32, f32)], xs: &[f32]) -> bool {
        hs.len() == xs.len()
            && hs.iter().zip(xs).all(|(&(hx, hy), &x)| (hx - x).abs() < 1.0 && (hy - 250.0).abs() < 1.0)
    }

    /// A 2×2 grid with its four quadrants, `top_left`, `top_right`, `bottom_left`, `bottom_right`.
    fn two_by_two() -> (GridLayout, [FaceId; 4]) {
        use crate::layout::SplitAxis::{Horizontal, Vertical};
        let mut layout = GridLayout::new();
        let tl = layout.faces.keys().copied().next().unwrap();
        let tr = layout.split_face(tl, 0.5, Vertical).unwrap();
        let bl = layout.split_face(tl, 0.5, Horizontal).unwrap();
        let br = layout.split_face(tr, 0.5, Horizontal).unwrap();
        (layout, [tl, tr, bl, br])
    }

    /// 2×2 grid, then the bottom-left quadrant split vertically: the T-junction
    /// comes from below only, so the left segment is the top-left edge and the
    /// two halves facing it, and both segments keep one handle each.
    pub fn twin_handles_survive_t_junction_in_chain() {
        let (mut layout, [tl, _, bl, _]) = two_by_two();
        let before = h_handles(&layout);
        assert!(at(&before, &[250.0, 750.0]), "2×2 handles: {before:?}");

        layout.split_face(bl, 0.25, crate::layout::SplitAxis::Vertical).unwrap();
        let after = h_handles(&layout);
        assert!(at(&after, &[250.0, 750.0]), "handles after the T-junction: {after:?}");

        // Dragging the left segment moves its three edges together.
        let seg = layout.segment_edges(layout.faces[&tl].bottom_edge_id);
        assert_eq!(seg.len(), 3, "T-junction segment edges: {seg:?}");
    }

    /// Past a crossing, splits at 0.8 above and 0.7 below overhang each other:
    /// no crossing between them, so the right side is one segment of four edges.
    pub fn overhanging_edges_between_crossings_form_one_segment() {
        use crate::layout::SplitAxis::Vertical;
        let (mut layout, [_, tr, _, br]) = two_by_two();
        layout.split_face(tr, 0.8, Vertical).unwrap();
        layout.split_face(br, 0.7, Vertical).unwrap();
        let hs = h_handles(&layout);
        assert!(at(&hs, &[250.0, 750.0]), "handles: {hs:?}");
        assert_eq!(layout.segment_edges(layout.faces[&tr].bottom_edge_id).len(), 4);
    }

    /// Two rows split at different points: the middle divider's T-junctions
    /// overhang each other and nothing crosses it, so it is one segment and
    /// gets no segment handles.
    pub fn no_twin_handles_for_overhanging_t_junctions() {
        use crate::layout::SplitAxis::{Horizontal, Vertical};
        let mut layout = GridLayout::new();
        let top = layout.faces.keys().copied().next().unwrap();
        let bottom = layout.split_face(top, 0.5, Horizontal).unwrap();
        layout.split_face(top, 0.5, Vertical).unwrap();
        layout.split_face(bottom, 0.25, Vertical).unwrap();
        let hs = h_handles(&layout);
        assert!(hs.is_empty(), "unexpected handles: {hs:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::test_impls as t;
    #[test] fn single_room_produces_one_frame() { t::single_room_produces_one_frame(); }
    #[test] fn h_split_produces_two_frames_and_one_divider() { t::h_split_produces_two_frames_and_one_divider(); }
    #[test] fn gap_shrinks_frame_rect() { t::gap_shrinks_frame_rect(); }
    #[test] fn twin_handles_survive_t_junction_in_chain() { t::twin_handles_survive_t_junction_in_chain(); }
    #[test] fn overhanging_edges_between_crossings_form_one_segment() { t::overhanging_edges_between_crossings_form_one_segment(); }
    #[test] fn no_twin_handles_for_overhanging_t_junctions() { t::no_twin_handles_for_overhanging_t_junctions(); }
}
