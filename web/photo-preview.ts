// photo-preview.ts — Quick-look preview of an image-browser photo, shown over
// the main canvas area while the pointer rests on a tile's magnifier, or while
// Space is held over a tile (sidebar-left.ts decides when) or over a photo on
// the canvas (main.ts).
//
// The cached 800 px proxy is drawn at once; a decode fitted to the canvas area
// (device pixels, never upscaled) replaces it when it arrives. The caption
// shows file name, pixel size and capture date. The overlay ignores the
// pointer, so it never steals the hover that keeps it open.

import type { ImageSidebar } from './sidebar-left.js';
import { formatTimestamp } from './sidebar-frame-image.js';

/** Padding around the photo inside the canvas area, CSS px. */
const PAD_PX = 24;
/** Largest side of the sharp decode, device px (bounds memory per preview). */
const MAX_DECODE_PX = 4096;

export class PhotoPreview {
  private _root: HTMLElement;
  private _canvas: HTMLCanvasElement;
  private _caption: HTMLElement;
  private _id: string | null = null;
  /** Bumped on every show/hide; async results from an older one are dropped. */
  private _seq = 0;
  /** The last sharp decode, kept so re-hovering the same photo is instant. */
  private _sharp: { id: string; maxSide: number; bitmap: ImageBitmap } | null = null;
  /** Aspect (w/h) of the photo shown, for sizing the canvas. */
  private _aspect = 1;
  /** Whether the sharp decode is on the canvas (a late proxy must not replace it). */
  private _sharpShown = false;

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
    new ResizeObserver(() => { if (this._id) this._layout(); }).observe(this._host);
  }

  get shownId(): string | null { return this._id; }

  show(id: string): void {
    if (this._id === id) return;
    const seq = ++this._seq;
    this._id = id;
    this._root.hidden = false;
    void this._loadCaption(id, seq); // fills the name now, so the layout sees the caption

    const proxy = this._sidebar.getProxy(id);
    const sharp = this._sharp?.id === id ? this._sharp.bitmap : null;
    const first = sharp ?? proxy;
    if (first) this._draw(first);
    else {
      this._clearCanvas();
      void this._sidebar.ensureProxy(id).then(p => {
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
    this._root.hidden = true;
    // Free the canvas backing store; the last sharp bitmap stays for a re-hover.
    this._canvas.width = this._canvas.height = 0;
  }

  /** The longest side the photo can take on screen, in device px. */
  private _wantedSide(): number {
    const r = this._host.getBoundingClientRect();
    const side = Math.max(r.width, r.height) - 2 * PAD_PX;
    return Math.min(MAX_DECODE_PX, Math.ceil(side * (window.devicePixelRatio || 1)));
  }

  private async _loadSharp(id: string, seq: number): Promise<void> {
    const maxSide = this._wantedSide();
    if (this._sharp?.id === id && this._sharp.maxSide >= maxSide) return;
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
    this._sharp?.bitmap.close();
    this._sharp = { id, maxSide, bitmap };
    if (seq !== this._seq) return;
    this._sharpShown = true;
    this._draw(bitmap);
  }

  private async _loadCaption(id: string, seq: number): Promise<void> {
    const name = id.split('/').at(-1) ?? id;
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
