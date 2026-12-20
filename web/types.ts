// types.ts — Shared TypeScript interfaces mirroring Rust structs serialised over the WASM boundary.
// All shapes are inferred from the JSON each wasm-bindgen method returns.

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** Canvas-space rectangle. */
/** A photo's original bytes for the export: a Blob or File, or (desktop app)
 *  a URL the export reads when the photo's page comes up. */
export type ImageSource = Blob | string;

/** Read an ImageSource's bytes. */
export async function readImageSource(source: ImageSource): Promise<ArrayBuffer> {
  if (typeof source !== 'string') return source.arrayBuffer();
  const res = await fetch(source);
  if (!res.ok) throw new Error(`Cannot read ${source} (${res.status})`);
  return res.arrayBuffer();
}

/** An axis-aligned rect (`Rect` in layout.rs); `PlanRect`, `LayoutCell` and
 *  `AutoLayoutFaceBox` are aliases of it in other units. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Canvas spread rectangle (same shape as Rect, named separately for clarity). */
export type SpreadRect = Rect;

// ---------------------------------------------------------------------------
// Spread / page
// ---------------------------------------------------------------------------

/** Spread kind. 'cover-front' / 'cover-back' are the standalone single-page
 *  covers used when "Cover as front & back pages" is active. */
export type SpreadKind = 'cover' | 'cover-front' | 'cover-back' | 'content';

/** True for single-page spreads (standalone front/back cover). */
export function isSinglePageKind(kind: SpreadKind): boolean {
  return kind === 'cover-front' || kind === 'cover-back';
}

/** Layout info for the currently displayed spread. */
export interface SpreadInfo {
  kind: SpreadKind;
  width_mm: number;
  height_mm: number;
  spine_mm: number;
  page_width_mm: number;
  left_bg: string;
  right_bg: string;
  /** Which page is non-printable, or null for normal spreads. */
  endpaper_side: 'left' | 'right' | null;
  /** Editable layout window in spread mm (Rust `layout_window_mm`): the
   *  printable page of an endpaper spread, else the whole spread. */
  layout_x_mm: number;
  layout_w_mm: number;
}

/** Lightweight summary used in the footer thumbnail strip. */
export interface SpreadSummary {
  id: number;
  /** "Cover", "Front Cover", "Back Cover" or "Spread N" by position (`PhotobookDocument::spread_label`). */
  label: string;
  kind: SpreadKind;
  width_mm: number;
  height_mm: number;
  endpaper_side: 'left' | 'right' | null;
}

