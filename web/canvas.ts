// canvas.ts — All 2D rendering for the double-page spread canvas.
// Receives data from the Wasm editor and draws using Canvas 2D API.

import { PAD, RULER_SIZE, NULL_ID, CANVAS_IMAGE_BUDGET_BYTES } from './constants.js';
import { LruCache, rasterBytes } from './lru.js';
import {
  getSpreadInfo, getLowDpiFrames,
  computeImageCover, getTextElements, getPageNumberElements,
  getResolvedSpreadDelta, getXJunctions,
} from './wasm-bridge.js';
import { drawRulers } from './canvas-draw-rulers.js';
import type { PhotobookEditor } from './pkg/photobook_core.js';
import { isSinglePageKind } from './types.js';
import type {
  SpreadInfo, SpreadRect, RenderFrame, RRect, Rect,
  DpiBadge, Overlays, ObjectFit, ResolvedTextElement, TwinHandle, LayoutDropTarget,
  Divider, SpreadDelta, XJunction, ImageDropPreview, ResolvedBackground, BgFill, BgSpan,
} from './types.js';

/** A margin edit handle: the sides it moves, as compass points
 *  (n = top, e = right, s = bottom, w = left). */
export type MarginHandle = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';

/** The margin edit tool's box, layout-local canvas px: `box` bounds the
 *  selected frames as drawn, `grid` their grid cells (the frames without
 *  margins). A side's outer margin is the distance from `grid` inwards to `box`. */
export interface MarginBox { box: Rect; grid: Rect; }

/** Margin edit box: its own colour, apart from the frame selection's blue. */
const MARGIN_BOX_COLOR = '#a970ff';
const MARGIN_GRID_COLOR = 'rgba(169, 112, 255, 0.7)';
const MARGIN_HANDLE_SIZE = 9;   // px, square handles
const MARGIN_HIT_R = 7;         // px around a handle or along a side

/** Whether two rounded rects have the same bounds (to 0.01 px). */
function sameRect(a: RRect, b: RRect): boolean {
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 &&
    Math.abs(a.w - b.w) < 0.01 && Math.abs(a.h - b.h) < 0.01;
}

/** The bounds of the selected frames and of their grid cells, or null. */
function selectionMarginBox(frames: RenderFrame[]): MarginBox | null {
  const sel = frames.filter(f => f.is_selected);
  if (sel.length === 0) return null;
  const union = (rects: Rect[]): Rect => {
    const x0 = Math.min(...rects.map(r => r.x)), y0 = Math.min(...rects.map(r => r.y));
    const x1 = Math.max(...rects.map(r => r.x + r.w)), y1 = Math.max(...rects.map(r => r.y + r.h));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };
  return { box: union(sel.map(f => f.rect)), grid: union(sel.map(f => f.face_rect)) };
}

/** The eight handle positions of `r` (layout-local px). */
function marginHandlePoints(r: Rect): Array<[MarginHandle, number, number]> {
  const { x, y, w, h } = r;
  return [
    ['nw', x, y], ['n', x + w / 2, y], ['ne', x + w, y], ['e', x + w, y + h / 2],
    ['se', x + w, y + h], ['s', x + w / 2, y + h], ['sw', x, y + h], ['w', x, y + h / 2],
  ];
}

/** A spread's editable layout window on the canvas (see `layoutWindow`). */
export interface LayoutWindow {
  /** The whole spread in canvas px. */
  spread: SpreadRect;
  /** The editable window in canvas px: the printable page of an endpaper spread. */
  layout: SpreadRect;
  /** Canvas px per mm. */
  mmToPx: number;
  /** Window left edge and width in spread mm. */
  offsetMm: number;
  widthMm: number;
}

// ---------------------------------------------------------------------------
// Geometry cache — avoids repeated JSON parsing on unchanged data
// ---------------------------------------------------------------------------

class SpreadGeometryCache {
  private _frames: RenderFrame[] = [];
  private _frameIndex = new Map<number, number>();
  dividers: Divider[] = [];
  twinHandles: TwinHandle[] = [];
  backgrounds: ResolvedBackground[] = [];
  fills: BgFill[] = [];

  applyDelta(delta: SpreadDelta): void {
    if (delta.full !== null) {
      const full = delta.full;
      this.backgrounds = full.backgrounds;
      this.fills = full.fills;
      this._frames = full.frames;
      this._frameIndex.clear();
      for (let i = 0; i < full.frames.length; i++) {
        this._frameIndex.set(full.frames[i].id, i);
      }
      this.dividers = full.dividers;
      this.twinHandles = full.twin_handles;
    } else if (delta.updated_frames !== null) {
      for (const frame of delta.updated_frames) {
        const idx = this._frameIndex.get(frame.id);
        if (idx !== undefined) this._frames[idx] = frame;
      }
    }
  }

  getFrames(): RenderFrame[] { return this._frames; }

  getFrameById(id: number): RenderFrame | undefined {
    const idx = this._frameIndex.get(id);
    return idx !== undefined ? this._frames[idx] : undefined;
  }
}

const BLEED_COLOR = 'rgba(220, 50, 50, 0.35)';
const SAFE_COLOR  = 'rgba(0, 150, 255, 0.65)';
const FOLD_COLOR  = 'rgba(0, 180, 255, 0.85)';
const SPINE_COLOR = 'rgba(255, 160, 0, 0.85)';
const FRAME_EMPTY_COLOR   = '#ccc';
/** Opacity of the frame placeholders' fill and icon on the canvas. */
const EMPTY_FRAME_ALPHA   = 0.6;

/** A frame without a drawable image: no photo assigned, its photo still
 *  loading, or its photo unavailable. */
export type PlaceholderKind = 'empty' | 'loading' | 'missing';
const PLACEHOLDER_SRC: Record<PlaceholderKind, string> = {
  empty: './placeholder.svg',
  loading: './placeholder-loading.svg',
  missing: './placeholder-missing.svg',
};
/** Fill behind each placeholder icon: a missing photo is a dark red icon
 *  on faint red. */
const PLACEHOLDER_BG: Record<PlaceholderKind, string> = {
  empty: '#DDDFE4',
  loading: '#DDDFE4',
  missing: '#E9A19B',
};
/** Largest placeholder icon square on the canvas, in CSS px. */
const PLACEHOLDER_ICON_PX = 150;
const DIVIDER_HOVER_COLOR = '#aaa';
const SELECTED_COLOR = '#4a90e2';
const TEXT_HANDLE_RADIUS = 6;
const TEXT_SELECTED_COLOR = '#34c9a0';
const TEXT_SIDE_HANDLE_W = 6;  // px, across the edge
const TEXT_SIDE_HANDLE_H = 16; // px, along the edge
const ROTATION_HANDLE_DIST = 22; // px from top-center to rotation handle

interface DrawMetrics {
  mmToPx: number;
  pageWPx: number;
  pageHPx: number;
  spinePx: number;
  bleedPx: number;
  safePx: number;
  visibleBleedPx: number;
}

/** Hit-test info for a text element rendered on the last frame. */
export interface TextHitInfo {
  id: number;
  /** Centre of the bounding box in canvas pixels. */
  cx: number;
  cy: number;
  /** Half-dimensions after scale (canvas pixels). */
  hw: number;
  hh: number;
  /** Rotation angle in radians (CCW positive). */
  rad: number;
  /** Corner handles: TL, TR, BR, BL (canvas pixels). */
  corners: Array<{ x: number; y: number }>;
  /** Rotation handle position (canvas pixels). */
  rotHandle: { x: number; y: number };
  /** Side (box-width) handles at the middle of the left and right edges. */
  sides: Array<{ x: number; y: number }>;
}

