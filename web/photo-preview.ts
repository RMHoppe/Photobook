// photo-preview.ts — Quick-look preview of an image-browser photo, shown over
// the main canvas area while the pointer rests on a tile's magnifier, or while
// Space is held over a tile (sidebar-left.ts decides when) or over a photo on
// the canvas (main.ts).
//
// The cached 800 px proxy is drawn at once; a decode fitted to the canvas area
// (device pixels, never upscaled) replaces it when it arrives. The caption
// shows file name, pixel size and capture date. The overlay ignores the
// pointer, so it never steals the hover that keeps it open.
//
// A preview opened by Space is zoomable: the scroll wheel zooms toward the
// pointer (a CSS transform on the canvas) and a sharper decode follows.

import type { ImageSidebar } from './sidebar-left.js';
import { formatTimestamp } from './sidebar-frame-image.js';
import { imageName } from './constants.js';

/** Padding around the photo inside the canvas area, CSS px. */
const PAD_PX = 24;
/** Largest side of the sharp decode, device px (bounds memory per preview). */
const MAX_DECODE_PX = 4096;
/** Largest side of the sharp decode once zoomed in, device px. */
const MAX_ZOOM_DECODE_PX = 8192;
/** Zoom limit, relative to the fitted size. */
const MAX_ZOOM = 8;
/** Wheel delta (px) → zoom factor exponent. */
const WHEEL_ZOOM_RATE = 0.002;
/** Delay before a zoom asks for a sharper decode, ms. */
const ZOOM_DECODE_DELAY_MS = 150;

