// Exported only when building with --features wasm-test targeting wasm32.
// Each test is called individually; panics propagate as JS exceptions (via
// console_error_panic_hook::throw_str) which the JS runner catches per-test.
#![cfg(all(target_arch = "wasm32", feature = "wasm-test"))]

use wasm_bindgen::prelude::*;

const TEST_NAMES: &[&str] = &[
    // editor_tests
    "split_h_produces_two_frames",
    "split_into_n_produces_n_frames",
    "split_into_quadrant_produces_four_frames",
    "split_at_noncenter_ratio_creates_unequal_frames",
    "split_invalid_id_returns_false",
    "delete_interior_divider_merges_frames",
    "delete_with_no_selection_does_nothing",
    "divider_gap_defaults_to_zero",
    "set_and_get_divider_gap",
    "divider_gap_allows_negative",
    "get_selected_segment_gap_without_selection_returns_zero",
    "divider_gap_reflected_in_half_gap",
    "set_border_width_stored_in_box_model",
    "set_rotation_stored_in_box_model",
    "z_index_of_single_frame_is_zero",
    "move_up_increases_z_index",
    "select_all_selects_every_face",
    "selecting_a_seg_clears_face_selection",
    "selecting_a_face_clears_seg_selection",
    "select_faces_in_rect_finds_covered_frames",
    "snap_within_radius_aligns_to_existing_divider",
    "snap_outside_radius_returns_original_value",
    "snap_excludes_the_dragged_chain",
    "boundary_edge_cannot_be_deleted",
    "delete_selected_face",
    "paste_multiframe_layout_into_single_frame",
    "paste_single_frame_over_multiframe_region",
    "paste_layout_preserves_target_outline_and_outside_frames",
    "layout_clipboard_rejects_nonrectangular_selection",
    "layout_clipboard_rejects_nonrectangular_target",
    "hover_detects_center_divider",
    "save_and_load_roundtrip",
    "load_state_rejects_future_schema_version",
    "cover_pages_mode_splits_cover_into_front_and_back",
    "cover_pages_mode_merges_back_into_wraparound",
    "cover_pages_mode_moves_cover_text_to_pages",
    "cover_pages_back_cover_stays_last_when_adding_spreads",
    "cover_pages_endpapers_use_content_spreads",
    "cover_pages_export_jobs_front_first_back_last",
    "cover_pages_normalized_on_load",
    // grid_resolver tests
    "single_room_produces_one_frame",
    "h_split_produces_two_frames_and_one_divider",
    "gap_shrinks_frame_rect",
    // grid_layout tests
    "drag_bounds_lo_lt_hi_after_h_split",
    "drag_bounds_lo_lt_hi_after_v_split",
    // auto_layout tests
    "shape_counts_match_schroeder_numbers",
    "every_image_placed_once_in_capture_order",
    "cells_tile_content_area_without_overlap",
    "cells_follow_photo_aspect",
    "event_gap_starts_new_page",
    "clustering_is_relative_to_local_pace",
    "clustering_sensitivity_and_floor",
    "missing_timestamps_sort_last_by_id",
    "odd_count_rebalances_to_whole_spreads",
    "face_kept_inside_trim_when_panning",
    "face_in_bleed_counts_as_cut",
    "layout_adapts_to_keep_group_shot_faces",
    "seed_varies_but_is_deterministic",
    "full_bleed_content_extends_into_bleed",
    // editor_auto_layout tests
    "insert_auto_layout_places_all_images",
    "inserted_frames_match_plan_geometry",
    "auto_layout_respects_page_limit",
    "auto_layout_insert_index_clamped_to_content_range",
    "spread_spacing_roundtrips_through_insert",
    "reflow_keeps_spread_style_and_overflows",
    "reflow_page_limit_credits_replaced_spread",
];

#[wasm_bindgen]
pub fn wasm_test_list() -> String {
    serde_json::to_string(TEST_NAMES).unwrap()
}