export class CanvasRenderer {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  dpr: number;
  imageCache = new LruCache<HTMLImageElement | ImageBitmap>(CANVAS_IMAGE_BUDGET_BYTES, rasterBytes,
    (id, img) => this.onImageEvicted?.(id, img));
  /** Called when the cache drops an image (the owner may close the bitmap). */
  onImageEvicted: ((id: string, img: HTMLImageElement | ImageBitmap) => void) | null = null;
  /** Called when a frame or background photo is drawn without its image
   *  cached, so the owner can load it; the canvas redraws when it arrives. */
  onImageMissing: ((id: string) => void) | null = null;
  /** A lower-resolution image of a photo whose proxy isn't cached (the
   *  sidebar's small proxy), drawn until the proxy arrives. */
  standIn: ((id: string) => ImageBitmap | null) | null = null;
  /** True for a photo that can't be loaded (no file, or its decode failed):
   *  its frame shows the red "missing" placeholder instead of the hourglass. */
  unavailable: ((id: string) => boolean) | null = null;
  hoveredDivider: number | null = null;
  hoveredTwinHandle: TwinHandle | null = null;
  /** True when the current segment selection was made by clicking a twin handle (not the full-chain divider). */
  twinSegmentSelected = false;
  hoveredLeaf: number;
  private _hatchPattern: CanvasPattern | null = null;
  /** Placeholder icons by state, once their SVG has loaded. */
  private _placeholderIcons: Partial<Record<PlaceholderKind, HTMLImageElement>> = {};
  showBleed = true;
  showSafeZone = true;
  showRulers = true;
  previewMode = false;
  zoom = 1.0;
  panX = 0;
  panY = 0;
  cssW = 0;
  cssH = 0;
  _dpiBadges: DpiBadge[] = [];
  /** Hit-test info for all text elements from the last draw call. */
  _textHits: TextHitInfo[] = [];
  /** Twin handles from the last draw call, used for hit-testing in idleMode. */
  _twinHandles: TwinHandle[] = [];
  /** X-junctions from the last draw call, used for hit-testing. */
  _xJunctions: XJunction[] = [];
  /** Bleed in CSS px as of the last draw — needed for junction hit-testing. */
  _bleedPx = 0;
  /** Currently hovered X-junction handle, or null. */
  hoveredXJunction: XJunction | null = null;
  /** ID of the currently selected text element (null = none). */
  selectedTextIds: Set<number> = new Set();
  /** ID of the text element currently being edited inline (null = none). */
  editingTextId: number | null = null;
  /** Active snap guide lines to draw during text drag (mm coordinates). */
  activeSnapLines: Array<{ axis: 'x' | 'y'; mm: number }> = [];
  /** Layout rect for the current spread (printable half only for endpaper spreads). */
  lastLayoutRect: SpreadRect = { x: 0, y: 0, w: 0, h: 0 };
  /** Canvas X of the full spread's left edge (differs from lastLayoutRect.x on left-endpaper spreads). */
  fullSpreadOriginX: number = 0;
  /** "Adjust background" mode: frames are dimmed and the background photos
   *  outlined, so drags and wheel pan/zoom the photo behind the frames. */
  bgAdjust = false;
  /** Margin edit tool: a box around the selected frames whose handles move
   *  the selection's outer margins (`marginDragMode`). */
  marginEdit = false;
  /** Sides being moved by a margin edit drag, as compass letters (e.g.
   *  "nw"); their margins are labelled. */
  marginDragSides: string | null = null;
  /** The margin box of the last draw (layout-local px), for hit-testing. */
  private _marginBox: MarginBox | null = null;
  private _geoCache = new SpreadGeometryCache();
  /** Paints the current spread's page background (set by each draw), for
   *  background borders. */
  private _paintPage: ((alpha: number) => void) | null = null;

  /** The margin edit box of the last draw, or null when none is shown. */
  get marginBox(): MarginBox | null { return this._marginBox; }

  getFrameById(id: number): RenderFrame | undefined {
    return this._geoCache.getFrameById(id);
  }

  /** Bleed extent in CSS px that is currently visible (0 when bleed display is off). */
  get visibleBleedPx(): number { return this.showBleed ? this._bleedPx : 0; }

  constructor(canvasEl: HTMLCanvasElement, onPlaceholderLoad?: () => void) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d')!;
    this.dpr = window.devicePixelRatio || 1;
    this.hoveredLeaf = NULL_ID;

