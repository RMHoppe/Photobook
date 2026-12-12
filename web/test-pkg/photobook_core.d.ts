/* tslint:disable */
/* eslint-disable */

export class FaceDetector {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Detect faces in an RGBA buffer (as returned by `getImageData`).
     * Returns JSON `[{x,y,w,h,score}]`, coordinates normalised to the image.
     */
    detect_rgba(rgba: Uint8Array, width: number, height: number): string;
    /**
     * Build a detector from the raw SeetaFace model bytes.
     */
    constructor(model: Uint8Array);
}

export class PhotobookEditor {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Add content spreads (one, or more when the print spec demands a page
     * multiple). Returns false when the spec's maximum page count blocks it.
     */
    add_page(): boolean;
    /**
     * Add a new text element at (x_mm, y_mm) on the current spread.
     * Returns the new element's unique ID.
     */
    add_text_element(x_mm: number, y_mm: number): number;
    /**
     * Run frame operations (`layout_ops::LayoutOp`, a JSON array) on the
     * selected frames, in selection order — the box-model randomizers, the
     * Randomize Layout tool and layer shuffling all go through here, exactly
     * as page-layout presets do. Percentages refer to the page size. Returns
     * false (and changes nothing) if the JSON is invalid. The caller
     * snapshots undo first.
     */
    apply_frame_ops(ops_json: string): boolean;
    /**
     * Replace the frames of page `side` ("left" | "right" | "page") of the
     * current spread with a layout (`{cells, ops?, gap_mm, margin_mm, seed?}`).
     * The page's photos move into the new cells in reading order; any that
     * do not fit are removed from the page. A frame spanning the fold is cut
     * at the fold first. A layout without a recipe keeps the page's frame
     * styling if all its frames share one (upright); a recipe starts from
     * plain frames. Returns `{ok:true, frames, dropped}` or `{ok:false,
     * error}`. The caller snapshots undo first.
     */
    apply_page_layout(side: string, request_json: string): string;
    assign_image(node_id: number, image_id: string): void;
    /**
     * Begin a drag of a divider chain.
     *
     * When `full_chain` is true the entire connected chain at the same offset is
     * moved together. When false only the selected twin pair (two edges) is moved,
     * which breaks the chain at its endpoints on the first mouse movement.
     */
    begin_divider_drag(edge_id: number, full_chain: boolean, canvas_w: number, canvas_h: number): void;
    /**
     * Prepare for a pinwheel spawn from the given X-junction.
     */
    begin_pinwheel_spawn(tl_id: number, tr_id: number, bl_id: number, br_id: number, junction_nx: number, junction_ny: number): void;
    /**
     * Returns true if the edge can be deleted (interior, non-boundary).
     */
    can_delete_segment(segment_id: number): boolean;
    can_redo(): boolean;
    /**
     * True when `spread_idx` can be re-laid out by `reflow_auto_layout_spread`:
     * a two-page content spread that is not an endpaper spread.
     */
    can_reflow_spread(spread_idx: number): boolean;
    /**
     * Whether the spread at `spread_idx` can be removed without violating any
     * structural or spec-defined minimum. Mirrors the check inside `remove_page`.
     */
    can_remove_page(spread_idx: number): boolean;
    can_undo(): boolean;
    /**
     * Abort the spawn, restoring the original layout.
     */
    cancel_pinwheel_spawn(): void;
    /**
     * Zero out the half_gap on every edge belonging to a selected face.
     */
    clear_selection_gaps(): void;
    /**
     * Capture the current rectangular frame selection as an opaque JSON
     * clipboard payload. The outer response lets the UI report invalid
     * selections without having to understand the payload format.
     */
    copy_selected_layout(): string;
    /**
     * Delete an edge (twin pair) by ID. Returns true on success.
     */
    delete_segment(segment_id: number): boolean;
    /**
     * Delete all currently selected faces.
     * Pinwheel centre faces are dissolved (restoring the X-junction) rather than deleted.
     */
    delete_selected(): boolean;
    /**
     * Delete all currently selected segments.
     */
    delete_selected_segment(): boolean;
    /**
     * Delete the text element with `id` from the current spread.
     */
    delete_text_element(id: number): void;
    /**
     * Redistribute interior vertical dividers so all columns have equal width.
     */
    distribute_selection_h(): void;
    /**
     * Redistribute interior horizontal dividers so all rows have equal height.
     */
    distribute_selection_v(): void;
    end_divider_drag(canvas_w: number, canvas_h: number, shift: boolean): void;
    /**
     * Confirm the current spawn.
     */
    end_pinwheel_spawn(): void;
    /**
     * Single-call export (tests/tools); text uses the registered fonts.
     */
    export_pdf(images_json: string): Uint8Array;
    /**
     * Mirror selected faces left ↔ right within their bounding box.
     */
    flip_selection_h(): void;
    /**
     * Mirror selected faces top ↔ bottom within their bounding box.
     */
    flip_selection_v(): void;
    get_all_selected(): string;
    /**
     * The current spread's background photos as JSON (`BackgroundImage[]`
     * in types.ts), with spans as stored.
     */
    get_bg_images(): string;
    /**
     * Pan/zoom/rotation/flips of the background of `span` (`FrameTransform`
     * JSON), or "null" when there is none.
     */
    get_bg_transform(span: string): string;
    get_bleed_mm(): number;
    /**
     * Returns `{gap, side}` for an all-boundary chain.
     * `side` is one of "top", "bottom", "left", "right".
     */
    get_boundary_chain_gap(edge_id: number): string;
    get_box_model(): string;
    /**
     * Returns `{a, b, axis}` where `a` = Facing::End side (left/top of the
     * visual gap) and `b` = Facing::Start side (right/bottom of the gap).
     * Either value is JSON `null` when the segments in the chain disagree.
     */
    get_chain_half_gaps(edge_id: number): string;
    get_current_spread_index(): number;
    get_current_spread_info(): string;
    get_debug_layout_dump(): string;
    /**
     * Settings a newly enabled numbering starts from.
     */
    get_default_page_numbers(): string;
    /**
     * Drain the dirty-thumbnail set, returning the affected spread *indices*
     * (ids are mapped to current positions at drain time).
     */
    get_dirty_spread_indices(): string;
    get_dividers(canvas_w: number, canvas_h: number): string;
    /**
     * Returns `{a, b, axis}` for a specific edge and its twin only — no chain expansion.
     * Used when a single twin pair is selected via its handle.
     */
    get_edge_pair_half_gaps(edge_id: number): string;
    get_endpapers(): boolean;
    /**
     * Export-related document settings as JSON (consumed by the export worker
     * and the project settings panel).
     */
    get_export_settings(): string;
    get_face_box_model(): string;
    get_face_z_index(id: number): number;
    /**
     * Placement metadata for the image in `face_id` on the current spread, as
     * JSON (`FrameImageInfo` in types.ts), or `"null"` when the face has no
     * image. `effective_dpi` is `null` until the image's natural size has been
     * registered via `register_image_size`. Uses the same cover-factor maths as
     * `get_low_dpi_frames` so the panel agrees with the canvas warning badge.
     */
    get_frame_image_info(face_id: number, canvas_w: number, canvas_h: number): string;
    get_frame_transform(face_id: number): string;
    /**
     * Returns a JSON object `{id: offset, …}` for every non-boundary edge in
     * the current spread.  Call this *before* applying outer margins so the
     * original offsets can be passed back to
     * `set_selection_outer_margins_and_adjust` on each live update, avoiding
     * cumulative drift.
     */
    get_inner_edge_offsets(): string;
    /**
     * The pages of the current spread that take a layout: `["left","right"]`,
     * `["page"]` (single-page and endpaper spreads) or `[]` (wraparound cover).
     */
    get_layout_pages(): string;
    /**
     * Empty means compatible; otherwise the returned text is suitable for a
     * toast. Kept separate from paste so failed actions do not add no-op undo
     * snapshots in the TypeScript undo manager.
     */
    get_layout_paste_error(clipboard: string): string;
    get_low_dpi_frames(canvas_w: number, canvas_h: number): string;
    /**
     * JSON array of the `{family, bold, italic}` faces used by text anywhere
     * in the document that have no registered bytes (they currently fall
     * back to Noto Sans). The frontend fetches these lazily.
     */
    get_missing_font_faces(): string;
    /**
     * Page `side` of the current spread as a layout, for saving to the
     * library: `{ok:true, cells, ops}` — the tiling (content-box fractions
     * measured with the spread's own margin and gap, in reading order) and a
     * recipe that restores each frame's extra margins, rotation, border and
     * stacking — or `{ok:false, error}`.
     */
    get_page_layout(side: string): string;
    /**
     * JSON array of the current spread's page numbers, shaped like
     * `get_text_elements` (id 0). Derived from the document's numbering
     * setting; the canvas draws them but they are not selectable or stored.
     */
    get_page_number_elements(): string;
    /**
     * The document's page-numbering settings as JSON, or "null" when off.
     */
    get_page_numbers(): string;
    get_page_size_mm(): string;
    /**
     * Return the pinwheel centre face IDs as a JSON array.
     */
    get_pinwheel_centers(): string;
    /**
     * Run document-wide pre-export checks and return the issues as JSON.
     * `rules_json` is a `PreflightRules` object (unknown fields ignored).
     */
    get_preflight_report(rules_json: string): string;
    get_print_dpi(): number;
    get_print_spec_id(): string;
    get_render_list(canvas_w: number, canvas_h: number): string;
    get_resolved_spread_delta(canvas_w: number, canvas_h: number): string;
    get_safe_zone_mm(): number;
    get_selected(): number;
    /**
     * Returns the first selected segment ID, or OUTER_FACE if none.
     */
    get_selected_segment(): number;
    get_selected_segment_count(): number;
    /**
     * Returns `{ h: {a,b}|null, v: {a,b}|null }` aggregated across all selected segments.
     * Each axis key is `null` when no selected segment has that orientation.
     * `a`/`b` inside an axis block are `null` when values disagree across segments.
     */
    get_selected_segment_half_gaps(): string;
    get_selected_transform_handles(canvas_w: number, canvas_h: number): string;
    get_selection_count(): number;
    /**
     * Returns `{h, v}` — current half_gap on the inner edges of the selection.
     * `h` = half_gap on Vertical inner edges (gap between side-by-side frames).
     * `v` = half_gap on Horizontal inner edges (gap between stacked frames).
     * `null` means no inner edges of that orientation exist, or values are mixed.
     */
    get_selection_inner_gaps(): string;
    /**
     * Returns `{top, right, bottom, left}` for the outer edges of the current
     * frame selection. An edge is "outer" if it borders a non-selected face or
     * the spread boundary. `null` in any slot means the outer edges on that
     * axis have mixed values.
     */
    get_selection_outer_margins(): string;
    get_spine_min_mm(): number;
    get_spine_mm_per_page(): number;
    get_spread_count(): number;
    /**
     * Photos placed on a spread, for re-flow: JSON `[{id, width, height}]`
     * with registered pixel sizes (0 when unknown), each id once.
     */
    get_spread_images(spread_idx: number): string;
    get_spread_left_bg(): string;
    get_spread_right_bg(): string;
    /**
     * Spacing of an existing spread, for prefilling the auto-layout dialog:
     * `{"margin_mm": …, "gap_mm": …, "has_images": …}` (page margin from the
     * trim, 0 = full bleed; widest interior gap excluding the fold;
     * `has_images` tells callers whether the spread was designed at all).
     */
    get_spread_spacing(spread_idx: number): string;
    get_spreads_info(): string;
    /**
     * Return JSON array of all text elements on the current spread, each with
     * its resolved `layout` (mm, element-local frame) for drawing and hit-testing.
     */
    get_text_elements(): string;
    /**
     * Page colours and background photos of a spread for its footer
     * thumbnail (`ThumbnailBackground` in types.ts), photos in px of a
     * `thumb_w`-wide thumbnail of the whole spread (trim only, no bleed).
     */
    get_thumbnail_backgrounds(spread_idx: number, thumb_w: number): string;
    get_thumbnail_data(spread_idx: number, thumb_w: number, thumb_h: number): string;
    get_transform_box_model(): string;
    /**
     * Returns a JSON array of all image IDs that are placed in at least one
     * frame or page background across all spreads in the document — the one
     * list export, missing-image detection/re-link and the sidebar's "used"
     * badges read.
     */
    get_used_image_ids(): string;
    /**
     * Return all X-junctions as a JSON array of
     * `{nx, ny, tl_id, tr_id, bl_id, br_id}` (normalised spread coords).
     */
    get_xjunctions(): string;
    hit_test(x: number, y: number, canvas_w: number, canvas_h: number): number;
    hovered_divider(canvas_w: number, canvas_h: number): number;
    /**
     * Insert the spreads of a `Plan` (as returned by `plan_auto_layout`)
     * before spread index `insert_at`. The index is clamped to the content
     * range (after the cover, before the back cover, and inside the endpaper
     * spreads when endpapers are on). Returns
     * `{"ok":true,"first":idx,"count":n}` or `{"ok":false,"error":…}`.
     * Callers snapshot undo first, so the whole insert is one undo step.
     */
    insert_auto_layout_spreads(plan_json: string, insert_at: number): string;
    is_segment_selected(segment_id: number): boolean;
    is_selected(id: number): boolean;
    /**
     * True when the first selected segment is a boundary edge.
     */
    is_selected_segment_boundary(): boolean;
    load_state(json: string): boolean;
    move_face_z_order(id: number, direction: string): void;
    move_spread(from_idx: number, to_idx: number): void;
    /**
     * Quick position update for a text element (used during drag, avoids full JSON round-trip).
     */
    move_text_element(id: number, x_mm: number, y_mm: number): void;
    /**
     * Move selection to the neighbour in `direction` (up/down/left/right).
     */
    navigate(direction: string): void;
    constructor(page_width_mm: number, page_height_mm: number, bleed_mm: number);
    /**
     * Where a layout dragged over the canvas at `rel_x` (CSS px from the
     * layout rect's left) would land, for the drop preview. The request is
     * `{cells, ops?, gap_mm, margin_mm, seed?}`; the recipe is run on a copy
     * of the spread, so the preview shows exactly what the drop will do.
     * Returns `{ok:true, side, page, cells}` — cells as CSS px rects
     * relative to the layout rect plus `rotation_deg`, `page` clipped to
     * the trim — or `{ok:false, error}`.
     */
    page_layout_drop_preview(rel_x: number, canvas_w: number, canvas_h: number, request_json: string): string;
    /**
     * Replace the selected rectangular region while preserving its outline.
     * The caller must create the undo snapshot immediately before this call.
     */
    paste_layout(clipboard: string): boolean;
    /**
     * Phase 1 of the staged export. Decodes images and pre-allocates one PDF
     * page per spread. Returns the total spread count so the caller can loop
     * over `pdf_export_spread`. Returns 0 on failure.
     */
    pdf_export_begin(images_json: string): number;
    /**
     * Phase 1 of the staged export for one output file. `target` selects which
     * spreads are included: "all" (single PDF), "cover", or "body". Consumes the
     * staged images; `pdf_export_finish` hands them back so a second target
     * can be exported without re-staging. Fonts come from the registry
     * (`register_font`). Returns the output page count, 0 on failure.
     */
    pdf_export_begin_target(target: string): number;
    /**
     * Phase 1 of the staged export using pre-staged raw bytes (no base64/JSON overhead).
     * Consumes the staging buffers. Returns the total output page count, 0 on failure.
     */
    pdf_export_begin_v2(): number;
    /**
     * Phase 3 of the staged export. Serialises and returns the finished PDF,
     * then clears the internal state. The staged image source bytes are
     * returned to the staging buffers so a follow-up `pdf_export_begin_target`
     * (cover/body split) can run without the caller re-staging them.
     */
    pdf_export_finish(): Uint8Array;
    /**
     * Phase 2 of the staged export. Renders one spread into the PDF.
     * Call this `total` times (the value returned by `pdf_export_begin`).
     * Returns a JSON string with per-phase timing data for profiling.
     */
    pdf_export_spread(): string;
    /**
     * Stage raw image bytes for the next `pdf_export_begin_v2` call.
     * The bytes are the original encoded file (JPEG, PNG, …); no base64 needed.
     */
    pdf_stage_image(id: string, bytes: Uint8Array): void;
    /**
     * Plan auto-layout pages for a `PlanRequest` JSON (optionally with
     * `replace_spreads`). Returns the `Plan` JSON extended with
     * `spread_count` and `fits_page_limit`, or `{"error": …}` on malformed
     * input.
     */
    plan_auto_layout(request_json: string): string;
    /**
     * Assign a random symmetric half-gap to every inner chain in the current spread.
     * `min`/`max` are half-gap values; each chain gets one random value so both
     * sides of the visual gap are equal.
     */
    randomize_inner_gaps(min: number, max: number): void;
    redo(): boolean;
    /**
     * Re-lay out spread `spread_idx` from a `Plan`: its first two pages
     * replace the spread's frames — keeping the spread's id, label,
     * backgrounds and text — and any further pages become new spreads right
     * after it (same backgrounds). Returns `{"ok":true,"first","count"}`
     * (count = spreads now holding the plan) or `{"ok":false,"error":…}`.
     * Callers snapshot undo first, so the re-flow is one undo step.
     */
    reflow_auto_layout_spread(plan_json: string, spread_idx: number): string;
    /**
     * Register a font file for text layout and PDF export under
     * "family:bold:italic". Returns false if the bytes are not a readable
     * TTF/OTF. Text re-lays out on the next read, so callers just redraw.
     */
    register_font(family: string, bold: boolean, italic: boolean, bytes: Uint8Array): boolean;
    register_image_size(image_id: string, width_px: number, height_px: number): void;
    remove_bg_image(span: string): boolean;
    /**
     * Remove the given spread (plus trailing spreads when the print spec
     * demands a page multiple). Returns false when the spec's minimum page
     * count or the structural minimum blocks it.
     */
    remove_page(spread_idx: number): boolean;
    reset_undo(): void;
    /**
     * Side-handle drag: set the box width of text `id` to `width_mm`
     * (an auto-width element becomes fixed-width). The opposite edge stays
     * put — its top corner, so the text re-wraps downwards — in spread space,
     * rotation included: `keep_right` for the left handle, else the left edge.
     */
    resize_text_width(id: number, width_mm: number, keep_right: boolean): void;
    /**
     * Rotate selected faces 90° counter-clockwise within their bounding box.
     *
     * Normalized transform: (nx, ny) → (ny, 1−nx).
     * V at nx → H at ny=1−nx          (facing flipped)
     * H at ny → V at nx=ny            (facing unchanged)
     * Face wiring: left←top, top←right, right←bottom, bottom←left
     */
    rotate_selection_ccw(): void;
    /**
     * Rotate selected faces 90° clockwise within their bounding box.
     *
     * Normalized transform: (nx, ny) → (1−ny, nx).
     * V at nx → H at ny=nx            (facing unchanged)
     * H at ny → V at nx=1−ny          (facing flipped)
     * Face wiring: left←bottom, top←left, right←top, bottom←right
     */
    rotate_selection_cw(): void;
    save_state(): string;
    /**
     * Select all faces and all interior edges in the current spread.
     */
    select_all(): void;
    select_all_in_rect(rx: number, ry: number, rw: number, rh: number, canvas_w: number, canvas_h: number): void;
    /**
     * Replace the face selection with a single face (or clear if OUTER_FACE).
     * Also clears segment selection (plain-click behaviour).
     */
    select_face(id: number): void;
    select_faces_in_rect(rx: number, ry: number, rw: number, rh: number, canvas_w: number, canvas_h: number): void;
    /**
     * Replace the segment selection with a single edge, clearing face selection.
     * Passing OUTER_FACE clears segment selection only.
     */
    select_segment(segment_id: number): void;
    /**
     * Returns true if any selected frame has a non-zero half_gap on any of
     * its four edges, or a non-zero face rotation.
     */
    selection_has_transformations(): boolean;
    /**
     * Returns true if ≥2 selected faces tile a complete rectangle (no gaps).
     */
    selection_is_rectangular(): boolean;
    /**
     * Put `image_id` behind the page(s) of `span`, centred at cover-fit.
     * Replaces any background sharing a page with it; replacing the photo
     * of the same span keeps its opacity and flips.
     */
    set_bg_image(span: string, image_id: string): boolean;
    set_bg_opacity(span: string, opacity: number): boolean;
    /**
     * Move the background of `from` to `to`, keeping photo, pan and opacity
     * (backgrounds already on the pages of `to` are replaced).
     */
    set_bg_span(from: string, to: string): boolean;
    /**
     * Same clamping as a frame's `set_image_transform`.
     */
    set_bg_transform(span: string, pan_x: number, pan_y: number, scale: number, rotation_deg: number, flip_h: boolean, flip_v: boolean): boolean;
    set_bleed_visible(visible: boolean): void;
    /**
     * Set half_gap on every edge in the all-boundary chain containing `edge_id`.
     */
    set_boundary_chain_gap(edge_id: number, v: number): void;
    set_box_model(json: string): void;
    /**
     * Set half_gap on the Facing::End edges of the chain (left/top side of gap).
     */
    set_chain_half_gap_a(edge_id: number, v: number): void;
    /**
     * Set half_gap on the Facing::Start edges of the chain (right/bottom side of gap).
     */
    set_chain_half_gap_b(edge_id: number, v: number): void;
    set_current_spread(spread_idx: number): void;
    set_endpapers(enabled: boolean): void;
    set_export_settings(crop_marks: boolean, split_cover: boolean, body_pages: boolean, cover_pages: boolean, cover_wrap_mm: number): void;
    set_face_box_model(json: string): void;
    set_face_box_model_field(face_id: number, field: string, value: number): void;
    set_face_frame_rotation(face_id: number, rotation_deg: number): void;
    set_face_rotation_deg(deg: number): void;
    set_image_transform(node_id: number, pan_x: number, pan_y: number, scale: number, rotation_deg: number, flip_h: boolean, flip_v: boolean): void;
    set_mouse_pos(x: number, y: number): void;
    set_node_margin(top: number, right: number, bottom: number, left: number): void;
    /**
     * Store the page-count rules of the selected print-shop spec
     * (0 disables a rule) and append blank spreads until the document
     * satisfies the minimum and multiple.
     */
    set_page_count_rules(min_pages: number, max_pages: number, multiple_of: number): void;
    /**
     * Install page-numbering settings ("null" = off). Returns false (and
     * changes nothing) for JSON that is not a `PageNumbering`.
     */
    set_page_numbers(json: string): boolean;
    set_page_settings(width_mm: number, height_mm: number, bleed_mm: number, safe_zone_mm: number, spine_mm_per_page: number, spine_min_mm: number, print_dpi: number): void;
    set_print_spec_id(id: string): void;
    /**
     * Set half_gap on the Facing::End (left/top) side of all selected chains.
     */
    set_selected_segment_half_gap_a(v: number): void;
    /**
     * Set half_gap on the Facing::End side of selected chains with the given orientation ("h"/"v").
     */
    set_selected_segment_half_gap_a_axis(axis: string, v: number): void;
    /**
     * Set half_gap on the Facing::Start (right/bottom) side of all selected chains.
     */
    set_selected_segment_half_gap_b(v: number): void;
    /**
     * Set half_gap on the Facing::Start side of selected chains with the given orientation ("h"/"v").
     */
    set_selected_segment_half_gap_b_axis(axis: string, v: number): void;
    /**
     * Set half_gap on all inner edges of the current selection.
     * `json` = `{h?: number|null, v?: number|null}`.
     * `h` applies to Vertical inner edges; `v` applies to Horizontal inner edges.
     * `null` fields are skipped.
     */
    set_selection_inner_gaps(json: string): void;
    /**
     * Set the half-gap on the outer edges of the current frame selection.
     * Outer edges are those bordering a non-selected face or the spread boundary.
     * `null` fields in the JSON are skipped.
     *
     * After applying outer-edge margins, a second pass adjusts concave corners:
     * if a selected frame has a corner where BOTH edges are interior (facing other
     * selected frames), and those adjacent frames each have an outer edge on the same
     * side at that vertex, the inner frame shrinks and the outer frames expand so the
     * gap wraps cleanly around the corner without gaps or overlaps.
     */
    set_selection_outer_margins(json: string): void;
    /**
     * Apply outer margins, keeping perimeter-connected divider chains aligned
     * at concave corners. Other internal dividers retain their relative position
     * within the margin-inset content area.  The mapping is from the *original* content area
     * (defined by `original_margins_json`, captured before the first drag
     * update) to the new content area (defined by `margins_json`), so that
     * inner edges are stationary when the margins haven't actually changed.
     *
     * `original_offsets_json` is the verbatim output of `get_inner_edge_offsets`
     * captured before the first margin was applied for this tool activation.
     * `original_margins_json` is the verbatim output of `get_selection_outer_margins`
     * captured at the same moment.
     */
    set_selection_outer_margins_and_adjust(margins_json: string, original_offsets_json: string, original_margins_json: string): void;
    set_snap_disabled(disabled: boolean): void;
    set_spread_left_bg(color: string): void;
    set_spread_right_bg(color: string): void;
    /**
     * Push the current document onto the undo stack and clear redo.
     */
    snapshot_undo(): void;
    split_axis_hint(canvas_w: number, canvas_h: number): string;
    split_axis_hint_for(id: number, canvas_w: number, canvas_h: number): string;
    split_face_at(id: number, axis: string, ratio: number): boolean;
    /**
     * Split `face_id` into `count` leaf faces using recursive binary halving with
     * alternating axes, then return the leaf face IDs as a JSON array in traversal
     * order (first half before second half at each level).
     *
     * `prefer_vertical` selects the axis of the first cut:
     *   true  → vertical (left / right)
     *   false → horizontal (top / bottom)
     *
     * Subsequent levels alternate the axis automatically.
     */
    split_face_for_multi_drop(face_id: number, count: number, prefer_vertical: boolean): string;
    split_face_into_n(id: number, axis: string, n: number): boolean;
    split_face_into_quadrant_n(id: number, n: number): boolean;
    swap_images(node_a: number, node_b: number): void;
    toggle_all_in_rect(rx: number, ry: number, rw: number, rh: number, canvas_w: number, canvas_h: number): void;
    toggle_faces_in_rect(rx: number, ry: number, rw: number, rh: number, canvas_w: number, canvas_h: number): void;
    /**
     * Toggle a segment in/out of the selection without touching face selection.
     * (cmd/ctrl-click behaviour.)
     */
    toggle_segment(segment_id: number): void;
    /**
     * Toggle a face in/out of the selection without touching segment selection.
     * (cmd/ctrl-click behaviour.)
     */
    toggle_selection(id: number): void;
    undo(): boolean;
    update_divider_drag(mouse_x: number, mouse_y: number, canvas_w: number, canvas_h: number, shift: boolean): void;
    /**
     * Update the live spawn preview with the current mouse position (normalised).
     */
    update_pinwheel_spawn(mouse_nx: number, mouse_ny: number): void;
    /**
     * Update a text element by full replacement (matched by id field in JSON).
     */
    update_text_element(json: string): void;
}

