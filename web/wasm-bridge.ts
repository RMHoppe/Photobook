// wasm-bridge.ts — Typed wrappers around the JSON-returning WASM methods.
//
// Every method on PhotobookEditor that returns a JSON string has a corresponding
// typed function here that calls JSON.parse and casts to the correct interface.
// Callers import from here instead of calling editor.get_xxx() + JSON.parse() directly,
// so a Rust field rename produces a TypeScript compile error rather than a silent undefined.

// Imports only the generated bindings and types, so the workers (which own
// their own WASM instance) can import these wrappers too.
import {
  PhotobookEditor, FaceDetector, cewe_render_fill, cewe_render_photo, compute_image_cover, cut_tool_ratios, image_pan_after_drag, detect_subject_rgba, group_similar_photos,
  image_fingerprint_rgba, image_quality_rgba, page_layout_preview, tiling_from_steps, tiling_to_steps,
} from './pkg/photobook_core.js';
import type {
  SpreadInfo, SpreadSummary, PageSize, ExportSettings,
  PreflightRules, PreflightIssue,
  RenderFrame, Divider, LowDpiFrame, FrameImageInfo,
  BoxModel, FrameTransform, BackgroundImage, ResolvedBackground, ThumbnailBackground, ImageTarget,
  ImageCoverResult, TextElement, ResolvedTextElement, FontFaceRef, PageNumbering,
  ResolvedSpread, SpreadDelta, XJunction, ChainHalfGaps, MultiDividerGaps,
  MarginInsets,
  InnerGaps,
  BoundaryGap,
  LayoutCopyResult,
  AutoLayoutRequest, AutoLayoutPlan, AutoLayoutInsertResult, SpreadSpacing, SpreadImage, PlanNode,
  ImportSpreadsRequest, ImportSpreadsResult,
  LayoutCell, LayoutDropPreview, LayoutPageSide, ApplyPageLayoutResult, PageLayoutReadResult, LayoutOp, LayoutPreviewResult, TilingStep, TilingFromStepsResult, TilingToStepsResult,
  GroupSimilarRequest, SimilarGroup,
  CeweExportRequest, CeweExportResult, CeweRender,
  PrepTask, SpreadPhases, AutoLayoutFaceBox, DetectedFace, PhotoFingerprint, PhotoQuality,
} from './types.js';

// ---------------------------------------------------------------------------
// Spread / page
// ---------------------------------------------------------------------------

export function getSpreadInfo(editor: PhotobookEditor): SpreadInfo {
  return JSON.parse(editor.get_current_spread_info()) as SpreadInfo;
}

export function getSpreadsInfo(editor: PhotobookEditor): SpreadSummary[] {
  return JSON.parse(editor.get_spreads_info()) as SpreadSummary[];
}

export function getPageSizeMm(editor: PhotobookEditor): PageSize {
  return JSON.parse(editor.get_page_size_mm()) as PageSize;
}

/** Page count of the full PDF export with the current settings (cover and
 *  body files together when split), from Rust's export page jobs. */
export function getPdfPageCount(editor: PhotobookEditor): number {
  return editor.pdf_page_count();
}

/** Interior page count as the page-count rules see it (two per content
 *  spread, endpaper blanks included; covers not counted). */
export function getInteriorPageCount(editor: PhotobookEditor): number {
  return editor.interior_page_count();
}

/** The print shop's maximum interior page count (0 = none). Advisory only. */
export function getPageRuleMax(editor: PhotobookEditor): number {
  return editor.page_rule_max();
}

/** The print shop's interior page-count multiple (0 or 1 = none). Advisory only. */
export function getPageRuleMultiple(editor: PhotobookEditor): number {
  return editor.page_rule_multiple();
}

export function getExportSettings(editor: PhotobookEditor): ExportSettings {
  return JSON.parse(editor.get_export_settings()) as ExportSettings;
}