export class PhotoPreview {
  private _root: HTMLElement;
  private _canvas: HTMLCanvasElement;
  private _caption: HTMLElement;
  private _id: string | null = null;
  /** Bumped on every show/hide; async results from an older one are dropped. */
  private _seq = 0;
  /** The last sharp decode, kept so re-hovering the same photo is instant. */
  /** `full`: the decode is the whole photo (smaller than asked), no sharper one exists. */
  private _sharp: { id: string; maxSide: number; bitmap: ImageBitmap; full: boolean } | null = null;
  /** Aspect (w/h) of the photo shown, for sizing the canvas. */
  private _aspect = 1;
  /** Whether the sharp decode is on the canvas (a late proxy must not replace it). */
  private _sharpShown = false;
  /** Whether the wheel zooms this preview (it was opened by Space). */
  private _zoomable = false;
  /** Zoom (1 = fitted) and pan (CSS px, from the fitted position). */
  private _zoom = 1;
  private _tx = 0;
  private _ty = 0;
  private _zoomDecodeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private _host: HTMLElement, private _sidebar: ImageSidebar) {
    this._root = document.createElement('div');
    this._root.className = 'photo-preview';
    this._root.hidden = true;
    this._root.setAttribute('aria-hidden', 'true');
    const stage = document.createElement('div');
    stage.className = 'photo-preview-stage';
    this._canvas = document.createElement('canvas');
    this._canvas.className = 'photo-preview-canvas';
    this._caption = document.createElement('div');
    this._caption.className = 'photo-preview-caption';
    stage.append(this._canvas, this._caption);
    this._root.appendChild(stage);
    this._host.appendChild(this._root);
    new ResizeObserver(() => {
      if (!this._id) return;
      this._resetZoom();
      this._layout();
    }).observe(this._host);
    // Capture phase on window: runs before the canvas's and the image
    // browser's own wheel handling, which it replaces while zoomable.
    window.addEventListener('wheel', (e) => this._onWheel(e), { capture: true, passive: false });
  }

  get shownId(): string | null { return this._id; }

  /** Shows a photo; `zoomable` lets the scroll wheel zoom it (Space previews). */
  show(id: string, zoomable = false): void {
    this._zoomable = zoomable;
    if (this._id === id) return;
    const seq = ++this._seq;
    this._id = id;
    this._resetZoom();
    this._root.hidden = false;
    void this._loadCaption(id, seq); // fills the name now, so the layout sees the caption

    // Whatever is at hand first; the screen-sized decode (`_loadSharp`) follows.
    const sharp = this._sharp?.id === id ? this._sharp.bitmap : null;
    const first = sharp ?? this._sidebar.getProxy(id) ?? this._sidebar.getSmallProxy(id);
    if (first) this._draw(first);
    else {
      this._clearCanvas();
      void this._sidebar.ensureSmallProxy(id).then(p => {
        if (p && seq === this._seq && !this._sharpShown) this._draw(p);
      });
    }
    this._sharpShown = sharp !== null;
    void this._loadSharp(id, seq);
  }

  hide(): void {
    if (this._id === null) return;
    this._seq++;
    this._id = null;
    this._zoomable = false;
    this._resetZoom();
    this._root.hidden = true;
    // Free the canvas backing store; the last sharp bitmap stays for a re-hover.
    this._canvas.width = this._canvas.height = 0;
  }

  /** The longest side the photo can take on screen at the current zoom, in device px. */
  private _wantedSide(): number {
    const r = this._host.getBoundingClientRect();
    const side = (Math.max(r.width, r.height) - 2 * PAD_PX) * this._zoom;
    const cap = this._zoom > 1 ? MAX_ZOOM_DECODE_PX : MAX_DECODE_PX;
    return Math.min(cap, Math.ceil(side * (window.devicePixelRatio || 1)));
  }

  private _hasSharp(id: string, maxSide: number): boolean {
    return this._sharp?.id === id && (this._sharp.full || this._sharp.maxSide >= maxSide);
  }

  private async _loadSharp(id: string, seq: number): Promise<void> {
    const maxSide = this._wantedSide();
    if (this._hasSharp(id, maxSide)) return;
    // The proxy is already as sharp as the screen needs.
    const proxy = this._sidebar.getProxy(id);
    if (proxy && Math.max(proxy.width, proxy.height) >= maxSide) return;
    let bitmap: ImageBitmap | null;
    try {
      bitmap = await this._sidebar.decodeAtSize(id, maxSide);
    } catch (err) {
      console.warn(`[preview] decode failed for ${id}:`, err);
      return;
    }
    if (!bitmap) return;
    // A sharper decode of the same photo arrived first (zooming in quickly).
    if (this._hasSharp(id, maxSide)) { bitmap.close(); return; }
    this._sharp?.bitmap.close();
    const full = Math.max(bitmap.width, bitmap.height) < maxSide;
    this._sharp = { id, maxSide, bitmap, full };
    if (seq !== this._seq) return;
    this._sharpShown = true;
    this._draw(bitmap);
  }

  private async _loadCaption(id: string, seq: number): Promise<void> {
    const name = imageName(id);
    const nameEl = document.createElement('span');
    nameEl.className = 'photo-preview-name';
    nameEl.textContent = name;
    const metaEl = document.createElement('span');
    metaEl.className = 'photo-preview-meta';
    this._caption.replaceChildren(nameEl, metaEl);

    const [dims, exif] = await Promise.all([
      this._sidebar.ensureDimensions(id).catch(() => null),
      this._sidebar.ensureExif(id).catch(() => null),
    ]);
    if (seq !== this._seq) return;
    const parts: string[] = [];
    if (dims) parts.push(`${dims[0]} × ${dims[1]} px`);
    if (exif?.timestamp) {
      parts.push((exif.timestampIsFileTime ? 'Modified ' : '') + formatTimestamp(exif.timestamp));
    }
    metaEl.textContent = parts.join(' · ');
  }

  private _draw(src: ImageBitmap): void {
    this._canvas.width = src.width;
    this._canvas.height = src.height;
    this._canvas.getContext('2d')!.drawImage(src, 0, 0);
    this._aspect = src.width / src.height;
    this._layout();
  }

  private _clearCanvas(): void {
    this._canvas.width = this._canvas.height = 0;
  }

  private _resetZoom(): void {
    this._zoom = 1;
    this._tx = this._ty = 0;
    this._canvas.style.transform = '';
    if (this._zoomDecodeTimer !== null) clearTimeout(this._zoomDecodeTimer);
    this._zoomDecodeTimer = null;
  }

  /** Wheel over anything while a zoomable preview is open: zoom toward the
   *  pointer (toward the middle when the pointer is outside the canvas area). */
  private _onWheel(e: WheelEvent): void {
    if (this._id === null || !this._zoomable) return;
    e.preventDefault();
    e.stopPropagation();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const next = Math.min(MAX_ZOOM, Math.max(1, this._zoom * Math.exp(-e.deltaY * unit * WHEEL_ZOOM_RATE)));
    if (next === this._zoom) return;

    const host = this._host.getBoundingClientRect();
    const inside = e.clientX >= host.left && e.clientX <= host.right
      && e.clientY >= host.top && e.clientY <= host.bottom;
    const px = inside ? e.clientX : host.left + host.width / 2;
    const py = inside ? e.clientY : host.top + host.height / 2;
    // Untransformed centre of the canvas (the transform scales about it).
    const r = this._canvas.getBoundingClientRect();
    const cx = r.left + r.width / 2 - this._tx;
    const cy = r.top + r.height / 2 - this._ty;
    // Keep the photo point under the pointer in place.
    const k = next / this._zoom;
    this._tx = px - cx - k * (px - cx - this._tx);
    this._ty = py - cy - k * (py - cy - this._ty);
    this._zoom = next;

    // Keep the photo covering the area it overflows; centred where it fits.
    const w = this._canvas.offsetWidth * next, h = this._canvas.offsetHeight * next;
    const clamp = (t: number, size: number, c: number, lo: number, hi: number): number => {
      if (size <= hi - lo) return 0;
      return Math.min(lo + size / 2 - c, Math.max(hi - size / 2 - c, t));
    };
    this._tx = clamp(this._tx, w, cx, host.left, host.right);
    this._ty = clamp(this._ty, h, cy, host.top, host.bottom);
    this._canvas.style.transform = next === 1 ? ''
      : `translate(${this._tx}px, ${this._ty}px) scale(${next})`;

    if (this._zoomDecodeTimer !== null) clearTimeout(this._zoomDecodeTimer);
    const id = this._id, seq = this._seq;
    this._zoomDecodeTimer = setTimeout(() => {
      this._zoomDecodeTimer = null;
      if (seq === this._seq) void this._loadSharp(id, seq);
    }, ZOOM_DECODE_DELAY_MS);
  }

  /** Fit the photo (contain) into the host minus padding and the caption. */
  private _layout(): void {
    const r = this._host.getBoundingClientRect();
    const capH = this._caption.offsetHeight || 0;
    const availW = Math.max(1, r.width - 2 * PAD_PX);
    const availH = Math.max(1, r.height - 2 * PAD_PX - capH);
    let w = availW, h = availW / this._aspect;
    if (h > availH) { h = availH; w = availH * this._aspect; }
    this._canvas.style.width = `${Math.round(w)}px`;
    this._canvas.style.height = `${Math.round(h)}px`;
  }
}
