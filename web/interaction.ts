// interaction.ts — Explicit interaction mode state machine for canvas mouse events.
//
// Each mode object implements InteractionMode:
//   onMouseDown(e, ctx) → void
//   onMouseMove(e, ctx) → void
//   onMouseUp(e, ctx)   → void
//   onMouseLeave(e, ctx)→ void
//
// `ctx` is the shared interaction context assembled in main.ts. Key fields:
//   editor, renderer, overlays, canvasEl, toSpread, spreadRect,
//   snapshot, refreshBoxModel, redraw, setMode, <mode references>
//
// `toSpread(e)` converts a mouse event to spread-relative coords plus the sr rect:
//   { sr, relX, relY }

import { NULL_ID } from './constants.js';
import { imagePanAfterDrag, getRenderList, getDividers, getFrameTransform, getSpreadInfo,
         addTextElement, moveTextElement, updateTextElement, getTextElements, resizeTextWidth,
         getImageTransform, setImageTransform, fitSelectionOuterMargins, setSelectionOuterMargins,
         applyAutoBackgroundBorders, cutRatios } from './wasm-bridge.js';
import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { SpreadRect, Overlays, TextElement, ResolvedTextElement, TwinHandle, XJunction, SpreadInfo, ImageTarget, FrameTransform, MarginInsets, Rect, SplitPreview, DropZone, SwapOverlay } from './types.js';
import type { CanvasRenderer, MarginHandle } from './canvas.js';

// ---------------------------------------------------------------------------
// Context types
// ---------------------------------------------------------------------------

export type ModeState = object;

export interface ToSpreadResult {
  sr: SpreadRect;
  relX: number;
  relY: number;
  canvasX: number; // sr.x + relX
  canvasY: number; // sr.y + relY
}

export interface InteractionContext {
  editor: PhotobookEditor;
  renderer: CanvasRenderer;
  overlays: Overlays;
  canvasEl: HTMLCanvasElement;
  spreadRect: () => SpreadRect;
  toSpread: (e: MouseEvent) => ToSpreadResult;
  snapshot: () => void;
  refreshBoxModel: () => void;
  redraw: () => void;
  commit: () => void;
  setMode: (mode: InteractionMode, state: ModeState) => void;
  modeState: ModeState;
  /** Called when a text element is selected (or created) — id is the new selection. */
  onTextSelected?: (id: number) => void;
  /** Called after a text element's geometry/content is mutated during a drag. */
  onTextChanged?: () => void;
}

export interface InteractionMode {
  onMouseDown: (e: MouseEvent, ctx: InteractionContext) => void;
  onMouseMove: (e: MouseEvent, ctx: InteractionContext) => void;
  onMouseUp:   (e: MouseEvent, ctx: InteractionContext) => void;
  onMouseLeave:(e: MouseEvent, ctx: InteractionContext) => void;
  onWheel?:    (e: WheelEvent,   ctx: InteractionContext) => void;
  onKeyDown?:  (e: KeyboardEvent, ctx: InteractionContext) => void;
}

// Sidebar refresh coalescer for continuous drags: mousemove can fire faster
// than the display refreshes (120 Hz+ mice), and refreshBoxModel does several
// WASM calls plus DOM writes. ctx.redraw is already rAF-coalesced; this gives
// per-move sidebar updates the same treatment.
let _boxModelRefreshScheduled = false;
function scheduleBoxModelRefresh(ctx: InteractionContext): void {
  if (_boxModelRefreshScheduled) return;
  _boxModelRefreshScheduled = true;
  requestAnimationFrame(() => {
    _boxModelRefreshScheduled = false;
    ctx.refreshBoxModel();
  });
}

// ---------------------------------------------------------------------------
// Mode-specific state shapes (used internally via cast)
// ---------------------------------------------------------------------------

interface MarqueeState      { startX: number; startY: number; shiftKey: boolean; }
interface DividerDragState  {
  nodeId: number;
  /** Set when the press began with frames selected: they stay selected while
   *  dragging, but a click without movement selects the divider instead. */
  selectOnClick?: { startX: number; startY: number; hasMoved: boolean };
}

// Text-element interaction state types.
interface TextDragState {
  el: TextElement;
  startMouseX: number; startMouseY: number;
  startX: number; startY: number; // element x_mm / y_mm at drag start
  mmToPx: number;
  hasMoved: boolean;
}
interface TextResizeState {
  el: TextElement;
  cornerIndex: number;    // 0=TL, 1=TR, 2=BR, 3=BL
  fx: number; fy: number; // fixed (opposite) corner in canvas CSS px
  ddx: number; ddy: number; // vector from fixed corner to dragged corner at scale=1
  d2: number;             // |dd|²
  hw0: number; hh0: number; // initial half-dims in canvas CSS px
  sign_fx: number; sign_fy: number; // local-space signs of the fixed corner (+1 or -1)
  cos_t: number; sin_t: number;     // precomputed from rotation_deg
  startFontSize: number;
  mmToPx: number;
  spreadOriginX: number; srY: number; // full spread's canvas origin at drag start
  hasMoved: boolean;
}
interface TextWidthState {
  el: TextElement;
  /** -1 = left handle (right edge stays), +1 = right handle (left edge stays). */
  sign: number;
  startMouseX: number; startMouseY: number; // canvas CSS px
  startWidth: number;  // laid-out box width (mm) at drag start
  ux: number; uy: number; // the element's local x axis in canvas space
  mmToPx: number;
  hasMoved: boolean;
}
interface TextRotateState {
  el: TextElement;
  cx: number; cy: number; // bounding-box centre in canvas px
  startAngle: number; // angle from centre to mouse at drag start (canvas)
  startRot: number;   // el.rotation_deg at drag start
  hasMoved: boolean;
}
interface TextPlaceState { }
interface ImagePanState {
  /** A frame's photo, or a page background in "Adjust background" mode. */
  target: ImageTarget;
  startX: number; startY: number;
  /** The transform when the drag started. */
  start: FrameTransform;
  /** Frame (or background rect) and photo size, canvas px; the frame's turn. */
  frameW: number; frameH: number; imgW: number; imgH: number;
  frameRotationDeg: number;
  hasMoved: boolean;
}
interface ImageSwapState {
  /** The frame whose photo moves. */
  source: PhotoRef;
}
// When a twin handle is selected: chain rep ID and specific edge ID of the selected twin.
let _selectedTwinChainId: number | null = null;
let _selectedTwinEdgeId: number | null = null;

/** The edge ID of the currently selected twin pair handle, or null. */
export function getSelectedTwinEdgeId(): number | null { return _selectedTwinEdgeId; }

// Margin edit tool: whether a drag to a negative margin also sets an automatic
// background border (the tool dialog's toggle, set by main.ts).
let _marginAutoBorder = true;
export function setMarginAutoBorder(v: boolean): void { _marginAutoBorder = v; }

/** A frame on any spread: spread by id, which survives inserts and reorders. */
export interface PhotoRef { spreadId: number; faceId: number; }

// Whether the canvas-toolbar swap tool is active (toggled by main.ts).
let _swapToolActive = false;
export function setSwapToolActive(v: boolean): void { _swapToolActive = v; }

/** Frames marked by the swap command: a rectangular selection on a spread. */
export interface SwapMark { spreadId: number; faceIds: number[]; }

// The selection marked by the swap command (Ctrl/Cmd+Shift+X in main.ts):
// the same command on another selection, on any spread, swaps the two.
let _swapMark: SwapMark | null = null;
export function getSwapMark(): SwapMark | null { return _swapMark; }
export function setSwapMark(mark: SwapMark | null): void { _swapMark = mark; }
// The source of the swap drag in progress.
let _swapDrag: PhotoRef | null = null;

/** The swap source to highlight on the current spread: the frame being
 *  dragged, else the marked frames, when they are on this spread. */