export function compute_image_cover(frame_w: number, frame_h: number, img_w: number, img_h: number, pan_x: number, pan_y: number, user_scale: number, rotation_deg: number): string;

/**
 * Find the main subject in an RGBA buffer (as returned by `getImageData`).
 * Returns JSON `{x,y,w,h}` normalised to the image, or `null` when the photo
 * has no distinct subject (flat or too small).
 */
export function detect_subject_rgba(rgba: Uint8Array, width: number, height: number): string;

export function init_panic_hook(): void;

/**
 * A layout realised on a standalone page, for library thumbnails and for
 * authoring presets: `{cells, ops?, gap_mm, margin_mm, seed?, page_w_mm,
 * page_h_mm}` → `{ok:true, frames}` with each frame's inner rect in page mm
 * (from the trim's top-left), rotation, z, border, shadow and opacity,
 * back to front; or `{ok:false, error}`. Runs exactly the code a drop runs.
 */
export function page_layout_preview(request_json: string): string;

/**
 * A tiling's cells from cut / pinwheel steps: `[steps]` → `{ok:true,
 * cells, pinwheel_centers}` (cells in creation order) or `{ok:false, error}`.
 */
export function tiling_from_steps(steps_json: string): string;

/**
 * The cut / pinwheel steps that draw a tiling: `[cells]` → `{ok:true,
 * steps, order}` (`order[k]` = the input cell that step-built frame `k`
 * is) or `{ok:false, error}` when it can't be drawn with cuts and pinwheels.
 */
