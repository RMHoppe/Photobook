// footer.ts — Spread switcher with thumbnail strip.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { SpreadSummary } from './types.js';
import { isSinglePageKind } from './types.js';
import { getSpreadsInfo, getThumbnailData, getThumbnailBackgrounds, getDirtySpreadIndices } from './wasm-bridge.js';
import type { CanvasRenderer } from './canvas.js';
import { isImageDrag, readImageDrop, type ImageDropPayload, type ImageDropTarget } from './image-drop.js';

export class Footer {
  private thumbsEl: HTMLElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private addSpreadBtn: HTMLButtonElement;
  private removeSpreadBtn: HTMLButtonElement;
  private spreadCountLabel: HTMLElement;
  private onSwitch: (idx: number) => void;
  private onReorder: ((from: number, to: number) => void) | null;
  private onImageDrop: ((target: ImageDropTarget, payload: ImageDropPayload) => void) | null;
  private _thumbDivs: HTMLElement[] = [];
  /** Cached spread summaries — refreshed on rebuild and before thumbnail
   *  repaints, so steady-state redraws never serialize the spread list. */
  private _spreads: SpreadSummary[] = [];
  private _renderedCount = -1;
  private _indicator: HTMLElement;
  private _dragSourceIdx = -1;
  /** Thumbnail highlighted as an image-drop re-flow target. */
  private _reflowThumb: HTMLElement | null = null;
  /** Thumbnail repaint throttle: dirty spreads accumulate here and are
   *  painted at most once per interval (live drags repaint ~7×/s instead of
   *  resolving the full spread to JSON on every animation frame). */
  private _pendingThumbs = new Set<number>();
  private _thumbTimer: number | undefined;
  private _editor!: PhotobookEditor;
  private _renderer!: CanvasRenderer;
  currentIdx = 0;
  /** Called for a photo a thumbnail needs but the image cache lacks; the
   *  owner loads it and calls `imageArrived`. */
  onImageMissing: ((id: string) => void) | null = null;
  /** Thumbnails painted without some photo, by image id. */
  private _waiting = new Map<string, Set<number>>();

  private static readonly THUMB_REPAINT_MS = 150;
  /** Fraction of a thumbnail's width on each side that still targets the
   *  neighbouring gap; the middle re-flows the spread itself. */
  private static readonly REFLOW_EDGE = 0.25;

  constructor(
    thumbsEl: HTMLElement,
    prevBtn: HTMLButtonElement,
    nextBtn: HTMLButtonElement,
    addSpreadBtn: HTMLButtonElement,
    removeSpreadBtn: HTMLButtonElement,
    spreadCountLabel: HTMLElement,
    onSwitch: (idx: number) => void,
    onReorder?: (from: number, to: number) => void,
    onImageDrop?: (target: ImageDropTarget, payload: ImageDropPayload) => void,
  ) {
    this.thumbsEl        = thumbsEl;
    this.prevBtn         = prevBtn;
    this.nextBtn         = nextBtn;
    this.addSpreadBtn    = addSpreadBtn;
    this.removeSpreadBtn = removeSpreadBtn;
    this.spreadCountLabel = spreadCountLabel;
    this.onSwitch  = onSwitch;
    this.onReorder = onReorder ?? null;
    this.onImageDrop = onImageDrop ?? null;

    prevBtn.addEventListener('click', () => this.onSwitch(this.currentIdx - 1));
    nextBtn.addEventListener('click', () => this.onSwitch(this.currentIdx + 1));

    this._indicator = document.createElement('div');
    this._indicator.className = 'spread-drop-indicator';
    this._indicator.hidden = true;

    // Two kinds of drag land here: a spread thumbnail being reordered
    // (_dragSourceIdx ≥ 0) and images from the sidebar / OS, which insert
    // new auto-laid-out spreads at a gap or re-flow the spread under the
    // pointer (middle of a content thumbnail).
    thumbsEl.addEventListener('dragover', (e) => {
      if (this._dragSourceIdx >= 0) {
        e.preventDefault();
        e.dataTransfer!.dropEffect = 'move';
        this._showIndicator(this._clampGap(this._hitTestGap(e.clientX), this._reorderRange()));
      } else if (this.onImageDrop && isImageDrag(e.dataTransfer)) {
        e.preventDefault();
        e.dataTransfer!.dropEffect = 'copy';
        const target = this._imageDropTarget(e.clientX);
        if (target.kind === 'reflow') this._showReflow(target.spread);
        else this._showIndicator(target.at);
      }
    });

    thumbsEl.addEventListener('dragleave', (e) => {
      if (!thumbsEl.contains(e.relatedTarget as Node | null)) this._hideDropFeedback();
    });

    thumbsEl.addEventListener('drop', (e) => {
      e.preventDefault();
      this._hideDropFeedback();
      if (this._dragSourceIdx >= 0) {
        const from = this._dragSourceIdx;
        const gapIdx = this._clampGap(this._hitTestGap(e.clientX), this._reorderRange());
        const to = from < gapIdx ? gapIdx - 1 : gapIdx;
        this._dragSourceIdx = -1;
        if (from !== to && to > 0 && this.onReorder) this.onReorder(from, to);
        return;
      }
      if (!this.onImageDrop) return;
      const payload = readImageDrop(e.dataTransfer);
      if (payload) this.onImageDrop(this._imageDropTarget(e.clientX), payload);
    });
  }

