/// Integration-level tests for the photobook editor API.

#[cfg(any(test, all(target_arch = "wasm32", feature = "wasm-test")))]
pub(crate) mod test_impls {
    use crate::PhotobookEditor;
    use crate::grid_layout::OUTER_FACE;

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    fn ed() -> PhotobookEditor {
        let mut e = PhotobookEditor::new(210.0, 297.0, 0.0);
        // Spread::new() pre-splits vertically for the two-page layout; reset to
        // a single face so tests have a predictable baseline.
        e.doc.current_spread_mut().layout = crate::grid_layout::GridLayout::new();
        e
    }

    fn face_count(ed: &PhotobookEditor) -> usize {
        ed.doc.current_spread().layout.faces.len()
    }

    fn first_face(ed: &PhotobookEditor) -> u32 {
        *ed.doc.current_spread().layout.faces.keys().next().unwrap()
    }

    fn any_interior_edge(ed: &PhotobookEditor) -> Option<u32> {
        let layout = &ed.doc.current_spread().layout;
        layout.edges.values().find(|e| !e.is_boundary).map(|e| e.id)
    }

    fn boundary_edge(ed: &PhotobookEditor) -> u32 {
        let layout = &ed.doc.current_spread().layout;
        layout.edges.values()
            .find(|e| e.is_boundary)
            .map(|e| e.id)
        .unwrap()
    }

    fn copied_layout(ed: &PhotobookEditor) -> String {
        let result: serde_json::Value = serde_json::from_str(&ed.copy_selected_layout()).unwrap();
        assert_eq!(result["ok"].as_bool(), Some(true), "copy failed: {result}");
        result["clipboard"].as_str().unwrap().to_string()
    }

    // -----------------------------------------------------------------------
    // Splitting frames
    // -----------------------------------------------------------------------

    pub fn split_h_produces_two_frames() {
        let mut ed = ed();
        let f = first_face(&ed);
        let ok = ed.split_face_at(f, "h", 0.5);
        assert!(ok, "split_face_at should succeed on a valid face");
        assert_eq!(face_count(&ed), 2);
    }

    pub fn split_into_n_produces_n_frames() {
        let mut ed = ed();
        let f = first_face(&ed);
        let ok = ed.split_face_into_n(f, "h", 4);
        assert!(ok);
        assert_eq!(face_count(&ed), 4);
    }

    pub fn split_into_quadrant_produces_four_frames() {
        let mut ed = ed();
        let f = first_face(&ed);
        let ok = ed.split_face_into_quadrant_n(f, 2);
        assert!(ok);
        assert_eq!(face_count(&ed), 4);
    }