export function swapSourceOverlay(editor: PhotobookEditor): SwapOverlay | null {
  const here = editor.get_current_spread_id();
  if (_swapDrag) return _swapDrag.spreadId === here ? { sourceIds: [_swapDrag.faceId] } : null;
  if (_swapMark) return _swapMark.spreadId === here ? { sourceIds: _swapMark.faceIds } : null;
  return null;
}

// Whether the new-frame tool is active (toggled by main.ts): a click on a
// frame splits it and puts an empty frame on the nearest edge's side.
let _newFrameToolActive = false;
export function setNewFrameToolActive(v: boolean): void { _newFrameToolActive = v; }

// ---------------------------------------------------------------------------
// Drop zones — shared by image drops (main.ts), the swap tool and the new-frame
// tool: the centre replaces/swaps, an edge splits the frame in half there.
// ---------------------------------------------------------------------------

/** The drop zone of point (mx, my) in `faceRect`: within a quarter of the
 *  frame from an edge, that edge, else the centre. `edgesOnly`: always the
 *  nearest edge. */
export function computeDropZone(mx: number, my: number, faceRect: Rect, edgesOnly = false): DropZone {
  const rx = (mx - faceRect.x) / faceRect.w;
  const ry = (my - faceRect.y) / faceRect.h;
  const dl = rx, dr = 1 - rx, dt = ry, db = 1 - ry;
  const minEdge = Math.min(dl, dr, dt, db);
  if (!edgesOnly && minEdge > 0.25) return 'center';
  if (minEdge === dl) return 'left';
  if (minEdge === dr) return 'right';
  if (minEdge === dt) return 'top';
  return 'bottom';
}

export interface DropTarget {
  id: number;
  zone: DropZone;
  frameRect: Rect;
  hasExistingImage: boolean;
}

/** The frame under layout-local point (relX, relY) and its drop zone. */
export function dropTargetAt(
  editor: PhotobookEditor, renderer: CanvasRenderer,
  relX: number, relY: number, w: number, h: number, edgesOnly = false,
): DropTarget | null {
  if (relX < 0 || relY < 0 || relX > w || relY > h) return null;
  const id = editor.hit_test(relX, relY, w, h);
  if (id === NULL_ID) return null;
  const frame = renderer.getFrameById(id);
  if (!frame) return null;
  return {
    id, zone: computeDropZone(relX, relY, frame.face_rect, edgesOnly),
    frameRect: frame.face_rect, hasExistingImage: frame.image_id !== undefined,
  };
}

/** Show `target` as the drop preview; true when the preview changed. */
export function showDropPreview(overlays: Overlays, target: DropTarget | null): boolean {
  const prev = overlays.imageDropPreview;
  if (!prev && !target) return false;
  if (prev && target && prev.zone === target.zone
    && prev.frameRect.x === target.frameRect.x && prev.frameRect.y === target.frameRect.y
    && prev.frameRect.w === target.frameRect.w && prev.frameRect.h === target.frameRect.h) return false;
  overlays.imageDropPreview = target
    ? { frameRect: target.frameRect, zone: target.zone, hasExistingImage: target.hasExistingImage }
    : null;
  return true;
}

// "Adjust background" (spread settings panel): canvas drags pan the page
// background photo under the pointer instead of selecting frames.
let _bgAdjustActive = false;
export function setBgAdjustActive(v: boolean): void { _bgAdjustActive = v; }
export function isBgAdjustActive(): boolean { return _bgAdjustActive; }

// ---------------------------------------------------------------------------
// Marquee selection mode
// ---------------------------------------------------------------------------

export const marqueeMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { overlays, redraw, modeState, toSpread } = ctx;
    const state = modeState as MarqueeState;
    const { relX, relY, sr } = toSpread(e);
    const x = Math.min(state.startX, relX);
    const y = Math.min(state.startY, relY);
    const w = Math.abs(relX - state.startX);
    const h = Math.abs(relY - state.startY);
    overlays.marqueeRect = { x, y, w, h };
    redraw();
  },

  onMouseUp(_e, ctx) {
    const { editor, overlays, spreadRect, refreshBoxModel, redraw, setMode, canvasEl, modeState } = ctx;
    const state = modeState as MarqueeState;
    const sr = spreadRect();
    const rect = overlays.marqueeRect;
    const dragged = rect && (rect.w > 4 || rect.h > 4);
    if (dragged) {
      if (state.shiftKey) {
        editor.toggle_all_in_rect(rect.x, rect.y, rect.w, rect.h, sr.w, sr.h);
      } else {
        editor.select_all_in_rect(rect.x, rect.y, rect.w, rect.h, sr.w, sr.h);
      }
      refreshBoxModel();
    } else if (state.shiftKey) {
      const hitId = editor.hit_test(state.startX, state.startY, sr.w, sr.h);
      if (hitId !== 0xFFFFFFFF) {
        editor.toggle_selection(hitId);
        refreshBoxModel();
      }
    }
    overlays.marqueeRect = null;
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
    redraw();
  },

  onMouseLeave(_e, ctx) {
    const { overlays, redraw, setMode, canvasEl } = ctx;
    overlays.marqueeRect = null;
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
    redraw();
  },
};

// ---------------------------------------------------------------------------
// Idle mode — hit-test helpers (lifted from onMouseDown for readability)
// ---------------------------------------------------------------------------

interface IdleGeo {
  sr: SpreadRect;
  relX: number;
  relY: number;
  canvasX: number;
  canvasY: number;
}

function idleHandleDividerHit(e: MouseEvent, ctx: InteractionContext, geo: IdleGeo): void {
  const { editor, renderer, snapshot, refreshBoxModel, commit, setMode } = ctx;
  const { sr, relX, relY } = geo;
  const divId = renderer.hoveredDivider!;

  // Boundary edges are selectable for gap editing but not draggable.
  const divs = getDividers(editor, sr.w, sr.h);
  const div = divs.find(d => d.segment_id === divId);
  if (div?.is_boundary) {
    if (e.metaKey || e.ctrlKey) {
      editor.toggle_segment(divId);
    } else {
      renderer.selectedTextIds.clear();
      editor.select_segment(divId);
    }
    commit(); e.preventDefault(); return;
  }

  if (renderer.twinSegmentSelected && divId === _selectedTwinChainId && _selectedTwinEdgeId !== null) {
    const selTh = renderer._twinHandles.find(h => h.edge_id === _selectedTwinEdgeId);
    if (selTh) {
      const HIT_R = 8;
      const onSegment = selTh.axis === 'v'
        ? Math.abs(relX - selTh.x) < HIT_R && relY >= selTh.y - selTh.length / 2 && relY <= selTh.y + selTh.length / 2
        : Math.abs(relY - selTh.y) < HIT_R && relX >= selTh.x - selTh.length / 2 && relX <= selTh.x + selTh.length / 2;
      if (onSegment) {
        snapshot();
        editor.begin_divider_drag(_selectedTwinEdgeId, false, sr.w, sr.h);
        setMode(dividerDragMode, { nodeId: _selectedTwinEdgeId } as DividerDragState);
        e.preventDefault();
        return;
      }
    }
    // Clicking elsewhere on the same chain → fall through to select the full chain.
  }
  _selectedTwinChainId = null;
  _selectedTwinEdgeId = null;
  renderer.twinSegmentSelected = false;

  if (e.metaKey || e.ctrlKey) {
    editor.toggle_segment(divId);
    commit(); e.preventDefault(); return;
  }
  const framesSelected = editor.get_selection_count() > 0;
  if (!framesSelected) {
    renderer.selectedTextIds.clear();
    editor.select_segment(divId);
    refreshBoxModel();
  }
  snapshot();
  editor.begin_divider_drag(divId, true, sr.w, sr.h);
  setMode(dividerDragMode, {
    nodeId: divId,
    selectOnClick: framesSelected ? { startX: relX, startY: relY, hasMoved: false } : undefined,
  } as DividerDragState);
  e.preventDefault();
}