  update(editor: PhotobookEditor, renderer: CanvasRenderer): void {
    this._editor = editor;
    this._renderer = renderer;
    const count = editor.get_spread_count();
    this.currentIdx = editor.get_current_spread_index();
    const thumbH = 160;

    // Rebuild DOM only when the spread count changes.
    const countChanged = count !== this._renderedCount;
    if (countChanged) {
      this._spreads = getSpreadsInfo(editor);
      this.thumbsEl.innerHTML = '';
      this._thumbDivs = [];
      for (let i = 0; i < count; i++) {
        const spread = this._spreads[i];
        // Per-spread aspect: single cover pages are half as wide as spreads.
        const thumbW = Math.round(thumbH * (spread.width_mm / spread.height_mm));
        const div = document.createElement('div');
        div.className = 'spread-thumb';
        div.title = this._spreadLabel(spread, i, count);
        div.style.width = Math.round(thumbW / 2) + 'px';

        const canvas = document.createElement('canvas');
        canvas.width  = thumbW;
        canvas.height = thumbH;
        div.appendChild(canvas);

        const label = document.createElement('div');
        label.className = 'spread-label';
        label.textContent = this._spreadLabel(spread, i, count);
        div.appendChild(label);

        div.addEventListener('click', () => this.onSwitch(i));

        // Only content spreads are draggable (covers keep their position).
        if (spread.kind === 'content' && this.onReorder) {
          div.draggable = true;
          div.addEventListener('dragstart', (e) => {
            this._dragSourceIdx = i;
            e.dataTransfer!.effectAllowed = 'move';
            e.dataTransfer!.setData('text/plain', String(i));
            div.classList.add('dragging');
          });
          div.addEventListener('dragend', () => {
            div.classList.remove('dragging');
            this._indicator.hidden = true;
            this._dragSourceIdx = -1;
          });
        }

        this.thumbsEl.appendChild(div);
        this._thumbDivs.push(div);
      }
      this._renderedCount = count;
    }

    // Update active class.
    for (let i = 0; i < this._thumbDivs.length; i++) {
      this._thumbDivs[i].classList.toggle('active', i === this.currentIdx);
    }

    // When the DOM was rebuilt all canvases are blank — re-render every spread
    // immediately. Otherwise queue the dirty ones for the throttled repaint.
    if (countChanged) {
      getDirtySpreadIndices(editor); // drain flags so nothing double-renders later
      this._pendingThumbs.clear();
      this._waiting.clear();  // indices moved; the repaint below re-registers
      for (let i = 0; i < count; i++) {
        this._renderThumbnail(i);
      }
    } else {
      const dirtyIndices = getDirtySpreadIndices(editor);
      if (dirtyIndices.length > 0) {
        for (const idx of dirtyIndices) this._pendingThumbs.add(idx);
        this._scheduleThumbRepaint();
      }
    }

    this.prevBtn.disabled         = this.currentIdx <= 0;
    this.nextBtn.disabled         = this.currentIdx >= count - 1;
    // Keep the remove button always enabled for content spreads so that clicking
    // it at the minimum page count shows an explanation rather than silently doing
    // nothing. The click handler in main.ts routes to the appropriate dialog.
    this.removeSpreadBtn.disabled = this._spreads[this.currentIdx]?.kind !== 'content';
    this.spreadCountLabel.textContent = `${count} spread${count === 1 ? '' : 's'}`;
  }