export function tiling_to_steps(cells_json: string): string;

export function wasm_test_list(): string;

export function wasm_test_run(name: string): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_facedetector_free: (a: number, b: number) => void;
    readonly __wbg_photobookeditor_free: (a: number, b: number) => void;
    readonly compute_image_cover: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly detect_subject_rgba: (a: number, b: number, c: number, d: number) => [number, number];
    readonly facedetector_detect_rgba: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly facedetector_new: (a: number, b: number) => [number, number, number];
    readonly init_panic_hook: () => void;
    readonly page_layout_preview: (a: number, b: number) => [number, number];
    readonly photobookeditor_add_page: (a: number) => number;
    readonly photobookeditor_add_text_element: (a: number, b: number, c: number) => number;
    readonly photobookeditor_apply_frame_ops: (a: number, b: number, c: number) => number;
    readonly photobookeditor_apply_page_layout: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly photobookeditor_assign_image: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_begin_divider_drag: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly photobookeditor_begin_pinwheel_spawn: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly photobookeditor_can_delete_segment: (a: number, b: number) => number;
    readonly photobookeditor_can_redo: (a: number) => number;
    readonly photobookeditor_can_reflow_spread: (a: number, b: number) => number;
    readonly photobookeditor_can_remove_page: (a: number, b: number) => number;
    readonly photobookeditor_can_undo: (a: number) => number;
    readonly photobookeditor_cancel_pinwheel_spawn: (a: number) => void;
    readonly photobookeditor_clear_selection_gaps: (a: number) => void;
    readonly photobookeditor_copy_selected_layout: (a: number) => [number, number];
    readonly photobookeditor_delete_segment: (a: number, b: number) => number;
    readonly photobookeditor_delete_selected: (a: number) => number;
    readonly photobookeditor_delete_selected_segment: (a: number) => number;
    readonly photobookeditor_delete_text_element: (a: number, b: number) => void;
    readonly photobookeditor_distribute_selection_h: (a: number) => void;
    readonly photobookeditor_distribute_selection_v: (a: number) => void;
    readonly photobookeditor_end_divider_drag: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_end_pinwheel_spawn: (a: number) => void;
    readonly photobookeditor_export_pdf: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_flip_selection_h: (a: number) => void;
    readonly photobookeditor_flip_selection_v: (a: number) => void;
    readonly photobookeditor_get_all_selected: (a: number) => [number, number];
    readonly photobookeditor_get_bg_images: (a: number) => [number, number];
    readonly photobookeditor_get_bg_transform: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_bleed_mm: (a: number) => number;
    readonly photobookeditor_get_boundary_chain_gap: (a: number, b: number) => [number, number];
    readonly photobookeditor_get_box_model: (a: number) => [number, number];
    readonly photobookeditor_get_chain_half_gaps: (a: number, b: number) => [number, number];
    readonly photobookeditor_get_current_spread_index: (a: number) => number;
    readonly photobookeditor_get_current_spread_info: (a: number) => [number, number];
    readonly photobookeditor_get_debug_layout_dump: (a: number) => [number, number];
    readonly photobookeditor_get_default_page_numbers: (a: number) => [number, number];
    readonly photobookeditor_get_dirty_spread_indices: (a: number) => [number, number];
    readonly photobookeditor_get_dividers: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_edge_pair_half_gaps: (a: number, b: number) => [number, number];
    readonly photobookeditor_get_endpapers: (a: number) => number;
    readonly photobookeditor_get_export_settings: (a: number) => [number, number];
    readonly photobookeditor_get_face_box_model: (a: number) => [number, number];
    readonly photobookeditor_get_face_z_index: (a: number, b: number) => number;
    readonly photobookeditor_get_frame_image_info: (a: number, b: number, c: number, d: number) => [number, number];
    readonly photobookeditor_get_frame_transform: (a: number, b: number) => [number, number];
    readonly photobookeditor_get_inner_edge_offsets: (a: number) => [number, number];
    readonly photobookeditor_get_layout_pages: (a: number) => [number, number];
    readonly photobookeditor_get_layout_paste_error: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_low_dpi_frames: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_missing_font_faces: (a: number) => [number, number];
    readonly photobookeditor_get_page_layout: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_page_number_elements: (a: number) => [number, number];
    readonly photobookeditor_get_page_numbers: (a: number) => [number, number];
    readonly photobookeditor_get_page_size_mm: (a: number) => [number, number];
    readonly photobookeditor_get_pinwheel_centers: (a: number) => [number, number];
    readonly photobookeditor_get_preflight_report: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_print_dpi: (a: number) => number;
    readonly photobookeditor_get_print_spec_id: (a: number) => [number, number];
    readonly photobookeditor_get_render_list: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_resolved_spread_delta: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_safe_zone_mm: (a: number) => number;
    readonly photobookeditor_get_selected: (a: number) => number;
    readonly photobookeditor_get_selected_segment: (a: number) => number;
    readonly photobookeditor_get_selected_segment_count: (a: number) => number;
    readonly photobookeditor_get_selected_segment_half_gaps: (a: number) => [number, number];
    readonly photobookeditor_get_selected_transform_handles: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_selection_count: (a: number) => number;
    readonly photobookeditor_get_selection_inner_gaps: (a: number) => [number, number];
    readonly photobookeditor_get_selection_outer_margins: (a: number) => [number, number];
    readonly photobookeditor_get_spine_min_mm: (a: number) => number;
    readonly photobookeditor_get_spine_mm_per_page: (a: number) => number;
    readonly photobookeditor_get_spread_count: (a: number) => number;
    readonly photobookeditor_get_spread_images: (a: number, b: number) => [number, number];
    readonly photobookeditor_get_spread_left_bg: (a: number) => [number, number];
    readonly photobookeditor_get_spread_right_bg: (a: number) => [number, number];
    readonly photobookeditor_get_spread_spacing: (a: number, b: number) => [number, number];
    readonly photobookeditor_get_spreads_info: (a: number) => [number, number];
    readonly photobookeditor_get_text_elements: (a: number) => [number, number];
    readonly photobookeditor_get_thumbnail_backgrounds: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_get_thumbnail_data: (a: number, b: number, c: number, d: number) => [number, number];
    readonly photobookeditor_get_transform_box_model: (a: number) => [number, number];
    readonly photobookeditor_get_used_image_ids: (a: number) => [number, number];
    readonly photobookeditor_get_xjunctions: (a: number) => [number, number];
    readonly photobookeditor_hit_test: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly photobookeditor_hovered_divider: (a: number, b: number, c: number) => number;
    readonly photobookeditor_insert_auto_layout_spreads: (a: number, b: number, c: number, d: number) => [number, number];
    readonly photobookeditor_is_segment_selected: (a: number, b: number) => number;
    readonly photobookeditor_is_selected: (a: number, b: number) => number;
    readonly photobookeditor_is_selected_segment_boundary: (a: number) => number;
    readonly photobookeditor_load_state: (a: number, b: number, c: number) => number;
    readonly photobookeditor_move_face_z_order: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_move_spread: (a: number, b: number, c: number) => void;
    readonly photobookeditor_move_text_element: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_navigate: (a: number, b: number, c: number) => void;
    readonly photobookeditor_new: (a: number, b: number, c: number) => number;
    readonly photobookeditor_page_layout_drop_preview: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly photobookeditor_paste_layout: (a: number, b: number, c: number) => number;
    readonly photobookeditor_pdf_export_begin: (a: number, b: number, c: number) => number;
    readonly photobookeditor_pdf_export_begin_target: (a: number, b: number, c: number) => number;
    readonly photobookeditor_pdf_export_begin_v2: (a: number) => number;
    readonly photobookeditor_pdf_export_finish: (a: number) => [number, number];
    readonly photobookeditor_pdf_export_spread: (a: number) => [number, number];
    readonly photobookeditor_pdf_stage_image: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly photobookeditor_plan_auto_layout: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_randomize_inner_gaps: (a: number, b: number, c: number) => void;
    readonly photobookeditor_redo: (a: number) => number;
    readonly photobookeditor_reflow_auto_layout_spread: (a: number, b: number, c: number, d: number) => [number, number];
    readonly photobookeditor_register_font: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly photobookeditor_register_image_size: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly photobookeditor_remove_bg_image: (a: number, b: number, c: number) => number;
    readonly photobookeditor_remove_page: (a: number, b: number) => number;
    readonly photobookeditor_reset_undo: (a: number) => void;
    readonly photobookeditor_resize_text_width: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_rotate_selection_ccw: (a: number) => void;
    readonly photobookeditor_rotate_selection_cw: (a: number) => void;
    readonly photobookeditor_save_state: (a: number) => [number, number];
    readonly photobookeditor_select_all: (a: number) => void;
    readonly photobookeditor_select_all_in_rect: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly photobookeditor_select_face: (a: number, b: number) => void;
    readonly photobookeditor_select_faces_in_rect: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly photobookeditor_select_segment: (a: number, b: number) => void;
    readonly photobookeditor_selection_has_transformations: (a: number) => number;
    readonly photobookeditor_selection_is_rectangular: (a: number) => number;
    readonly photobookeditor_set_bg_image: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly photobookeditor_set_bg_opacity: (a: number, b: number, c: number, d: number) => number;
    readonly photobookeditor_set_bg_span: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly photobookeditor_set_bg_transform: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => number;
    readonly photobookeditor_set_bleed_visible: (a: number, b: number) => void;
    readonly photobookeditor_set_boundary_chain_gap: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_box_model: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_chain_half_gap_a: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_chain_half_gap_b: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_current_spread: (a: number, b: number) => void;
    readonly photobookeditor_set_endpapers: (a: number, b: number) => void;
    readonly photobookeditor_set_export_settings: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly photobookeditor_set_face_box_model: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_face_box_model_field: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly photobookeditor_set_face_frame_rotation: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_face_rotation_deg: (a: number, b: number) => void;
    readonly photobookeditor_set_image_transform: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly photobookeditor_set_mouse_pos: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_node_margin: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly photobookeditor_set_page_count_rules: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_set_page_numbers: (a: number, b: number, c: number) => number;
    readonly photobookeditor_set_page_settings: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly photobookeditor_set_print_spec_id: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_selected_segment_half_gap_a: (a: number, b: number) => void;
    readonly photobookeditor_set_selected_segment_half_gap_a_axis: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_set_selected_segment_half_gap_b: (a: number, b: number) => void;
    readonly photobookeditor_set_selected_segment_half_gap_b_axis: (a: number, b: number, c: number, d: number) => void;
    readonly photobookeditor_set_selection_inner_gaps: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_selection_outer_margins: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_selection_outer_margins_and_adjust: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly photobookeditor_set_snap_disabled: (a: number, b: number) => void;
    readonly photobookeditor_set_spread_left_bg: (a: number, b: number, c: number) => void;
    readonly photobookeditor_set_spread_right_bg: (a: number, b: number, c: number) => void;
    readonly photobookeditor_snapshot_undo: (a: number) => void;
    readonly photobookeditor_split_axis_hint: (a: number, b: number, c: number) => [number, number];
    readonly photobookeditor_split_axis_hint_for: (a: number, b: number, c: number, d: number) => [number, number];
    readonly photobookeditor_split_face_at: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly photobookeditor_split_face_for_multi_drop: (a: number, b: number, c: number, d: number) => [number, number];
    readonly photobookeditor_split_face_into_n: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly photobookeditor_split_face_into_quadrant_n: (a: number, b: number, c: number) => number;
    readonly photobookeditor_swap_images: (a: number, b: number, c: number) => void;
    readonly photobookeditor_toggle_all_in_rect: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly photobookeditor_toggle_faces_in_rect: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly photobookeditor_toggle_segment: (a: number, b: number) => void;
    readonly photobookeditor_toggle_selection: (a: number, b: number) => void;
    readonly photobookeditor_undo: (a: number) => number;
    readonly photobookeditor_update_divider_drag: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly photobookeditor_update_pinwheel_spawn: (a: number, b: number, c: number) => void;
    readonly photobookeditor_update_text_element: (a: number, b: number, c: number) => void;
    readonly tiling_from_steps: (a: number, b: number) => [number, number];
    readonly tiling_to_steps: (a: number, b: number) => [number, number];
    readonly wasm_test_list: () => [number, number];
    readonly wasm_test_run: (a: number, b: number) => void;
    readonly BrotliDecoderCreateInstance: (a: number, b: number, c: number) => number;
    readonly BrotliDecoderDecompress: (a: number, b: number, c: number, d: number) => number;
    readonly BrotliDecoderDecompressWithReturnInfo: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly BrotliDecoderDecompressPrealloc: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => void;
    readonly BrotliDecoderDecompressStream: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly BrotliDecoderDecompressStreaming: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly BrotliDecoderDestroyInstance: (a: number) => void;
    readonly BrotliDecoderErrorString: (a: number) => number;
    readonly BrotliDecoderFreeU8: (a: number, b: number, c: number) => void;
    readonly BrotliDecoderFreeUsize: (a: number, b: number, c: number) => void;
    readonly BrotliDecoderGetErrorCode: (a: number) => number;
    readonly BrotliDecoderGetErrorString: (a: number) => number;
    readonly BrotliDecoderHasMoreOutput: (a: number) => number;
    readonly BrotliDecoderIsFinished: (a: number) => number;
    readonly BrotliDecoderIsUsed: (a: number) => number;
    readonly BrotliDecoderMallocU8: (a: number, b: number) => number;
    readonly BrotliDecoderMallocUsize: (a: number, b: number) => number;
    readonly BrotliDecoderSetParameter: (a: number, b: number, c: number) => void;
    readonly BrotliDecoderTakeOutput: (a: number, b: number) => number;
    readonly BrotliDecoderVersion: () => number;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