function idleHandleImageSwapHit(e: MouseEvent, ctx: InteractionContext, geo: IdleGeo): boolean {
  const { editor, setMode } = ctx;
  const { relX, relY, sr } = geo;
  editor.set_mouse_pos(relX, relY);
  const hitId = editor.hit_test(relX, relY, sr.w, sr.h);
  if (hitId === NULL_ID) return false;
  const source = { spreadId: editor.get_current_spread_id(), faceId: hitId };
  _swapDrag = source;
  setMode(imageSwapMode, { source } as ImageSwapState);
  e.preventDefault();
  return true;
}

/** New-frame tool: split the frame under the pointer toward its nearest edge
 *  and select the new, empty half. */
function idleHandleNewFrame(e: MouseEvent, ctx: InteractionContext, geo: IdleGeo): void {
  const { editor, renderer, overlays, snapshot, commit, redraw } = ctx;
  e.preventDefault();
  const target = dropTargetAt(editor, renderer, geo.relX, geo.relY, geo.sr.w, geo.sr.h, true);
  overlays.imageDropPreview = null;
  if (!target) { redraw(); return; }
  snapshot();
  const id = editor.insert_frame_at_edge(target.id, target.zone);
  if (id !== NULL_ID) {
    renderer.selectedTextIds.clear();
    editor.select_face(id);
  }
  commit();
}

function idleHandleTextHit(e: MouseEvent, ctx: InteractionContext, geo: IdleGeo): boolean {
  const { editor, renderer, redraw, commit, setMode } = ctx;
  const { sr, relX, relY, canvasX, canvasY } = geo;
  const textHit = renderer.hitTestText(canvasX, canvasY);
  if (!textHit) return false;
  const el = getTextElements(editor).find(t => t.id === textHit.id);
  if (!el) return false;

  if (e.metaKey || e.ctrlKey) {
    if (renderer.selectedTextIds.has(textHit.id)) renderer.selectedTextIds.delete(textHit.id);
    else renderer.selectedTextIds.add(textHit.id);
    commit(); e.preventDefault(); return true;
  }

  // Side handles are only drawn (and only grabbable) on a selected element;
  // elsewhere a hit near the edge just moves the text.
  const sideActive = textHit.part === 'side' && renderer.selectedTextIds.has(textHit.id);
  editor.select_face(NULL_ID);
  renderer.selectedTextIds = new Set([textHit.id]);
  ctx.onTextSelected?.(textHit.id);
  const { mmToPx } = renderer.layoutWindow(getSpreadInfo(editor));

  if (textHit.part === 'rotate') {
    const hit = renderer._textHits.find(h => h.id === textHit.id)!;
    setMode(textRotateMode, {
      el, cx: hit.cx, cy: hit.cy,
      startAngle: Math.atan2(canvasY - hit.cy, canvasX - hit.cx),
      startRot: el.rotation_deg, hasMoved: false,
    });
  } else if (sideActive) {
    const θ = el.rotation_deg * Math.PI / 180;
    setMode(textWidthMode, {
      el, sign: textHit.sideIndex === 0 ? -1 : 1,
      startMouseX: canvasX, startMouseY: canvasY,
      startWidth: el.layout.w_mm,
      ux: Math.cos(θ), uy: -Math.sin(θ),
      mmToPx, hasMoved: false,
    } as TextWidthState);
  } else if (textHit.part === 'corner') {
    const hit2 = renderer._textHits.find(h => h.id === textHit.id)!;
    const ci = textHit.cornerIndex!;
    // Corner local-space signs: 0=TL(-,-), 1=TR(+,-), 2=BR(+,+), 3=BL(-,+)
    const cornerSigns = [[-1,-1],[1,-1],[1,1],[-1,1]];
    const [sdx, sdy] = cornerSigns[ci]; // dragged corner signs
    const sfx = -sdx, sfy = -sdy;       // fixed (opposite) corner signs
    const θ = el.rotation_deg * Math.PI / 180;
    const cos_t = Math.cos(θ), sin_t = Math.sin(θ);
    const hw = hit2.hw, hh = hit2.hh;
    // Fixed corner in canvas px (rotation: x'=x·cos-y·sin, y'=x·sin+y·cos)
    const fx = hit2.cx + sfx * hw * cos_t - sfy * hh * sin_t;
    const fy = hit2.cy + sfx * hw * sin_t + sfy * hh * cos_t;
    // Vector from fixed corner to dragged corner at scale=1
    const ddx = -2 * sfx * hw * cos_t + 2 * sfy * hh * sin_t;
    const ddy = -2 * sfx * hw * sin_t - 2 * sfy * hh * cos_t;
    setMode(textResizeMode, {
      el, cornerIndex: ci, fx, fy, ddx, ddy, d2: ddx * ddx + ddy * ddy,
      hw0: hw, hh0: hh, sign_fx: sfx, sign_fy: sfy, cos_t, sin_t,
      startFontSize: el.font_size_pt, mmToPx,
      spreadOriginX: ctx.renderer.fullSpreadOriginX, srY: sr.y, hasMoved: false,
    });
  } else {
    setMode(textDragMode, {
      el, startMouseX: relX, startMouseY: relY,
      startX: el.x_mm, startY: el.y_mm, mmToPx, hasMoved: false,
    });
  }
  redraw(); e.preventDefault(); return true;
}

function idleHandleLeafHit(e: MouseEvent, ctx: InteractionContext, geo: IdleGeo): void {
  const { editor, renderer, commit, setMode } = ctx;
  const { sr, relX, relY } = geo;
  editor.set_mouse_pos(relX, relY);
  const insideSpread = relX >= 0 && relX <= sr.w && relY >= 0 && relY <= sr.h;
  const hitId = insideSpread ? editor.hit_test(relX, relY, sr.w, sr.h) : NULL_ID;

  if (hitId !== NULL_ID) {
    if (e.metaKey || e.ctrlKey) {
      editor.toggle_selection(hitId); commit(); e.preventDefault(); return;
    }
    renderer.selectedTextIds.clear();
    if (!editor.is_selected(hitId) || editor.get_selection_count() > 1 || editor.get_selected_segment() !== NULL_ID) {
      editor.select_face(hitId); commit();
    }
    const t = getFrameTransform(editor, hitId);
    if (t) {
      const frame = getRenderList(editor, sr.w, sr.h).find(f => f.id === hitId);
      const img = frame?.image_id ? renderer.imageFor(frame.image_id) : undefined;
      if (frame && img) {
        const iw = img instanceof ImageBitmap ? img.width  : img.naturalWidth;
        const ih = img instanceof ImageBitmap ? img.height : img.naturalHeight;
        if (img && iw) {
          setMode(imagePanMode, {
            target: { kind: 'face', id: hitId }, startX: relX, startY: relY, start: t,
            frameW: frame.rect.w, frameH: frame.rect.h, imgW: iw, imgH: ih,
            frameRotationDeg: frame.face_rotation_deg ?? 0, hasMoved: false,
          } as ImagePanState);
          e.preventDefault();
        }
      }
    }
  } else {
    editor.select_face(NULL_ID);
    renderer.selectedTextIds.clear();
    commit();
    setMode(marqueeMode, { startX: relX, startY: relY, shiftKey: false } as MarqueeState);
    ctx.canvasEl.style.cursor = 'crosshair';
    e.preventDefault();
  }
}

/** "Adjust background" mode: start panning the background photo under the
 *  pointer — the same image-pan mode frames use, with a background target. */
function idleHandleBackgroundHit(e: MouseEvent, ctx: InteractionContext, geo: IdleGeo): void {
  const { editor, renderer, setMode } = ctx;
  e.preventDefault();
  const bg = renderer.backgroundAt(geo.canvasX, geo.canvasY);
  const img = bg ? renderer.imageFor(bg.image_id) : undefined;
  if (!bg || !img) return;
  const iw = img instanceof ImageBitmap ? img.width  : img.naturalWidth;
  const ih = img instanceof ImageBitmap ? img.height : img.naturalHeight;
  const target: ImageTarget = { kind: 'bg', span: bg.span };
  const t = getImageTransform(editor, target);
  if (!t || !iw) return;
  setMode(imagePanMode, {
    target, startX: geo.relX, startY: geo.relY, start: t,
    frameW: bg.rect.w, frameH: bg.rect.h, imgW: iw, imgH: ih, frameRotationDeg: 0, hasMoved: false,
  } as ImagePanState);
}