  /** A photo a thumbnail was waiting for is cached now: repaint those thumbnails. */
  imageArrived(id: string): void {
    const spreads = this._waiting.get(id);
    if (!spreads) return;
    this._waiting.delete(id);
    for (const idx of spreads) this._pendingThumbs.add(idx);
    this._scheduleThumbRepaint();
  }

  /** Ask again for every photo a thumbnail is still waiting for (new photos
   *  became available, so a load that failed may succeed now). */
  retryWaiting(): void {
    for (const id of this._waiting.keys()) this.onImageMissing?.(id);
  }

  private _awaitImage(id: string, spreadIdx: number): void {
    let spreads = this._waiting.get(id);
    if (!spreads) this._waiting.set(id, spreads = new Set());
    spreads.add(spreadIdx);
    this.onImageMissing?.(id);
  }

  /** Paint queued dirty thumbnails at most once per interval. The spread
   *  summaries are refreshed once per flush (labels/sizes may have changed). */
  private _scheduleThumbRepaint(): void {
    if (this._thumbTimer !== undefined) return;
    this._thumbTimer = window.setTimeout(() => {
      this._thumbTimer = undefined;
      if (this._pendingThumbs.size === 0) return;
      this._spreads = getSpreadsInfo(this._editor);
      const pending = [...this._pendingThumbs];
      this._pendingThumbs.clear();
      for (const idx of pending) this._renderThumbnail(idx);
    }, Footer.THUMB_REPAINT_MS);
  }

  // -------------------------------------------------------------------------
  // Drag helpers
  // -------------------------------------------------------------------------

  /** Returns the gap index (0..count) closest to clientX. */
  private _hitTestGap(clientX: number): number {
    for (let i = 0; i < this._thumbDivs.length; i++) {
      const rect = this._thumbDivs[i].getBoundingClientRect();
      if (clientX < rect.left + rect.width / 2) return i;
    }
    return this._thumbDivs.length;
  }

  /** Gap range a reordered spread may land in: after the cover, up to just
   *  after the last content spread (never behind the back cover). */
  private _reorderRange(): [number, number] {
    const lastContent = this._spreads.map(s => s.kind).lastIndexOf('content');
    return [1, lastContent >= 0 ? lastContent + 1 : this._thumbDivs.length];
  }

  /** Gap range new spreads may be inserted at — the content range, inside
   *  the endpaper spreads when endpapers are on (mirrors the Rust clamp in
   *  insert_auto_layout_spreads). */
  private _insertRange(): [number, number] {
    const kinds = this._spreads.map(s => s.kind);
    const first = kinds.indexOf('content');
    const last  = kinds.lastIndexOf('content');
    if (first < 0) return [1, this._thumbDivs.length];
    const endpapers = this._spreads[first].endpaper_side !== null;
    return endpapers ? [first + 1, last] : [first, last + 1];
  }

  private _clampGap(gapIdx: number, [lo, hi]: [number, number]): number {
    return Math.min(Math.max(lo, gapIdx), Math.max(lo, hi));
  }

  /** Image drop target under `clientX`: the middle of a re-flowable
   *  thumbnail re-flows that spread; anywhere else inserts at a gap. */
  private _imageDropTarget(clientX: number): ImageDropTarget {
    for (let i = 0; i < this._thumbDivs.length; i++) {
      const r = this._thumbDivs[i].getBoundingClientRect();
      const edge = r.width * Footer.REFLOW_EDGE;
      if (clientX >= r.left + edge && clientX <= r.right - edge && this._canReflow(i)) {
        return { kind: 'reflow', spread: i };
      }
    }
    return { kind: 'insert', at: this._clampGap(this._hitTestGap(clientX), this._insertRange()) };
  }

  /** Mirrors the Rust `can_reflow_spread`: two-page content, not an endpaper spread. */
  private _canReflow(idx: number): boolean {
    const s = this._spreads[idx];
    return s !== undefined && s.kind === 'content' && s.endpaper_side === null;
  }

  private _showReflow(idx: number): void {
    this._indicator.hidden = true;
    const thumb = this._thumbDivs[idx];
    if (this._reflowThumb === thumb) return;
    this._reflowThumb?.classList.remove('drop-reflow');
    thumb.classList.add('drop-reflow');
    this._reflowThumb = thumb;
  }

  private _hideDropFeedback(): void {
    this._indicator.hidden = true;
    this._reflowThumb?.classList.remove('drop-reflow');
    this._reflowThumb = null;
  }