// ---------------------------------------------------------------------------
// Staged PDF export (export-worker.ts)
// ---------------------------------------------------------------------------

/** Photo placements of every page of the running export pass, by page. */
export function pdfExportTasks(editor: PhotobookEditor): PrepTask[][] {
  return JSON.parse(editor.pdf_export_tasks()) as PrepTask[][];
}

/** Image ids the next pdfExportSpread draws that are not staged yet. */
export function pdfExportPendingImages(editor: PhotobookEditor): string[] {
  return JSON.parse(editor.pdf_export_pending_images()) as string[];
}

const NO_SPREAD_PHASES: SpreadPhases = { decode_ms: 0, crop_ms: 0, resample_ms: 0, color_ms: 0, encode_ms: 0, image_count: 0 };

/** Render the next page of the running export; returns its phase timings
 *  (zeros when Rust has none to report). */
export function pdfExportSpread(editor: PhotobookEditor): SpreadPhases {
  const json = editor.pdf_export_spread();
  try { return { ...NO_SPREAD_PHASES, ...(JSON.parse(json) as Partial<SpreadPhases>) }; }
  catch { return { ...NO_SPREAD_PHASES }; }
}

export function getPreflightReport(editor: PhotobookEditor, rules: PreflightRules): PreflightIssue[] {
  return JSON.parse(editor.get_preflight_report(JSON.stringify(rules))) as PreflightIssue[];
}


// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export function getRenderList(editor: PhotobookEditor, w: number, h: number): RenderFrame[] {
  return JSON.parse(editor.get_render_list(w, h)) as RenderFrame[];
}

export function getDividers(editor: PhotobookEditor, w: number, h: number): Divider[] {
  return JSON.parse(editor.get_dividers(w, h)) as Divider[];
}

export function getFrameImageInfo(editor: PhotobookEditor, faceId: number, w: number, h: number): FrameImageInfo | null {
  return JSON.parse(editor.get_frame_image_info(faceId, w, h)) as FrameImageInfo | null;
}

export function getLowDpiFrames(editor: PhotobookEditor, w: number, h: number): LowDpiFrame[] {
  return JSON.parse(editor.get_low_dpi_frames(w, h)) as LowDpiFrame[];
}

// ---------------------------------------------------------------------------
// Chain half-gaps (per-side)
// ---------------------------------------------------------------------------

export function getSelectedSegmentHalfGaps(editor: PhotobookEditor): MultiDividerGaps {
  return JSON.parse(editor.get_selected_segment_half_gaps()) as MultiDividerGaps;
}

export function setSelectedSegmentHalfGapAAxis(editor: PhotobookEditor, axis: 'h' | 'v', v: number): void {
  editor.set_selected_segment_half_gap_a_axis(axis, v);
}

export function setSelectedSegmentHalfGapBAxis(editor: PhotobookEditor, axis: 'h' | 'v', v: number): void {
  editor.set_selected_segment_half_gap_b_axis(axis, v);
}

export function getEdgePairHalfGaps(editor: PhotobookEditor, edgeId: number): ChainHalfGaps {
  return JSON.parse(editor.get_edge_pair_half_gaps(edgeId)) as ChainHalfGaps;
}

export function getBoundaryChainGap(editor: PhotobookEditor, edgeId: number): BoundaryGap {
  return JSON.parse(editor.get_boundary_chain_gap(edgeId)) as BoundaryGap;
}

export function isSelectedSegmentBoundary(editor: PhotobookEditor): boolean {
  return editor.is_selected_segment_boundary();
}

// ---------------------------------------------------------------------------
// Box model / transform
// ---------------------------------------------------------------------------

export function getBoxModel(editor: PhotobookEditor): BoxModel {
  return JSON.parse(editor.get_box_model()) as BoxModel;
}

export function getFrameTransform(editor: PhotobookEditor, faceId: number): FrameTransform | null {
  return JSON.parse(editor.get_frame_transform(faceId)) as FrameTransform | null;
}