// ---------------------------------------------------------------------------
// Idle mode
// ---------------------------------------------------------------------------

export const idleMode: InteractionMode = {
  onMouseDown(e, ctx) {
    const { editor, renderer, snapshot, refreshBoxModel, redraw, setMode } = ctx;
    const geo = ctx.toSpread(e);
    const { sr, relX, relY } = geo;

    if (_bgAdjustActive) { idleHandleBackgroundHit(e, ctx, geo); return; }
    if (_newFrameToolActive) { idleHandleNewFrame(e, ctx, geo); return; }

    // Margin edit box handles come first: they sit on the frames' edges.
    const marginHandle = renderer.marginHandleAt(geo.canvasX, geo.canvasY);
    if (marginHandle && renderer.marginBox) {
      setMode(marginDragMode, {
        handle: marginHandle, startX: geo.canvasX, startY: geo.canvasY,
        box: { ...renderer.marginBox.box }, grid: { ...renderer.marginBox.grid },
        mmToPx: renderer.layoutWindow(getSpreadInfo(editor)).mmToPx,
        hasMoved: false,
      } as MarginDragState);
      e.preventDefault();
      return;
    }

    // Transform box handles take precedence over X-junction pinwheel handles.
    if (renderer.hoveredTwinHandle !== null) {
      const th = renderer.hoveredTwinHandle;
      if (editor.get_selection_count() === 0) {
        editor.select_segment(th.edge_id);
        renderer.twinSegmentSelected = true;
        _selectedTwinChainId = renderer.hoveredDivider;
        _selectedTwinEdgeId = th.edge_id;
        refreshBoxModel();
      }
      snapshot();
      editor.begin_divider_drag(th.edge_id, false, sr.w, sr.h);
      setMode(dividerDragMode, { nodeId: th.edge_id } as DividerDragState);
      e.preventDefault();
      return;
    }
    // X-junction handle → begin pinwheel spawn drag.
    if (renderer.hoveredXJunction !== null) {
      const jx = renderer.hoveredXJunction;
      snapshot();
      editor.begin_pinwheel_spawn(jx.tl_id, jx.tr_id, jx.bl_id, jx.br_id, jx.nx, jx.ny);
      setMode(pinwheelSpawnMode, { junction: jx, spreadRect: sr } as PinwheelSpawnState);
      e.preventDefault();
      return;
    }
    if (renderer.hoveredDivider !== null)       { idleHandleDividerHit(e, ctx, geo); return; }
    if ((e.altKey || _swapToolActive) && idleHandleImageSwapHit(e, ctx, geo)) return;
    if (idleHandleTextHit(e, ctx, geo)) return;
    if (e.shiftKey) {
      setMode(marqueeMode, { startX: relX, startY: relY, shiftKey: true } as MarqueeState);
      ctx.canvasEl.style.cursor = 'crosshair';
      e.preventDefault();
      return;
    }
    idleHandleLeafHit(e, ctx, geo);
  },

  onMouseMove(e, ctx) {
    const { editor, renderer, spreadRect, redraw, canvasEl } = ctx;
    const sr = spreadRect();
    const rect = canvasEl.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;

    editor.set_mouse_pos(cx - sr.x, cy - sr.y);

    if (_bgAdjustActive) {
      canvasEl.style.cursor = renderer.backgroundAt(cx, cy) ? 'grab' : 'default';
      return;
    }

    // New-frame tool: preview the split under the pointer.
    if (_newFrameToolActive) {
      const hadHover = renderer.hoveredDivider !== null || renderer.hoveredTwinHandle !== null || renderer.hoveredXJunction !== null;
      renderer.hoveredDivider = null;
      renderer.hoveredTwinHandle = null;
      renderer.hoveredXJunction = null;
      const target = dropTargetAt(editor, renderer, cx - sr.x, cy - sr.y, sr.w, sr.h, true);
      canvasEl.style.cursor = target ? 'copy' : 'default';
      if (showDropPreview(ctx.overlays, target) || hadHover) redraw();
      return;
    }

    const marginHandle = renderer.marginHandleAt(cx, cy);
    if (marginHandle) {
      const hadHover = renderer.hoveredDivider !== null || renderer.hoveredTwinHandle !== null || renderer.hoveredXJunction !== null;
      renderer.hoveredDivider = null;
      renderer.hoveredTwinHandle = null;
      renderer.hoveredXJunction = null;
      canvasEl.style.cursor = MARGIN_CURSORS[marginHandle];
      if (hadHover) redraw();
      return;
    }

    const changed = renderer.updateHover(editor, cx, cy);

    // Twin handle hit test (uses cached handles from last draw).
    // Twin handles are positioned relative to the layout rect origin, not the full spread origin.
    const TWIN_HIT_R = 11;
    const layoutX = renderer.lastLayoutRect.x;
    let newTwinHover: TwinHandle | null = null;
    for (const th of renderer._twinHandles) {
      const dx = cx - (layoutX + th.x);
      const dy = cy - (sr.y + th.y);
      if (dx * dx + dy * dy <= TWIN_HIT_R * TWIN_HIT_R) {
        newTwinHover = th;
        break;
      }
    }
    const twinChanged = (newTwinHover !== null) !== (renderer.hoveredTwinHandle !== null) ||
      (newTwinHover !== null && renderer.hoveredTwinHandle !== null &&
       newTwinHover.edge_id !== renderer.hoveredTwinHandle.edge_id);
    renderer.hoveredTwinHandle = newTwinHover;

    // X-junction handle hit test — suppressed when a twin handle is active.
    const newXJunction = newTwinHover !== null ? null : renderer.xJunctionAt(cx, cy, sr);
    const xjChanged = (newXJunction !== null) !== (renderer.hoveredXJunction !== null) ||
      (newXJunction !== null && renderer.hoveredXJunction !== null &&
       newXJunction.tl_id !== renderer.hoveredXJunction.tl_id);
    renderer.hoveredXJunction = newXJunction;

    if (renderer.hoveredTwinHandle !== null) {
      canvasEl.style.cursor = 'pointer';
    } else if (renderer.hoveredXJunction !== null) {
      canvasEl.style.cursor = 'crosshair';
    } else if (renderer.hoveredDivider !== null) {
      // Cursor choice only needs axis/boundary of the hovered divider — the
      // renderer's last-draw cache is always fresh enough for that.
      const div = renderer.cachedDividers().find(d => d.segment_id === renderer.hoveredDivider);
      if (div?.is_boundary) {
        canvasEl.style.cursor = 'pointer';
      } else {
        canvasEl.style.cursor = div ? (div.axis === 'v' ? 'col-resize' : 'row-resize') : 'default';
      }
    } else {
      const textHit = renderer.hitTestText(cx, cy);
      if (!textHit) {
        canvasEl.style.cursor = _swapToolActive ? 'grab' : 'default';
      } else if (renderer.selectedTextIds.has(textHit.id) && textHit.part === 'rotate') {
        canvasEl.style.cursor = 'grab';
      } else if (renderer.selectedTextIds.has(textHit.id) && textHit.part === 'side') {
        const rad = renderer._textHits.find(h => h.id === textHit.id)?.rad ?? 0;
        canvasEl.style.cursor = axisCursor(rad * 180 / Math.PI);
      } else if (renderer.selectedTextIds.has(textHit.id) && textHit.part === 'corner') {
        const CORNER_CURSORS = ['nwse-resize', 'nesw-resize', 'nwse-resize', 'nesw-resize'];
        canvasEl.style.cursor = CORNER_CURSORS[textHit.cornerIndex!] ?? 'nwse-resize';
      } else {
        canvasEl.style.cursor = 'text';
      }
    }
    if (changed || twinChanged || xjChanged) redraw();
  },

  onMouseUp(_e, _ctx) {},

  onMouseLeave(_e, ctx) {
    const { renderer, redraw, canvasEl } = ctx;
    renderer.hoveredDivider = null;
    renderer.hoveredTwinHandle = null;
    renderer.hoveredXJunction = null;
    ctx.overlays.imageDropPreview = null;
    canvasEl.style.cursor = 'default';
    redraw();
  },
};