  /** Inserts the drop indicator before thumbnail `gapIdx` (already clamped). */
  private _showIndicator(gapIdx: number): void {
    this._reflowThumb?.classList.remove('drop-reflow');
    this._reflowThumb = null;
    if (gapIdx >= this._thumbDivs.length) {
      this.thumbsEl.appendChild(this._indicator);
    } else {
      this.thumbsEl.insertBefore(this._indicator, this._thumbDivs[gapIdx]);
    }
    this._indicator.hidden = false;
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  private _spreadLabel(spread: SpreadSummary, _idx: number, _total: number): string {
    if (spread.kind === 'cover')       return 'Cover';
    if (spread.kind === 'cover-front') return 'Front Cover';
    if (spread.kind === 'cover-back')  return 'Back Cover';
    return `Spread ${_idx}`;
  }

  private _renderThumbnail(spreadIdx: number): void {
    const editor = this._editor;
    const imageCache = this._renderer.imageCache;
    const el = this._thumbDivs[spreadIdx];
    if (!el) return;
    const canvas = el.querySelector('canvas') as HTMLCanvasElement | null;
    if (!canvas) return;
    const ctx = canvas.getContext('2d')!;
    const W = canvas.width, H = canvas.height;

    // For endpaper spreads, resolve the layout against half the thumbnail width.
    const kind = this._spreads[spreadIdx]?.kind ?? 'content';
    const endpaperSide = this._spreads[spreadIdx]?.endpaper_side ?? null;
    const layoutW    = endpaperSide ? Math.floor(W / 2) : W;
    const layoutOffX = endpaperSide === 'left' ? W - layoutW : 0;

    // Pure read — does not mutate current_spread or selection.
    const renderList = getThumbnailData(editor, spreadIdx, layoutW, H);

    // Page colours (single pages keep left == right), then background photos,
    // resolved against the whole thumbnail (trim only).
    const bgs = getThumbnailBackgrounds(editor, spreadIdx, W);
    ctx.fillStyle = bgs?.left_bg || '#fff';
    ctx.fillRect(0, 0, W / 2, H);
    ctx.fillStyle = bgs?.right_bg || '#fff';
    ctx.fillRect(W / 2, 0, W - W / 2, H);

    for (const bg of bgs?.images ?? []) {
      if (bg.opacity <= 0) continue;
      const img = imageCache.get(bg.image_id);
      if (!img) { this._awaitImage(bg.image_id, spreadIdx); continue; }
      ctx.save();
      ctx.beginPath();
      ctx.rect(bg.clip.x, bg.clip.y, bg.clip.w, bg.clip.h);
      ctx.clip();
      ctx.globalAlpha = Math.min(1, bg.opacity);
      this._renderer._drawImageCover(ctx, img, bg.rect.x, bg.rect.y, bg.rect.w, bg.rect.h,
        bg.pan_x, bg.pan_y, 'cover', bg.scale, bg.rotation_deg, bg.flip_h, bg.flip_v);
      ctx.restore();
    }

    for (const frame of renderList) {
      const x = frame.rect.x + layoutOffX;
      const { y, w, h } = frame.rect;
      ctx.save();
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      if (frame.image_id && imageCache.has(frame.image_id)) {
        const img = imageCache.get(frame.image_id)!;
        this._renderer._drawImageCover(ctx, img, x, y, w, h,
          frame.pan_x, frame.pan_y, frame.object_fit, frame.scale, frame.rotation_deg);
      } else {
        if (frame.image_id) this._awaitImage(frame.image_id, spreadIdx);
        ctx.fillStyle = 'rgba(70, 70, 70, 0.45)';
        ctx.fillRect(x, y, w, h);
      }
      ctx.restore();
      ctx.strokeStyle = '#aaa';
      ctx.lineWidth = 0.5;
      ctx.strokeRect(x, y, w, h);
    }

    // Non-printable overlay on the thumbnail.
    if (endpaperSide) {
      const npX = endpaperSide === 'left' ? 0 : W - layoutW;
      ctx.fillStyle = 'rgba(80, 80, 80, 0.35)';
      ctx.fillRect(npX, 0, layoutW, H);
    }

    // Centre fold line — only meaningful on two-page spreads.
    if (!isSinglePageKind(kind)) {
      ctx.strokeStyle = 'rgba(100,100,100,0.4)';
      ctx.lineWidth = 0.5;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(W / 2, 0);
      ctx.lineTo(W / 2, H);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}