    for (const [kind, src] of Object.entries(PLACEHOLDER_SRC) as [PlaceholderKind, string][]) {
      const icon = new Image();
      icon.onload = () => { this._placeholderIcons[kind] = icon; onPlaceholderLoad?.(); };
      icon.src = src;
    }
  }

  resize(cssW: number, cssH: number): void {
    this.cssW = cssW;
    this.cssH = cssH;
    this.canvas.width  = Math.round(cssW * this.dpr);
    this.canvas.height = Math.round(cssH * this.dpr);
    this.canvas.style.width  = cssW + 'px';
    this.canvas.style.height = cssH + 'px';
  }

  cacheImage(id: string, imgElement: HTMLImageElement | ImageBitmap): void {
    this.imageCache.set(id, imgElement);
  }

  /** The image to draw for photo `id`: its cached proxy, else the stand-in
   *  (a small proxy) while the proxy loads. */
  imageFor(id: string): HTMLImageElement | ImageBitmap | undefined {
    return this.imageCache.get(id) ?? this.standIn?.(id) ?? undefined;
  }

  evictImage(id: string): void {
    this.imageCache.delete(id);
  }

  /** The spread's editable layout window on the canvas: the whole spread in
   *  canvas px (`spread`), the window in px (`layout`, what frames resolve
   *  in), its offset and width in spread mm, and the mm→px scale. Text and
   *  other spread-mm positions map to canvas X as `spread.x + x_mm * mmToPx`. */
  layoutWindow(spreadInfo: SpreadInfo): LayoutWindow {
    const spread = this.spreadRect(spreadInfo);
    const mmToPx = spread.w / spreadInfo.width_mm;
    const offsetMm = spreadInfo.layout_x_mm;
    const widthMm = spreadInfo.layout_w_mm;
    const layout = offsetMm === 0 && widthMm === spreadInfo.width_mm
      ? spread
      : { x: spread.x + offsetMm * mmToPx, y: spread.y, w: widthMm * mmToPx, h: spread.h };
    return { spread, layout, mmToPx, offsetMm, widthMm };
  }

  spreadRect(spreadInfo: SpreadInfo): SpreadRect {
    const rulerOffset = this.showRulers ? RULER_SIZE : 0;
    const availW = this.cssW - rulerOffset - PAD * 2;
    const availH = this.cssH - rulerOffset - PAD * 2;
    const spreadAspect = spreadInfo.width_mm / spreadInfo.height_mm;
    let fitW: number, fitH: number;
    if (availW / availH > spreadAspect) {
      fitH = availH; fitW = fitH * spreadAspect;
    } else {
      fitW = availW; fitH = fitW / spreadAspect;
    }
    const scaledW = fitW * this.zoom;
    const scaledH = fitH * this.zoom;
    const naturalCx = rulerOffset + PAD + availW / 2;
    const naturalCy = rulerOffset + PAD + availH / 2;
    return {
      x: naturalCx + this.panX - scaledW / 2,
      y: naturalCy + this.panY - scaledH / 2,
      w: scaledW,
      h: scaledH,
    };
  }

  /** Natural (unpanned) center of the spread in CSS canvas coords. */
  naturalCenter(): { cx: number; cy: number } {
    const rulerOffset = this.showRulers ? RULER_SIZE : 0;
    const availW = this.cssW - rulerOffset - PAD * 2;
    const availH = this.cssH - rulerOffset - PAD * 2;
    return {
      cx: rulerOffset + PAD + availW / 2,
      cy: rulerOffset + PAD + availH / 2,
    };
  }

  draw(editor: PhotobookEditor, overlays: Overlays = { marqueeRect: null, splitPreview: null, swapOverlay: null, imageDropPreview: null }): void {
    const { marqueeRect = null } = overlays;
    const { ctx, dpr, cssW, cssH } = this;
    if (!cssW || !cssH) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!this.previewMode) {
      ctx.fillStyle = '#3c3c3c';
      ctx.fillRect(0, 0, cssW, cssH);
    }

    const rulerOffset = this.showRulers ? RULER_SIZE : 0;
    const spreadInfo = getSpreadInfo(editor);
    const win = this.layoutWindow(spreadInfo);
    const spreadRect = win.spread;

    const mmToPx  = win.mmToPx;
    const pageWPx = spreadInfo.page_width_mm * mmToPx;
    const pageHPx = spreadRect.h;
    const spinePx = spreadInfo.spine_mm * mmToPx;
    const bleedPx = editor.get_bleed_mm() * mmToPx;
    const safePx  = editor.get_safe_zone_mm() * mmToPx;
    const metrics: DrawMetrics = {
      mmToPx, pageWPx, pageHPx, spinePx, bleedPx, safePx,
      visibleBleedPx: this.showBleed ? bleedPx : 0,
    };

    // For endpaper spreads, the editable layout occupies only the printable half.
    const endpaperSide = spreadInfo.endpaper_side;
    const layoutRect = win.layout;
    this.lastLayoutRect = layoutRect;
    this.fullSpreadOriginX = spreadRect.x;

    const delta = getResolvedSpreadDelta(editor, layoutRect.w, layoutRect.h);
    this._geoCache.applyDelta(delta);
    const renderList = this._geoCache.getFrames();
    const drawList = this.previewMode ? renderList.filter(f => !!f.image_id) : renderList;

    const lowDpiFrames = this.previewMode ? [] : getLowDpiFrames(editor, layoutRect.w, layoutRect.h);
    const lowDpiMap = new Map<number, number>(lowDpiFrames.map(f => [f.id, f.effective_dpi]));
    const printDpi = editor.get_print_dpi();
    const selectedSegmentId = editor.get_selected_segment();
    const multiSegmentSelected = editor.get_selected_segment_count() > 1;

    this._paintPage = (alpha) => this._paintPageBackground(ctx, spreadRect, layoutRect, metrics, alpha);
    this._paintPage(1);
    this._drawBleedOutline(ctx, spreadRect, metrics);
    this._drawFrames(ctx, layoutRect, drawList, lowDpiMap, printDpi, metrics, endpaperSide);
    if (this.bgAdjust && !this.previewMode) this._drawBackgroundOutlines(ctx, layoutRect);

    if (!this.previewMode) {
      // Grey overlay on the non-printable page.
      if (endpaperSide) {
        const npX = endpaperSide === 'left' ? spreadRect.x : spreadRect.x + spreadRect.w / 2;
        const npW = spreadRect.w / 2;
        const npCx = npX + npW / 2;
        const npCy = spreadRect.y + spreadRect.h / 2;
        ctx.save();
        ctx.fillStyle = 'rgba(40, 40, 40, 0.45)';
        ctx.fillRect(npX, spreadRect.y, npW, spreadRect.h);
        const fontSize = Math.max(11, spreadRect.h * 0.038);
        ctx.font = `600 ${fontSize}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        // Shadow for contrast against both light and dark backgrounds.
        ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
        ctx.shadowBlur = 4;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.fillText('Not printed', npCx, npCy);
        ctx.restore();
      }

      this._drawSafeZone(ctx, spreadRect, spreadInfo, metrics);
      this._drawSplitOverlays(ctx, layoutRect, overlays, renderList);
      this._drawDividerLayer(ctx, layoutRect, editor, renderList, selectedSegmentId, bleedPx);

      if (marqueeRect) {
        const { x, y, w, h } = marqueeRect;
        const mx = layoutRect.x + x;
        const my = layoutRect.y + y;
        ctx.save();
        ctx.fillStyle = 'rgba(74, 144, 226, 0.10)';
        ctx.fillRect(mx, my, w, h);
        ctx.strokeStyle = SELECTED_COLOR;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(mx, my, w, h);
        ctx.setLineDash([]);
        ctx.restore();
      }

      // Only a selection that fills a rectangle of grid cells has one box.
      this._marginBox = this.marginEdit && editor.selection_is_rectangle() ? selectionMarginBox(renderList) : null;
      if (this._marginBox) this._drawMarginBox(ctx, layoutRect, this._marginBox, mmToPx);

      if (this.showRulers) {
        drawRulers(ctx, cssW, cssH, spreadRect, spreadInfo, metrics.mmToPx, rulerOffset);
      }
    }

    // Page numbers (derived, read-only), then text elements — drawn after
    // frames but before transform handles.
    for (const el of getPageNumberElements(editor)) {
      this._drawTextElement(ctx, el, spreadRect, metrics.mmToPx, false, false);
    }
    const textElements = getTextElements(editor);
    this._textHits = [];
    for (const el of textElements) {
      this._drawTextElement(ctx, el, spreadRect, metrics.mmToPx, this.selectedTextIds.has(el.id));
    }

    if (this.activeSnapLines.length > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 0, 128, 0.85)';
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 3]);
      for (const line of this.activeSnapLines) {
        ctx.beginPath();
        if (line.axis === 'x') {
          const px = spreadRect.x + line.mm * mmToPx;
          ctx.moveTo(px, layoutRect.y);
          ctx.lineTo(px, layoutRect.y + layoutRect.h);
        } else {
          const py = spreadRect.y + line.mm * mmToPx;
          ctx.moveTo(layoutRect.x, py);
          ctx.lineTo(layoutRect.x + layoutRect.w, py);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.restore();
    }

    if (!this.previewMode) {
      this._drawGuides(ctx, spreadInfo, spreadRect, pageWPx, pageHPx, spinePx, metrics.mmToPx);
    }

    ctx.restore();
  }

  /** Margin edit tool: the selection's grid cells (dashed, where margin 0
   *  is), the box around its frames with eight handles, and while dragging
   *  the margin of each side being moved. */
  private _drawMarginBox(ctx: CanvasRenderingContext2D, layoutRect: SpreadRect, mb: MarginBox, mmToPx: number): void {
    const ox = layoutRect.x, oy = layoutRect.y;
    const { box, grid } = mb;
    ctx.save();
    ctx.lineWidth = 1;
    ctx.strokeStyle = MARGIN_GRID_COLOR;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(ox + grid.x + 0.5, oy + grid.y + 0.5, grid.w - 1, grid.h - 1);
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = MARGIN_BOX_COLOR;
    ctx.strokeRect(ox + box.x, oy + box.y, box.w, box.h);
    const s = MARGIN_HANDLE_SIZE;
    for (const [, hx, hy] of marginHandlePoints(box)) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(ox + hx - s / 2, oy + hy - s / 2, s, s);
      ctx.strokeRect(ox + hx - s / 2, oy + hy - s / 2, s, s);
    }
    const drag = this.marginDragSides;
    if (drag) {
      const margins: Record<'n' | 'e' | 's' | 'w', [number, number, number]> = {
        n: [box.y - grid.y,                       box.x + box.w / 2, box.y - 16],
        s: [grid.y + grid.h - (box.y + box.h),    box.x + box.w / 2, box.y + box.h + 16],
        w: [box.x - grid.x,                       box.x - 30,        box.y + box.h / 2],
        e: [grid.x + grid.w - (box.x + box.w),    box.x + box.w + 30, box.y + box.h / 2],
      };
      ctx.font = '600 11px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const side of ['n', 'e', 's', 'w'] as const) {
        if (!drag.includes(side)) continue;
        const [px, lx, ly] = margins[side];
        const label = `${(px / mmToPx).toFixed(1)} mm`;
        const tw = ctx.measureText(label).width + 10;
        ctx.fillStyle = 'rgba(30, 30, 30, 0.85)';
        ctx.beginPath();
        ctx.roundRect(ox + lx - tw / 2, oy + ly - 9, tw, 18, 4);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.fillText(label, ox + lx, oy + ly);
      }
    }
    ctx.restore();
  }

  /** The margin edit handle under canvas point (cx, cy): a handle square,
   *  else a side of the box (corners first). Null when the tool shows no box. */
  marginHandleAt(cx: number, cy: number): MarginHandle | null {
    const mb = this._marginBox;
    if (!mb) return null;
    const x = cx - this.lastLayoutRect.x, y = cy - this.lastLayoutRect.y;
    const r = MARGIN_HIT_R;
    for (const [h, hx, hy] of marginHandlePoints(mb.box)) {
      if (Math.abs(x - hx) <= r && Math.abs(y - hy) <= r) return h;
    }
    const { x: bx, y: by, w, h } = mb.box;
    const inX = x >= bx && x <= bx + w, inY = y >= by && y <= by + h;
    if (inX && Math.abs(y - by) <= r / 2) return 'n';
    if (inX && Math.abs(y - (by + h)) <= r / 2) return 's';
    if (inY && Math.abs(x - bx) <= r / 2) return 'w';
    if (inY && Math.abs(x - (bx + w)) <= r / 2) return 'e';
    return null;
  }

  /** The page background — white paper, page colours, background photos —
   *  over the current clip at `alpha`. Drawn under the frames, and again
   *  inside every background border (`border_background`). */
  private _paintPageBackground(
    ctx: CanvasRenderingContext2D,
    spreadRect: SpreadRect,
    layoutRect: SpreadRect,
    metrics: DrawMetrics,
    alpha: number,
  ): void {
    const { visibleBleedPx } = metrics;
    const vx = spreadRect.x - visibleBleedPx, vy = spreadRect.y - visibleBleedPx;
    const vw = spreadRect.w + visibleBleedPx * 2, vh = spreadRect.h + visibleBleedPx * 2;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = '#fff';
    ctx.fillRect(vx, vy, vw, vh);
    // Page colours from Rust (`bg_fills_mm`, endpaper blanks included: the
    // "Not printed" overlay covers them). They reach into the full bleed, so
    // clip them to the visible spread area.
    const fills = this._geoCache.fills;
    if (fills.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(vx, vy, vw, vh);
      ctx.clip();
      for (const fill of fills) {
        ctx.fillStyle = fill.color;
        ctx.fillRect(layoutRect.x + fill.rect.x, layoutRect.y + fill.rect.y, fill.rect.w, fill.rect.h);
      }
      ctx.restore();
    }
    this._drawBackgroundImages(ctx, spreadRect, layoutRect, metrics, alpha);
    ctx.restore();
  }

  private _drawBleedOutline(ctx: CanvasRenderingContext2D, spreadRect: SpreadRect, metrics: DrawMetrics): void {
    const { bleedPx } = metrics;
    if (this.showBleed) {
      ctx.strokeStyle = BLEED_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(
        spreadRect.x - bleedPx, spreadRect.y - bleedPx,
        spreadRect.w + bleedPx * 2, spreadRect.h + bleedPx * 2,
      );
      ctx.setLineDash([]);
    }
  }

  /** Background photos over the colour fills, under the frames — clipped to
   *  the visible spread area (endpaper pages included: the "Not printed"
   *  overlay covers them like their colour fill). */
  private _drawBackgroundImages(
    ctx: CanvasRenderingContext2D,
    spreadRect: SpreadRect,
    layoutRect: SpreadRect,
    metrics: DrawMetrics,
    alpha: number,
  ): void {
    const { visibleBleedPx } = metrics;
    for (const bg of this._geoCache.backgrounds) {
      if (bg.opacity <= 0) continue;
      if (!this.imageCache.has(bg.image_id)) this.onImageMissing?.(bg.image_id);
      const img = this.imageFor(bg.image_id);
      if (!img) continue;
      const x = layoutRect.x + bg.rect.x;
      const y = layoutRect.y + bg.rect.y;
      ctx.save();
      ctx.beginPath();
      ctx.rect(spreadRect.x - visibleBleedPx, spreadRect.y - visibleBleedPx,
               spreadRect.w + visibleBleedPx * 2, spreadRect.h + visibleBleedPx * 2);
      ctx.clip();
      ctx.beginPath();
      ctx.rect(layoutRect.x + bg.clip.x, layoutRect.y + bg.clip.y, bg.clip.w, bg.clip.h);
      ctx.clip();
      ctx.globalAlpha = Math.min(1, bg.opacity) * alpha;
      this._drawImageCover(ctx, img, x, y, bg.rect.w, bg.rect.h,
        bg.pan_x, bg.pan_y, 'cover', bg.scale, bg.rotation_deg, bg.flip_h, bg.flip_v);
      ctx.restore();
    }
  }

  private _drawBackgroundOutlines(ctx: CanvasRenderingContext2D, layoutRect: SpreadRect): void {
    ctx.save();
    ctx.strokeStyle = SELECTED_COLOR;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    for (const bg of this._geoCache.backgrounds) {
      ctx.strokeRect(layoutRect.x + bg.clip.x + 1, layoutRect.y + bg.clip.y + 1, bg.clip.w - 2, bg.clip.h - 2);
    }
    ctx.restore();
  }

  /** The background photo under a canvas point (last draw's geometry). */
  backgroundAt(canvasX: number, canvasY: number): ResolvedBackground | null {
    const lr = this.lastLayoutRect;
    const x = canvasX - lr.x, y = canvasY - lr.y;
    return this._geoCache.backgrounds.find(b =>
      x >= b.clip.x && x <= b.clip.x + b.clip.w && y >= b.clip.y && y <= b.clip.y + b.clip.h) ?? null;
  }

  /** The resolved background photo for `span`, if the spread has one. */
  backgroundFor(span: BgSpan): ResolvedBackground | null {
    return this._geoCache.backgrounds.find(b => b.span === span) ?? null;
  }

  private _drawFrames(
    ctx: CanvasRenderingContext2D,
    spreadRect: SpreadRect,
    renderList: RenderFrame[],
    lowDpiMap: Map<number, number>,
    printDpi: number,
    metrics: DrawMetrics,
    endpaperSide: 'left' | 'right' | null = null,
  ): void {
    const { bleedPx, visibleBleedPx } = metrics;
    // Endpaper pages have no bleed at the fold (gutter) side.
    const leftVBp  = endpaperSide === 'left'  ? 0 : visibleBleedPx;
    const rightVBp = endpaperSide === 'right' ? 0 : visibleBleedPx;
    // Images and borders share the same clip so neither bleeds outside the
    // visible area. When showBleed is false, visibleBleedPx=0 clips to the
    // trim boundary; when true, it clips to the full bleed extent.
    this._dpiBadges = [];
    ctx.save();
    ctx.beginPath();
    ctx.rect(spreadRect.x - leftVBp, spreadRect.y - visibleBleedPx,
             spreadRect.w + leftVBp + rightVBp, spreadRect.h + visibleBleedPx * 2);
    ctx.clip();
    for (const frame of renderList) {
      const rx = spreadRect.x + frame.rect.x;
      const ry = spreadRect.y + frame.rect.y;
      this._drawFrame(ctx, frame, rx, ry, frame.rect.w, frame.rect.h, lowDpiMap, printDpi);
    }
    ctx.restore();
    if (this.showBleed && bleedPx > 0) {
      const leftBp  = endpaperSide === 'left'  ? 0 : bleedPx;
      const rightBp = endpaperSide === 'right' ? 0 : bleedPx;
      ctx.save();
      ctx.fillStyle = this._getHatchPattern(ctx);
      ctx.beginPath();
      ctx.rect(spreadRect.x - leftBp, spreadRect.y - bleedPx,
               spreadRect.w + leftBp + rightBp, spreadRect.h + bleedPx * 2);
      ctx.rect(spreadRect.x, spreadRect.y, spreadRect.w, spreadRect.h);
      ctx.fill('evenodd');
      ctx.restore();
    }
  }

  private _drawSafeZone(
    ctx: CanvasRenderingContext2D,
    spreadRect: SpreadRect,
    spreadInfo: SpreadInfo,
    metrics: DrawMetrics,
  ): void {
    if (!this.showSafeZone) return;
    const { safePx, pageWPx, pageHPx, spinePx } = metrics;
    ctx.strokeStyle = SAFE_COLOR;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    if (spreadInfo.kind === 'cover') {
      ctx.strokeRect(spreadRect.x + safePx, spreadRect.y + safePx,
        pageWPx - safePx * 2, pageHPx - safePx * 2);
      ctx.strokeRect(spreadRect.x + pageWPx + spinePx + safePx, spreadRect.y + safePx,
        pageWPx - safePx * 2, pageHPx - safePx * 2);
    } else {
      ctx.strokeRect(spreadRect.x + safePx, spreadRect.y + safePx,
        spreadRect.w - safePx * 2, spreadRect.h - safePx * 2);
    }
    ctx.setLineDash([]);
  }

  private _drawSplitOverlays(
    ctx: CanvasRenderingContext2D,
    spreadRect: SpreadRect,
    overlays: Overlays,
    renderList: RenderFrame[],
  ): void {
    const { splitPreview, swapOverlay, imageDropPreview } = overlays;
    if (splitPreview) {
      const { frameRect, xs, ys } = splitPreview;
      const fx = spreadRect.x + frameRect.x;
      const fy = spreadRect.y + frameRect.y;
      ctx.save();
      ctx.beginPath();
      ctx.rect(fx, fy, frameRect.w, frameRect.h);
      ctx.clip();
      ctx.strokeStyle = SELECTED_COLOR;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      for (const r of xs) {
        const lx = fx + r * frameRect.w;
        ctx.moveTo(lx, fy); ctx.lineTo(lx, fy + frameRect.h);
      }
      for (const r of ys) {
        const ly = fy + r * frameRect.h;
        ctx.moveTo(fx, ly); ctx.lineTo(fx + frameRect.w, ly);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
    if (swapOverlay) {
      const { sourceId, targetId } = swapOverlay;
      for (const frame of renderList) {
        if (frame.id !== sourceId && frame.id !== targetId) continue;
        const fx = spreadRect.x + frame.rect.x;
        const fy = spreadRect.y + frame.rect.y;
        const fw = frame.rect.w;
        const fh = frame.rect.h;
        if (frame.id === sourceId) {
          ctx.fillStyle = 'rgba(74, 144, 226, 0.20)';
          ctx.fillRect(fx, fy, fw, fh);
          ctx.strokeStyle = SELECTED_COLOR;
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 3]);
          ctx.strokeRect(fx, fy, fw, fh);
          ctx.setLineDash([]);
        } else {
          ctx.fillStyle = 'rgba(74, 144, 226, 0.35)';
          ctx.fillRect(fx, fy, fw, fh);
          ctx.strokeStyle = SELECTED_COLOR;
          ctx.lineWidth = 2.5;
          ctx.setLineDash([]);
          ctx.strokeRect(fx, fy, fw, fh);
        }
      }
    }
    if (imageDropPreview) {
      this._drawImageDropPreview(ctx, spreadRect, imageDropPreview);
    }
    if (overlays.layoutDropPreview) {
      this._drawLayoutDropPreview(ctx, spreadRect, overlays.layoutDropPreview);
    }
  }

  /** A library layout about to be dropped: the target page dimmed, the new
   *  frames outlined on top. */
  private _drawLayoutDropPreview(
    ctx: CanvasRenderingContext2D,
    layoutRect: SpreadRect,
    preview: LayoutDropTarget,
  ): void {
    const { x: ox, y: oy } = layoutRect;
    const { page, cells } = preview;
    ctx.save();
    ctx.fillStyle = 'rgba(20, 30, 45, 0.55)';
    ctx.fillRect(ox + page.x, oy + page.y, page.w, page.h);
    ctx.beginPath();
    ctx.rect(ox + page.x, oy + page.y, page.w, page.h);
    ctx.clip();
    ctx.setLineDash([]);
    for (const c of cells) {
      ctx.save();
      // Rotated frames turn about their centre, as the frames themselves do.
      ctx.translate(ox + c.x + c.w / 2, oy + c.y + c.h / 2);
      if (c.rotation_deg) ctx.rotate(-(c.rotation_deg * Math.PI) / 180);
      ctx.fillStyle = 'rgba(74, 144, 226, 0.28)';
      ctx.fillRect(-c.w / 2, -c.h / 2, c.w, c.h);
      ctx.strokeStyle = SELECTED_COLOR;
      ctx.lineWidth = 2;
      ctx.strokeRect(-c.w / 2 + 1, -c.h / 2 + 1, Math.max(0, c.w - 2), Math.max(0, c.h - 2));
      ctx.restore();
    }
    ctx.restore();
  }

  private _drawImageDropPreview(
    ctx: CanvasRenderingContext2D,
    layoutRect: SpreadRect,
    preview: ImageDropPreview,
  ): void {
    const { frameRect, zone, hasExistingImage } = preview;
    const fx = layoutRect.x + frameRect.x;
    const fy = layoutRect.y + frameRect.y;
    const fw = frameRect.w;
    const fh = frameRect.h;

    ctx.save();

    if (zone === 'center') {
      ctx.fillStyle = 'rgba(74, 144, 226, 0.22)';
      ctx.fillRect(fx, fy, fw, fh);
      ctx.strokeStyle = SELECTED_COLOR;
      ctx.lineWidth = 2.5;
      ctx.setLineDash([]);
      ctx.strokeRect(fx, fy, fw, fh);
    } else {
      const half = 0.5;
      let newX = fx, newY = fy, newW = fw, newH = fh;
      let keepX = fx, keepY = fy, keepW = fw, keepH = fh;
      let lx1: number, ly1: number, lx2: number, ly2: number;

      if (zone === 'left') {
        newW = fw * half; keepX = fx + fw * half; keepW = fw * half;
        lx1 = fx + fw * half; ly1 = fy; lx2 = lx1; ly2 = fy + fh;
      } else if (zone === 'right') {
        newX = fx + fw * half; newW = fw * half; keepW = fw * half;
        lx1 = fx + fw * half; ly1 = fy; lx2 = lx1; ly2 = fy + fh;
      } else if (zone === 'top') {
        newH = fh * half; keepY = fy + fh * half; keepH = fh * half;
        lx1 = fx; ly1 = fy + fh * half; lx2 = fx + fw; ly2 = ly1;
      } else {
        newY = fy + fh * half; newH = fh * half; keepH = fh * half;
        lx1 = fx; ly1 = fy + fh * half; lx2 = fx + fw; ly2 = ly1;
      }

      ctx.fillStyle = 'rgba(74, 144, 226, 0.35)';
      ctx.fillRect(newX, newY, newW, newH);
      ctx.fillStyle = 'rgba(200, 200, 200, 0.18)';
      ctx.fillRect(keepX, keepY, keepW, keepH);

      ctx.strokeStyle = SELECTED_COLOR;
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      ctx.moveTo(lx1, ly1);
      ctx.lineTo(lx2, ly2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.lineWidth = 1.5;
      ctx.strokeRect(fx, fy, fw, fh);
    }

    ctx.restore();
  }

  private _drawDividerLayer(
    ctx: CanvasRenderingContext2D,
    spreadRect: SpreadRect,
    editor: PhotobookEditor,
    renderList: RenderFrame[],
    selectedSegmentId: number,
    bleedPx: number,
  ): void {
    const twinHandles = this._geoCache.twinHandles;
    const selectedTwin = this.twinSegmentSelected && selectedSegmentId !== NULL_ID
      ? twinHandles.find(th => th.edge_id === selectedSegmentId) ?? null
      : null;

    const dividers = this._geoCache.dividers;
    for (const div of dividers) {
      // Suppress the full-chain highlight when a specific twin segment is selected.
      const isSelected = selectedTwin === null && editor.is_segment_selected(div.segment_id);
      const isHovered = this.hoveredDivider === div.segment_id;
      if (!isSelected && !isHovered) continue;
      ctx.strokeStyle = isSelected ? SELECTED_COLOR : DIVIDER_HOVER_COLOR;
      ctx.lineWidth = isSelected ? 2.5 : 1.5;
      ctx.setLineDash([]);
      ctx.beginPath();
      if (div.axis === 'v') {
        const dx = spreadRect.x + div.x;
        ctx.moveTo(dx, spreadRect.y + div.y);
        ctx.lineTo(dx, spreadRect.y + div.y + div.length);
      } else {
        const dy = spreadRect.y + div.y;
        ctx.moveTo(spreadRect.x + div.x, dy);
        ctx.lineTo(spreadRect.x + div.x + div.length, dy);
      }
      ctx.stroke();
    }

    if (selectedTwin !== null) {
      ctx.strokeStyle = SELECTED_COLOR;
      ctx.lineWidth = 2.5;
      ctx.setLineDash([]);
      ctx.beginPath();
      const hx = spreadRect.x + selectedTwin.x;
      const hy = spreadRect.y + selectedTwin.y;
      if (selectedTwin.axis === 'v') {
        ctx.moveTo(hx, hy - selectedTwin.length / 2);
        ctx.lineTo(hx, hy + selectedTwin.length / 2);
      } else {
        ctx.moveTo(hx - selectedTwin.length / 2, hy);
        ctx.lineTo(hx + selectedTwin.length / 2, hy);
      }
      ctx.stroke();
    }

    // Room outlines — blue border around the room rect of every selected frame,
    // drawn above all frame content and dividers but below the transform box.
    for (const frame of renderList) {
      if (!frame.is_selected) continue;
      const rr = frame.face_rect;
      const rrx = spreadRect.x + rr.x;
      const rry = spreadRect.y + rr.y;
      ctx.strokeStyle = SELECTED_COLOR;
      const lw = 2;
      ctx.lineWidth = lw;
      ctx.setLineDash([]);
      // Inset by half the stroke width so the border stays fully inside the face
      // boundary — prevents double-width lines where two selected faces share an edge.
      ctx.strokeRect(rrx + lw / 2, rry + lw / 2, rr.w - lw, rr.h - lw);
    }

    // Twin handles — only visible while hovering the divider (or the handle itself).
    this._twinHandles = twinHandles;
    if (this.hoveredDivider !== null || this.hoveredTwinHandle !== null) {
      for (const th of twinHandles) {
        const isHovered = this.hoveredTwinHandle !== null && this.hoveredTwinHandle.edge_id === th.edge_id;
        const hx = spreadRect.x + th.x;
        const hy = spreadRect.y + th.y;
        this._drawTwinHandle(ctx, hx, hy, isHovered);
      }
    }

    // X-junction handles — only visible while hovering a divider (or the handle itself).
    this._bleedPx = bleedPx;
    this._xJunctions = getXJunctions(editor);
    if (this.hoveredDivider !== null || this.hoveredXJunction !== null) {
      for (const jx of this._xJunctions) {
        const cx = spreadRect.x + (-bleedPx + jx.nx * (spreadRect.w + 2 * bleedPx));
        const cy = spreadRect.y + (-bleedPx + jx.ny * (spreadRect.h + 2 * bleedPx));
        const isHovered = this.hoveredXJunction !== null
          && this.hoveredXJunction.tl_id === jx.tl_id;
        this._drawXJunctionHandle(ctx, cx, cy, isHovered);
      }
    }
  }

  _drawFrame(
    ctx: CanvasRenderingContext2D,
    frame: RenderFrame,
    rx: number, ry: number, rw: number, rh: number,
    lowDpiMap: Map<number, number> | null,
    printDpi: number,
  ): void {
    const nodeRad = ((frame.face_rotation_deg ?? 0) * Math.PI) / 180;
    const hasNodeTransform = nodeRad !== 0;
    const fcx = rx + rw / 2;
    const fcy = ry + rh / 2;
    const pageTransform = ctx.getTransform();

    ctx.save();
    if (hasNodeTransform) {
      ctx.translate(fcx, fcy);
      ctx.rotate(-nodeRad);
      ctx.translate(-fcx, -fcy);
    }

    // The shapes are resolved relative to the spread like `frame.rect`.
    const ox = rx - frame.rect.x, oy = ry - frame.rect.y;

    // Frame opacity covers shadow, image and border; the editor aids below
    // (empty-frame outline, DPI badge) stay fully visible.
    const opacity = Math.min(1, Math.max(0, frame.opacity ?? 1)) * (this.bgAdjust ? 0.25 : 1);
    ctx.globalAlpha = opacity;
    if ((frame.shadow_opacity ?? 0) > 0 && opacity > 0) {
      this._drawFrameShadow(ctx, frame, ox, oy);
    }

    // A background border: the page is repainted (unrotated) under the
    // whole bordered shape before the photo, so the photo's edge blends with
    // the page as it does in the grid's own gaps (a ring painted after it
    // would leave the frames below in the edge's antialiased pixels).
    const ring = frame.border;
    const bgRing = ring && frame.border_background && this._paintPage ? ring : null;
    if (bgRing) {
      ctx.save();
      ctx.beginPath();
      addRRect(ctx, bgRing.outer, ox, oy);
      ctx.clip();
      ctx.setTransform(pageTransform);
      this._paintPage!(opacity);
      ctx.restore();
    }

    ctx.save();
    ctx.beginPath();
    addRRect(ctx, frame.clip, ox, oy);
    ctx.clip();

    if (frame.image_id && !this.imageCache.has(frame.image_id)) this.onImageMissing?.(frame.image_id);
    const img = frame.image_id ? this.imageFor(frame.image_id) : undefined;
    if (img) {
      this._drawImageCover(ctx, img, rx, ry, rw, rh, frame.pan_x, frame.pan_y, frame.object_fit, frame.scale, frame.rotation_deg, frame.flip_h, frame.flip_v);
    } else {
      // Translucent, so page colours and background photos show through
      // (the placeholder is an editor aid; it doesn't print).
      ctx.save();
      ctx.globalAlpha *= EMPTY_FRAME_ALPHA;
      this.drawPlaceholder(ctx, this.placeholderKind(frame.image_id), rx, ry, rw, rh,
        Math.min(PLACEHOLDER_ICON_PX, rw, rh));
      ctx.restore();
    }

    ctx.restore();

    if (bgRing) {
      // The part of an inner or centred background border that lies over
      // the photo is repainted on top of it.
      if (!sameRect(bgRing.inner, frame.clip)) {
        ctx.save();
        ctx.beginPath();
        addRRect(ctx, bgRing.outer, ox, oy);
        addRRect(ctx, bgRing.inner, ox, oy);
        ctx.clip('evenodd');
        ctx.setTransform(pageTransform);
        this._paintPage!(opacity);
        ctx.restore();
      }
    } else if (ring) {
      ctx.fillStyle = frame.border_color;
      ctx.beginPath();
      addRRect(ctx, ring.outer, ox, oy);
      addRRect(ctx, ring.inner, ox, oy);
      ctx.fill('evenodd');
    }

    ctx.globalAlpha = 1;
    // An empty frame's hairline, on top of everything else; a coloured
    // border outlines the frame itself, a background border does not.
    if (!frame.image_id && (!ring || frame.border_background)) {
      ctx.strokeStyle = FRAME_EMPTY_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.beginPath();
      addRRect(ctx, frame.clip, ox, oy);
      ctx.stroke();
    }

    if (lowDpiMap && lowDpiMap.has(frame.id)) {
      const effectiveDpi = lowDpiMap.get(frame.id)!;
      const { cx, cy } = this._drawDpiWarning(ctx, rx, ry, rw, rh);
      this._dpiBadges.push({ cx, cy, r: 8, effectiveDpi, printDpi });
    }

    ctx.restore(); // restore node transform
  }

  /** Drop shadow of the frame's outline (resolved by Rust: image plus any
   *  border outside it), drawn under the frame in its rotated space. Only
   *  the shadow is wanted, so the outline itself is filled far off-canvas and
   *  the shadow offset brings the shadow back; the offset is in device pixels
   *  and not rotated, so the light direction stays fixed to the page. */
  private _drawFrameShadow(
    ctx: CanvasRenderingContext2D,
    frame: RenderFrame,
    ox: number, oy: number,
  ): void {
    const m = ctx.getTransform();
    const devicePx = Math.hypot(m.a, m.b); // CSS px → device px (dpr)
    const away = (ctx.canvas.width + ctx.canvas.height) * 2 + 1000;
    ctx.save();
    ctx.setTransform(new DOMMatrix().translateSelf(-away, 0).multiplySelf(m));
    ctx.shadowOffsetX = away + frame.shadow_dx * devicePx;
    ctx.shadowOffsetY = frame.shadow_dy * devicePx;
    // Canvas blur: σ = shadowBlur / 2, the same convention as the stored blur.
    ctx.shadowBlur = Math.max(0, frame.shadow_blur) * devicePx;
    ctx.shadowColor = hexToRgba(frame.shadow_color, frame.shadow_opacity);
    ctx.fillStyle = '#000';
    ctx.beginPath();
    addRRect(ctx, frame.outline, ox, oy);
    ctx.fill();
    ctx.restore();
  }

  /** Which placeholder a frame without a drawable image shows: empty (no
   *  photo assigned), missing (the photo can't be loaded) or loading. */
  placeholderKind(imageId: string | null | undefined): PlaceholderKind {
    if (!imageId) return 'empty';
    return this.unavailable?.(imageId) ? 'missing' : 'loading';
  }

  /** Fill a frame's rect with the placeholder tone and centre the `kind`
   *  icon on it as an `iconPx` square (the glyph fills the middle quarter of
   *  its SVG, so the square may overhang a small rect; the caller clips and
   *  sets the opacity). Below 16 px the glyph would be a smudge: fill only.
   *  Shared by the canvas and the spread thumbnails. */
  drawPlaceholder(
    ctx: CanvasRenderingContext2D,
    kind: PlaceholderKind,
    x: number, y: number, w: number, h: number,
    iconPx: number,
  ): void {
    ctx.fillStyle = PLACEHOLDER_BG[kind];
    ctx.fillRect(x, y, w, h);
    const icon = this._placeholderIcons[kind];
    if (!icon || iconPx < 16) return;
    ctx.drawImage(icon, x + (w - iconPx) / 2, y + (h - iconPx) / 2, iconPx, iconPx);
  }

  private _drawDpiWarning(
    ctx: CanvasRenderingContext2D,
    rx: number, ry: number, rw: number, rh: number,
  ): { cx: number; cy: number } {
    const sz = 16;
    const pad = 5;
    const cx = rx + pad + sz / 2;
    const cy = ry + rh - pad - sz / 2;

    ctx.save();
    ctx.fillStyle = '#e8a020';
    ctx.beginPath();
    ctx.arc(cx, cy, sz / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1a1a1a';
    ctx.font = `bold ${Math.round(sz * 0.65)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('!', cx, cy + 0.5);
    ctx.restore();
    return { cx, cy };
  }

  dpiBadgeAt(canvasX: number, canvasY: number): DpiBadge | null {
    for (const b of this._dpiBadges) {
      const dx = canvasX - b.cx;
      const dy = canvasY - b.cy;
      if (dx * dx + dy * dy <= (b.r + 3) * (b.r + 3)) return b;
    }
    return null;
  }

  _drawImageCover(
    ctx: CanvasRenderingContext2D,
    img: HTMLImageElement | ImageBitmap,
    rx: number, ry: number, rw: number, rh: number,
    panX: number | undefined, panY: number | undefined,
    objectFit: ObjectFit,
    userScale: number | undefined,
    rotationDeg: number | undefined,
    flipH = false,
    flipV = false,
  ): void {
    if (objectFit === 'fill') {
      ctx.save();
      ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
      ctx.drawImage(img as CanvasImageSource, rx, ry, rw, rh);
      ctx.restore();
      return;
    }

    const iw = img instanceof ImageBitmap ? img.width  : img.naturalWidth;
    const ih = img instanceof ImageBitmap ? img.height : img.naturalHeight;
    if (!iw || !ih) return;

    const frameRatio = rw / rh;
    const imgRatio   = iw / ih;

    if (objectFit === 'contain') {
      let sw: number, sh: number;
      if (imgRatio > frameRatio) {
        sw = rw; sh = rw / imgRatio;
      } else {
        sh = rh; sw = rh * imgRatio;
      }
      const sx = rx + (rw - sw) / 2;
      const sy = ry + (rh - sh) / 2;
      ctx.save();
      ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
      ctx.drawImage(img as CanvasImageSource, sx, sy, sw, sh);
      ctx.restore();
      return;
    }

    // cover (default) with pan, scale, rotation
    const cov = computeImageCover(
      rw, rh, iw, ih,
      panX !== undefined ? panX : 0.5,
      panY !== undefined ? panY : 0.5,
      userScale ?? 1.0,
      rotationDeg ?? 0,
    );
    if (!cov) return;
    const { sw, sh, off_x: offX, off_y: offY } = cov;

    const rad = ((rotationDeg ?? 0) * Math.PI) / 180;
    const cx = rx + rw / 2;
    const cy = ry + rh / 2;
    ctx.save();
    ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
    ctx.translate(cx, cy);
    if (flipH || flipV) ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
    ctx.rotate(-rad);
    ctx.drawImage(img as CanvasImageSource, offX - sw / 2, offY - sh / 2, sw, sh);
    ctx.restore();
  }

  private _getHatchPattern(ctx: CanvasRenderingContext2D): CanvasPattern {
    if (this._hatchPattern) return this._hatchPattern;
    const s = Math.ceil(8 * this.dpr);
    const off = document.createElement('canvas');
    off.width = s; off.height = s;
    const oc = off.getContext('2d')!;
    oc.strokeStyle = 'rgba(180, 50, 50, 0.55)';
    oc.lineWidth = Math.max(1, this.dpr * 0.75);
    oc.beginPath();
    oc.moveTo(0, s); oc.lineTo(s, 0);
    oc.stroke();
    this._hatchPattern = ctx.createPattern(off, 'repeat')!;
    return this._hatchPattern;
  }

  private _drawGuides(
    ctx: CanvasRenderingContext2D,
    spreadInfo: SpreadInfo,
    spreadRect: SpreadRect,
    pageWPx: number, pageHPx: number, spinePx: number, mmToPx: number,
  ): void {
    const top    = spreadRect.y;
    const bottom = spreadRect.y + pageHPx;
    const TICK   = 6;

    // Standalone cover pages have no spine or fold — nothing to draw.
    if (isSinglePageKind(spreadInfo.kind)) {
      void mmToPx;
      return;
    }

    if (spreadInfo.kind === 'cover') {
      const spineLeft  = spreadRect.x + pageWPx;
      const spineRight = spineLeft + spinePx;

      for (const gx of [spineLeft, spineRight]) {
        ctx.strokeStyle = SPINE_COLOR;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        ctx.moveTo(gx, top - TICK * 2);
        ctx.lineTo(gx, bottom + TICK * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.fillStyle = 'rgba(255,160,0,0.08)';
      ctx.fillRect(spineLeft, top, spinePx, pageHPx);

      const spineMmLabel = spreadInfo.spine_mm.toFixed(1) + ' mm';
      const midX = spineLeft + spinePx / 2;
      const labelY = top - TICK * 2 - 4;

      ctx.strokeStyle = SPINE_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(spineLeft, top - TICK * 2); ctx.lineTo(spineLeft, top - TICK * 2 - 6); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(spineRight, top - TICK * 2); ctx.lineTo(spineRight, top - TICK * 2 - 6); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(spineLeft, top - TICK * 2 - 3); ctx.lineTo(spineRight, top - TICK * 2 - 3); ctx.stroke();

      ctx.font = '9px system-ui, sans-serif';
      ctx.textAlign = 'center';
      const tw = ctx.measureText(spineMmLabel).width + 4;
      ctx.fillStyle = '#3c3c3c';
      ctx.fillRect(midX - tw / 2, labelY - 9, tw, 11);
      ctx.fillStyle = SPINE_COLOR;
      ctx.fillText(spineMmLabel, midX, labelY);

      if (spinePx >= 16) {
        ctx.save();
        ctx.fillStyle = 'rgba(255,160,0,0.7)';
        ctx.font = `bold ${Math.min(11, spinePx * 0.55)}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.translate(midX, top + pageHPx / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText('SPINE', 0, 0);
        ctx.restore();
      }
    } else {
      const foldX = spreadRect.x + spreadRect.w / 2;

      ctx.strokeStyle = FOLD_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(foldX, top - TICK * 2);
      ctx.lineTo(foldX, bottom + TICK * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = FOLD_COLOR;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(foldX - 3, top - TICK * 2); ctx.lineTo(foldX + 3, top - TICK * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(foldX - 3, bottom + TICK * 2); ctx.lineTo(foldX + 3, bottom + TICK * 2); ctx.stroke();

      const labelY = top - TICK * 2 - 4;
      ctx.font = '9px system-ui, sans-serif';
      ctx.textAlign = 'center';
      const tw = ctx.measureText('Fold').width + 4;
      ctx.fillStyle = '#3c3c3c';
      ctx.fillRect(foldX - tw / 2, labelY - 9, tw, 11);
      ctx.fillStyle = FOLD_COLOR;
      ctx.fillText('Fold', foldX, labelY);
    }

    void mmToPx; // used indirectly via pageWPx / spinePx
  }

  /** Dividers resolved by the last draw — for hover/cursor decisions, which
   *  never need fresher geometry than what is on screen. Avoids re-resolving
   *  the layout across the WASM boundary on every mousemove. */
  cachedDividers(): Divider[] {
    return this._geoCache.dividers;
  }

  updateHover(
    editor: PhotobookEditor,
    canvasX: number, canvasY: number,
  ): boolean {
    // Use the layout rect (printable half for endpaper spreads) for all WASM calls
    // so hit-testing and handle positions match what was rendered.
    const layoutRect = this.lastLayoutRect;
    const layoutRelX = canvasX - layoutRect.x;
    const layoutRelY = canvasY - layoutRect.y;
    editor.set_mouse_pos(layoutRelX, layoutRelY);

    const hov = editor.hovered_divider(layoutRect.w, layoutRect.h);
    const newDivider = hov === 0xFFFFFFFF ? null : hov;
    const newLeaf = editor.hit_test(layoutRelX, layoutRelY, layoutRect.w, layoutRect.h);
    const changed = newDivider !== this.hoveredDivider || newLeaf !== this.hoveredLeaf;
    this.hoveredDivider = newDivider;
    this.hoveredLeaf = newLeaf;
    return changed;
  }

  // ---------------------------------------------------------------------------
  // Text element rendering helpers
  // ---------------------------------------------------------------------------

  /** Rotate point (px, py) around (cx, cy) by rad radians (CCW in canvas space). */
  private _rotatePoint(px: number, py: number, cx: number, cy: number, rad: number): { x: number; y: number } {
    const dx = px - cx, dy = py - cy;
    return {
      x: cx + dx * Math.cos(rad) + dy * Math.sin(rad),
      y: cy - dx * Math.sin(rad) + dy * Math.cos(rad),
    };
  }

  /** Draw a text element from its Rust layout (the PDF draws the same
   *  lines) and, when `interactive`, record its hit-test geometry. Nothing
   *  is measured here. Page numbers are drawn non-interactive. */
  _drawTextElement(
    ctx: CanvasRenderingContext2D,
    el: ResolvedTextElement,
    spreadRect: SpreadRect,
    mmToPx: number,
    isSelected: boolean,
    interactive = true,
  ): void {
    const isInlineEditing = interactive && el.id === this.editingTextId;
    const { layout } = el;
    const rad = (el.rotation_deg * Math.PI) / 180;
    const hw = Math.max(layout.w_mm * mmToPx, 1) / 2;
    const hh = layout.h_mm * mmToPx / 2;

    // Top-left origin and centre in canvas space (unrotated).
    const ox = spreadRect.x + el.x_mm * mmToPx;
    const oy = spreadRect.y + el.y_mm * mmToPx;
    const cx = ox + hw;
    const cy = oy + hh;

    // Don't draw text or handles while the inline editor overlay is active for
    // this element — the textarea is visible on top of the canvas instead.
    if (!isInlineEditing) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-rad);
      ctx.translate(-cx, -cy);

      const fontStyle = (el.italic ? 'italic ' : '') + (el.bold ? 'bold ' : '');
      ctx.font = `${fontStyle}${layout.font_size_mm * mmToPx}px "${layout.font_family}", sans-serif`;
      ctx.fillStyle = el.color || '#000';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      for (const line of layout.lines) {
        ctx.fillText(line.text, ox + line.x_mm * mmToPx, oy + line.baseline_mm * mmToPx);
      }

      ctx.strokeStyle = el.color || '#000';
      for (const u of layout.underlines) {
        const y = oy + u.y_mm * mmToPx;
        ctx.lineWidth = Math.max(1, u.thickness_mm * mmToPx);
        ctx.beginPath();
        ctx.moveTo(ox + u.x_mm * mmToPx, y);
        ctx.lineTo(ox + (u.x_mm + u.w_mm) * mmToPx, y);
        ctx.stroke();
      }

      ctx.restore();
    }
    if (!interactive) return;

    // Always build hit-test geometry so the element remains selectable.
    const rawCorners = [
      { x: cx - hw, y: cy - hh },
      { x: cx + hw, y: cy - hh },
      { x: cx + hw, y: cy + hh },
      { x: cx - hw, y: cy + hh },
    ];
    const corners  = rawCorners.map(c => this._rotatePoint(c.x, c.y, cx, cy, rad));
    const rotHandle = this._rotatePoint(cx, cy - hh - ROTATION_HANDLE_DIST, cx, cy, rad);
    const sides = [cx - hw, cx + hw].map(x => this._rotatePoint(x, cy, cx, cy, rad));
    const hit: TextHitInfo = { id: el.id, cx, cy, hw, hh, rad, corners, rotHandle, sides };
    this._textHits.push(hit);

    if (isSelected && !isInlineEditing) this._drawTextHandles(ctx, hit);
  }

  private _drawTextHandles(ctx: CanvasRenderingContext2D, hit: TextHitInfo): void {
    const { cx, cy, hw, hh, rad, corners, rotHandle, sides } = hit;

    // Dashed bounding box.
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-rad);
    ctx.translate(-cx, -cy);
    ctx.strokeStyle = TEXT_SELECTED_COLOR;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(cx - hw, cy - hh, hw * 2, hh * 2);
    ctx.setLineDash([]);
    ctx.restore();

    // Rotation handle line (top-centre → handle).
    const topCentreRaw = this._rotatePoint(cx, cy - hh, cx, cy, rad);
    ctx.save();
    ctx.strokeStyle = TEXT_SELECTED_COLOR;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.moveTo(topCentreRaw.x, topCentreRaw.y);
    ctx.lineTo(rotHandle.x, rotHandle.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Corner handles.
    for (const c of corners) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, TEXT_HANDLE_RADIUS, 0, Math.PI * 2);
      ctx.fillStyle = TEXT_SELECTED_COLOR;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Side handles: bars along the edge (they set the box width).
    for (const sd of sides) {
      ctx.save();
      ctx.translate(sd.x, sd.y);
      ctx.rotate(-rad);
      ctx.beginPath();
      ctx.roundRect(-TEXT_SIDE_HANDLE_W / 2, -TEXT_SIDE_HANDLE_H / 2,
        TEXT_SIDE_HANDLE_W, TEXT_SIDE_HANDLE_H, TEXT_SIDE_HANDLE_W / 2);
      ctx.fillStyle = TEXT_SELECTED_COLOR;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    // Rotation handle (circle).
    ctx.beginPath();
    ctx.arc(rotHandle.x, rotHandle.y, TEXT_HANDLE_RADIUS, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.strokeStyle = TEXT_SELECTED_COLOR;
    ctx.lineWidth = 2;
    ctx.stroke();
    // Small arc inside to indicate rotate.
    ctx.beginPath();
    ctx.arc(rotHandle.x, rotHandle.y, TEXT_HANDLE_RADIUS * 0.45, -Math.PI * 0.75, Math.PI * 0.25);
    ctx.strokeStyle = TEXT_SELECTED_COLOR;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  /**
   * Given a canvas-space point, return info about which text element / handle was hit.
   * Returns null if nothing was hit.
   */
  hitTestText(cx: number, cy: number): { id: number; part: 'body' | 'corner' | 'side' | 'rotate'; cornerIndex?: number; sideIndex?: number } | null {
    for (const hit of this._textHits) {
      // Check rotation handle first (highest priority).
      const rdx = cx - hit.rotHandle.x, rdy = cy - hit.rotHandle.y;
      if (rdx * rdx + rdy * rdy <= (TEXT_HANDLE_RADIUS + 3) ** 2) {
        return { id: hit.id, part: 'rotate' };
      }
      // Check corner handles.
      for (let i = 0; i < hit.corners.length; i++) {
        const c = hit.corners[i];
        const dx = cx - c.x, dy = cy - c.y;
        if (dx * dx + dy * dy <= (TEXT_HANDLE_RADIUS + 3) ** 2) {
          return { id: hit.id, part: 'corner', cornerIndex: i };
        }
      }
      // Side handles (0 = left, 1 = right), tested in the box's local frame.
      for (let i = 0; i < hit.sides.length; i++) {
        const sdx = cx - hit.sides[i].x, sdy = cy - hit.sides[i].y;
        const lx = sdx * Math.cos(hit.rad) - sdy * Math.sin(hit.rad);
        const ly = sdx * Math.sin(hit.rad) + sdy * Math.cos(hit.rad);
        if (Math.abs(lx) <= TEXT_SIDE_HANDLE_W / 2 + 3 && Math.abs(ly) <= TEXT_SIDE_HANDLE_H / 2 + 3) {
          return { id: hit.id, part: 'side', sideIndex: i };
        }
      }
      // Check interior: inverse-rotate mouse point and test AABB.
      const dx = cx - hit.cx, dy = cy - hit.cy;
      const localX = dx * Math.cos(hit.rad) - dy * Math.sin(hit.rad);
      const localY = dx * Math.sin(hit.rad) + dy * Math.cos(hit.rad);
      if (Math.abs(localX) <= hit.hw + 4 && Math.abs(localY) <= hit.hh + 4) {
        return { id: hit.id, part: 'body' };
      }
    }
    return null;
  }

  toSpreadCoords(clientX: number, clientY: number, spreadRect: SpreadRect): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const cssX = clientX - rect.left;
    const cssY = clientY - rect.top;
    return { x: cssX - spreadRect.x, y: cssY - spreadRect.y };
  }

  private _drawTwinHandle(
    ctx: CanvasRenderingContext2D,
    cx: number, cy: number,
    hovered: boolean,
  ): void {
    const R = 6;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx + R, cy);
    ctx.lineTo(cx, cy + R);
    ctx.lineTo(cx - R, cy);
    ctx.closePath();
    ctx.fillStyle = hovered ? 'rgba(240,160,48,0.9)' : 'rgba(240,160,48,0.40)';
    ctx.fill();
    ctx.strokeStyle = hovered ? '#f0a030' : 'rgba(240,160,48,0.6)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  private _drawXJunctionHandle(
    ctx: CanvasRenderingContext2D,
    cx: number, cy: number,
    hovered: boolean,
  ): void {
    const R = 7;
    const r = R * 0.45;
    ctx.save();
    ctx.beginPath();
    // 4-pointed star
    for (let i = 0; i < 8; i++) {
      const angle = (i * Math.PI) / 4;
      const rad   = i % 2 === 0 ? R : r;
      const x = cx + Math.cos(angle - Math.PI / 2) * rad;
      const y = cy + Math.sin(angle - Math.PI / 2) * rad;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle   = hovered ? 'rgba(80,200,120,0.95)' : 'rgba(80,200,120,0.45)';
    ctx.strokeStyle = hovered ? '#38b86a' : 'rgba(80,200,120,0.7)';
    ctx.lineWidth   = 1;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /** Return the X-junction handle at canvas coords (x, y), or null. */
  xJunctionAt(canvasX: number, canvasY: number, spreadRect: SpreadRect): XJunction | null {
    const HIT_R = 11;
    const bp = this._bleedPx;
    for (const jx of this._xJunctions) {
      const cx = spreadRect.x + (-bp + jx.nx * (spreadRect.w + 2 * bp));
      const cy = spreadRect.y + (-bp + jx.ny * (spreadRect.h + 2 * bp));
      const dx = canvasX - cx;
      const dy = canvasY - cy;
      if (dx * dx + dy * dy <= HIT_R * HIT_R) return jx;
    }
    return null;
  }

  /**
   * Convert a canvas-space point to normalized grid coords, accounting for bleed.
   * Mirrors `root_rect_with_bleed` in Rust.
   */
  canvasToNorm(cx: number, cy: number, sr: SpreadRect): { nx: number; ny: number } {
    const bp = this._bleedPx;
    const rootX = sr.x - bp;
    const rootY = sr.y - bp;
    const rootW = sr.w + 2 * bp;
    const rootH = sr.h + 2 * bp;
    return {
      nx: (cx - rootX) / rootW,
      ny: (cy - rootY) / rootH,
    };
  }

}

/** Add the rounded rect `r`, shifted by (ox, oy), to the current path. Its
 *  radii already fit, so `roundRect` draws them as given. */
function addRRect(ctx: CanvasRenderingContext2D, r: RRect, ox: number, oy: number): void {
  ctx.roundRect(r.x + ox, r.y + oy, r.w, r.h, r.radii);
}

/** "#RRGGBB" + alpha → a CSS rgba() colour. */
function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? '');
  const [r, g, b] = m ? [m[1], m[2], m[3]].map(c => parseInt(c, 16)) : [0, 0, 0];
  return `rgba(${r}, ${g}, ${b}, ${Math.min(1, Math.max(0, alpha))})`;
}