/** Ctrl/Cmd held: every drag that snaps (dividers, cut tool, text, margin
 *  edit tool) places freely. Read while moving, so it can be pressed
 *  mid-drag; at the press Ctrl/Cmd still means "add to selection". */
function noSnap(e: MouseEvent): boolean {
  return e.ctrlKey || e.metaKey;
}

// ---------------------------------------------------------------------------
// Divider drag mode
// ---------------------------------------------------------------------------

export const dividerDragMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, toSpread, redraw } = ctx;
    const { sr, relX, relY } = toSpread(e);
    const click = (ctx.modeState as DividerDragState).selectOnClick;
    if (click && !click.hasMoved) {
      if (Math.abs(relX - click.startX) < 3 && Math.abs(relY - click.startY) < 3) return;
      click.hasMoved = true;
    }
    editor.set_snap_disabled(noSnap(e));
    editor.update_divider_drag(relX, relY, sr.w, sr.h, e.shiftKey);
    scheduleBoxModelRefresh(ctx);
    redraw();
  },

  onMouseUp(e, ctx) {
    const { editor, spreadRect, refreshBoxModel, redraw, setMode, canvasEl } = ctx;
    const sr = spreadRect();
    editor.set_snap_disabled(false);
    editor.end_divider_drag(sr.w, sr.h, e.shiftKey);
    const s = ctx.modeState as DividerDragState;
    if (s.selectOnClick && !s.selectOnClick.hasMoved) {
      ctx.renderer.selectedTextIds.clear();
      editor.select_segment(s.nodeId);
      ctx.commit();
    }
    refreshBoxModel();
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
    redraw();
  },

  onMouseLeave(e, ctx) {
    dividerDragMode.onMouseUp(e, ctx);
  },
};

// ---------------------------------------------------------------------------
// Margin drag mode — the margin edit tool's box handles move the selection's
// outer margins (the same operation as the outer-margin dialog). A side's
// margin is the distance from the selection's grid cells inwards to the box,
// so dragging a side out past the cells gives a negative margin: the frames
// reach over their neighbours.
// ---------------------------------------------------------------------------

const MARGIN_CURSORS: Record<MarginHandle, string> = {
  n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
  ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize',
};
/** A margin within this many px of 0 snaps to 0 (Ctrl/Cmd turns snapping off). */
const MARGIN_SNAP_PX = 6;
/** Smallest box side, px. */
const MARGIN_MIN_BOX_PX = 8;
/** Smallest frame side a margin drag leaves, mm. */
const MARGIN_MIN_FRAME_MM = 2;

interface MarginDragState {
  handle: MarginHandle;
  startX: number; startY: number;   // canvas px
  box: Rect; grid: Rect;            // `MarginBox` at drag start, layout-local px
  mmToPx: number;
  hasMoved: boolean;
}

/** The box (layout-local px edges) after dragging `handle` of `box` by
 *  (dx, dy): `keepAspect` (Shift) keeps the box's proportions — a corner
 *  scales by the axis that moved more, a side scales the other axis about
 *  the centre — and `symmetric` (Alt) mirrors the change on the opposite
 *  sides, about the centre. No side gets shorter than MARGIN_MIN_BOX_PX. */
function marginDragBox(handle: MarginHandle, box: Rect, dx: number, dy: number, keepAspect: boolean, symmetric: boolean):
    { x0: number; x1: number; y0: number; y1: number } {
  const hx = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0;
  const hy = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0;
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const k = symmetric ? 2 : 1;
  // Width and height after the drag (a dragged side grows outward).
  let w = box.w + hx * dx * k;
  let h = box.h + hy * dy * k;
  if (keepAspect && box.w > 0 && box.h > 0) {
    const sx = w / box.w, sy = h / box.h;
    const sc = hx === 0 ? sy : hy === 0 ? sx : (Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy);
    const min = MARGIN_MIN_BOX_PX / Math.min(box.w, box.h);
    const sAll = Math.max(min, sc);
    w = box.w * sAll;
    h = box.h * sAll;
  } else {
    w = Math.max(MARGIN_MIN_BOX_PX, w);
    h = Math.max(MARGIN_MIN_BOX_PX, h);
  }
  // Place each axis: about the centre when symmetric or when only the other
  // axis was dragged (Shift on a side handle), else from the fixed side.
  const place = (dir: number, start: number, size: number, c: number, len: number) =>
    symmetric || dir === 0
      ? (len === size ? [start, start + size] : [c - len / 2, c + len / 2])
      : dir > 0 ? [start, start + len] : [start + size - len, start + size];
  const [x0, x1] = place(hx, box.x, box.w, cx, w);
  const [y0, y1] = place(hy, box.y, box.h, cy, h);
  return { x0, x1, y0, y1 };
}

export const marginDragMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, renderer, toSpread, redraw, canvasEl, modeState, snapshot } = ctx;
    const s = modeState as MarginDragState;
    const { canvasX, canvasY } = toSpread(e);
    const dx = canvasX - s.startX, dy = canvasY - s.startY;
    if (!s.hasMoved) {
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      snapshot();
      s.hasMoved = true;
    }
    const { box, grid } = s;
    const r = marginDragBox(s.handle, box, dx, dy, e.shiftKey, e.altKey);
    const snap = !noSnap(e);
    const toMm = (px: number): number => {
      if (snap && Math.abs(px) < MARGIN_SNAP_PX) return 0;
      return Math.round(px / s.mmToPx * 10) / 10;
    };
    // Only the sides that moved change; the rest keep their margins.
    const moved = (a: number, b: number) => Math.abs(a - b) > 1e-6;
    const margins: MarginInsets = {
      left:   moved(r.x0, box.x)         ? toMm(r.x0 - grid.x) : null,
      right:  moved(r.x1, box.x + box.w) ? toMm(grid.x + grid.w - r.x1) : null,
      top:    moved(r.y0, box.y)         ? toMm(r.y0 - grid.y) : null,
      bottom: moved(r.y1, box.y + box.h) ? toMm(grid.y + grid.h - r.y1) : null,
    };
    // Outer sides only: the dividers inside the selection stay put, and no
    // frame on a moved side gets shorter than MARGIN_MIN_FRAME_MM.
    setSelectionOuterMargins(editor, fitSelectionOuterMargins(editor, margins, MARGIN_MIN_FRAME_MM));
    const sides = {
      top: margins.top !== null, right: margins.right !== null,
      bottom: margins.bottom !== null, left: margins.left !== null,
    };
    if (_marginAutoBorder) applyAutoBackgroundBorders(editor);
    renderer.marginDragSides = (sides.top ? 'n' : '') + (sides.right ? 'e' : '') +
      (sides.bottom ? 's' : '') + (sides.left ? 'w' : '');
    canvasEl.style.cursor = MARGIN_CURSORS[s.handle];
    scheduleBoxModelRefresh(ctx);
    redraw();
  },

  onMouseUp(_e, ctx) {
    const { renderer, canvasEl, setMode, commit } = ctx;
    const moved = (ctx.modeState as MarginDragState).hasMoved;
    renderer.marginDragSides = null;
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
    if (moved) commit(); else ctx.redraw();
  },

  onMouseLeave(e, ctx) { marginDragMode.onMouseUp(e, ctx); },
};

// ---------------------------------------------------------------------------
// Image swap mode
// ---------------------------------------------------------------------------