// Runs a single named test. Panics on failure — the caller (JS) wraps in try/catch.
#[wasm_bindgen]
pub fn wasm_test_run(name: &str) {
    // Ensure panics become catchable JS exceptions rather than trapping the instance.
    console_error_panic_hook::set_once();

    use crate::editor_tests::test_impls as et;
    use crate::grid_resolver::test_impls as grt;
    use crate::grid_layout::test_impls as glt;
    use crate::auto_layout::test_impls as alt;
    use crate::editor_auto_layout::test_impls as ealt;

    match name {
        "split_h_produces_two_frames"                       => et::split_h_produces_two_frames(),
        "split_into_n_produces_n_frames"                    => et::split_into_n_produces_n_frames(),
        "split_into_quadrant_produces_four_frames"          => et::split_into_quadrant_produces_four_frames(),
        "split_at_noncenter_ratio_creates_unequal_frames"   => et::split_at_noncenter_ratio_creates_unequal_frames(),
        "split_invalid_id_returns_false"                    => et::split_invalid_id_returns_false(),
        "delete_interior_divider_merges_frames"             => et::delete_interior_divider_merges_frames(),
        "delete_with_no_selection_does_nothing"             => et::delete_with_no_selection_does_nothing(),
        "divider_gap_defaults_to_zero"                      => et::divider_gap_defaults_to_zero(),
        "set_and_get_divider_gap"                           => et::set_and_get_divider_gap(),
        "divider_gap_allows_negative"                        => et::divider_gap_allows_negative(),
        "get_selected_segment_gap_without_selection_returns_zero" => et::get_selected_segment_gap_without_selection_returns_zero(),
        "divider_gap_reflected_in_half_gap"                 => et::divider_gap_reflected_in_half_gap(),
        "set_border_width_stored_in_box_model"              => et::set_border_width_stored_in_box_model(),
        "set_rotation_stored_in_box_model"                  => et::set_rotation_stored_in_box_model(),
        "z_index_of_single_frame_is_zero"                   => et::z_index_of_single_frame_is_zero(),
        "move_up_increases_z_index"                         => et::move_up_increases_z_index(),
        "select_all_selects_every_face"                     => et::select_all_selects_every_face(),
        "selecting_a_seg_clears_face_selection"             => et::selecting_a_seg_clears_face_selection(),
        "selecting_a_face_clears_seg_selection"             => et::selecting_a_face_clears_seg_selection(),
        "select_faces_in_rect_finds_covered_frames"         => et::select_faces_in_rect_finds_covered_frames(),
        "snap_within_radius_aligns_to_existing_divider"     => et::snap_within_radius_aligns_to_existing_divider(),
        "snap_outside_radius_returns_original_value"        => et::snap_outside_radius_returns_original_value(),
        "snap_excludes_the_dragged_chain"                   => et::snap_excludes_the_dragged_chain(),
        "boundary_edge_cannot_be_deleted"                   => et::boundary_edge_cannot_be_deleted(),
        "delete_selected_face"                              => et::delete_selected_face(),
        "paste_multiframe_layout_into_single_frame"         => et::paste_multiframe_layout_into_single_frame(),
        "paste_single_frame_over_multiframe_region"         => et::paste_single_frame_over_multiframe_region(),
        "paste_layout_preserves_target_outline_and_outside_frames" => et::paste_layout_preserves_target_outline_and_outside_frames(),
        "layout_clipboard_rejects_nonrectangular_selection" => et::layout_clipboard_rejects_nonrectangular_selection(),
        "layout_clipboard_rejects_nonrectangular_target" => et::layout_clipboard_rejects_nonrectangular_target(),
        "hover_detects_center_divider" => et::hover_detects_center_divider(),
        "save_and_load_roundtrip"                           => et::save_and_load_roundtrip(),
        "load_state_rejects_future_schema_version"          => et::load_state_rejects_future_schema_version(),
        "cover_pages_mode_splits_cover_into_front_and_back" => et::cover_pages_mode_splits_cover_into_front_and_back(),
        "cover_pages_mode_merges_back_into_wraparound"      => et::cover_pages_mode_merges_back_into_wraparound(),
        "cover_pages_mode_moves_cover_text_to_pages"        => et::cover_pages_mode_moves_cover_text_to_pages(),
        "cover_pages_back_cover_stays_last_when_adding_spreads" => et::cover_pages_back_cover_stays_last_when_adding_spreads(),
        "cover_pages_endpapers_use_content_spreads"         => et::cover_pages_endpapers_use_content_spreads(),
        "cover_pages_export_jobs_front_first_back_last"     => et::cover_pages_export_jobs_front_first_back_last(),
        "cover_pages_normalized_on_load"                    => et::cover_pages_normalized_on_load(),
        "single_room_produces_one_frame"                    => grt::single_room_produces_one_frame(),
        "h_split_produces_two_frames_and_one_divider"       => grt::h_split_produces_two_frames_and_one_divider(),
        "gap_shrinks_frame_rect"                            => grt::gap_shrinks_frame_rect(),
        "drag_bounds_lo_lt_hi_after_h_split"                => glt::drag_bounds_lo_lt_hi_after_h_split(),
        "drag_bounds_lo_lt_hi_after_v_split"                => glt::drag_bounds_lo_lt_hi_after_v_split(),
        "shape_counts_match_schroeder_numbers"               => alt::shape_counts_match_schroeder_numbers(),
        "every_image_placed_once_in_capture_order"           => alt::every_image_placed_once_in_capture_order(),
        "cells_tile_content_area_without_overlap"            => alt::cells_tile_content_area_without_overlap(),
        "cells_follow_photo_aspect"                          => alt::cells_follow_photo_aspect(),
        "event_gap_starts_new_page"                          => alt::event_gap_starts_new_page(),
        "clustering_is_relative_to_local_pace"               => alt::clustering_is_relative_to_local_pace(),
        "clustering_sensitivity_and_floor"                   => alt::clustering_sensitivity_and_floor(),
        "missing_timestamps_sort_last_by_id"                 => alt::missing_timestamps_sort_last_by_id(),
        "odd_count_rebalances_to_whole_spreads"              => alt::odd_count_rebalances_to_whole_spreads(),
        "face_kept_inside_trim_when_panning"                 => alt::face_kept_inside_trim_when_panning(),
        "face_in_bleed_counts_as_cut"                        => alt::face_in_bleed_counts_as_cut(),
        "layout_adapts_to_keep_group_shot_faces"             => alt::layout_adapts_to_keep_group_shot_faces(),
        "seed_varies_but_is_deterministic"                   => alt::seed_varies_but_is_deterministic(),
        "full_bleed_content_extends_into_bleed"              => alt::full_bleed_content_extends_into_bleed(),
        "insert_auto_layout_places_all_images"               => ealt::insert_auto_layout_places_all_images(),
        "inserted_frames_match_plan_geometry"                => ealt::inserted_frames_match_plan_geometry(),
        "auto_layout_respects_page_limit"                    => ealt::auto_layout_respects_page_limit(),
        "auto_layout_insert_index_clamped_to_content_range"  => ealt::auto_layout_insert_index_clamped_to_content_range(),
        "spread_spacing_roundtrips_through_insert"           => ealt::spread_spacing_roundtrips_through_insert(),
        "reflow_keeps_spread_style_and_overflows"            => ealt::reflow_keeps_spread_style_and_overflows(),
        "reflow_page_limit_credits_replaced_spread"          => ealt::reflow_page_limit_credits_replaced_spread(),
        _ => panic!("unknown test: {name}"),
    }
}