// ---------------------------------------------------------------------------
// Background photos (current spread)
// ---------------------------------------------------------------------------

export function getBgImages(editor: PhotobookEditor): BackgroundImage[] {
  return JSON.parse(editor.get_bg_images()) as BackgroundImage[];
}

/** Pan/zoom/rotation/flips of a frame's photo or a page background. */
export function getImageTransform(editor: PhotobookEditor, target: ImageTarget): FrameTransform | null {
  const json = target.kind === 'face'
    ? editor.get_frame_transform(target.id)
    : editor.get_bg_transform(target.span);
  return JSON.parse(json) as FrameTransform | null;
}

/** Write a transform back (Rust clamps both kinds the same way). */
export function setImageTransform(editor: PhotobookEditor, target: ImageTarget, t: FrameTransform): void {
  if (target.kind === 'face') {
    editor.set_image_transform(target.id, t.pan_x, t.pan_y, t.scale, t.rotation_deg, t.flip_h, t.flip_v);
  } else {
    editor.set_bg_transform(target.span, t.pan_x, t.pan_y, t.scale, t.rotation_deg, t.flip_h, t.flip_v);
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export function getAllSelected(editor: PhotobookEditor): number[] {
  return JSON.parse(editor.get_all_selected()) as number[];
}

export function copySelectedLayout(editor: PhotobookEditor): LayoutCopyResult {
  return JSON.parse(editor.copy_selected_layout()) as LayoutCopyResult;
}

export function getLayoutPasteError(editor: PhotobookEditor, clipboard: string): string {
  return editor.get_layout_paste_error(clipboard);
}

export function pasteLayout(editor: PhotobookEditor, clipboard: string): boolean {
  return editor.paste_layout(clipboard);
}

// ---------------------------------------------------------------------------
// Outer margin (selection-group perimeter)
// ---------------------------------------------------------------------------

/** Margin edit tool: background borders of the selected frames from their
 *  margins (a frame reaching over its neighbours keeps the gaps open around
 *  it, inner sides included). True when a frame changed. */
export function applyAutoBackgroundBorders(editor: PhotobookEditor): boolean {
  return editor.apply_auto_background_borders();
}

/** `margins` clamped so no frame on a moved side gets shorter than `minMm`
 *  (inner dividers stay put; for margin drags). */
export function fitSelectionOuterMargins(editor: PhotobookEditor, margins: MarginInsets, minMm: number): MarginInsets {
  return JSON.parse(editor.fit_selection_outer_margins(JSON.stringify(margins), minMm)) as MarginInsets;
}

export function getSelectionOuterMargins(editor: PhotobookEditor): MarginInsets {
  return JSON.parse(editor.get_selection_outer_margins()) as MarginInsets;
}

export function setSelectionOuterMargins(editor: PhotobookEditor, margins: MarginInsets): void {
  editor.set_selection_outer_margins(JSON.stringify(margins));
}

export function getInnerEdgeOffsets(editor: PhotobookEditor): string {
  return editor.get_inner_edge_offsets();
}

export function setSelectionOuterMarginsAndAdjust(
  editor: PhotobookEditor,
  margins: MarginInsets,
  originalOffsets: string,
  originalMargins: MarginInsets,
): void {
  editor.set_selection_outer_margins_and_adjust(JSON.stringify(margins), originalOffsets, JSON.stringify(originalMargins));
}

export function setSelectionInnerGaps(editor: PhotobookEditor, gaps: InnerGaps): void {
  editor.set_selection_inner_gaps(JSON.stringify(gaps));
}

export function clearSelectionGaps(editor: PhotobookEditor): void {
  editor.clear_selection_gaps();
}

export function selectionHasTransformations(editor: PhotobookEditor): boolean {
  return editor.selection_has_transformations();
}

// ---------------------------------------------------------------------------
// Text elements
// ---------------------------------------------------------------------------

export function getTextElements(editor: PhotobookEditor): ResolvedTextElement[] {
  return JSON.parse(editor.get_text_elements()) as ResolvedTextElement[];
}

/** Faces used by text anywhere in the document that have no registered bytes. */
export function getMissingFontFaces(editor: PhotobookEditor): FontFaceRef[] {
  return JSON.parse(editor.get_missing_font_faces()) as FontFaceRef[];
}

/** Register a TTF/OTF for text layout and PDF export. False if unreadable. */
export function registerFont(
  editor: PhotobookEditor, family: string, bold: boolean, italic: boolean, bytes: Uint8Array,
): boolean {
  return editor.register_font(family, bold, italic, bytes);
}

export function addTextElement(editor: PhotobookEditor, x_mm: number, y_mm: number): number {
  return editor.add_text_element(x_mm, y_mm);
}

export function updateTextElement(editor: PhotobookEditor, el: TextElement): void {
  editor.update_text_element(JSON.stringify(el));
}

export function deleteTextElement(editor: PhotobookEditor, id: number): void {
  editor.delete_text_element(id);
}

export function moveTextElement(editor: PhotobookEditor, id: number, x_mm: number, y_mm: number): void {
  editor.move_text_element(id, x_mm, y_mm);
}

/** Side-handle drag: fixed box width for text `id`; the opposite edge stays
 *  put (`keepRight` for the left handle). */
export function resizeTextWidth(editor: PhotobookEditor, id: number, width_mm: number, keepRight: boolean): void {
  editor.resize_text_width(id, width_mm, keepRight);
}

// ---------------------------------------------------------------------------
// Page numbers (document setting; the numbers themselves are derived)
// ---------------------------------------------------------------------------

/** The current spread's page numbers, drawn like text but not selectable. */
export function getPageNumberElements(editor: PhotobookEditor): ResolvedTextElement[] {
  return JSON.parse(editor.get_page_number_elements()) as ResolvedTextElement[];
}

/** Numbering settings, or null when page numbers are off. */
export function getPageNumbers(editor: PhotobookEditor): PageNumbering | null {
  return JSON.parse(editor.get_page_numbers()) as PageNumbering | null;
}

export function getDefaultPageNumbers(editor: PhotobookEditor): PageNumbering {
  return JSON.parse(editor.get_default_page_numbers()) as PageNumbering;
}

/** Install numbering settings (null = off). */
export function setPageNumbers(editor: PhotobookEditor, pn: PageNumbering | null): boolean {
  return editor.set_page_numbers(JSON.stringify(pn));
}

// ---------------------------------------------------------------------------
// Incremental rendering — delta protocol
// ---------------------------------------------------------------------------

export function getResolvedSpreadDelta(editor: PhotobookEditor, w: number, h: number): SpreadDelta {
  return JSON.parse(editor.get_resolved_spread_delta(w, h)) as SpreadDelta;
}

/** Frames of a spread in px of a `w × h` thumbnail of the whole spread. */
export function getThumbnailData(editor: PhotobookEditor, spreadIdx: number, w: number, h: number): RenderFrame[] {
  return JSON.parse(editor.get_thumbnail_data(spreadIdx, w, h)) as RenderFrame[];
}

/** Page colours, background photos and layout window of a spread in px of a
 *  `w × h` thumbnail of the whole spread. */
export function getThumbnailBackgrounds(editor: PhotobookEditor, spreadIdx: number, w: number, h: number): ThumbnailBackground | null {
  return JSON.parse(editor.get_thumbnail_backgrounds(spreadIdx, w, h)) as ThumbnailBackground | null;
}

export function getDirtySpreadIndices(editor: PhotobookEditor): number[] {
  return JSON.parse(editor.get_dirty_spread_indices()) as number[];
}

// ---------------------------------------------------------------------------
// Pinwheel
// ---------------------------------------------------------------------------

export function getXJunctions(editor: PhotobookEditor): XJunction[] {
  return JSON.parse(editor.get_xjunctions()) as XJunction[];
}

// ---------------------------------------------------------------------------
// Multi-image drop
// ---------------------------------------------------------------------------

/**
 * Split `faceId` into `count` leaf faces using recursive binary halving with
 * alternating axes, and return the leaf face IDs in traversal order.
 * `preferVertical` controls the first cut direction.
 */
export function splitFaceForMultiDrop(
  editor: PhotobookEditor,
  faceId: number,
  count: number,
  preferVertical: boolean,
): number[] {
  return JSON.parse(editor.split_face_for_multi_drop(faceId, count, preferVertical)) as number[];
}

// ---------------------------------------------------------------------------
// Image usage query
// ---------------------------------------------------------------------------

/** Returns the set of image IDs that are placed on at least one spread. */
export function getUsedImageIds(editor: PhotobookEditor): Set<string> {
  return new Set(JSON.parse(editor.get_used_image_ids()) as string[]);
}

/** The document JSON (as `save_state`) with photo ids renamed old → new;
 *  the open document is unchanged. */
export function saveStateWithImageIds(editor: PhotobookEditor, renames: ReadonlyMap<string, string>): string {
  return editor.save_state_with_image_ids(JSON.stringify(Object.fromEntries(renames)));
}

/** Rename photo ids old → new in the open document, its undo history and
 *  the registered pixel sizes (not an undo step). Returns the places changed. */
export function renameImageIds(editor: PhotobookEditor, renames: ReadonlyMap<string, string>): number {
  return editor.rename_image_ids(JSON.stringify(Object.fromEntries(renames)));
}

// ---------------------------------------------------------------------------
// Auto layout
// ---------------------------------------------------------------------------

/** Plan pages for a group of photos. Returns null (and logs) on malformed input. */
export function planAutoLayout(editor: PhotobookEditor, req: AutoLayoutRequest): AutoLayoutPlan | null {
  const res = JSON.parse(editor.plan_auto_layout(JSON.stringify(req))) as AutoLayoutPlan | { error: string };
  if ('error' in res) { console.error('plan_auto_layout:', res.error); return null; }
  return res;
}

export function insertAutoLayoutSpreads(editor: PhotobookEditor, plan: AutoLayoutPlan, insertAt: number): AutoLayoutInsertResult {
  return JSON.parse(editor.insert_auto_layout_spreads(JSON.stringify(plan), insertAt)) as AutoLayoutInsertResult;
}

/** Insert content spreads of another project (`sourceJson`: its document JSON). */
export function importSpreads(editor: PhotobookEditor, sourceJson: string, request: ImportSpreadsRequest): ImportSpreadsResult {
  return JSON.parse(editor.import_spreads(sourceJson, JSON.stringify(request))) as ImportSpreadsResult;
}

/** Photo ids (frames and backgrounds) on the spreads with ids `spreadIds`. */
export function getSpreadsImageIds(editor: PhotobookEditor, spreadIds: number[]): string[] {
  return JSON.parse(editor.get_spreads_image_ids(JSON.stringify(spreadIds))) as string[];
}

/** Re-lay out spread `spreadIdx` from `plan`, overflowing into new spreads after it. */
export function reflowAutoLayoutSpread(editor: PhotobookEditor, plan: AutoLayoutPlan, spreadIdx: number): AutoLayoutInsertResult {
  return JSON.parse(editor.reflow_auto_layout_spread(JSON.stringify(plan), spreadIdx)) as AutoLayoutInsertResult;
}

export function getSpreadImages(editor: PhotobookEditor, spreadIdx: number): SpreadImage[] {
  return JSON.parse(editor.get_spread_images(spreadIdx)) as SpreadImage[];
}

export function getSpreadSpacing(editor: PhotobookEditor, spreadIdx: number): SpreadSpacing {
  return JSON.parse(editor.get_spread_spacing(spreadIdx)) as SpreadSpacing;
}

/** Image ids placed by a plan, in page order. */
export function planImageIds(plan: AutoLayoutPlan): string[] {
  const ids: string[] = [];
  const walk = (n: PlanNode): void => {
    if (n.type === 'leaf') ids.push(n.image_id); else n.children.forEach(walk);
  };
  for (const p of plan.pages) if (p.root) walk(p.root);
  return ids;
}

// ---------------------------------------------------------------------------
// Image cover geometry
// ---------------------------------------------------------------------------

/** Typed wrapper for the free WASM function `compute_image_cover`. */
export function computeImageCover(
  frameW: number, frameH: number,
  imgW: number, imgH: number,
  panX: number, panY: number,
  userScale: number,
  rotationDeg: number,
): ImageCoverResult | null {
  return JSON.parse(
    compute_image_cover(frameW, frameH, imgW, imgH, panX, panY, userScale, rotationDeg),
  ) as ImageCoverResult | null;
}

/** A photo's pan after dragging it by (dx, dy) in page axes (frame units):
 *  the drag follows the photo's turned, mirrored axes (utils.rs `pan_after_drag`). */
export function imagePanAfterDrag(
  frameW: number, frameH: number, imgW: number, imgH: number,
  t: FrameTransform, frameRotationDeg: number, dx: number, dy: number,
): { pan_x: number; pan_y: number } {
  const [pan_x, pan_y] = image_pan_after_drag(frameW, frameH, imgW, imgH, t.pan_x, t.pan_y, t.scale,
    t.rotation_deg, t.flip_h, t.flip_v, frameRotationDeg, dx, dy);
  return { pan_x, pan_y };
}

// ---------------------------------------------------------------------------
// Page layouts (editor_page_layouts.rs)
// ---------------------------------------------------------------------------

/** A layout to place: tiling, optional recipe, spacing and the recipe's seed. */
/** A layout to place: its tiling as `cells` (pinwheel centres in it are
 *  found and behave like drawn ones) — or, for scripted edits, as `steps` —
 *  plus an optional recipe. */
export interface PageLayoutRequest { cells?: LayoutCell[]; steps?: TilingStep[]; ops?: LayoutOp[]; gap_mm: number; margin_mm: number; seed?: number; }

/** Pages of the current spread that take a layout ([] on the wraparound cover). */
export function getLayoutPages(editor: PhotobookEditor): LayoutPageSide[] {
  return JSON.parse(editor.get_layout_pages()) as LayoutPageSide[];
}

/** Where a layout dragged to `relX` (CSS px into the layout rect) would land. */
export function pageLayoutDropPreview(
  editor: PhotobookEditor, relX: number, canvasW: number, canvasH: number, req: PageLayoutRequest,
): LayoutDropPreview {
  return JSON.parse(editor.page_layout_drop_preview(relX, canvasW, canvasH, JSON.stringify(req))) as LayoutDropPreview;
}

/** Replace page `side` of the current spread with a layout (caller snapshots undo). */
export function applyPageLayout(editor: PhotobookEditor, side: LayoutPageSide, req: PageLayoutRequest): ApplyPageLayoutResult {
  return JSON.parse(editor.apply_page_layout(side, JSON.stringify(req))) as ApplyPageLayoutResult;
}

/** A layout realised on a standalone page (thumbnails, preset authoring) —
 *  the same code a drop runs. */
export function pageLayoutPreview(req: PageLayoutRequest & { page_w_mm: number; page_h_mm: number }): LayoutPreviewResult {
  return JSON.parse(page_layout_preview(JSON.stringify(req))) as LayoutPreviewResult;
}

/** A tiling's cells (creation order) from cut / pinwheel steps. */
export function tilingFromSteps(steps: TilingStep[]): TilingFromStepsResult {
  return JSON.parse(tiling_from_steps(JSON.stringify(steps))) as TilingFromStepsResult;
}

/** The cut / pinwheel steps that draw a tiling, if it can be drawn that way. */
export function tilingToSteps(cells: LayoutCell[]): TilingToStepsResult {
  return JSON.parse(tiling_to_steps(JSON.stringify(cells))) as TilingToStepsResult;
}

/** Run frame operations on the selected frames (the randomize / layering tools). */
export function applyFrameOps(editor: PhotobookEditor, ops: LayoutOp[]): boolean {
  return editor.apply_frame_ops(JSON.stringify(ops));
}

/** Read page `side` of the current spread back as a layout (cells + recipe). */
export function getPageLayout(editor: PhotobookEditor, side: LayoutPageSide): PageLayoutReadResult {
  return JSON.parse(editor.get_page_layout(side)) as PageLayoutReadResult;
}

/** Series of near-identical photos (singletons left out), best one first. */
export function groupSimilarPhotos(req: GroupSimilarRequest): SimilarGroup[] {
  return JSON.parse(group_similar_photos(JSON.stringify(req))) as SimilarGroup[];
}

/** The cut tool's cut positions on one axis (ascending frame fractions) for
 *  `cuts` cuts after a held drag of `drag` frame lengths; `squeeze` grades
 *  the pieces instead of shifting the cuts. */
export function cutRatios(cuts: number, drag: number, squeeze: boolean): number[] {
  return Array.from(cut_tool_ratios(cuts, drag, squeeze));
}

// ---------------------------------------------------------------------------
// Photo analysis (face-worker.ts, similar-worker.ts)
// ---------------------------------------------------------------------------

/** Main subject of an RGBA buffer, normalised to the image; null = none. */
export function detectSubject(rgba: Uint8Array, width: number, height: number): AutoLayoutFaceBox | null {
  return JSON.parse(detect_subject_rgba(rgba, width, height)) as AutoLayoutFaceBox | null;
}

/** Frontal faces in an RGBA buffer, normalised to the image. */
export function detectFaces(detector: FaceDetector, rgba: Uint8Array, width: number, height: number): DetectedFace[] {
  return JSON.parse(detector.detect_rgba(rgba, width, height)) as DetectedFace[];
}

/** Visual fingerprint of an RGBA rendition; null for a too-small image. */
export function imageFingerprint(
  rgba: Uint8Array, width: number, height: number, orientation: number, aspect: number,
): PhotoFingerprint | null {
  return JSON.parse(image_fingerprint_rgba(rgba, width, height, orientation, aspect)) as PhotoFingerprint | null;
}

/** Sharpness and clipping of an RGBA rendition; null for a too-small image. */
export function imageQuality(rgba: Uint8Array, width: number, height: number, aspect: number): PhotoQuality | null {
  return JSON.parse(image_quality_rgba(rgba, width, height, aspect)) as PhotoQuality | null;
}

// ---------------------------------------------------------------------------
// CEWE export
// ---------------------------------------------------------------------------

/** The document as a CEWE project (MCF XML + the photos it names). Throws on
 *  a malformed request. */
export function exportCeweMcf(editor: PhotobookEditor, req: CeweExportRequest): CeweExportResult {
  const res = JSON.parse(editor.export_cewe_mcf(JSON.stringify(req))) as CeweExportResult | { error: string };
  if ('error' in res) throw new Error(res.error);
  return res;
}

/** The JPEG of a baked CEWE photo from the photo's bytes (a HEIC already as
 *  a JPEG); empty when the photo can't be decoded. */
export function renderCewePhoto(render: CeweRender, bytes: Uint8Array): Uint8Array {
  return cewe_render_photo(JSON.stringify(render), bytes);
}

/** The JPEG of a CEWE colour fill (`CeweExportResult.fills`). */
export function renderCeweFill(fill: CeweExportResult['fills'][number]): Uint8Array {
  return cewe_render_fill(fill.color, fill.pxW, fill.pxH);
}