/** The frame the swap would drop on at `e`, and where: like an image drop,
 *  the centre swaps the photos and an edge splits the target. */
function swapTargetAt(e: MouseEvent, ctx: InteractionContext, source: PhotoRef): DropTarget | null {
  const { sr, relX, relY } = ctx.toSpread(e);
  const target = dropTargetAt(ctx.editor, ctx.renderer, relX, relY, sr.w, sr.h);
  if (!target || isSwapSource(ctx.editor, source, target.id)) return null;
  return target;
}

function isSwapSource(editor: PhotobookEditor, source: PhotoRef, faceId: number): boolean {
  return source.spreadId === editor.get_current_spread_id() && faceId === source.faceId;
}

function endImageSwap(ctx: InteractionContext): void {
  _swapDrag = null;
  ctx.overlays.imageDropPreview = null;
  ctx.canvasEl.style.cursor = 'default';
  ctx.setMode(idleMode, {});
}

export const imageSwapMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const state = ctx.modeState as ImageSwapState;
    showDropPreview(ctx.overlays, swapTargetAt(e, ctx, state.source));
    ctx.canvasEl.style.cursor = 'grabbing';
    ctx.redraw();
  },

  onMouseUp(e, ctx) {
    const { editor, renderer, snapshot, commit, redraw } = ctx;
    const state = ctx.modeState as ImageSwapState;
    const target = swapTargetAt(e, ctx, state.source);
    endImageSwap(ctx);
    if (!target) { redraw(); return; }
    snapshot();
    const placed = editor.move_photo(state.source.spreadId, state.source.faceId, target.id, target.zone);
    if (placed !== NULL_ID) {
      renderer.selectedTextIds.clear();
      editor.select_face(placed);
    }
    commit();
  },

  onMouseLeave(_e, ctx) {
    endImageSwap(ctx);
    ctx.redraw();
  },
};

// ---------------------------------------------------------------------------
// Image pan mode
// ---------------------------------------------------------------------------

export const imagePanMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, toSpread, redraw, canvasEl, modeState, snapshot } = ctx;
    const state = modeState as ImagePanState;
    const { relX, relY } = toSpread(e);

    const dx = relX - state.startX;
    const dy = relY - state.startY;

    if (!state.hasMoved) {
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      snapshot();
      state.hasMoved = true;
    }

    const pan = imagePanAfterDrag(state.frameW, state.frameH, state.imgW, state.imgH,
      state.start, state.frameRotationDeg, dx, dy);

    const t = getImageTransform(editor, state.target);
    if (!t) return;
    setImageTransform(editor, state.target, { ...t, ...pan });
    canvasEl.style.cursor = 'grabbing';
    redraw();
  },

  onMouseUp(_e, ctx) {
    const { setMode, canvasEl } = ctx;
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
  },

  onMouseLeave(e, ctx) {
    imagePanMode.onMouseUp(e, ctx);
  },
};

// ---------------------------------------------------------------------------
// Text element placement mode — click anywhere to create a text element
// ---------------------------------------------------------------------------

export const textPlaceMode: InteractionMode = {
  onMouseDown(e, ctx) {
    if (e.button !== 0) return;
    const { editor, renderer, toSpread, snapshot, redraw, setMode, canvasEl } = ctx;
    const { sr, relX, relY } = toSpread(e);
    if (relX < 0 || relX > sr.w || relY < 0 || relY > sr.h) return;
    const { mmToPx, offsetMm } = renderer.layoutWindow(getSpreadInfo(editor));
    const x_mm = offsetMm + relX / mmToPx;
    const y_mm = relY / mmToPx;
    snapshot();
    const newId = addTextElement(editor, x_mm, y_mm);
    renderer.selectedTextIds = new Set([newId]);
    editor.select_face(0xFFFFFFFF);
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
    redraw();
    ctx.onTextSelected?.(newId);
  },
  onMouseMove(_e, ctx) { ctx.canvasEl.style.cursor = 'crosshair'; },
  onMouseUp(_e, _ctx) {},
  onMouseLeave(_e, ctx) {
    ctx.canvasEl.style.cursor = 'default';
    ctx.setMode(idleMode, {});
  },
};

// ---------------------------------------------------------------------------
// Text snapping helpers
// ---------------------------------------------------------------------------

const SNAP_THRESHOLD_PX = 8;

function computeTextSnap(
  rawX_mm: number,
  rawY_mm: number,
  draggingId: number,
  mmToPx: number,
  spreadInfo: SpreadInfo,
  textElements: ResolvedTextElement[],
): { x_mm: number; y_mm: number; snapLines: Array<{ axis: 'x' | 'y'; mm: number }> } {
  const threshold = SNAP_THRESHOLD_PX / mmToPx;

  const dragged = textElements.find(t => t.id === draggingId);
  const elW_mm = dragged?.layout.w_mm ?? 0;
  const elH_mm = dragged?.layout.h_mm ?? 0;

  const layoutOffsetMm = spreadInfo.layout_x_mm;
  const layoutW_mm = spreadInfo.layout_w_mm;
  const layoutH_mm = spreadInfo.height_mm;

  const xCandidates: number[] = [
    layoutOffsetMm,
    layoutOffsetMm + layoutW_mm / 2,
    layoutOffsetMm + layoutW_mm,
  ];
  const yCandidates: number[] = [0, layoutH_mm / 2, layoutH_mm];

  for (const t of textElements) {
    if (t.id === draggingId) continue;
    const otherW = t.layout.w_mm;
    const otherH = t.layout.h_mm;
    xCandidates.push(t.x_mm, t.x_mm + otherW / 2, t.x_mm + otherW);
    yCandidates.push(t.y_mm, t.y_mm + otherH / 2, t.y_mm + otherH);
  }

  let bestXDelta = threshold;
  let snappedX = rawX_mm;
  let snapLineX: number | null = null;

  const tryX = (edgeMm: number, candidateMm: number) => {
    const d = Math.abs(edgeMm - candidateMm);
    if (d < bestXDelta) {
      bestXDelta = d;
      snappedX = rawX_mm + (candidateMm - edgeMm);
      snapLineX = candidateMm;
    }
  };
  for (const c of xCandidates) {
    tryX(rawX_mm, c);
    tryX(rawX_mm + elW_mm / 2, c);
    tryX(rawX_mm + elW_mm, c);
  }

  let bestYDelta = threshold;
  let snappedY = rawY_mm;
  let snapLineY: number | null = null;

  const tryY = (edgeMm: number, candidateMm: number) => {
    const d = Math.abs(edgeMm - candidateMm);
    if (d < bestYDelta) {
      bestYDelta = d;
      snappedY = rawY_mm + (candidateMm - edgeMm);
      snapLineY = candidateMm;
    }
  };
  for (const c of yCandidates) {
    tryY(rawY_mm, c);
    tryY(rawY_mm + elH_mm / 2, c);
    tryY(rawY_mm + elH_mm, c);
  }

  const snapLines: Array<{ axis: 'x' | 'y'; mm: number }> = [];
  if (snapLineX !== null) snapLines.push({ axis: 'x', mm: snapLineX });
  if (snapLineY !== null) snapLines.push({ axis: 'y', mm: snapLineY });
  return { x_mm: snappedX, y_mm: snappedY, snapLines };
}

// ---------------------------------------------------------------------------
// Text drag mode — move a text element
// ---------------------------------------------------------------------------