/** Page dimensions in mm (get_page_size_mm). */
export interface PageSize {
  width_mm: number;
  height_mm: number;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export type ObjectFit = 'cover' | 'contain' | 'fill';
export type BorderPosition = 'inner' | 'centered' | 'outer';

/** A rounded rect (y down) with corner radii TL, TR, BR, BL that already
 *  fit (`RRect` in layout.rs) — pass straight to `roundRect`. */
export interface RRect {
  x: number; y: number; w: number; h: number;
  radii: [number, number, number, number];
}

/** A border: the area between `outer` and `inner`, filled even-odd.
 *  `inner` may be empty (zero width or height). */
export interface Ring {
  outer: RRect;
  inner: RRect;
}

/** A single rendered frame from get_render_list(). */
export interface RenderFrame {
  id: number;
  /** Inner content rect — after gap and margin insets. */
  rect: Rect;
  /** Outer face rect — after gap, before margin. Used for selection highlight. */
  face_rect: Rect;
  image_id?: string;
  pan_x: number;
  pan_y: number;
  scale: number;
  rotation_deg: number;
  flip_h: boolean;
  flip_v: boolean;
  is_selected: boolean;
  object_fit: ObjectFit;
  border_color: string;
  /** The frame's shapes in canvas px, resolved by Rust: photo clip, border
   *  ring (null = no border) and the outline that casts the shadow. */
  clip: RRect;
  border: Ring | null;
  outline: RRect;
  /** The border ring shows the page background (repainted inside it). */
  border_background: boolean;
  face_rotation_deg: number;
  /** Drop shadow of `outline`, in canvas px: offset (y down), blur radius;
   *  opacity 0..1, 0 = none. */
  shadow_dx: number;
  shadow_dy: number;
  shadow_blur: number;
  shadow_color: string;
  shadow_opacity: number;
  /** Frame opacity 0..1. */
  opacity: number;
}

/** Resizable divider line between two rooms. */
export interface Divider {
  segment_id: number;
  axis: 'v' | 'h';
  x: number;
  y: number;
  length: number;
  /** True for the four outer spread edges — selectable for gap editing but not draggable. */
  is_boundary?: boolean;
}

export interface BoundaryGap {
  gap: number;
  side: 'top' | 'bottom' | 'left' | 'right';
}

/** Which page(s) a background photo covers. Wraparound cover: left = back
 *  cover, right = front cover, spread = across both and the spine. Single-page
 *  spreads store 'spread' (= the page); every span addresses it. */
export type BgSpan = 'left' | 'right' | 'spread';

/** A stored page background photo (get_bg_images()). `image` is the same
 *  placement as a frame's photo, with the page(s) incl. bleed as its frame. */
export interface BackgroundImage {
  span: BgSpan;
  image: {
    image_id: string | null;
    object_fit: ObjectFit;
    pan_x: number;
    pan_y: number;
    scale: number;
    rotation_deg: number;
    flip_h: boolean;
    flip_v: boolean;
  };
  /** 0..1 — fades the photo into the page's background colour. */
  opacity: number;
}

/** Page colours, background photos and layout window of one footer
 *  thumbnail (`get_thumbnail_backgrounds`), in px of the whole-spread
 *  thumbnail, trim only. */
export interface ThumbnailBackground {
  /** Page colours (`bg_fills_mm`, endpaper blanks included). */
  fills: BgFill[];
  images: ResolvedBackground[];
  /** The layout window (`layout_window_mm`): an endpaper's printable page,
   *  else the whole spread. */
  window: Rect;
}

/** A background photo resolved in canvas px: `rect` is its page(s) incl.
 *  bleed, the rect it is cover-fitted into and clipped to. */
export interface ResolvedBackground {
  span: BgSpan;
  /** Rect the photo is cover-fitted to (pan/zoom maths). */
  rect: Rect;
  /** Part of `rect` that is drawn (a Left/Right photo stops at the fold). */
  clip: Rect;
  image_id: string;
  pan_x: number;
  pan_y: number;
  scale: number;
  rotation_deg: number;
  flip_h: boolean;
  flip_v: boolean;
  opacity: number;
}

/** A page colour fill (Rust `BgFill`, from `bg_fills_mm`): `rect` in canvas
 *  px relative to the layout rect like the frames, incl. the full bleed;
 *  `span` is the page it paints (`spread` on a single-page spread);
 *  `printed` is false on an endpaper blank. */
export interface BgFill {
  span: BgSpan;
  rect: Rect;
  color: string;
  printed: boolean;
}

/** What a photo pan/zoom acts on: a frame's photo or a page background. */
export type ImageTarget = { kind: 'face'; id: number } | { kind: 'bg'; span: BgSpan };

/** All resolved geometry for one spread. */
export interface ResolvedSpread {
  frames: RenderFrame[];
  dividers: Divider[];
  twin_handles: TwinHandle[];
  /** Background photos, relative to the layout rect like the frames. */
  backgrounds: ResolvedBackground[];
  /** Page colour fills, painted in order over the white page. */
  fills: BgFill[];
}

/** Incremental delta returned by get_resolved_spread_delta(). */
export interface SpreadDelta {
  full: ResolvedSpread | null;
  updated_frames: RenderFrame[] | null;
}

/** Result of capturing a rectangular frame selection for the in-app clipboard. */
export interface LayoutCopyResult {
  ok: boolean;
  clipboard?: string;
  error?: string;
}

/** DPI warning badge hit area (computed in canvas, not from WASM). */
export interface DpiBadge {
  cx: number;
  cy: number;
  r: number;
  effectiveDpi: number;
  printDpi: number;
}

/** Image placement metadata for one frame (get_frame_image_info()). */
export interface FrameImageInfo {
  image_id: string;
  frame_w_mm: number;
  frame_h_mm: number;
  /** Natural pixel size — null until register_image_size() has run. */
  image_w_px: number | null;
  image_h_px: number | null;
  scale: number;
  rotation_deg: number;
  /** Resolution at print size — null while the natural size is unknown. */
  effective_dpi: number | null;
  print_dpi: number;
}

/** Low-DPI frame entry from get_low_dpi_frames(). */
export interface LowDpiFrame {
  id: number;
  effective_dpi: number;
}

// ---------------------------------------------------------------------------
// Box model
// ---------------------------------------------------------------------------

/** Border DTO for the box-model editor. Uniform sentinel on every field:
 *  reading, `null` = the multi-selection disagrees ("mixed"); writing,
 *  `null`/absent = leave the stored value unchanged. */
export interface Border {
  /** Per-side widths in mm. */
  width_top?: number | null;
  width_right?: number | null;
  width_bottom?: number | null;
  width_left?: number | null;
  color?: string | null;
  position?: BorderPosition | null;
  /** Per-corner radii in mm (TL/TR/BR/BL). */
  radius_tl?: number | null;
  radius_tr?: number | null;
  radius_br?: number | null;
  radius_bl?: number | null;
  /** The ring shows the page background instead of `color`. */
  background?: boolean | null;
}

/** Face margin insets in mm. null = mixed (multi-selection sentinel); allows negative values. */
export interface MarginInsets {
  top:    number | null;
  right:  number | null;
  bottom: number | null;
  left:   number | null;
  /** Writing only: count from the trim edge (page-boundary sides get the bleed added). */
  from_trim?: boolean;
}

/** Inner-gap values for a frame selection. null = no inner edges of that axis, or mixed. */
export interface InnerGaps {
  h: number | null;  // half_gap on vertical dividers (gap between side-by-side frames)
  v: number | null;  // half_gap on horizontal dividers (gap between stacked frames)
}

/** Drop shadow of the box-model DTO; null = mixed (read) / unchanged (write). */
export interface Shadow {
  /** Offset in mm. */
  distance?: number | null;
  /** Direction the light comes from, degrees counter-clockwise from 3 o'clock
   *  (135 = top left, shadow toward the bottom right). */
  angle?: number | null;
  /** Blur radius in mm. */
  blur?: number | null;
  color?: string | null;
  /** 0..1; 0 = no shadow. */
  opacity?: number | null;
}

/** Full box model for a face or the merged multi-selection. */
export interface BoxModel {
  border: Border;
  /** Face-level rotation in degrees counter-clockwise. Absent/null = mixed (multi-selection). */
  face_rotation_deg?: number | null;
  shadow?: Shadow;
  /** Frame opacity 0..1. null = mixed / unchanged. */
  opacity?: number | null;
}

// ---------------------------------------------------------------------------
// Transform / image placement
// ---------------------------------------------------------------------------

/** Image transform stored on a frame. */
export interface FrameTransform {
  pan_x: number;
  pan_y: number;
  scale: number;
  rotation_deg: number;
  flip_h: boolean;
  flip_v: boolean;
}

/** Transform handle pair for the selected node (margin-drag UI). */
/** Result of compute_image_cover() — geometry for rendering a covered image:
 *  the photo's drawn size and its centre's offset from the frame's centre in
 *  the photo's own turned axes (utils.rs `ImagePan`). */
export interface ImageCoverResult {
  sw: number;
  sh: number;
  off_x: number;
  off_y: number;
}

// ---------------------------------------------------------------------------
// Text elements
// ---------------------------------------------------------------------------

/** How text looks (Rust `TextStyle`): flattened into `TextElement`, nested
 *  as `style` in `PageNumbering`. */
export interface TextStyle {
  font_family: string;
  /** Font size in typographic points (1 pt = 1/72 inch). */
  font_size_pt: number;
  /** Text colour as "#RRGGBB". */
  color: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

/** A free-floating text element on the spread. */
export interface TextElement extends TextStyle {
  id: number;
  content: string;
  /** X position of top-left corner in mm from spread left. */
  x_mm: number;
  /** Y position of top-left corner in mm from spread top. */
  y_mm: number;
  /** Rotation in degrees counter-clockwise. */
  rotation_deg: number;
  /** "left" | "center" | "right" — within the box when `width_mm` is set. */
  align: string;
  /** Box width in mm; lines wrap at it. 0 = auto width (no wrapping). */
  width_mm: number;
  /** Line height as a multiple of the font size. */
  line_height: number;
}

/** Document page-numbering settings (`page_numbers.rs`); null in the
 *  document means off. */
export interface PageNumbering {
  style: TextStyle;
  position: 'outer' | 'center' | 'inner';
  vertical: 'bottom' | 'top';
  /** Distance of the number's box from the trim edge (mm). */
  margin_mm: number;
  /** `{n}` is replaced by the page number. */
  format: string;
  /** Number of the first numbered interior page. */
  start: number;
}

/** One laid-out line (mm, element-local unrotated frame, origin top-left). */
export interface TextLayoutLine {
  text: string;
  /** Left edge of the line (alignment offset within the box). */
  x_mm: number;
  /** Baseline, from the top of the box. */
  baseline_mm: number;
  width_mm: number;
}

/** One underline stroke; `y_mm` is the centre of the stroke. */
export interface TextUnderline {
  x_mm: number;
  y_mm: number;
  w_mm: number;
  thickness_mm: number;
}

/** Derived text layout computed in Rust (`text_layout.rs`); canvas and PDF
 *  draw exactly these lines. Never stored. */
export interface TextLayout {
  /** Family to draw with: the element's own when its bytes are registered,
   *  else the bundled Noto Sans fallback. */
  font_family: string;
  font_size_mm: number;
  /** Selection box size. Rotation is about the box centre. */
  w_mm: number;
  h_mm: number;
  lines: TextLayoutLine[];
  underlines: TextUnderline[];
}

/** A text element as read from the editor: stored fields plus its layout. */
export interface ResolvedTextElement extends TextElement {
  layout: TextLayout;
}

/** A font face a text element uses (`get_missing_font_faces`). */
export interface FontFaceRef {
  family: string;
  bold: boolean;
  italic: boolean;
}

// ---------------------------------------------------------------------------
// Interaction overlays
// ---------------------------------------------------------------------------

/** A point where two interior chains cross — spawns a pinwheel on drag. */
export interface XJunction {
  /** Normalised x (0–1) within the spread. */
  nx: number;
  /** Normalised y (0–1) within the spread. */
  ny: number;
  tl_id: number;
  tr_id: number;
  bl_id: number;
  br_id: number;
}

/** Handle for selecting an individual segment in a multi-segment divider chain. */
export interface TwinHandle {
  edge_id: number;
  /** Midpoint of the segment in canvas px (spread origin as 0,0). */
  x: number;
  y: number;
  /** Segment length in canvas px — used to draw the selection highlight. */
  length: number;
  axis: 'h' | 'v';
}

/** Transient visual overlays drawn on top of the spread. */
export interface Overlays {
  marqueeRect: Rect | null;
  splitPreview: SplitPreview | null;
  swapOverlay: SwapOverlay | null;
  imageDropPreview: ImageDropPreview | null;
  /** A library layout being dragged over a page (layout browser). */
  layoutDropPreview?: LayoutDropTarget | null;
}

export interface SplitPreview {
  frameRect: Rect;
  /** Vertical cut lines, as fractions of the frame width. */
  xs: number[];
  /** Horizontal cut lines, as fractions of the frame height. */
  ys: number[];
}

/** The swap source frames on the current spread: the frame being dragged
 *  (its target is shown as an `ImageDropPreview`) or the marked selection. */
export interface SwapOverlay {
  sourceIds: number[];
}

export type DropZone = 'center' | 'top' | 'right' | 'bottom' | 'left';

export interface ImageDropPreview {
  frameRect: Rect;
  zone: DropZone;
  hasExistingImage: boolean;
}

// ---------------------------------------------------------------------------
// Page layouts (layout browser; editor_page_layouts.rs)
// ---------------------------------------------------------------------------

/** A cell of a page layout, as fractions of the page's content box (inside
 *  the margins). Cells tile the unit square; gaps are applied on placement. */
export type LayoutCell = Rect;

/** One step of drawing a tiling with the editor's tools (`TilingStep` in
 *  tiling.rs). Frames are numbered in creation order from one full frame (0):
 *  a cut keeps the number for its first (left / top) piece and numbers the
 *  rest after the existing frames (a grid cut: columns first, then each
 *  column's lower pieces); a pinwheel numbers its centre last. */
export type TilingStep =
  /** Cut tool on frame `cell`: `parts` equal pieces at once (multi-cut; default
   *  2), or one cut `at` a ratio of the frame; `grid` = quadrant mode
   *  (`parts × parts`). */
  | { op: 'cut'; cell: number; axis: 'v' | 'h' | 'grid'; parts?: number; at?: number }
  /** Pinwheel drag from the X-junction of frames `[tl, tr, bl, br]`: the centre
   *  reaches `|drag|` from the junction (content-box fractions); dragging
   *  up-right or down-left (`dx > 0 === dy < 0`) turns clockwise. */
  | { op: 'pinwheel'; cells: [number, number, number, number]; drag: [number, number] };

/** A length in a frame operation: mm, or a percentage of the page's content
 *  box — `'12%'` of its shorter side, `'12%w'` of its width, `'12%h'` of its height. */
export type LayoutLen = number | `${number}%` | `${number}%w` | `${number}%h`;

/** A frame field as the frame panel and the Randomize dialog name it.
 *  Opacities are 0..1; shadow distance and blur are lengths. */
export type FrameField =
  | `${'margin' | 'bw' | 'radius'}-${'all' | 'v' | 'h' | 'top' | 'right' | 'bottom' | 'left'}`
  | 'rotation'
  | 'opacity'
  | 'shadow-distance' | 'shadow-blur' | 'shadow-opacity';

/** One frame operation (`LayoutOp` in layout_ops.rs) — the editor's frame
 *  tools as data. `cells` picks frames by index (a layout's cell order, or
 *  the selection order); omitted = all frames. */
export type LayoutOp =
  /** Frame panel: `value` replaces the field, `add` offsets each side's current value. */
  | { op: 'set'; field: FrameField; value?: LayoutLen; add?: LayoutLen; cells?: number[] }
  /** Randomize dialog: a value in [min, max] per frame (`add`: offset instead of replace). */
  | { op: 'randomize'; field: FrameField; min: LayoutLen; max: LayoutLen; add?: boolean; cells?: number[] }
  /** Frame panel: border colour / position. */
  | { op: 'border-style'; color?: string; position?: BorderPosition; background?: boolean; cells?: number[] }
  /** Frame panel: shadow colour / light angle (degrees, see `Shadow`). */
  | { op: 'shadow-style'; color?: string; angle?: number; cells?: number[] }
  /** Randomize Layout tool: random inner gaps (total, mm), rotations, shuffled layers. */
  | { op: 'randomize-layout'; gap_min: number; gap_max: number; rot_min: number; rot_max: number; cells?: number[] }
  /** "Randomize layering" button. */
  | { op: 'shuffle-layers'; cells?: number[] }
  /** "Bring to front" applied to `cells` in turn — the last ends on top. */
  | { op: 'order'; cells: number[] };

/** Families of built-in layouts, the browser's "Style" filter. */
export type LayoutStyle = 'grid' | 'editorial' | 'framed' | 'collage';

/** A library page layout (built-in or saved by the user): a tiling plus an
 *  optional recipe of frame operations run on the new frames. */
export interface PageLayout {
  id: string;
  name: string;
  cells: LayoutCell[];
  ops?: LayoutOp[];
  /** True for the shipped layouts (cannot be deleted). */
  builtin?: boolean;
  /** Family of a built-in layout (custom layouts have none). */
  style?: LayoutStyle;
}

/** One frame of `page_layout_preview()`: inner rect in page mm, back to front. */
export interface LayoutPreviewFrame {
  x: number; y: number; w: number; h: number;
  rotation_deg: number;
  z: number;
  /** The frame's shapes in page mm (as on RenderFrame). */
  clip: RRect;
  border: Ring | null;
  outline: RRect;
  border_color: string;
  /** The border shows the page (drawn in the page tone). */
  border_background: boolean;
  /** Widest border side in mm. */
  border_width: number;
  shadow: { distance: number; angle: number; blur: number; color: string; opacity: number };
  /** Resolved shadow offset in mm (y down). */
  shadow_offset: [number, number];
  opacity: number;
}

export type TilingFromStepsResult =
  | { ok: true; cells: LayoutCell[]; pinwheel_centers: number[] }
  | { ok: false; error: string };

export type TilingToStepsResult =
  | { ok: true; steps: TilingStep[]; order: number[] }
  | { ok: false; error: string };

export type LayoutPreviewResult =
  | { ok: true; frames: LayoutPreviewFrame[] }
  | { ok: false; error: string };

/** A page of the current spread that takes a layout. */
export type LayoutPageSide = 'left' | 'right' | 'page';

/** Where a dragged layout would land — rects in CSS px relative to the
 *  layout rect (`page` clipped to the trim). */
export interface LayoutDropTarget { side: LayoutPageSide; page: Rect; cells: (Rect & { rotation_deg: number })[]; }

/** page_layout_drop_preview() result. */
export type LayoutDropPreview =
  | ({ ok: true } & LayoutDropTarget)
  | { ok: false; error: string };

export type ApplyPageLayoutResult =
  | { ok: true; frames: number; dropped: number }
  | { ok: false; error: string };

export type PageLayoutReadResult =
  | { ok: true; cells: LayoutCell[]; ops: LayoutOp[] }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Settings panel data
// ---------------------------------------------------------------------------

/** Data exchanged between main.ts and ProjectSettingsPanel. */
export interface ProjectSettingsData {
  page_width_mm: number;
  page_height_mm: number;
  bleed_mm: number;
  safe_zone_mm: number;
  spine_mm_per_page: number;
  spine_min_mm: number;
  print_dpi: number;
  endpapers: boolean;
  export_crop_marks: boolean;
  export_split_cover: boolean;
  export_body_pages: boolean;
  export_cover_pages: boolean;
  cover_wrap_mm: number;
  /** Selected print-shop preset id ('' = custom). */
  print_spec_id: string;
  /** CEWE book chosen for a CEWE preset (`CeweProduct.product`; '' = the
   *  format's default). Its page limits are the project's page-count rules. */
  cewe_product: string;
}

/** Export-related document settings, returned by get_export_settings(). */
export interface ExportSettings {
  crop_marks: boolean;
  split_cover: boolean;
  body_pages: boolean;
  cover_pages: boolean;
  cover_wrap_mm: number;
}

/** One photo placement of a page in the running PDF export (`PrepTask` in
 *  pdf.rs), from pdf_export_tasks(). Preparation workers get it back as JSON
 *  for pdf_prepare_task, so the fields mirror the Rust struct. */
export interface PrepTask {
  image_id: string;
  /** Frame (or fitted background) rect and its visible part, page mm: [x, y, w, h]. */
  frame: [number, number, number, number];
  visible: [number, number, number, number];
  bleed: number;
  ph: number;
  pan_x: number;
  pan_y: number;
  scale: number;
  rotation_deg: number;
  flip_h: boolean;
  flip_v: boolean;
  print_dpi: number;
}

/** Per-phase timing of one exported page (`SpreadTimes` in pdf.rs), from pdf_export_spread(). */
export interface SpreadPhases {
  decode_ms: number;
  crop_ms: number;
  resample_ms: number;
  color_ms: number;
  encode_ms: number;
  image_count: number;
}

/** Rules passed to get_preflight_report(). 0 disables a check. */
export interface PreflightRules {
  min_effective_dpi: number;
  min_interior_pages: number;
  max_interior_pages: number;
  page_count_multiple_of: number;
  /** Check the safe zone along the content gutter (false for layflat books). */
  check_gutter: boolean;
}

/** One issue from get_preflight_report(). */
export interface PreflightIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  spread_idx: number | null;
  face_id: number | null;
}

/** A print shop's product requirements: settings prefilled into the project
 *  plus the preflight rules checked before export. */
export interface PrintShopSpec {
  id: string;
  name: string;
  /** Settings applied when the preset is selected (only the listed keys). */
  settings: Partial<Omit<ProjectSettingsData, 'print_spec_id' | 'cewe_product'>>;
  rules: PreflightRules;
  /** Optional print-on-demand ordering hookup (see web/pod/registry.ts).
   *  Absent = the spec is download-only. */
  order?: { providerId: string; productId: string };
  /** CEWE book format (cewe-catalog.ts): the CEWE export preselects its
   *  products. Absent = not a CEWE preset. */
  cewe?: { format: string };
}

/** Data exchanged between main.ts and SpreadSettingsPanel. */
export interface SpreadSettingsData {
  left_bg: string;
  right_bg: string;
}

/** Half-gap values for a single divider chain (get_edge_pair_half_gaps / get_chain_half_gaps). */
export interface ChainHalfGaps {
  /** Facing::End side — left for vertical dividers, top for horizontal. null = mixed across segments. */
  a: number | null;
  /** Facing::Start side — right for vertical dividers, bottom for horizontal. null = mixed across segments. */
  b: number | null;
  /** 'h' = horizontal divider (splits top/bottom), 'v' = vertical (splits left/right). */
  axis: 'h' | 'v';
}

/** Per-axis gaps for each selected axis; null = no dividers of that axis selected. */
export interface AxisGaps { a: number | null; b: number | null; }
/** Returned by get_selected_segment_half_gaps for multi-segment selection. */
export interface MultiDividerGaps { h: AxisGaps | null; v: AxisGaps | null; }

// ---------------------------------------------------------------------------
// Similar photos (image_fingerprint_rgba / group_similar_photos, similarity.rs)
// ---------------------------------------------------------------------------

/** How alike photos must be to count as one series: copies of one shot / a
 *  burst or repeat of one framing / the same scene re-framed. */
export type SimilarityLevel = 'identical' | 'similar' | 'series';

/** A photo's visual signature (opaque to TS: hashes and a colour thumbnail as hex). */
export interface PhotoFingerprint { p: string; c: string; a: number; }

/** Sharpness and clipping of one rendition; only compared within a series. */
export interface PhotoQuality { sharpness: number; clipped: number; }

export interface SimilarItem {
  id: string;
  /** null = not fingerprinted (never grouped). */
  fp: PhotoFingerprint | null;
  /** Capture time, ms since the epoch. */
  t: number | null;
  q: PhotoQuality | null;
  /** Detected faces (more wins a sharpness tie). */
  faces?: number | null;
}

export interface GroupSimilarRequest { level: SimilarityLevel; items: SimilarItem[]; }

/** One series of two or more photos, the best one first, then capture order. */
export interface SimilarGroup { ids: string[]; }

// ---------------------------------------------------------------------------
// Auto layout (plan_auto_layout / insert_auto_layout_spreads, auto_layout.rs)
// ---------------------------------------------------------------------------

/** A face bounding box normalised to the (EXIF-oriented) image, 0..1. */
export type AutoLayoutFaceBox = Rect;

/** A detected face (`DetectedFace` in face_detect.rs), from FaceDetector.detect_rgba(). */
export interface DetectedFace extends AutoLayoutFaceBox { score: number; }

export interface AutoLayoutImage {
  id: string;
  /** Displayed pixel dimensions (only the aspect ratio matters). */
  width: number;
  height: number;
  /** Capture time in ms since the epoch (EXIF, else file mtime). */
  timestamp_ms: number | null;
  faces: AutoLayoutFaceBox[];
  /** Main subject from saliency (null = none found / not analysed). */
  subject?: AutoLayoutFaceBox | null;
}

export interface AutoLayoutOptions {
  min_per_page: number;
  max_per_page: number;
  /** Event clustering sensitivity 0..1 (higher = more events); null = no splitting. */
  event_sensitivity: number | null;
  gap_mm: number;
  /** Page margin from the trim; 0 = full bleed. */
  margin_mm: number;
  /** Variation seed ("Shuffle"); 0 = deterministic best layout. */
  seed: number;
  /** Library page layouts to choose from. */
  templates?: { id: string; cells: LayoutCell[] }[];
  /** Also generate aspect-fitted layouts (always used where no template fits). */
  generated?: boolean;
  /** 0..1 — how strongly library layouts win over generated ones. */
  library_preference?: number;
}

export interface AutoLayoutRequest {
  images: AutoLayoutImage[];
  options: AutoLayoutOptions;
  /** Existing spreads the plan replaces (1 for a re-flow) — credited by the page-limit check. */
  replace_spreads?: number;
}

/** Rect in page trim coordinates (mm from the page's top-left trim corner). */
export type PlanRect = Rect;

export type PlanNode =
  | { type: 'leaf'; image_id: string; rect: PlanRect; pan_x: number; pan_y: number; face_cut: number }
  /** `axis` is the divider orientation: 'v' = children side by side. */
  | { type: 'split'; axis: 'h' | 'v'; rect: PlanRect; children: PlanNode[] }
  /** A library layout (`template` = its id); children are leaves tiling `rect`. */
  | { type: 'free'; template: string; rect: PlanRect; children: PlanNode[] };

export interface PlannedPage {
  event: number;
  /** null = blank pad page. */
  root: PlanNode | null;
}

/** plan_auto_layout() result. Pages alternate left/right, starting left. */
export interface AutoLayoutPlan {
  page_w_mm: number;
  page_h_mm: number;
  bleed_mm: number;
  gap_mm: number;
  margin_mm: number;
  pages: PlannedPage[];
  image_count: number;
  event_count: number;
  face_cut_count: number;
  spread_count: number;
  fits_page_limit: boolean;
}

export type AutoLayoutInsertResult =
  | { ok: true; first: number; count: number }
  | { ok: false; error: 'invalid' | 'empty' | 'not_reflowable' };

/** import_spreads() request: which source spreads go where, what comes along,
 *  and photo id renames (old → new; unlisted ids stay). */
export interface ImportSpreadsRequest {
  spread_ids: number[];
  insert_at: number;
  colours: boolean;
  backgrounds: boolean;
  text: boolean;
  image_ids: Record<string, string>;
}

/** import_spreads() result; `image_ids` are the imported photos' ids after renaming. */
export type ImportSpreadsResult =
  | { ok: true; first: number; count: number; image_ids: string[]; warnings: string[] }
  | { ok: false; error: 'invalid' | 'version_too_new' | 'empty' };

/** get_spread_images() — photos on a spread; width/height 0 when unregistered. */
export interface SpreadImage { id: string; width: number; height: number; }

/** get_spread_spacing() — prefill for the auto-layout dialog. */
export interface SpreadSpacing {
  margin_mm: number;
  gap_mm: number;
  has_images: boolean;
}

// ---------------------------------------------------------------------------
// CEWE export (export_cewe_mcf, cewe_export.rs)
// ---------------------------------------------------------------------------

/** A CEWE photo book article (see cewe-catalog.ts), sizes in mm. Rust reads
 *  the geometry fields and ignores the descriptive ones. */
export interface CeweProduct {
  product: string;
  artId: number;
  name: string;
  format: string;
  cover: 'hard' | 'soft' | 'tacked';
  material: string;
  binding: string;
  pageW: number;
  pageH: number;
  pageBleed: number;
  safe: number;
  coverW: number;
  coverH: number;
  coverBleedX: number;
  coverBleedY: number;
  spineBase: number;
  spineBlock: number;
  spinePerBlock: number;
  minPages: number;
  maxPages: number;
  pageStep: number;
}

export interface CeweExportRequest {
  product: CeweProduct;
  /** Photo folder next to the .mcf, e.g. "Book_mcf-Dateien". */
  imageDir: string;
  folderId: string;
  projectId: string;
  /** "YYYY-MM-DD HH:MM" */
  saveTime: string;
  epochSecs: number;
}

/** A photo as one frame shows it, for a frame a CEWE cutout can't reproduce
 *  (turned or mirrored inside it, or stretched): rendered by
 *  `renderCewePhoto` (cewe_export.rs `CeweRender`). Opaque to the frontend. */
export interface CeweRender {
  wMm: number;
  hMm: number;
  panX: number;
  panY: number;
  scale: number;
  rotationDeg: number;
  flipH: boolean;
  flipV: boolean;
  fill: boolean;
  pxW: number;
  pxH: number;
}

export interface CeweExportResult {
  mcf: string;
  folderIdXml: string;
  /** Photos to copy into imageDir, under these names; with `render`, a JPEG
   *  rendered from the photo instead of the photo itself. */
  files: { imageId: string; name: string; render?: CeweRender }[];
  /** Solid-colour JPEGs to write into imageDir (`renderCeweFill`): CEWE
   *  draws text boxes above photos, so colours are photos too. */
  fills: { name: string; color: string; pxW: number; pxH: number }[];
  warnings: string[];
  normalPages: number;
}