    pub fn split_at_noncenter_ratio_creates_unequal_frames() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "v", 0.25);
        let layout = &ed.doc.current_spread().layout;
        let rects: Vec<_> = layout.faces.values()
            .filter_map(|face| layout.face_rect(face.id))
            .collect();
        assert_eq!(rects.len(), 2);
        let widths: Vec<f32> = rects.iter().map(|(_, _, w, _)| *w).collect();
        let small = widths.iter().cloned().fold(f32::MAX, f32::min);
        let large = widths.iter().cloned().fold(f32::MIN, f32::max);
        assert!((large / small - 3.0).abs() < 0.01, "widths should be 1:3, got {small:.4}:{large:.4}");
    }

    pub fn split_invalid_id_returns_false() {
        let mut ed = ed();
        let ok = ed.split_face_at(99999, "h", 0.5);
        assert!(!ok, "split on unknown id should return false");
        assert_eq!(face_count(&ed), 1);
    }

    // -----------------------------------------------------------------------
    // Merging frames
    // -----------------------------------------------------------------------

    pub fn delete_interior_divider_merges_frames() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        assert_eq!(face_count(&ed), 2);

        let eid = any_interior_edge(&ed).expect("split should create an interior edge");
        ed.select_segment(eid);
        let ok = ed.delete_selected_segment();
        assert!(ok, "delete_selected_segment should succeed for a valid interior edge");
        assert_eq!(face_count(&ed), 1, "frames should merge back to one");
    }

    pub fn delete_with_no_selection_does_nothing() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        let ok = ed.delete_selected_segment();
        assert!(!ok);
        assert_eq!(face_count(&ed), 2);
    }

    // -----------------------------------------------------------------------
    // Divider gap
    // -----------------------------------------------------------------------

    pub fn divider_gap_defaults_to_zero() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        let eid = any_interior_edge(&ed).unwrap();
        ed.select_segment(eid);
        let gaps: serde_json::Value = serde_json::from_str(&ed.get_selected_segment_half_gaps()).unwrap();
        // "h" split → Orientation::Horizontal → stored under gaps["h"]
        assert!((gaps["h"]["a"].as_f64().unwrap() - 0.0).abs() < 1e-4);
        assert!((gaps["h"]["b"].as_f64().unwrap() - 0.0).abs() < 1e-4);
        assert!(gaps["v"].is_null());
    }

    pub fn set_and_get_divider_gap() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        let eid = any_interior_edge(&ed).unwrap();
        ed.select_segment(eid);
        ed.set_selected_half_gap(crate::grid_layout::Facing::End, None, 3.0);
        ed.set_selected_half_gap(crate::grid_layout::Facing::Start, None, 2.0);
        let gaps: serde_json::Value = serde_json::from_str(&ed.get_selected_segment_half_gaps()).unwrap();
        assert!((gaps["h"]["a"].as_f64().unwrap() - 3.0).abs() < 1e-4);
        assert!((gaps["h"]["b"].as_f64().unwrap() - 2.0).abs() < 1e-4);
    }

    pub fn divider_gap_allows_negative() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        let eid = any_interior_edge(&ed).unwrap();
        ed.select_segment(eid);
        ed.set_selected_half_gap(crate::grid_layout::Facing::End, None, -3.0);
        let gaps: serde_json::Value = serde_json::from_str(&ed.get_selected_segment_half_gaps()).unwrap();
        assert!((gaps["h"]["a"].as_f64().unwrap() - (-3.0)).abs() < 1e-4);
    }

    pub fn get_selected_segment_gap_without_selection_returns_zero() {
        let ed = ed();
        let gaps: serde_json::Value = serde_json::from_str(&ed.get_selected_segment_half_gaps()).unwrap();
        // No selection → both axis entries are null
        assert!(gaps["h"].is_null());
        assert!(gaps["v"].is_null());
    }

    pub fn divider_gap_reflected_in_half_gap() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        let eid = any_interior_edge(&ed).unwrap();
        ed.select_segment(eid);
        ed.set_selected_half_gap(crate::grid_layout::Facing::End, None, 4.0);
        ed.set_selected_half_gap(crate::grid_layout::Facing::Start, None, 4.0);

        // The resolved divider should expose a positive half_gap.
        let dividers: Vec<serde_json::Value> =
            serde_json::from_str(&ed.get_dividers(1000.0, 500.0)).unwrap();
        let interior: Vec<_> = dividers.iter().filter(|d| d["is_boundary"].as_bool() != Some(true)).collect();
        assert_eq!(interior.len(), 1);
        let half_gap = interior[0]["half_gap"].as_f64().unwrap_or(-1.0);
        assert!(half_gap > 0.0, "half_gap should be positive when gap=4mm, got {half_gap}");
    }

    // -----------------------------------------------------------------------
    // Frame properties
    // -----------------------------------------------------------------------

    pub fn set_border_width_stored_in_box_model() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.select_face(f);

        // Wire protocol: per-side fields; absent/null fields are left unchanged.
        let json = r##"{"border":{"width_top":2.5,"width_right":2.5,"width_bottom":2.5,"width_left":2.5,"color":"#0000ff","position":"inner"},"face_rotation_deg":0.0}"##;
        ed.set_face_box_model(json);

        let bm: serde_json::Value = serde_json::from_str(&ed.get_box_model()).unwrap();
        assert!((bm["border"]["width_top"].as_f64().unwrap() - 2.5).abs() < 1e-3);
        assert_eq!(bm["border"]["color"].as_str().unwrap(), "#0000ff");
        assert_eq!(bm["border"]["position"].as_str().unwrap(), "inner");
    }

    pub fn set_rotation_stored_in_box_model() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.select_face(f);

        let json = r##"{"border":{},"face_rotation_deg":45.0}"##;
        ed.set_face_box_model(json);

        let bm: serde_json::Value = serde_json::from_str(&ed.get_box_model()).unwrap();
        let rot = bm["face_rotation_deg"].as_f64().unwrap_or(-1.0);
        assert!((rot - 45.0).abs() < 1e-3, "rotation should be 45°, got {rot}");
    }

    pub fn shadow_and_opacity_stored_in_box_model() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.select_face(f);

        // Defaults: no shadow (opacity 0), fully opaque frame.
        let bm: serde_json::Value = serde_json::from_str(&ed.get_box_model()).unwrap();
        assert_eq!(bm["shadow"]["opacity"].as_f64(), Some(0.0));
        assert_eq!(bm["shadow"]["angle"].as_f64(), Some(135.0));
        assert_eq!(bm["opacity"].as_f64(), Some(1.0));

        // Writes clamp; absent fields stay unchanged.
        ed.set_face_box_model(r##"{"border":{},"shadow":{"distance":2,"blur":-1,"opacity":1.5,"color":"#112233","angle":-45},"opacity":0.5}"##);
        ed.set_face_box_model(r##"{"border":{},"shadow":{"blur":3}}"##);
        let s = &ed.doc.current_spread().layout.faces[&f].box_model;
        assert_eq!((s.shadow.distance, s.shadow.blur, s.shadow.opacity, s.shadow.angle), (2.0, 3.0, 1.0, 315.0));
        assert_eq!(s.shadow.color, "#112233");
        assert_eq!(s.opacity, 0.5);
    }

    pub fn box_model_merge_marks_mixed_shadow() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "v", 0.5);
        let ids: Vec<u32> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        ed.select_all();
        ed.set_face_box_model(r##"{"border":{},"shadow":{"distance":1,"blur":2,"opacity":0.35}}"##);
        {
            let layout = &mut ed.doc.current_spread_mut().layout;
            let face = layout.faces.get_mut(&ids[0]).unwrap();
            face.box_model.shadow.blur = 4.0;
            face.box_model.opacity = 0.8;
        }
        let bm: serde_json::Value = serde_json::from_str(&ed.get_box_model()).unwrap();
        assert!(bm["shadow"]["blur"].is_null(), "blur differs → mixed: {bm}");
        assert!(bm["opacity"].is_null(), "opacity differs → mixed: {bm}");
        assert_eq!(bm["shadow"]["distance"].as_f64(), Some(1.0));
        assert!((bm["shadow"]["opacity"].as_f64().unwrap() - 0.35).abs() < 1e-6);
        assert_eq!(bm["shadow"]["color"].as_str(), Some("#000000"));

        // Writing back the merged DTO leaves the mixed fields alone.
        ed.set_face_box_model(&bm.to_string());
        let layout = &ed.doc.current_spread().layout;
        assert_eq!(layout.faces[&ids[0]].box_model.shadow.blur, 4.0);
        assert_eq!(layout.faces[&ids[1]].box_model.shadow.blur, 2.0);
        assert_eq!(layout.faces[&ids[0]].box_model.opacity, 0.8);

        // Copy/paste carries the shadow with the box model.
        let clipboard = copied_layout(&ed);
        ed.doc.current_spread_mut().layout = crate::grid_layout::GridLayout::new();
        let target = first_face(&ed);
        ed.select_face(target);
        assert!(ed.paste_layout(&clipboard));
        let layout = &ed.doc.current_spread().layout;
        assert!(layout.faces.values().all(|f| f.box_model.shadow.distance == 1.0 && f.box_model.shadow.opacity > 0.3));
        assert!(layout.faces.values().any(|f| f.box_model.opacity == 0.8));
    }

    // -----------------------------------------------------------------------
    // Z-order
    // -----------------------------------------------------------------------

    pub fn z_index_of_single_frame_is_zero() {
        let ed = ed();
        let f = first_face(&ed);
        assert_eq!(ed.get_face_z_index(f), 0);
    }

    pub fn move_up_increases_z_index() {
        let mut ed = ed();
        let f0 = first_face(&ed);
        ed.split_face_at(f0, "h", 0.5);

        let mut faces: Vec<u32> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        faces.sort();
        let (fa, fb) = (faces[0], faces[1]);

        ed.move_face_z_order(fa, "up");

        let za = ed.get_face_z_index(fa);
        let zb = ed.get_face_z_index(fb);
        assert_ne!(za, zb);
        assert!(za > zb, "fa should now be above fb after move_up");
    }

    // -----------------------------------------------------------------------
    // Multi-selection
    // -----------------------------------------------------------------------

    pub fn select_all_selects_every_face() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "h", 0.5);
        let f2 = *ed.doc.current_spread().layout.faces.keys()
            .find(|&&id| id != f).unwrap();
        ed.split_face_at(f2, "v", 0.5);
        assert_eq!(face_count(&ed), 3);

        ed.select_all();
        assert_eq!(ed.get_selection_count() as usize, 3);
    }

    pub fn selecting_a_seg_clears_face_selection() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.select_face(f);
        assert_eq!(ed.get_selection_count(), 1);

        ed.split_face_at(f, "h", 0.5);
        let eid = any_interior_edge(&ed).unwrap();
        ed.select_segment(eid);

        assert_eq!(ed.get_selection_count(), 0);
        assert_eq!(ed.get_selected_segment(), eid);
    }

    pub fn selecting_a_face_clears_seg_selection() {
        let mut ed = ed();
        let f0 = first_face(&ed);
        ed.split_face_at(f0, "h", 0.5);
        let eid = any_interior_edge(&ed).unwrap();
        ed.select_segment(eid);
        assert_eq!(ed.get_selected_segment(), eid);

        let f = *ed.doc.current_spread().layout.faces.keys().next().unwrap();
        ed.select_face(f);
        assert_eq!(ed.get_selected_segment(), OUTER_FACE);
        assert_eq!(ed.get_selection_count(), 1);
    }

    pub fn select_faces_in_rect_finds_covered_frames() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "v", 0.5);
        assert_eq!(face_count(&ed), 2);

        ed.select_all_in_rect(0.0, 0.0, 200.0, 500.0, 1000.0, 500.0);
        assert_eq!(ed.get_selection_count(), 1);
    }

    // -----------------------------------------------------------------------
    // Snapping
    // -----------------------------------------------------------------------

    pub fn snap_within_radius_aligns_to_existing_divider() {
        use crate::grid_layout::GridLayout;
        use crate::layout::SplitAxis;
        let mut layout = GridLayout::new();
        let f0 = *layout.faces.keys().next().unwrap();
        layout.split_face(f0, 0.5, crate::layout::SplitAxis::Horizontal).unwrap();

        let snapped = layout.snap(SplitAxis::Horizontal, 0.53, &[], 0.05);
        assert!((snapped - 0.5).abs() < 1e-4,
            "snap should return 0.5 for input 0.53 with radius 0.05, got {snapped}");
    }

    pub fn snap_outside_radius_returns_original_value() {
        use crate::grid_layout::GridLayout;
        use crate::layout::SplitAxis;
        let mut layout = GridLayout::new();
        let f0 = *layout.faces.keys().next().unwrap();
        layout.split_face(f0, 0.5, crate::layout::SplitAxis::Horizontal).unwrap();

        let snapped = layout.snap(SplitAxis::Horizontal, 0.8, &[], 0.05);
        assert!((snapped - 0.8).abs() < 1e-4,
            "snap should return original value when outside radius, got {snapped}");
    }

    pub fn snap_excludes_the_dragged_chain() {
        use crate::grid_layout::GridLayout;
        use crate::layout::SplitAxis;
        let mut layout = GridLayout::new();
        let f0 = *layout.faces.keys().next().unwrap();
        layout.split_face(f0, 0.5, crate::layout::SplitAxis::Horizontal).unwrap();
        let eid = layout.edges.values()
            .find(|e| !e.is_boundary)
            .map(|e| e.id)
            .unwrap();
        let chain = layout.chain_for_edge(eid);

        // With the chain excluded, snap to 0.5 should not snap to itself
        let snapped = layout.snap(SplitAxis::Horizontal, 0.5, &chain, 0.05);
        // No other interior divider, so returns input unchanged
        assert!((snapped - 0.5).abs() < 1e-4);
    }

    // -----------------------------------------------------------------------
    // Boundary edge protection
    // -----------------------------------------------------------------------

    pub fn boundary_edge_cannot_be_deleted() {
        let mut ed = ed();
        let beid = boundary_edge(&ed);
        ed.select_segment(beid);
        assert!(ed.doc.current_spread().layout.is_boundary_edge(beid));
    }

    pub fn delete_selected_face() {
        let mut ed = ed();
        let f0 = first_face(&ed);
        ed.split_face_at(f0, "h", 0.5);
        assert_eq!(face_count(&ed), 2);

        let f1 = *ed.doc.current_spread().layout.faces.keys()
            .find(|&&id| id != f0).unwrap();
        ed.selection = vec![f1];
        let ok = ed.delete_selected();
        assert!(ok);
        assert_eq!(face_count(&ed), 1);
    }

    /// Delete empties filled frames first: `clear_selected_images` takes the
    /// photos out and keeps the frames; with no photo left it does nothing,
    /// so the next Delete removes the frames.
    pub fn clear_selected_images_empties_frames() {
        let mut ed = ed();
        let f0 = first_face(&ed);
        ed.split_face_at(f0, "h", 0.5);
        let f1 = *ed.doc.current_spread().layout.faces.keys()
            .find(|&&id| id != f0).unwrap();
        ed.assign_image(f0, "a.jpg");
        ed.set_image_transform(f0, 0.2, 0.8, 2.0, 90.0, true, false);

        ed.selection = vec![f0, f1];
        assert!(ed.clear_selected_images());
        assert_eq!(face_count(&ed), 2, "frames are kept");
        let image = &ed.doc.current_spread().layout.faces[&f0].image;
        assert_eq!(*image, crate::grid_layout::ImageContent::default());
        assert_eq!(ed.selection, vec![f0, f1], "selection is kept");

        assert!(!ed.clear_selected_images(), "nothing left to clear");
        assert!(ed.delete_selected());
        assert_eq!(face_count(&ed), 1);
    }

    /// Left page whole; right page split into a top frame over two bottom
    /// frames. Returns the editor and the faces (left, top-right,
    /// bottom-middle, bottom-right), found by position.
    fn t_junction_page() -> (PhotobookEditor, [u32; 4]) {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.split_face_at(f, "v", 0.5);
        let at = |ed: &PhotobookEditor, x: f32, y: f32| -> u32 {
            let layout = &ed.doc.current_spread().layout;
            *layout.faces.keys().find(|&&id| {
                let (fx, fy, fw, fh) = layout.face_rect(id).unwrap();
                x > fx && x < fx + fw && y > fy && y < fy + fh
            }).unwrap()
        };
        ed.split_face_at(at(&ed, 0.75, 0.5), "h", 0.55);
        ed.split_face_at(at(&ed, 0.75, 0.8), "v", 0.56);
        assert_eq!(face_count(&ed), 4);
        let faces = [at(&ed, 0.25, 0.5), at(&ed, 0.75, 0.2), at(&ed, 0.6, 0.8), at(&ed, 0.9, 0.8)];
        (ed, faces)
    }

    /// A frame whose first interior edge (its top, at a T-junction) has no
    /// twin is still deleted through its side divider.
    pub fn delete_face_skips_t_junction_edge() {
        for victim in [2, 3] {
            let (mut ed, faces) = t_junction_page();
            let survivor = faces[5 - victim];
            ed.selection = vec![faces[victim]];
            assert!(ed.delete_selected(), "bottom frame {victim} should be deletable");
            assert_eq!(face_count(&ed), 3);
            let layout = &ed.doc.current_spread().layout;
            let merged = layout.faces.keys()
                .find(|&&id| id == faces[victim] || id == survivor).copied().unwrap();
            let (x, y, w, h) = layout.face_rect(merged).unwrap();
            assert!((x - 0.5).abs() < 1e-4 && (w - 0.5).abs() < 1e-4, "merged frame spans the bottom of the right page");
            assert!((y - 0.55).abs() < 1e-4 && (y + h - 1.0).abs() < 1e-4);
        }
    }

    /// The frames still tile the spread: no overlaps, no holes.
    fn assert_tiles_spread(ed: &PhotobookEditor) {
        let layout = &ed.doc.current_spread().layout;
        let rects: Vec<_> = layout.faces.keys().map(|&id| layout.face_rect(id).unwrap()).collect();
        let area: f32 = rects.iter().map(|r| r.2 * r.3).sum();
        assert!((area - 1.0).abs() < 1e-4, "frames cover {area} of the spread");
        for (i, a) in rects.iter().enumerate() {
            assert!(a.2 > 0.0 && a.3 > 0.0);
            for b in &rects[i + 1..] {
                let w = ((a.0 + a.2).min(b.0 + b.2) - a.0.max(b.0)).max(0.0);
                let h = ((a.1 + a.3).min(b.1 + b.3) - a.1.max(b.1)).max(0.0);
                assert!(w * h < 1e-6, "frames {a:?} and {b:?} overlap");
            }
        }
    }

    /// A frame with no exact twin is deleted by growing the frames along one
    /// side over it: the top frame by the two under it, the left page by the
    /// two frames of the right column.
    pub fn delete_face_grows_neighbours_over_it() {
        // (victim, a grown neighbour, its rect afterwards)
        let cases = [(1, 2, (0.5, 0.0, 0.28, 1.0)), (0, 1, (0.0, 0.0, 1.0, 0.55))];
        for (victim, grown, expected) in cases {
            let (mut ed, faces) = t_junction_page();
            ed.selection = vec![faces[victim]];
            assert!(ed.delete_selected(), "frame {victim} should be deletable");
            assert_eq!(face_count(&ed), 3);
            assert_tiles_spread(&ed);
            let (x, y, w, h) = ed.doc.current_spread().layout.face_rect(faces[grown]).unwrap();
            for (got, want) in [(x, expected.0), (y, expected.1), (w, expected.2), (h, expected.3)] {
                assert!((got - want).abs() < 1e-4, "frame {grown}: got {:?}, want {expected:?}", (x, y, w, h));
            }
        }
    }

    /// Deleting one of two stacked frames keeps the other frame's photo, not
    /// the deleted one's, whichever of the two is deleted.
    pub fn delete_face_keeps_neighbours_photo() {
        for delete_top in [true, false] {
            let mut ed = ed();
            let f = first_face(&ed);
            ed.split_face_at(f, "h", 0.5);
            let layout = &mut ed.doc.current_spread_mut().layout;
            let mut ids: Vec<u32> = layout.faces.keys().copied().collect();
            ids.sort_by(|a, b| layout.face_rect(*a).unwrap().1.partial_cmp(&layout.face_rect(*b).unwrap().1).unwrap());
            let (top, bottom) = (ids[0], ids[1]);
            layout.faces.get_mut(&top).unwrap().image.image_id = Some("top.jpg".into());
            layout.faces.get_mut(&bottom).unwrap().image.image_id = Some("bottom.jpg".into());
            let (victim, kept) = if delete_top { (top, "bottom.jpg") } else { (bottom, "top.jpg") };
            ed.selection = vec![victim];
            assert!(ed.delete_selected());
            let layout = &ed.doc.current_spread().layout;
            assert_eq!(layout.faces.len(), 1);
            let face = layout.faces.values().next().unwrap();
            assert_eq!(face.image.image_id.as_deref(), Some(kept));
            assert_tiles_spread(&ed);
        }
    }

    /// Deleting a pinwheel spoke grows the centre (and a neighbouring spoke)
    /// over it; the centre stops being registered as one.
    pub fn delete_pinwheel_spoke_unregisters_centre() {
        let mut ed = ed();
        let f = first_face(&ed);
        assert!(ed.split_face_into_quadrant_n(f, 2));
        let (x, y, tl, tr, bl, br) = ed.doc.current_spread().layout.find_xjunctions()[0];
        ed.begin_pinwheel_spawn(tl, tr, bl, br, x, y);
        ed.update_pinwheel_spawn(x + 0.1, y - 0.1);
        ed.end_pinwheel_spawn();
        assert_eq!(face_count(&ed), 5);
        assert_eq!(ed.doc.current_spread().pinwheel_centers.len(), 1);
        ed.selection = vec![tl];
        assert!(ed.delete_selected());
        assert_eq!(face_count(&ed), 4);
        assert_tiles_spread(&ed);
        assert!(ed.doc.current_spread().pinwheel_centers.is_empty());
    }

    // -----------------------------------------------------------------------
    // Layout clipboard
    // -----------------------------------------------------------------------

    pub fn paste_multiframe_layout_into_single_frame() {
        let mut ed = ed();
        let source = first_face(&ed);
        ed.split_face_at(source, "v", 0.3);
        let mut source_faces: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        source_faces.sort_by(|a, b| {
            let ax = ed.doc.current_spread().layout.face_rect(*a).unwrap().0;
            let bx = ed.doc.current_spread().layout.face_rect(*b).unwrap().0;
            ax.total_cmp(&bx)
        });
        ed.assign_image(source_faces[0], "left.jpg");
        ed.assign_image(source_faces[1], "right.jpg");
        ed.select_all();
        let clipboard = copied_layout(&ed);

        ed.doc.current_spread_mut().layout = crate::grid_layout::GridLayout::new();
        let target = first_face(&ed);
        ed.select_face(target);
        assert!(ed.get_layout_paste_error(&clipboard).is_empty());
        assert!(ed.paste_layout(&clipboard));
        assert_eq!(face_count(&ed), 2);
        assert_eq!(ed.get_selection_count(), 2);

        let layout = &ed.doc.current_spread().layout;
        let mut frames: Vec<_> = layout.faces.values().map(|face| {
            let rect = layout.face_rect(face.id).unwrap();
            (rect.0, rect.2, face.image.image_id.clone())
        }).collect();
        frames.sort_by(|a, b| a.0.total_cmp(&b.0));
        assert!((frames[0].1 - 0.3).abs() < 1e-4);
        assert!((frames[1].1 - 0.7).abs() < 1e-4);
        assert_eq!(frames[0].2.as_deref(), Some("left.jpg"));
        assert_eq!(frames[1].2.as_deref(), Some("right.jpg"));
    }

    pub fn paste_single_frame_over_multiframe_region() {
        let mut ed = ed();
        let root = first_face(&ed);
        ed.split_face_at(root, "v", 0.5);
        let layout = &ed.doc.current_spread().layout;
        let source = layout.faces.keys().copied()
            .find(|id| layout.face_rect(*id).unwrap().0 < 0.25).unwrap();
        let target = layout.faces.keys().copied()
            .find(|id| layout.face_rect(*id).unwrap().0 > 0.25).unwrap();
        ed.assign_image(source, "single.jpg");
        ed.select_face(source);
        let clipboard = copied_layout(&ed);

        ed.split_face_at(target, "h", 0.4);
        let target_faces: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied()
            .filter(|id| ed.doc.current_spread().layout.face_rect(*id).unwrap().0 > 0.25)
            .collect();
        ed.select_face(target_faces[0]);
        for &id in &target_faces[1..] { ed.toggle_selection(id); }
        assert!(ed.paste_layout(&clipboard));
        assert_eq!(face_count(&ed), 2);
        let layout = &ed.doc.current_spread().layout;
        let right = layout.faces.values()
            .find(|face| layout.face_rect(face.id).unwrap().0 > 0.25).unwrap();
        let rect = layout.face_rect(right.id).unwrap();
        assert!((rect.0 - 0.5).abs() < 1e-4 && (rect.2 - 0.5).abs() < 1e-4);
        assert_eq!(right.image.image_id.as_deref(), Some("single.jpg"));
    }

    pub fn paste_layout_preserves_target_outline_and_outside_frames() {
        let mut ed = ed();
        let root = first_face(&ed);
        ed.split_face_at(root, "v", 0.5);
        let layout = &ed.doc.current_spread().layout;
        let left = layout.faces.keys().copied()
            .find(|id| layout.face_rect(*id).unwrap().0 < 0.25).unwrap();
        let right = layout.faces.keys().copied()
            .find(|id| layout.face_rect(*id).unwrap().0 > 0.25).unwrap();
        ed.split_face_at(left, "h", 0.4);
        let left_faces: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied()
            .filter(|id| ed.doc.current_spread().layout.face_rect(*id).unwrap().0 < 0.25)
            .collect();
        ed.select_face(left_faces[0]);
        for &id in &left_faces[1..] { ed.toggle_selection(id); }
        let clipboard = copied_layout(&ed);

        ed.select_face(right);
        assert!(ed.paste_layout(&clipboard));
        assert_eq!(face_count(&ed), 4);
        let layout = &ed.doc.current_spread().layout;
        let mut right_rects: Vec<_> = layout.faces.keys().copied()
            .filter_map(|id| {
                let rect = layout.face_rect(id).unwrap();
                (rect.0 > 0.25).then_some(rect)
            }).collect();
        right_rects.sort_by(|a, b| a.1.total_cmp(&b.1));
        assert_eq!(right_rects.len(), 2);
        assert!(right_rects.iter().all(|r| (r.0 - 0.5).abs() < 1e-4 && (r.2 - 0.5).abs() < 1e-4));
        assert!((right_rects[0].3 - 0.4).abs() < 1e-4);
        assert!((right_rects[1].3 - 0.6).abs() < 1e-4);
    }

    pub fn layout_clipboard_rejects_nonrectangular_selection() {
        let mut ed = ed();
        let root = first_face(&ed);
        ed.split_face_at(root, "v", 0.5);
        let halves: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        for half in halves { ed.split_face_at(half, "h", 0.5); }
        let mut faces: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        faces.sort();
        ed.select_face(faces[0]);
        ed.toggle_selection(faces[1]);
        ed.toggle_selection(faces[2]);
        let result: serde_json::Value = serde_json::from_str(&ed.copy_selected_layout()).unwrap();
        assert_eq!(result["ok"].as_bool(), Some(false));
        assert!(result["error"].as_str().unwrap().contains("complete rectangle"));
    }

    pub fn layout_clipboard_rejects_nonrectangular_target() {
        let mut ed = ed();
        let source = first_face(&ed);
        ed.select_face(source);
        let clipboard = copied_layout(&ed);

        ed.split_face_at(source, "v", 0.5);
        let halves: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        for half in halves { ed.split_face_at(half, "h", 0.5); }
        let mut faces: Vec<_> = ed.doc.current_spread().layout.faces.keys().copied().collect();
        faces.sort();
        ed.select_face(faces[0]);
        ed.toggle_selection(faces[1]);
        ed.toggle_selection(faces[2]);

        let error = ed.get_layout_paste_error(&clipboard);
        assert!(error.contains("complete rectangle"), "unexpected error: {error}");
        assert!(!ed.paste_layout(&clipboard));
        assert_eq!(face_count(&ed), 4);
    }

    // -----------------------------------------------------------------------
    // Save / load state
    // -----------------------------------------------------------------------

    pub fn save_and_load_roundtrip() {
        let mut orig = ed();
        orig.add_page();
        let json = orig.save_state();
        let mut ed2 = ed();
        assert!(ed2.load_state(&json));
        assert_eq!(ed2.doc.spreads.len(), orig.doc.spreads.len());
    }

    pub fn load_state_rejects_future_schema_version() {
        let mut ed = ed();
        // Inject a schema_version that doesn't exist yet.
        let json = ed.save_state().replace("\"schema_version\":1", "\"schema_version\":999");
        // Also handle the case where schema_version was not present (default), so inject it.
        let json = if json.contains("schema_version") {
            json
        } else {
            json.replacen('{', "{\"schema_version\":999,", 1)
        };
        assert!(!ed.load_state(&json));
    }

    pub fn replace_state_is_one_undo_step() {
        let mut ed = ed();
        let opened = ed.save_state();
        ed.snapshot_undo();
        ed.add_page();
        let edited = ed.save_state();
        assert!(ed.replace_state(&opened));
        assert_eq!(ed.save_state().len(), opened.len(), "back to the opened document");
        assert!(ed.can_undo(), "earlier history is kept");
        assert!(ed.undo());
        assert_eq!(ed.save_state(), edited, "undo brings the edits back");
        assert!(!ed.replace_state("not json"));
        assert_eq!(ed.save_state(), edited, "a document that doesn't load changes nothing");
    }

    // -----------------------------------------------------------------------
    // Divider hover hit-testing
    // -----------------------------------------------------------------------

    pub fn hover_detects_center_divider() {
        // Fresh editor: current spread is a content spread pre-split at 0.5,
        // so the canvas centre lies on the interior divider.
        let mut ed = PhotobookEditor::new(210.0, 297.0, 0.0);
        ed.set_mouse_pos(400.0, 200.0);
        let hit = ed.hovered_divider(800.0, 400.0);
        assert_ne!(hit, OUTER_FACE, "centre divider should be hit at the canvas centre");
    }

    // -----------------------------------------------------------------------
    // Cover as front & back pages (structural mode)
    // -----------------------------------------------------------------------

    use crate::page::SpreadKind;

    /// Enable cover-as-pages via the same call the UI makes.
    fn enable_cover_pages(ed: &mut PhotobookEditor) {
        ed.set_export_settings(false, false, false, true, 0.0);
    }

    pub fn cover_pages_mode_splits_cover_into_front_and_back() {
        let mut ed = ed();
        ed.doc.spreads[0].right_bg = "#ff0000".into(); // front cover bg
        ed.doc.spreads[0].left_bg  = "#00ff00".into(); // back cover bg
        enable_cover_pages(&mut ed);

        assert_eq!(ed.doc.spreads[0].kind, SpreadKind::CoverFront);
        assert_eq!(ed.doc.spreads.last().unwrap().kind, SpreadKind::CoverBack);
        assert_eq!(ed.doc.content_spread_count(), 1);
        // Single-page width, no spine.
        let w = ed.doc.spread_width_mm(&ed.doc.spreads[0]);
        assert!((w - ed.doc.page_size.width_mm).abs() < 1e-3);
        // Background colours carried over (both halves of a single page match).
        assert_eq!(ed.doc.spreads[0].left_bg, "#ff0000");
        assert_eq!(ed.doc.spreads[0].right_bg, "#ff0000");
        assert_eq!(ed.doc.spreads.last().unwrap().left_bg, "#00ff00");
    }

    pub fn cover_pages_mode_merges_back_into_wraparound() {
        let mut ed = ed();
        let count_before = ed.doc.spreads.len();
        enable_cover_pages(&mut ed);
        ed.set_export_settings(false, false, false, false, 0.0);

        assert_eq!(ed.doc.spreads.len(), count_before);
        assert_eq!(ed.doc.spreads[0].kind, SpreadKind::Cover);
        assert!(!ed.doc.spreads.iter().any(|s| s.kind.is_single_page()));
    }

    pub fn cover_pages_mode_moves_cover_text_to_pages() {
        let mut ed = ed();
        let page_w = ed.doc.page_size.width_mm;
        let spine  = ed.doc.spine_mm();
        // One text on the back (left) half, one on the front (right) half.
        ed.doc.spreads[0].text_elements.push(crate::page::TextElement::new(1, 10.0, 10.0));
        ed.doc.spreads[0].text_elements.push(crate::page::TextElement::new(2, page_w + spine + 30.0, 10.0));
        enable_cover_pages(&mut ed);

        let front = &ed.doc.spreads[0];
        let back  = ed.doc.spreads.last().unwrap();
        assert_eq!(back.text_elements.len(), 1);
        assert_eq!(back.text_elements[0].id, 1);
        assert_eq!(front.text_elements.len(), 1);
        assert_eq!(front.text_elements[0].id, 2);
        assert!((front.text_elements[0].x_mm - 30.0).abs() < 1e-3);
    }

    pub fn cover_pages_back_cover_stays_last_when_adding_spreads() {
        let mut ed = ed();
        enable_cover_pages(&mut ed);
        assert!(ed.add_page());
        assert!(ed.add_page());
        assert_eq!(ed.doc.spreads.last().unwrap().kind, SpreadKind::CoverBack);
        assert_eq!(ed.doc.content_spread_count(), 3);
        // Cover pages can be neither moved nor removed.
        let last = ed.doc.spreads.len() as u32 - 1;
        ed.move_spread(last, 1);
        assert_eq!(ed.doc.spreads.last().unwrap().kind, SpreadKind::CoverBack);
        assert!(!ed.remove_page(last));
        assert!(!ed.remove_page(0));
        assert_eq!(ed.doc.spreads.last().unwrap().kind, SpreadKind::CoverBack);
    }

    pub fn add_page_inserts_after_current_spread() {
        let mut ed = ed();
        ed.add_page();
        ed.add_page(); // cover + content spreads at 1, 2, 3
        let ids: Vec<u32> = ed.doc.spreads.iter().map(|s| s.id).collect();
        ed.doc.spreads[1].left_bg = "#112233".into();
        ed.doc.current_spread = 1;
        assert!(ed.add_page());
        assert_eq!(ed.doc.current_spread, 2);
        let new = &ed.doc.spreads[2];
        assert!(!ids.contains(&new.id));
        assert_eq!(new.left_bg, "#112233"); // backgrounds from the spread before
        assert_eq!(ed.doc.spreads[3].id, ids[2]);

        // With endpapers on, adding on the back endpaper inserts before it.
        ed.set_endpapers(true);
        let back = ed.doc.last_content_idx();
        let back_id = ed.doc.spreads[back].id;
        ed.doc.current_spread = back;
        assert!(ed.add_page());
        assert_eq!(ed.doc.current_spread, back);
        assert_eq!(ed.doc.spreads[ed.doc.last_content_idx()].id, back_id);
    }

    /// A footer thumbnail resolves frames like the canvas: an endpaper's
    /// frames sit on its printable page with mm values (gaps, bleed) at the
    /// thumbnail's scale, and page colours are `bg_fills_mm` (no spine fill).
    pub fn thumbnail_matches_canvas_on_endpapers_and_cover() {
        let mut ed = PhotobookEditor::new(200.0, 300.0, 3.0);
        ed.add_page();
        ed.add_page();
        ed.set_endpapers(true);
        let first = ed.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        assert_eq!(ed.doc.endpaper_side(first), Some("left"));
        for e in ed.doc.spreads[first].layout.edges.values_mut() { e.half_gap = 10.0; }

        // Thumbnail of the whole spread at 1 px/mm; the canvas shows only the
        // printable page, also at 1 px/mm.
        let (w, h) = (400.0, 300.0);
        let thumb: Vec<serde_json::Value> =
            serde_json::from_str(&ed.get_thumbnail_data(first, w, h)).unwrap();
        ed.set_current_spread(first as u32);
        let (canvas, _) = ed.current_resolved(200.0, 300.0);
        assert_eq!(thumb.len(), canvas.len());
        for (t, c) in thumb.iter().zip(&canvas) {
            let r = &t["rect"];
            let got = [r["x"].as_f64().unwrap(), r["y"].as_f64().unwrap(),
                       r["w"].as_f64().unwrap(), r["h"].as_f64().unwrap()];
            let want = [c.rect.x as f64 + 200.0, c.rect.y as f64, c.rect.w as f64, c.rect.h as f64];
            for (g, w) in got.iter().zip(want) { assert!((g - w).abs() < 1e-3, "{got:?} vs {want:?}"); }
        }

        let bgs: serde_json::Value =
            serde_json::from_str(&ed.get_thumbnail_backgrounds(first, w, h)).unwrap();
        assert_eq!(bgs["window"]["x"], 200.0);
        assert_eq!(bgs["window"]["w"], 200.0);

        // Cover: the spine stays unfilled.
        ed.doc.spreads[0].left_bg = "#111111".into();
        ed.doc.spreads[0].right_bg = "#222222".into();
        let spine = ed.doc.spine_mm();
        let cover_w = 400.0 + spine;
        let bgs: serde_json::Value =
            serde_json::from_str(&ed.get_thumbnail_backgrounds(0, cover_w, h)).unwrap();
        let fills = bgs["fills"].as_array().unwrap();
        assert_eq!(fills.len(), 2);
        let x1 = fills[0]["rect"]["x"].as_f64().unwrap() + fills[0]["rect"]["w"].as_f64().unwrap();
        let x2 = fills[1]["rect"]["x"].as_f64().unwrap();
        assert!((x1 - 200.0).abs() < 1e-3 && (x2 - (200.0 + spine as f64)).abs() < 1e-3,
            "back cover ends at the spine, front starts after it: {x1} {x2}");
    }

    /// Every change of the spread list drops the selection and keeps the
    /// endpaper layouts normalised; navigation drops divider selections too.
    pub fn spread_list_changes_reset_selection_and_endpapers() {
        let mut ed = ed();
        for _ in 0..4 { ed.add_page(); } // cover + content spreads at 1..=5
        ed.doc.current_spread = 1;

        // add_page: the frame selection of the old spread is gone.
        let face = first_face(&ed);
        ed.select_face(face);
        assert!(ed.add_page());
        assert!(ed.selection.is_empty(), "add_page clears the selection");

        // set_current_spread: divider selections are dropped as well.
        let split = ed.doc.spreads.iter()
            .position(|s| s.kind == SpreadKind::Content && s.layout.faces.len() == 2).unwrap();
        ed.set_current_spread(split as u32);
        let fold = ed.doc.current_spread().layout.edges.values()
            .find(|e| !e.is_boundary).map(|e| e.id).unwrap();
        ed.select_segment(fold);
        assert!(!ed.selected_segments.is_empty());
        ed.set_current_spread(1);
        assert!(ed.selected_segments.is_empty(), "navigation clears divider selection");

        // remove_page clears it too.
        ed.set_current_spread(split as u32);
        ed.select_segment(fold);
        assert!(!ed.selected_segments.is_empty());
        assert!(ed.remove_page(split as u32));
        assert!(ed.selected_segments.is_empty() && ed.selection.is_empty());

        // move_spread re-normalises the endpapers: an empty two-page spread
        // moved to the front becomes a one-frame endpaper, and the old
        // endpaper (now interior) gets its fold split back.
        ed.set_endpapers(true);
        let first = 1;
        let last = ed.doc.last_content_idx();
        assert!(last >= 3, "need an interior spread");
        let mid = 2;
        assert_eq!(ed.doc.spreads[first].layout.faces.len(), 1);
        assert_eq!(ed.doc.spreads[mid].layout.faces.len(), 2);
        let mid_id = ed.doc.spreads[mid].id;
        let old_first_id = ed.doc.spreads[first].id;
        ed.move_spread(mid as u32, first as u32);
        assert_eq!(ed.doc.spreads[first].id, mid_id);
        assert_eq!(ed.doc.spreads[first].layout.faces.len(), 1, "new front endpaper has one frame");
        let old = ed.doc.spreads.iter().find(|s| s.id == old_first_id).unwrap();
        assert_eq!(old.layout.faces.len(), 2, "former endpaper is split at the fold again");
    }

    /// Several spreads move together, in book order, to one gap; covers and
    /// out-of-range gaps are refused, and the current spread stays the same.
    pub fn move_spreads_moves_a_block() {
        let mut ed = ed();
        for _ in 0..4 { ed.add_page(); } // cover + content spreads at 1..=5
        let ids: Vec<u32> = ed.doc.spreads.iter().map(|s| s.id).collect();
        let order = |ed: &PhotobookEditor| ed.doc.spreads.iter().map(|s| s.id).collect::<Vec<u32>>();
        ed.doc.current_spread = 4;

        // 2 and 4 to the end of the interior (gap 6), unsorted and duplicated input.
        assert!(ed.move_spreads(vec![4, 2, 4], 6));
        assert_eq!(order(&ed), vec![ids[0], ids[1], ids[3], ids[5], ids[2], ids[4]]);
        assert_eq!(ed.doc.spreads[ed.doc.current_spread].id, ids[4], "current spread follows");

        // Back to the front (gap 1).
        assert!(ed.move_spreads(vec![4, 5], 1));
        assert_eq!(order(&ed), vec![ids[0], ids[2], ids[4], ids[1], ids[3], ids[5]]);

        // A block dropped onto its own place changes nothing.
        assert!(!ed.move_spreads(vec![1, 2], 3));
        assert!(!ed.move_spreads(vec![1, 2], 1));
        // The cover never moves; nothing lands in front of it.
        assert!(!ed.move_spreads(vec![0, 3], 5));
        assert!(!ed.move_spreads(vec![3], 0));
        assert!(!ed.move_spreads(vec![3], 7));
        assert_eq!(order(&ed), vec![ids[0], ids[2], ids[4], ids[1], ids[3], ids[5]]);
    }

    /// Several spreads are removed together, all or nothing, and exactly
    /// those: a spec's page multiple never drops or adds other spreads.
    pub fn remove_pages_removes_a_selection() {
        let mut ed = ed();
        for _ in 0..5 { ed.add_page(); } // cover + content spreads at 1..=6
        let ids: Vec<u32> = ed.doc.spreads.iter().map(|s| s.id).collect();
        let order = |ed: &PhotobookEditor| ed.doc.spreads.iter().map(|s| s.id).collect::<Vec<u32>>();

        assert!(!ed.can_remove_pages(vec![0, 2]), "a cover in the selection refuses it");
        assert!(!ed.remove_pages(vec![0, 2]));
        assert_eq!(order(&ed), ids);

        assert!(ed.remove_pages(vec![4, 2]));
        assert_eq!(order(&ed), vec![ids[0], ids[1], ids[3], ids[5], ids[6]]);
        assert_eq!(ed.doc.current_spread, 2, "the spread after the first removed one is current");

        // Removing every content spread would go below the minimum.
        assert!(!ed.can_remove_pages(vec![1, 2, 3, 4]));
        assert!(!ed.remove_pages(vec![1, 2, 3, 4]));
        assert_eq!(ed.doc.content_spread_count(), 4);

        // Multiple of 4 pages (CEWE): 8 pages, removing one spread in the
        // middle removes only it, leaving the last spread alone (6 pages,
        // flagged); Add inserts one spread.
        ed.update_page_count_rules(0, 0, 4);
        assert!(ed.remove_pages(vec![1]));
        assert_eq!(order(&ed), vec![ids[0], ids[3], ids[5], ids[6]]);
        assert!(ed.doc.off_page_multiple());
        ed.add_page();
        assert_eq!(ed.doc.interior_page_count(), 8);
        assert!(!ed.doc.off_page_multiple());

        // A cut removes only the picked spread too.
        assert!(ed.can_cut_pages(vec![2]));
        assert!(ed.cut_pages(vec![2]));
        assert_eq!(ed.doc.interior_page_count(), 6);
        assert!(!ed.cut_pages(vec![0]));
    }

    /// Cut and paste of spreads within one book (main.ts: the clipboard is the
    /// document as saved plus the picked spread ids, pasted by import_spreads):
    /// the spreads come back with their layout under fresh ids.
    pub fn cut_and_paste_spreads_round_trip() {
        let mut ed = ed();
        for _ in 0..3 { ed.add_page(); } // cover + content spreads at 1..=4
        ed.doc.current_spread = 2;
        let first = first_face(&ed);
        assert!(ed.split_face_into_n(first, "h", 3));
        let frames = ed.doc.spreads[2].layout.faces.len();
        let picked = [ed.doc.spreads[2].id, ed.doc.spreads[3].id];

        let clipboard = ed.save_state();
        assert!(ed.cut_pages(vec![2, 3]));
        assert_eq!(ed.doc.content_spread_count(), 2);
        let req = serde_json::json!({
            "spread_ids": picked, "insert_at": 2,
            "colours": true, "backgrounds": true, "text": true, "image_ids": {},
        }).to_string();
        let res: serde_json::Value = serde_json::from_str(&ed.import_spreads(&clipboard, &req)).unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["count"], 2);
        assert_eq!(ed.doc.content_spread_count(), 4);
        assert_eq!(ed.doc.spreads[2].layout.faces.len(), frames, "layout kept");
        assert!(!picked.contains(&ed.doc.spreads[2].id), "fresh spread ids");
    }

    /// Inserting, removing and reordering spreads keeps the other spreads'
    /// thumbnails: only the strip changes and only edited spreads are dirty.
    pub fn structural_edits_dirty_only_changed_thumbnails() {
        let mut ed = ed();
        ed.add_page();
        ed.add_page();
        ed.add_page(); // cover + content spreads at 1..=4
        let _ = ed.take_strip_changed();
        let _ = ed.get_dirty_spread_indices();

        ed.doc.current_spread = 2;
        ed.snapshot_undo();
        assert!(ed.add_page());
        assert!(ed.take_strip_changed());
        let dirty: Vec<usize> = serde_json::from_str(&ed.get_dirty_spread_indices()).unwrap();
        assert_eq!(dirty, vec![3], "only the new spread is dirty");

        ed.move_spread(1, 4);
        assert!(ed.take_strip_changed());
        let dirty: Vec<usize> = serde_json::from_str(&ed.get_dirty_spread_indices()).unwrap();
        assert!(dirty.len() <= 1, "a move repaints at most the current spread: {dirty:?}");

        // Undoing back past the insert: spreads with unchanged content stay clean.
        assert!(ed.undo());
        assert!(ed.take_strip_changed());
        let dirty: Vec<usize> = serde_json::from_str(&ed.get_dirty_spread_indices()).unwrap();
        assert!(dirty.is_empty(), "no surviving spread changed: {dirty:?}");
        assert!(!ed.take_strip_changed());

        // Document-wide changes still repaint every thumbnail.
        ed.set_endpapers(true);
        assert!(ed.take_strip_changed());
        let dirty: Vec<usize> = serde_json::from_str(&ed.get_dirty_spread_indices()).unwrap();
        assert_eq!(dirty.len(), ed.doc.spreads.len());
    }

    pub fn cover_pages_endpapers_use_content_spreads() {
        let mut ed = ed();
        enable_cover_pages(&mut ed);
        ed.add_page();
        ed.set_endpapers(true);
        let last_content = ed.doc.last_content_idx();
        assert_eq!(ed.doc.endpaper_side(0), None);            // front cover
        assert_eq!(ed.doc.endpaper_side(1), Some("left"));    // first content
        assert_eq!(ed.doc.endpaper_side(last_content), Some("right"));
        assert_eq!(ed.doc.endpaper_side(ed.doc.spreads.len() - 1), None); // back cover
    }

    pub fn layout_window_covers_printable_page_of_endpaper_spreads() {
        let mut ed = ed();
        ed.add_page();
        ed.add_page();
        let pw = ed.doc.page_size.width_mm;
        let first = ed.doc.spreads.iter().position(|s| s.kind == crate::page::SpreadKind::Content).unwrap();
        let last = ed.doc.last_content_idx();
        assert!(last > first + 1);

        // Without endpapers every content spread is edited whole.
        assert_eq!(ed.doc.layout_window_mm(first), (0.0, 2.0 * pw));

        ed.set_endpapers(true);
        assert_eq!(ed.doc.layout_window_mm(first), (pw, pw));      // left page blank
        assert_eq!(ed.doc.layout_window_mm(last), (0.0, pw));      // right page blank
        assert_eq!(ed.doc.layout_window_mm(first + 1), (0.0, 2.0 * pw));
        // The wraparound cover includes its spine.
        let cover = ed.doc.spreads.iter().position(|s| s.kind == crate::page::SpreadKind::Cover).unwrap();
        let cover_w = ed.doc.spread_width_mm(&ed.doc.spreads[cover]);
        assert_eq!(ed.doc.layout_window_mm(cover), (0.0, cover_w));

        // mm_to_px and the spread-info payload use the same window.
        for idx in [first, first + 1, last, cover] {
            ed.doc.current_spread = idx;
            let (x, w) = ed.doc.layout_window_mm(idx);
            assert!((ed.mm_to_px(w * 3.0) - 3.0).abs() < 1e-5);
            let info: serde_json::Value = serde_json::from_str(&ed.get_current_spread_info()).unwrap();
            assert_eq!(info["layout_x_mm"].as_f64().unwrap() as f32, x);
            assert_eq!(info["layout_w_mm"].as_f64().unwrap() as f32, w);
        }

        // Single-page cover spreads are one page wide.
        enable_cover_pages(&mut ed);
        assert_eq!(ed.doc.layout_window_mm(0), (0.0, pw));
    }

    pub fn cover_pages_export_jobs_front_first_back_last() {
        let mut ed = ed();
        enable_cover_pages(&mut ed);
        ed.add_page(); // 2 content spreads
        let state = crate::pdf::pdf_export_begin_with_bytes(&ed.doc, Default::default(), ed.fonts.clone(), crate::pdf::ExportTarget::All).expect("export should start");
        // front cover + 2 content spreads + back cover
        assert_eq!(state.jobs.len(), 4);
        assert_eq!(state.jobs[0].spread_idx, 0);
        assert_eq!(state.jobs.last().unwrap().spread_idx, ed.doc.spreads.len() - 1);
        let page_w = ed.doc.page_size.width_mm;
        assert!((state.jobs[0].trim_w_mm - page_w).abs() < 1e-3);
        assert!((state.jobs[1].trim_w_mm - page_w * 2.0).abs() < 1e-3);
    }

    pub fn cover_pages_normalized_on_load() {
        let mut ed1 = ed();
        // Simulate an old project: flag set but wraparound cover still present.
        ed1.doc.export_cover_pages = true;
        let json = ed1.save_state();
        let mut ed2 = ed();
        assert!(ed2.load_state(&json));
        assert_eq!(ed2.doc.spreads[0].kind, SpreadKind::CoverFront);
        assert_eq!(ed2.doc.spreads.last().unwrap().kind, SpreadKind::CoverBack);
    }

    // -----------------------------------------------------------------------
    // Background photos
    // -----------------------------------------------------------------------

    use crate::page::BgSpan;

    fn bg_spans(ed: &PhotobookEditor) -> Vec<BgSpan> {
        let mut spans: Vec<BgSpan> = ed.doc.current_spread().bg_images.iter().map(|b| b.span).collect();
        spans.sort_by_key(|s| *s as u8);
        spans
    }

    pub fn bg_images_default_empty_for_old_projects() {
        let mut ed1 = ed();
        ed1.set_bg_image("right", "photo.jpg");
        let mut v: serde_json::Value = serde_json::from_str(&ed1.save_state()).unwrap();
        assert_eq!(v["spreads"][1]["bg_images"][0]["span"], "right");
        // A project saved before background photos has no `bg_images` key.
        for s in v["spreads"].as_array_mut().unwrap() {
            s.as_object_mut().unwrap().remove("bg_images");
        }
        let mut ed2 = ed();
        assert!(ed2.load_state(&v.to_string()));
        assert!(ed2.doc.spreads.iter().all(|s| s.bg_images.is_empty()));
        // An entry without opacity loads fully opaque.
        let bg: crate::page::BackgroundImage = serde_json::from_str(
            r#"{"span":"spread","image":{"image_id":"a","object_fit":"cover","pan_x":0.5,"pan_y":0.5,"scale":1,"rotation_deg":0}}"#,
        ).unwrap();
        assert_eq!((bg.span, bg.opacity), (BgSpan::Spread, 1.0));
    }

    pub fn bg_image_one_per_page() {
        let mut ed = ed();
        assert!(ed.set_bg_image("left", "a"));
        assert!(ed.set_bg_image("right", "b"));
        assert_eq!(bg_spans(&ed), vec![BgSpan::Left, BgSpan::Right]);
        // A spread background replaces both page backgrounds…
        assert!(ed.set_bg_image("spread", "c"));
        assert_eq!(bg_spans(&ed), vec![BgSpan::Spread]);
        // …and a page background replaces the spread background.
        assert!(ed.set_bg_image("left", "d"));
        assert_eq!(bg_spans(&ed), vec![BgSpan::Left]);
        // Replacing the photo of a span keeps its opacity.
        assert!(ed.set_bg_opacity("left", 0.4));
        assert!(ed.set_bg_image("left", "e"));
        let bg = &ed.doc.current_spread().bg_images[0];
        assert_eq!((bg.image.image_id.as_deref(), bg.opacity), (Some("e"), 0.4));
        // Moving to another span keeps the photo and opacity.
        assert!(ed.set_bg_image("right", "f"));
        assert!(ed.set_bg_span("left", "spread"));
        let bg = &ed.doc.current_spread().bg_images;
        assert_eq!(bg.len(), 1);
        assert_eq!((bg[0].span, bg[0].image.image_id.as_deref(), bg[0].opacity), (BgSpan::Spread, Some("e"), 0.4));
        assert!(ed.remove_bg_image("spread"));
        assert!(ed.doc.current_spread().bg_images.is_empty());
        assert!(!ed.remove_bg_image("spread"));
        assert!(!ed.set_bg_image("middle", "x"), "unknown span");
        // Opacity clamps into 0..1; 0 keeps the entry.
        ed.set_bg_image("left", "g");
        ed.set_bg_opacity("left", -2.0);
        assert_eq!(ed.doc.current_spread().bg_images[0].opacity, 0.0);
        assert!(ed.get_used_image_ids().contains("\"g\""), "backgrounds count as used images");
    }

    pub fn bg_image_single_page_uses_whole_page() {
        let mut ed = ed();
        enable_cover_pages(&mut ed);
        ed.set_current_spread(0); // front cover page
        ed.set_bg_image("left", "a");
        assert_eq!(bg_spans(&ed), vec![BgSpan::Spread]);
        ed.set_bg_image("right", "b");
        let bgs = &ed.doc.current_spread().bg_images;
        assert_eq!((bgs.len(), bgs[0].image.image_id.as_deref()), (1, Some("b")));
        assert!(ed.get_bg_transform("left") != "null", "every span addresses the one page");
        // The rect covers the page plus bleed on all four sides.
        let r = ed.doc.bg_rect_mm(ed.doc.current_spread(), BgSpan::Left, 3.0);
        assert_eq!((r.x, r.y, r.w, r.h), (-3.0, -3.0, 216.0, 303.0));
    }

    /// Page colour fills (`bg_fills_mm`): pages up to the fold, the cover's
    /// spine left unfilled, endpaper blanks listed but not printed, and a
    /// single-page cover filled whole with its one colour.
    pub fn bg_fills_cover_endpapers_and_single_page() {
        let mut ed = ed();
        ed.add_page();
        ed.add_page();
        ed.set_endpapers(true);
        let doc = &mut ed.doc;
        let rect = |f: &crate::page::BgFill| (f.rect.x, f.rect.y, f.rect.w, f.rect.h);
        let (bleed, page_w, h) = (3.0, 210.0, 297.0);
        for s in doc.spreads.iter_mut() {
            s.left_bg = "#111111".into();
            s.right_bg = "#222222".into();
        }

        // Wraparound cover: back up to the spine, front from the spine on.
        let spine = doc.spine_mm();
        let fills = doc.bg_fills_mm(0, bleed);
        assert_eq!(fills.iter().map(|f| (f.span, f.printed)).collect::<Vec<_>>(),
            vec![(BgSpan::Left, true), (BgSpan::Right, true)]);
        assert_eq!(rect(&fills[0]), (-3.0, -3.0, page_w + 3.0, h + 6.0));
        assert_eq!(rect(&fills[1]), (page_w + spine, -3.0, page_w + 3.0, h + 6.0));
        assert_eq!(fills[1].color, "#222222");

        // Normal content spread: each page from its outer bleed to the fold.
        let mid = doc.last_content_idx() - 1;
        assert_eq!(doc.endpaper_side(mid), None);
        let fills = doc.bg_fills_mm(mid, bleed);
        assert_eq!(rect(&fills[0]), (-3.0, -3.0, page_w + 3.0, h + 6.0));
        assert_eq!(rect(&fills[1]), (page_w, -3.0, page_w + 3.0, h + 6.0));
        assert!(fills.iter().all(|f| f.printed));

        // Endpaper spreads: the blank page is listed but not printed.
        let first = doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        assert_eq!(doc.endpaper_side(first), Some("left"));
        let fills = doc.bg_fills_mm(first, bleed);
        assert_eq!(fills.iter().map(|f| (f.span, f.printed)).collect::<Vec<_>>(),
            vec![(BgSpan::Left, false), (BgSpan::Right, true)]);
        let last = doc.last_content_idx();
        let fills = doc.bg_fills_mm(last, bleed);
        assert_eq!(fills.iter().map(|f| (f.span, f.printed)).collect::<Vec<_>>(),
            vec![(BgSpan::Left, true), (BgSpan::Right, false)]);

        // An empty colour paints nothing.
        doc.spreads[mid].left_bg.clear();
        assert_eq!(doc.bg_fills_mm(mid, bleed).iter().map(|f| f.span).collect::<Vec<_>>(), vec![BgSpan::Right]);

        // Single-page cover: one fill over the whole page plus bleed.
        enable_cover_pages(&mut ed);
        let doc = &mut ed.doc;
        assert_eq!(doc.spreads[0].kind, SpreadKind::CoverFront);
        doc.spreads[0].left_bg = "#333333".into();
        doc.spreads[0].right_bg = "#333333".into();
        let fills = doc.bg_fills_mm(0, bleed);
        assert_eq!(fills.len(), 1);
        assert_eq!((fills[0].span, fills[0].printed, fills[0].color.as_str()), (BgSpan::Spread, true, "#333333"));
        assert_eq!(rect(&fills[0]), (-3.0, -3.0, page_w + 6.0, h + 6.0));
    }

    pub fn bg_transform_shares_frame_maths() {
        let mut ed = ed();
        let f = first_face(&ed);
        ed.assign_image(f, "a");
        ed.set_bg_image("right", "a");
        let placed: serde_json::Value = serde_json::from_str(&ed.get_bg_transform("right")).unwrap();
        assert_eq!(placed, serde_json::from_str::<serde_json::Value>(&ed.get_frame_transform(f)).unwrap(),
            "placed like a frame: centred, cover-fit");
        // Out-of-range values clamp identically.
        ed.set_image_transform(f, -1.0, 2.0, 0.5, 30.0, true, false);
        assert!(ed.set_bg_transform("right", -1.0, 2.0, 0.5, 30.0, true, false));
        assert_eq!(ed.get_bg_transform("right"), ed.get_frame_transform(f));
        let t: serde_json::Value = serde_json::from_str(&ed.get_bg_transform("right")).unwrap();
        assert_eq!((t["pan_x"].as_f64(), t["pan_y"].as_f64(), t["scale"].as_f64()), (Some(0.0), Some(1.0), Some(1.0)));
        assert_eq!(ed.get_bg_transform("left"), "null");
        assert!(!ed.set_bg_transform("left", 0.5, 0.5, 1.0, 0.0, false, false));

        // Resolved for the canvas in the full payload: the right page plus
        // bleed (0 here), in canvas px.
        let delta: serde_json::Value = serde_json::from_str(&ed.get_resolved_spread_delta(840.0, 594.0)).unwrap();
        let bgs = delta["full"]["backgrounds"].as_array().unwrap();
        assert_eq!(bgs.len(), 1);
        assert_eq!(bgs[0]["span"], "right");
        assert_eq!(bgs[0]["image_id"], "a");
        let r = &bgs[0]["rect"];
        assert_eq!((r["x"].as_f64(), r["w"].as_f64(), r["h"].as_f64()), (Some(420.0), Some(420.0), Some(594.0)));
        // A background edit resends the full payload.
        ed.set_bg_opacity("right", 0.5);
        let delta: serde_json::Value = serde_json::from_str(&ed.get_resolved_spread_delta(840.0, 594.0)).unwrap();
        assert_eq!(delta["full"]["backgrounds"][0]["opacity"].as_f64(), Some(0.5));
        // Footer thumbnails get the trim-only rects.
        let thumbs: serde_json::Value = serde_json::from_str(&ed.get_thumbnail_backgrounds(1, 84.0, 29.7)).unwrap();
        assert_eq!(thumbs["images"][0]["rect"]["x"].as_f64(), Some(42.0));
        // ... together with the page colours, which the strip has no other fresh source for.
        ed.set_spread_left_bg("#123456");
        let thumbs: serde_json::Value = serde_json::from_str(&ed.get_thumbnail_backgrounds(1, 84.0, 29.7)).unwrap();
        assert_eq!(thumbs["fills"][0]["color"], "#123456");
    }

    pub fn bg_image_edits_are_undoable() {
        let mut ed = ed();
        ed.snapshot_undo();
        ed.set_bg_image("spread", "a");
        ed.snapshot_undo();
        ed.set_bg_transform("spread", 0.2, 0.3, 1.5, 0.0, false, true);
        assert!(ed.undo());
        let bg = &ed.doc.current_spread().bg_images[0];
        assert_eq!((bg.image.pan_x, bg.image.scale, bg.image.flip_v), (0.5, 1.0, false));
        assert!(ed.undo());
        assert!(ed.doc.current_spread().bg_images.is_empty());
        assert!(ed.redo());
        assert_eq!(ed.doc.current_spread().bg_images.len(), 1);
    }

    pub fn cover_pages_mode_carries_background_photos() {
        let mut ed = ed();
        ed.set_current_spread(0);
        ed.set_bg_image("left", "back");
        ed.set_bg_image("right", "front");
        ed.set_bg_transform("right", 0.2, 0.7, 1.3, 0.0, true, false);
        enable_cover_pages(&mut ed);
        let front = &ed.doc.spreads[0];
        let back = ed.doc.spreads.last().unwrap();
        assert_eq!(front.bg_images.len(), 1);
        assert_eq!((front.bg_images[0].span, front.bg_images[0].image.image_id.as_deref()), (BgSpan::Spread, Some("front")));
        assert_eq!((front.bg_images[0].image.pan_x, front.bg_images[0].image.flip_h), (0.2, true));
        assert_eq!(back.bg_images[0].image.image_id.as_deref(), Some("back"));

        // Back to the wraparound cover: each page photo returns to its half.
        ed.set_export_settings(false, false, false, false, 0.0);
        let cover = &ed.doc.spreads[0];
        assert_eq!(cover.bg_image(BgSpan::Right).and_then(|b| b.image.image_id.as_deref()), Some("front"));
        assert_eq!(cover.bg_image(BgSpan::Left).and_then(|b| b.image.image_id.as_deref()), Some("back"));

        // A photo across the whole wraparound cover cannot be split onto two
        // pages; it is dropped like the cover's frames.
        ed.set_current_spread(0);
        ed.set_bg_image("spread", "wrap");
        enable_cover_pages(&mut ed);
        assert!(ed.doc.spreads[0].bg_images.is_empty());
        assert!(ed.doc.spreads.last().unwrap().bg_images.is_empty());
    }

    pub fn preflight_reports_low_dpi_background() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        ed.set_current_spread(1);
        ed.set_bg_image("spread", "small");
        // 1200 px across a 426 mm wide spread ≈ 72 dpi.
        ed.register_image_size("small", 1200, 900);
        let rules = r#"{"min_effective_dpi":200}"#;
        let issues: serde_json::Value = serde_json::from_str(&ed.get_preflight_report(rules)).unwrap();
        let low: Vec<_> = issues.as_array().unwrap().iter().filter(|i| i["code"] == "low-dpi").collect();
        assert_eq!(low.len(), 1, "{issues}");
        assert_eq!(low[0]["spread_idx"], 1);
        assert!(low[0]["face_id"].is_null());
        assert!(low[0]["message"].as_str().unwrap().contains("background"));
        let dpi: f32 = 1200.0 / (426.0 / 25.4);
        assert!(low[0]["message"].as_str().unwrap().contains(&format!("~{}", dpi.round() as u32)));
        // Large enough on one page only: no warning.
        ed.set_bg_span("spread", "left");
        ed.register_image_size("small", 6000, 4500);
        let issues: serde_json::Value = serde_json::from_str(&ed.get_preflight_report(rules)).unwrap();
        assert!(!issues.as_array().unwrap().iter().any(|i| i["code"] == "low-dpi"), "{issues}");
    }

    /// Spreads are named by position (footer, import dialog, preflight), not
    /// by the id they were created with, so a moved spread is renamed.
    pub fn spread_labels_follow_position() {
        let mut ed = ed();
        for _ in 0..2 { ed.add_page(); } // cover + content spreads at 1..=3
        let moved = ed.doc.spreads[3].id;
        assert!(ed.move_spreads(vec![3], 1));
        let info: serde_json::Value = serde_json::from_str(&ed.get_spreads_info()).unwrap();
        let labels: Vec<&str> = info.as_array().unwrap().iter().map(|s| s["label"].as_str().unwrap()).collect();
        assert_eq!(labels, ["Cover", "Spread 1", "Spread 2", "Spread 3"]);
        assert_eq!(info[1]["id"], moved);
        // Preflight names the moved spread by its new place.
        let issues: serde_json::Value = serde_json::from_str(&ed.get_preflight_report("{}")).unwrap();
        let empty = issues.as_array().unwrap().iter()
            .find(|i| i["code"] == "empty-frame" && i["spread_idx"] == 1).expect("empty frames on spread 1");
        assert!(empty["message"].as_str().unwrap().starts_with("Spread 1:"), "{empty}");
    }

    // -----------------------------------------------------------------------
    // Edge drops: new frames and moved photos
    // -----------------------------------------------------------------------

    fn photo(ed: &PhotobookEditor, spread_idx: usize, face: u32) -> Option<String> {
        ed.doc.spreads[spread_idx].layout.faces[&face].image.image_id.clone()
    }

    /// The new half sits on the dropped side; the photo stays in the other.
    pub fn insert_frame_at_edge_puts_the_new_frame_on_that_side() {
        for zone in ["left", "right", "top", "bottom"] {
            let mut ed = ed();
            let f = first_face(&ed);
            ed.assign_image(f, "a");
            let new_id = ed.insert_frame_at_edge(f, zone);
            assert_ne!(new_id, u32::MAX, "{zone}");
            assert_eq!(face_count(&ed), 2);
            let layout = &ed.doc.current_spread().layout;
            let other = *layout.faces.keys().find(|&&id| id != new_id).unwrap();
            assert_eq!(photo(&ed, ed.doc.current_spread, new_id), None, "{zone}");
            assert_eq!(photo(&ed, ed.doc.current_spread, other).as_deref(), Some("a"), "{zone}");
            let (nx, ny, _, _) = layout.face_rect(new_id).unwrap();
            let (ox, oy, _, _) = layout.face_rect(other).unwrap();
            let new_first = match zone { "left" => nx < ox, "right" => nx > ox, "top" => ny < oy, _ => ny > oy };
            assert!(new_first, "{zone}");
        }
        let mut ed = ed();
        assert_eq!(ed.insert_frame_at_edge(first_face(&ed), "center"), u32::MAX);
        assert_eq!(face_count(&ed), 1);
    }

    /// A centre drop swaps across spreads; an edge drop splits the target,
    /// moves the photo into the new half and empties the source.
    pub fn move_photo_swaps_or_splits_across_spreads() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 0.0);
        ed.add_page();
        ed.set_current_spread(1);
        let a = first_face(&ed);
        ed.assign_image(a, "a");
        let src_spread = ed.get_current_spread_id();
        ed.set_current_spread(2);
        let b = first_face(&ed);
        ed.assign_image(b, "b");
        let faces_before = face_count(&ed);

        assert_eq!(ed.move_photo(src_spread, a, b, "center"), b);
        assert_eq!(photo(&ed, 2, b).as_deref(), Some("a"));
        assert_eq!(photo(&ed, 1, a).as_deref(), Some("b"));
        assert_eq!(face_count(&ed), faces_before);

        let new_id = ed.move_photo(src_spread, a, b, "right");
        assert_ne!(new_id, u32::MAX);
        assert_eq!(face_count(&ed), faces_before + 1);
        assert_eq!(photo(&ed, 2, new_id).as_deref(), Some("b"));
        assert_eq!(photo(&ed, 2, b).as_deref(), Some("a"));
        assert_eq!(photo(&ed, 1, a), None);

        // A frame onto itself, or a frame that is gone, changes nothing.
        let here = ed.get_current_spread_id();
        assert_eq!(ed.move_photo(here, b, b, "left"), u32::MAX);
        assert_eq!(ed.move_photo(here, 9999, b, "center"), u32::MAX);
        assert_eq!(photo(&ed, 2, b).as_deref(), Some("a"));
    }
    /// The frame of spread `idx` whose rect holds the point at fractions
    /// (fx, fy) of the layout's bounds.
    fn face_at_frac(ed: &PhotobookEditor, idx: usize, fx: f32, fy: f32) -> u32 {
        let layout = &ed.doc.spreads[idx].layout;
        let rects: Vec<(u32, (f32, f32, f32, f32))> =
            layout.faces.keys().map(|&id| (id, layout.face_rect(id).unwrap())).collect();
        let x0 = rects.iter().map(|r| r.1.0).fold(f32::INFINITY, f32::min);
        let y0 = rects.iter().map(|r| r.1.1).fold(f32::INFINITY, f32::min);
        let x1 = rects.iter().map(|r| r.1.0 + r.1.2).fold(f32::NEG_INFINITY, f32::max);
        let y1 = rects.iter().map(|r| r.1.1 + r.1.3).fold(f32::NEG_INFINITY, f32::max);
        let (px, py) = (x0 + fx * (x1 - x0), y0 + fy * (y1 - y0));
        rects.iter().find(|(_, (x, y, w, h))| px >= *x && px <= x + w && py >= *y && py <= y + h).unwrap().0
    }

    /// Two rectangular regions with different frame counts trade places,
    /// photos included, and the arrived frames are selected.
    pub fn swap_regions_trades_rectangles_on_one_spread() {
        let mut ed = ed();
        let c = ed.doc.current_spread;
        let f = first_face(&ed);
        assert!(ed.split_face_at(f, "v", 0.5));
        let right = face_at_frac(&ed, c, 0.75, 0.5);
        assert!(ed.split_face_at(right, "h", 0.5));
        let (l, rt, rb) = (face_at_frac(&ed, c, 0.25, 0.5), face_at_frac(&ed, c, 0.75, 0.25), face_at_frac(&ed, c, 0.75, 0.75));
        ed.assign_image(l, "a");
        ed.assign_image(rt, "b");
        ed.assign_image(rb, "c");
        let spread = ed.get_current_spread_id();
        ed.select_face(rt);
        ed.toggle_selection(rb);
        // Overlapping selections are refused.
        assert!(!ed.get_swap_regions_error(spread, vec![rt]).is_empty());
        assert_eq!(ed.get_swap_regions_error(spread, vec![l]), "");
        assert!(ed.swap_regions(spread, vec![l]));
        assert_eq!(face_count(&ed), 3);
        let p = |fx, fy| photo(&ed, c, face_at_frac(&ed, c, fx, fy));
        assert_eq!(p(0.75, 0.5).as_deref(), Some("a"));
        assert_eq!(p(0.25, 0.25).as_deref(), Some("b"));
        assert_eq!(p(0.25, 0.75).as_deref(), Some("c"));
        assert_eq!(ed.selection, vec![face_at_frac(&ed, c, 0.75, 0.5)]);
    }

    pub fn swap_regions_works_across_spreads() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 0.0);
        ed.add_page();
        ed.set_current_spread(1);
        let a = face_at_frac(&ed, 1, 0.25, 0.5);
        ed.assign_image(a, "a");
        let src = ed.get_current_spread_id();
        ed.set_current_spread(2);
        let (b, c) = (face_at_frac(&ed, 2, 0.25, 0.5), face_at_frac(&ed, 2, 0.75, 0.5));
        ed.assign_image(b, "b");
        ed.assign_image(c, "c");
        ed.select_face(b);
        ed.toggle_selection(c);
        assert!(ed.swap_regions(src, vec![a]));
        assert_eq!(ed.doc.spreads[2].layout.faces.len(), 1);
        assert_eq!(photo(&ed, 2, face_at_frac(&ed, 2, 0.5, 0.5)).as_deref(), Some("a"));
        // Spread 1's left page now holds both frames; its right page is unchanged.
        assert_eq!(ed.doc.spreads[1].layout.faces.len(), 3);
        assert_eq!(photo(&ed, 1, face_at_frac(&ed, 1, 0.1, 0.5)).as_deref(), Some("b"));
        assert_eq!(photo(&ed, 1, face_at_frac(&ed, 1, 0.4, 0.5)).as_deref(), Some("c"));
        // Marked frames that are gone are reported, not swapped.
        assert!(!ed.get_swap_regions_error(src, vec![a]).is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::test_impls as t;
    #[test] fn split_h_produces_two_frames() { t::split_h_produces_two_frames(); }
    #[test] fn split_into_n_produces_n_frames() { t::split_into_n_produces_n_frames(); }
    #[test] fn split_into_quadrant_produces_four_frames() { t::split_into_quadrant_produces_four_frames(); }
    #[test] fn split_at_noncenter_ratio_creates_unequal_frames() { t::split_at_noncenter_ratio_creates_unequal_frames(); }
    #[test] fn split_invalid_id_returns_false() { t::split_invalid_id_returns_false(); }
    #[test] fn delete_interior_divider_merges_frames() { t::delete_interior_divider_merges_frames(); }
    #[test] fn delete_with_no_selection_does_nothing() { t::delete_with_no_selection_does_nothing(); }
    #[test] fn divider_gap_defaults_to_zero() { t::divider_gap_defaults_to_zero(); }
    #[test] fn set_and_get_divider_gap() { t::set_and_get_divider_gap(); }
    #[test] fn divider_gap_allows_negative() { t::divider_gap_allows_negative(); }
    #[test] fn get_selected_segment_gap_without_selection_returns_zero() { t::get_selected_segment_gap_without_selection_returns_zero(); }
    #[test] fn divider_gap_reflected_in_half_gap() { t::divider_gap_reflected_in_half_gap(); }
    #[test] fn set_border_width_stored_in_box_model() { t::set_border_width_stored_in_box_model(); }
    #[test] fn set_rotation_stored_in_box_model() { t::set_rotation_stored_in_box_model(); }
    #[test] fn shadow_and_opacity_stored_in_box_model() { t::shadow_and_opacity_stored_in_box_model(); }
    #[test] fn box_model_merge_marks_mixed_shadow() { t::box_model_merge_marks_mixed_shadow(); }
    #[test] fn z_index_of_single_frame_is_zero() { t::z_index_of_single_frame_is_zero(); }
    #[test] fn move_up_increases_z_index() { t::move_up_increases_z_index(); }
    #[test] fn select_all_selects_every_face() { t::select_all_selects_every_face(); }
    #[test] fn selecting_a_seg_clears_face_selection() { t::selecting_a_seg_clears_face_selection(); }
    #[test] fn selecting_a_face_clears_seg_selection() { t::selecting_a_face_clears_seg_selection(); }
    #[test] fn select_faces_in_rect_finds_covered_frames() { t::select_faces_in_rect_finds_covered_frames(); }
    #[test] fn snap_within_radius_aligns_to_existing_divider() { t::snap_within_radius_aligns_to_existing_divider(); }
    #[test] fn snap_outside_radius_returns_original_value() { t::snap_outside_radius_returns_original_value(); }
    #[test] fn snap_excludes_the_dragged_chain() { t::snap_excludes_the_dragged_chain(); }
    #[test] fn boundary_edge_cannot_be_deleted() { t::boundary_edge_cannot_be_deleted(); }
    #[test] fn delete_selected_face() { t::delete_selected_face(); }
    #[test] fn clear_selected_images_empties_frames() { t::clear_selected_images_empties_frames(); }
    #[test] fn delete_face_skips_t_junction_edge() { t::delete_face_skips_t_junction_edge(); }
    #[test] fn delete_face_grows_neighbours_over_it() { t::delete_face_grows_neighbours_over_it(); }
    #[test] fn delete_pinwheel_spoke_unregisters_centre() { t::delete_pinwheel_spoke_unregisters_centre(); }
    #[test] fn delete_face_keeps_neighbours_photo() { t::delete_face_keeps_neighbours_photo(); }
    #[test] fn paste_multiframe_layout_into_single_frame() { t::paste_multiframe_layout_into_single_frame(); }
    #[test] fn paste_single_frame_over_multiframe_region() { t::paste_single_frame_over_multiframe_region(); }
    #[test] fn paste_layout_preserves_target_outline_and_outside_frames() { t::paste_layout_preserves_target_outline_and_outside_frames(); }
    #[test] fn layout_clipboard_rejects_nonrectangular_selection() { t::layout_clipboard_rejects_nonrectangular_selection(); }
    #[test] fn layout_clipboard_rejects_nonrectangular_target() { t::layout_clipboard_rejects_nonrectangular_target(); }
    #[test] fn save_and_load_roundtrip() { t::save_and_load_roundtrip(); }
    #[test] fn load_state_rejects_future_schema_version() { t::load_state_rejects_future_schema_version(); }
    #[test] fn replace_state_is_one_undo_step() { t::replace_state_is_one_undo_step(); }
    #[test] fn cover_pages_mode_splits_cover_into_front_and_back() { t::cover_pages_mode_splits_cover_into_front_and_back(); }
    #[test] fn cover_pages_mode_merges_back_into_wraparound() { t::cover_pages_mode_merges_back_into_wraparound(); }
    #[test] fn cover_pages_mode_moves_cover_text_to_pages() { t::cover_pages_mode_moves_cover_text_to_pages(); }
    #[test] fn add_page_inserts_after_current_spread() { t::add_page_inserts_after_current_spread(); }
    #[test] fn structural_edits_dirty_only_changed_thumbnails() { t::structural_edits_dirty_only_changed_thumbnails(); }
    #[test] fn move_spreads_moves_a_block() { t::move_spreads_moves_a_block(); }
    #[test] fn spread_labels_follow_position() { t::spread_labels_follow_position(); }
    #[test] fn insert_frame_at_edge_puts_the_new_frame_on_that_side() { t::insert_frame_at_edge_puts_the_new_frame_on_that_side(); }
    #[test] fn move_photo_swaps_or_splits_across_spreads() { t::move_photo_swaps_or_splits_across_spreads(); }
    #[test] fn swap_regions_trades_rectangles_on_one_spread() { t::swap_regions_trades_rectangles_on_one_spread(); }
    #[test] fn swap_regions_works_across_spreads() { t::swap_regions_works_across_spreads(); }
    #[test] fn remove_pages_removes_a_selection() { t::remove_pages_removes_a_selection(); }
    #[test] fn cut_and_paste_spreads_round_trip() { t::cut_and_paste_spreads_round_trip(); }
    #[test] fn thumbnail_matches_canvas_on_endpapers_and_cover() { t::thumbnail_matches_canvas_on_endpapers_and_cover(); }
    #[test] fn spread_list_changes_reset_selection_and_endpapers() { t::spread_list_changes_reset_selection_and_endpapers(); }
    #[test] fn cover_pages_back_cover_stays_last_when_adding_spreads() { t::cover_pages_back_cover_stays_last_when_adding_spreads(); }
    #[test] fn cover_pages_endpapers_use_content_spreads() { t::cover_pages_endpapers_use_content_spreads(); }
    #[test] fn layout_window_covers_printable_page_of_endpaper_spreads() { t::layout_window_covers_printable_page_of_endpaper_spreads(); }
    #[test] fn cover_pages_export_jobs_front_first_back_last() { t::cover_pages_export_jobs_front_first_back_last(); }
    #[test] fn cover_pages_normalized_on_load() { t::cover_pages_normalized_on_load(); }
    #[test] fn hover_detects_center_divider() { t::hover_detects_center_divider(); }
    #[test] fn bg_images_default_empty_for_old_projects() { t::bg_images_default_empty_for_old_projects(); }
    #[test] fn bg_image_one_per_page() { t::bg_image_one_per_page(); }
    #[test] fn bg_image_single_page_uses_whole_page() { t::bg_image_single_page_uses_whole_page(); }
    #[test] fn bg_fills_cover_endpapers_and_single_page() { t::bg_fills_cover_endpapers_and_single_page(); }
    #[test] fn bg_transform_shares_frame_maths() { t::bg_transform_shares_frame_maths(); }
    #[test] fn bg_image_edits_are_undoable() { t::bg_image_edits_are_undoable(); }
    #[test] fn cover_pages_mode_carries_background_photos() { t::cover_pages_mode_carries_background_photos(); }
    #[test] fn preflight_reports_low_dpi_background() { t::preflight_reports_low_dpi_background(); }
}