export const textDragMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, renderer, toSpread, redraw, canvasEl, modeState, snapshot } = ctx;
    const state = modeState as TextDragState;
    const { relX, relY } = toSpread(e);

    const dx = relX - state.startMouseX;
    const dy = relY - state.startMouseY;

    if (!state.hasMoved) {
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      snapshot();
      state.hasMoved = true;
    }

    let newX = state.startX + dx / state.mmToPx;
    let newY = state.startY + dy / state.mmToPx;

    if (!noSnap(e)) {
      const snap = computeTextSnap(
        newX, newY, state.el.id, state.mmToPx,
        getSpreadInfo(editor), getTextElements(editor),
      );
      newX = snap.x_mm;
      newY = snap.y_mm;
      renderer.activeSnapLines = snap.snapLines;
    } else {
      renderer.activeSnapLines = [];
    }

    moveTextElement(editor, state.el.id, newX, newY);
    canvasEl.style.cursor = 'move';
    redraw();
    ctx.onTextChanged?.();
  },

  onMouseUp(_e, ctx) {
    ctx.renderer.activeSnapLines = [];
    ctx.canvasEl.style.cursor = 'default';
    ctx.setMode(idleMode, {});
  },

  onMouseLeave(e, ctx) { textDragMode.onMouseUp(e, ctx); },
};

// ---------------------------------------------------------------------------
// Text resize mode — drag a corner handle to scale font size
// Corners: 0=TL, 1=TR (top edge moves → y_mm changes), 2=BR, 3=BL (bottom edge moves).
// The measured text height drives the proportional font-size change.
// ---------------------------------------------------------------------------

export const textResizeMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, toSpread, redraw, canvasEl, modeState, snapshot } = ctx;
    const state = modeState as TextResizeState;
    const { canvasX, canvasY } = toSpread(e);

    // Project mouse-to-fixed-corner vector onto the diagonal to get scale factor.
    const vx = canvasX - state.fx;
    const vy = canvasY - state.fy;
    const s = state.d2 > 0 ? (vx * state.ddx + vy * state.ddy) / state.d2 : 1;

    if (!state.hasMoved) {
      if (Math.abs(s - 1) * Math.sqrt(state.d2) < 2) return;
      snapshot();
      state.hasMoved = true;
    }

    const minS = 1 / state.startFontSize; // keeps font_size_pt >= 1
    const sActual = Math.max(minS, s);

    const hw_new = state.hw0 * sActual;
    const hh_new = state.hh0 * sActual;

    // New centre: fixed corner stays at (fx, fy).
    const cx_new = state.fx - state.sign_fx * hw_new * state.cos_t + state.sign_fy * hh_new * state.sin_t;
    const cy_new = state.fy - state.sign_fx * hw_new * state.sin_t - state.sign_fy * hh_new * state.cos_t;

    // New bounding-box top-left → mm coords.
    const x_mm_new = (cx_new - hw_new - state.spreadOriginX) / state.mmToPx;
    const y_mm_new = (cy_new - hh_new - state.srY) / state.mmToPx;

    const newFontSize = Math.max(1, state.startFontSize * sActual);
    // A fixed box width scales with the font, so the lines wrap the same and
    // the box scales uniformly (the anchor math above assumes that).
    const width_mm = state.el.width_mm > 0 ? state.el.width_mm * (newFontSize / state.startFontSize) : 0;
    const updated = { ...state.el, font_size_pt: newFontSize, width_mm, x_mm: x_mm_new, y_mm: y_mm_new };
    updateTextElement(editor, updated);
    canvasEl.style.cursor = state.cornerIndex === 0 || state.cornerIndex === 2 ? 'nwse-resize' : 'nesw-resize';
    redraw();
    ctx.onTextChanged?.();
  },

  onMouseUp(_e, ctx) {
    ctx.canvasEl.style.cursor = 'default';
    ctx.setMode(idleMode, {});
  },

  onMouseLeave(e, ctx) { textResizeMode.onMouseUp(e, ctx); },
};

// ---------------------------------------------------------------------------
// Text width mode — drag a side handle to set the box width (text wraps)
// ---------------------------------------------------------------------------

/** Resize cursor for a drag along a text element's local x axis. */
function axisCursor(rotationDeg: number): string {
  const a = ((rotationDeg % 180) + 180) % 180; // CCW, 0–180
  if (a < 22.5 || a >= 157.5) return 'ew-resize';
  if (a < 67.5) return 'nesw-resize';
  if (a < 112.5) return 'ns-resize';
  return 'nwse-resize';
}

export const textWidthMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, toSpread, redraw, canvasEl, modeState, snapshot } = ctx;
    const state = modeState as TextWidthState;
    const { canvasX, canvasY } = toSpread(e);
    // Mouse travel along the element's local x axis; Rust keeps the
    // opposite edge fixed and re-wraps.
    const along = (canvasX - state.startMouseX) * state.ux + (canvasY - state.startMouseY) * state.uy;
    if (!state.hasMoved) {
      if (Math.abs(along) < 2) return;
      snapshot();
      state.hasMoved = true;
    }
    const width = state.startWidth + state.sign * along / state.mmToPx;
    resizeTextWidth(editor, state.el.id, width, state.sign < 0);
    canvasEl.style.cursor = axisCursor(state.el.rotation_deg);
    redraw();
    ctx.onTextChanged?.();
  },

  onMouseUp(_e, ctx) {
    ctx.canvasEl.style.cursor = 'default';
    ctx.setMode(idleMode, {});
  },

  onMouseLeave(e, ctx) { textWidthMode.onMouseUp(e, ctx); },
};

// ---------------------------------------------------------------------------
// Text rotate mode — drag the rotation handle to rotate a text element
// ---------------------------------------------------------------------------

export const textRotateMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, toSpread, redraw, canvasEl, modeState, snapshot } = ctx;
    const state = modeState as TextRotateState;
    const { canvasX, canvasY } = toSpread(e);

    // Angle from element centre to current mouse position (in canvas space).
    const angle = Math.atan2(canvasY - state.cy, canvasX - state.cx);
    const delta = -(angle - state.startAngle) * (180 / Math.PI);

    if (!state.hasMoved) {
      if (Math.abs(delta) < 1) return;
      snapshot();
      state.hasMoved = true;
    }

    const newRot = state.startRot + delta;
    const updated = { ...state.el, rotation_deg: newRot };
    updateTextElement(editor, updated);
    canvasEl.style.cursor = 'crosshair';
    redraw();
    ctx.onTextChanged?.();
  },

  onMouseUp(_e, ctx) {
    ctx.canvasEl.style.cursor = 'default';
    ctx.setMode(idleMode, {});
  },

  onMouseLeave(e, ctx) { textRotateMode.onMouseUp(e, ctx); },
};

// ---------------------------------------------------------------------------
// Cut tool mode — persistent razor-blade tool that splits any clicked frame
// ---------------------------------------------------------------------------

interface CutToolState {
  numCuts: number; nodeId: number; axis: 'v' | 'h' | 'quadrant' | null; ratio: number | null;
  /** Button held on a multi-cut or grid: the cuts follow the drag until release. */
  press?: { x: number; y: number; frameRect: Rect } | null;
  /** The held drag in frame lengths, and whether Shift grades the pieces. */
  dragX?: number; dragY?: number; squeeze?: boolean;
}

/** The cut lines to preview for the cut tool's state over `frameRect`. */
function cutPreview(state: CutToolState, frameRect: Rect): SplitPreview {
  const dx = state.press ? state.dragX ?? 0 : 0;
  const dy = state.press ? state.dragY ?? 0 : 0;
  const squeeze = !!state.press && !!state.squeeze;
  const n = state.numCuts;
  if (state.axis === 'quadrant') {
    return { frameRect, xs: cutRatios(n, dx, squeeze), ys: cutRatios(n, dy, squeeze) };
  }
  const line = n === 1 ? [state.ratio ?? 0.5] : cutRatios(n, state.axis === 'v' ? dx : dy, squeeze);
  return state.axis === 'v' ? { frameRect, xs: line, ys: [] } : { frameRect, xs: [], ys: line };
}

/** Number of cuts changed (wheel, digit keys): redraw the preview. */
function refreshCutPreview(ctx: InteractionContext, state: CutToolState): void {
  const current = ctx.overlays.splitPreview;
  if (current && state.axis !== null) ctx.overlays.splitPreview = cutPreview(state, current.frameRect);
  ctx.redraw();
}

/** Make the cuts the tool shows now (one undo step) and leave the tool. */
function commitCuts(ctx: InteractionContext, state: CutToolState): void {
  const { editor, overlays, snapshot, commit } = ctx;
  const press = state.press;
  state.press = null;
  snapshot();
  const squeeze = !!press && !!state.squeeze;
  const dx = press ? state.dragX ?? 0 : 0;
  const dy = press ? state.dragY ?? 0 : 0;
  if (state.axis === 'quadrant') {
    editor.split_face_grid_cuts(state.nodeId, state.numCuts, dx, dy, squeeze);
  } else if (state.axis !== null && state.numCuts > 1) {
    editor.split_face_cuts(state.nodeId, state.axis, state.numCuts, state.axis === 'v' ? dx : dy, squeeze);
  } else if (state.axis !== null && state.ratio !== null) {
    editor.split_face_at(state.nodeId, state.axis, state.ratio);
  }
  overlays.splitPreview = null;
  ctx.setMode(idleMode, {});
  commit();
}

export const cutToolMode: InteractionMode = {
  onMouseDown(e, ctx) {
    if (e.button !== 0) return;
    const state = ctx.modeState as CutToolState;
    if (state.nodeId === NULL_ID || state.axis === null) return;
    const frame = ctx.renderer.getFrameById(state.nodeId);
    // A single cut already follows the mouse: cut at once. Several cuts (or a
    // grid) wait for the release, and dragging meanwhile moves them all.
    if (!frame || (state.axis !== 'quadrant' && state.numCuts === 1)) {
      commitCuts(ctx, state);
      return;
    }
    const { relX, relY } = ctx.toSpread(e);
    state.press = { x: relX, y: relY, frameRect: frame.rect };
    state.dragX = 0;
    state.dragY = 0;
    state.squeeze = e.shiftKey;
  },

  onMouseMove(e, ctx) {
    const { editor, renderer, overlays, toSpread, redraw, canvasEl } = ctx;
    const state = ctx.modeState as CutToolState;
    const { sr, relX, relY } = toSpread(e);

    editor.set_mouse_pos(relX, relY);

    if (state.press) {
      // Held: the drag shifts all cuts (Shift: crowds them toward the drag).
      // Within SNAP_PX of the press they stay equal; Ctrl/Cmd turns that off.
      const SNAP_PX = 8;
      const { x, y, frameRect } = state.press;
      let px = relX - x, py = relY - y;
      if (!noSnap(e)) {
        if (Math.abs(px) < SNAP_PX) px = 0;
        if (Math.abs(py) < SNAP_PX) py = 0;
      }
      state.dragX = px / frameRect.w;
      state.dragY = py / frameRect.h;
      state.squeeze = e.shiftKey;
      overlays.splitPreview = cutPreview(state, frameRect);
      redraw();
      return;
    }

    const nodeId = editor.hit_test(relX, relY, sr.w, sr.h);
    state.nodeId = nodeId;

    if (nodeId === NULL_ID) {
      overlays.splitPreview = null;
      state.axis = null;
      canvasEl.style.cursor = 'crosshair';
      redraw();
      return;
    }

    // Geometry of the last draw: hovering never changes the layout.
    const frame = renderer.getFrameById(nodeId);
    if (!frame) return;

    const { x: fx, y: fy, w: fw, h: fh } = frame.rect;
    const relXInFrame = (relX - fx) / fw;
    const relYInFrame = (relY - fy) / fh;
    const QUADRANT_ZONE = 0.10;
    const nearCenterX = Math.abs(relXInFrame - 0.5) < QUADRANT_ZONE;
    const nearCenterY = Math.abs(relYInFrame - 0.5) < QUADRANT_ZONE;

    if (nearCenterX && nearCenterY) {
      state.axis  = 'quadrant';
      state.ratio = 0.5;
      overlays.splitPreview = cutPreview(state, frame.rect);
      canvasEl.style.cursor = 'crosshair';
    } else {
      const axis = editor.split_axis_hint_for(nodeId, sr.w, sr.h) as 'v' | 'h';
      const SNAP_PX = 8;
      const rawRatio = axis === 'v'
        ? Math.max(0.05, Math.min(0.95, relXInFrame))
        : Math.max(0.05, Math.min(0.95, relYInFrame));
      const frameStart  = axis === 'v' ? fx : fy;
      const frameSize   = axis === 'v' ? fw : fh;
      const snapThresh  = SNAP_PX / frameSize;

      // Collect snap candidates: frame midpoint + all parallel dividers inside this frame.
      const snapCandidates: number[] = [0.5];
      for (const d of renderer.cachedDividers()) {
        if (d.axis !== axis) continue;
        const dpos = axis === 'v' ? d.x : d.y;
        if (dpos > frameStart && dpos < frameStart + frameSize) {
          snapCandidates.push((dpos - frameStart) / frameSize);
        }
      }
      let ratio = rawRatio;
      if (!noSnap(e)) {
        let bestDist = snapThresh;
        for (const c of snapCandidates) {
          const dist = Math.abs(rawRatio - c);
          if (dist < bestDist) { bestDist = dist; ratio = c; }
        }
      }
      ratio = Math.max(0.05, Math.min(0.95, ratio));

      state.axis  = axis;
      state.ratio = ratio;
      overlays.splitPreview = cutPreview(state, frame.rect);
      canvasEl.style.cursor = axis === 'v' ? 'col-resize' : 'row-resize';
    }
    redraw();
  },

  onMouseUp(_e, ctx) {
    const state = ctx.modeState as CutToolState;
    if (state.press) commitCuts(ctx, state);
  },

  onMouseLeave(_e, ctx) {
    // A held drag ends like a release; otherwise stay in the tool and just
    // clear the preview.
    const state = ctx.modeState as CutToolState;
    if (state.press) { commitCuts(ctx, state); return; }
    ctx.overlays.splitPreview = null;
    ctx.redraw();
  },

  onWheel(e, ctx) {
    e.preventDefault();
    const state = ctx.modeState as CutToolState;
    if (e.deltaY < 0) state.numCuts = Math.min(state.numCuts + 1, 12);
    else              state.numCuts = Math.max(1, state.numCuts - 1);
    refreshCutPreview(ctx, state);
  },

  onKeyDown(e, ctx) {
    const digit = e.key >= '1' && e.key <= '9' ? parseInt(e.key, 10) : null;
    if (digit === null) return;
    e.preventDefault();
    const state = ctx.modeState as CutToolState;
    state.numCuts = Math.min(digit, 12);
    refreshCutPreview(ctx, state);
  },
};

// ---------------------------------------------------------------------------
// Pinwheel spawn mode
// ---------------------------------------------------------------------------

interface PinwheelSpawnState {
  junction: XJunction;
  spreadRect: SpreadRect;
}

export const pinwheelSpawnMode: InteractionMode = {
  onMouseDown(_e, _ctx) {},

  onMouseMove(e, ctx) {
    const { editor, renderer, redraw, modeState, canvasEl } = ctx;
    const state  = modeState as PinwheelSpawnState;
    const sr     = state.spreadRect;
    const rect   = canvasEl.getBoundingClientRect();
    const cx     = e.clientX - rect.left;
    const cy     = e.clientY - rect.top;
    const { nx, ny } = renderer.canvasToNorm(cx, cy, sr);
    editor.update_pinwheel_spawn(nx, ny);
    scheduleBoxModelRefresh(ctx);
    redraw();
  },

  onMouseUp(_e, ctx) {
    const { editor, renderer, commit, setMode } = ctx;
    editor.end_pinwheel_spawn();
    renderer.hoveredXJunction = null;
    renderer.hoveredDivider = null;
    setMode(idleMode, {});
    commit();
  },

  onMouseLeave(_e, ctx) {
    const { editor, renderer, commit, setMode } = ctx;
    editor.cancel_pinwheel_spawn();
    renderer.hoveredXJunction = null;
    renderer.hoveredDivider = null;
    setMode(idleMode, {});
    commit();
  },
};


