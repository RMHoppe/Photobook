// footer.ts — Spread switcher with thumbnail strip.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { SpreadSummary } from './types.js';
import { isSinglePageKind } from './types.js';
import { getSpreadsInfo, getThumbnailData, getThumbnailBackgrounds, getDirtySpreadIndices, getInteriorPageCount, getPageRuleMax, getPageRuleMultiple } from './wasm-bridge.js';
import type { CanvasRenderer } from './canvas.js';
import { isImageDrag, readImageDrop, type ImageDropPayload, type ImageDropTarget } from './image-drop.js';

export class Footer {
  private thumbsEl: HTMLElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private addSpreadBtn: HTMLButtonElement;
  private removeSpreadBtn: HTMLButtonElement;
  private spreadCountLabel: HTMLElement;
  private pageCountLabel: HTMLElement;
  private onSwitch: (idx: number) => void;
  /** Moves the spreads at `indices` (book order) to the gap `gap`, counted
   *  before the move. */
  private onReorder: ((indices: number[], gap: number) => void) | null;
  private onImageDrop: ((target: ImageDropTarget, payload: ImageDropPayload) => void) | null;
  /** Thumbnail elements in strip order (parallel to `_spreads`). */
  private _thumbDivs: HTMLElement[] = [];
  /** Thumbnails by spread id. A structural edit (insert, remove, reorder)
   *  moves the existing ones and paints only new spreads, so the photos of
   *  untouched spreads aren't reloaded. */
  private _thumbs = new Map<number, Thumb>();
  /** Strip position of each spread id. */
  private _indexById = new Map<number, number>();
  /** Cached spread summaries — refreshed when the strip changes and before
   *  thumbnail repaints, so steady-state redraws never serialize the list. */
  private _spreads: SpreadSummary[] = [];
  private _indicator: HTMLElement;
  /** Strip indices of the spreads being dragged (book order); empty when no
   *  spread drag is in progress. */
  private _dragIndices: number[] = [];
  /** Spreads selected in the strip, by id (Ctrl/Cmd-click toggles, Shift-click
   *  selects a range from `_anchorId`). The current spread is always one of
   *  them; navigating elsewhere selects only the new current spread. */
  private _selected = new Set<number>();
  private _anchorId: number | null = null;
  /** Strip range to select at the next update (after a paste). */
  private _pendingSelect: { first: number; count: number } | null = null;
  /** Thumbnail highlighted as an image-drop re-flow target. */
  private _reflowThumb: HTMLElement | null = null;
  /** Thumbnail repaint throttle: dirty spread ids accumulate here and are
   *  painted at most once per interval (live drags repaint ~7×/s instead of
   *  resolving the full spread to JSON on every animation frame). */
  private _pendingThumbs = new Set<number>();
  private _thumbTimer: number | undefined;
  private _editor!: PhotobookEditor;
  private _renderer!: CanvasRenderer;
  currentIdx = 0;
  /** The image a thumbnail draws for a photo (main.ts: the small proxy, else
   *  the canvas's proxy); thumbnails are at most 160 px tall, so the 800 px
   *  proxy is never needed for them. */
  photo: ((id: string) => HTMLImageElement | ImageBitmap | undefined) | null = null;
  /** Called for a photo a thumbnail needs but `photo` lacks; the owner loads
   *  it (a small proxy) and calls `imageArrived`. */
  onImageMissing: ((id: string) => void) | null = null;
  /** Called with photos thumbnails in view wait for, most wanted first; the
   *  owner loads them before the other missing ones. */
  onImagesWanted: ((ids: string[]) => void) | null = null;
  private _scrollFrame = 0;
  /** Thumbnails painted without some photo: image id → spread ids. */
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
    pageCountLabel: HTMLElement,
    onSwitch: (idx: number) => void,
    onReorder?: (indices: number[], gap: number) => void,
    onImageDrop?: (target: ImageDropTarget, payload: ImageDropPayload) => void,
  ) {
    this.thumbsEl        = thumbsEl;
    this.prevBtn         = prevBtn;
    this.nextBtn         = nextBtn;
    this.addSpreadBtn    = addSpreadBtn;
    this.removeSpreadBtn = removeSpreadBtn;
    this.spreadCountLabel = spreadCountLabel;
    this.pageCountLabel = pageCountLabel;
    this.onSwitch  = onSwitch;
    this.onReorder = onReorder ?? null;
    this.onImageDrop = onImageDrop ?? null;

    prevBtn.addEventListener('click', () => this.onSwitch(this.currentIdx - 1));
    nextBtn.addEventListener('click', () => this.onSwitch(this.currentIdx + 1));

    this._indicator = document.createElement('div');
    this._indicator.className = 'spread-drop-indicator';
    this._indicator.hidden = true;

    // Scrolling the strip brings other thumbnails' photos to the front.
    thumbsEl.addEventListener('scroll', () => {
      if (this._scrollFrame) return;
      this._scrollFrame = requestAnimationFrame(() => {
        this._scrollFrame = 0;
        this._prioritiseVisible();
      });
    }, { passive: true });

    // Two kinds of drag land here: a spread thumbnail being reordered
    // (_dragIndices non-empty) and images from the sidebar / OS, which insert
    // new auto-laid-out spreads at a gap or re-flow the spread under the
    // pointer (middle of a content thumbnail).
    thumbsEl.addEventListener('dragover', (e) => {
      if (this._dragIndices.length > 0) {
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
      if (this._dragIndices.length > 0) {
        const indices = this._dragIndices;
        const gap = this._clampGap(this._hitTestGap(e.clientX), this._reorderRange());
        this._endSpreadDrag();
        // Dropped onto its own place (a contiguous block next to itself): no move.
        const contiguous = indices.every((v, k) => v === indices[0] + k);
        const inPlace = contiguous && gap >= indices[0] && gap <= indices[indices.length - 1] + 1;
        if (!inPlace && this.onReorder) this.onReorder(indices, gap);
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
    const prevIdx = this.currentIdx;
    this.currentIdx = editor.get_current_spread_index();

    // Re-read the spread list only when it changed shape; new spreads (and
    // ones whose size or endpaper side changed) are painted at once.
    const stripChanged = editor.take_strip_changed() || count !== this._thumbDivs.length;
    const painted = stripChanged ? this._syncStrip() : new Set<number>();

    if (this._pendingSelect) {
      const { first, count } = this._pendingSelect;
      this._pendingSelect = null;
      const ids = this._spreads.slice(first, first + count).map(s => s.id);
      if (ids.length > 0) { this._selected = new Set(ids); this._anchorId = ids[0]; }
    }
    // The selection always holds the current spread: navigating elsewhere
    // (buttons, keys, canvas) selects only the new current spread.
    const currentId = this._spreads[this.currentIdx]?.id;
    if (currentId !== undefined && !this._selected.has(currentId)) {
      this._selected = new Set([currentId]);
      this._anchorId = currentId;
    }
    this._paintSelection();
    if (this.currentIdx !== prevIdx || stripChanged) {
      this._revealCurrent();
      this._prioritiseVisible();
    }

    // Spreads whose content changed. Right after a structural edit they are
    // painted with the new ones; otherwise through the throttled repaint.
    const dirty = getDirtySpreadIndices(editor)
      .map(i => this._spreads[i]?.id)
      .filter((id): id is number => id !== undefined && !painted.has(id));
    if (stripChanged) {
      for (const id of dirty) { this._pendingThumbs.delete(id); this._renderThumbnail(id); }
    } else if (dirty.length > 0) {
      for (const id of dirty) this._pendingThumbs.add(id);
      this._scheduleThumbRepaint();
    }

    this.prevBtn.disabled         = this.currentIdx <= 0;
    this.nextBtn.disabled         = this.currentIdx >= count - 1;
    // Keep the remove button always enabled for content spreads so that clicking
    // it at the minimum page count shows an explanation rather than silently doing
    // nothing. The click handler in main.ts routes to the appropriate dialog.
    this.removeSpreadBtn.disabled = this._spreads[this.currentIdx]?.kind !== 'content';
    this.spreadCountLabel.textContent = `${count} spread${count === 1 ? '' : 's'}`;
    const pages = getInteriorPageCount(editor);
    this.pageCountLabel.textContent = `${pages} page${pages === 1 ? '' : 's'}`;
    // Past the print shop's maximum or off its page multiple (both advisory:
    // spreads are added and removed one at a time; preflight reports them too).
    const max = getPageRuleMax(editor);
    const multiple = getPageRuleMultiple(editor);
    const problems: string[] = [];
    if (max > 0 && pages > max) problems.push(`More than the print shop’s maximum of ${max} interior pages`);
    if (multiple > 1 && pages % multiple !== 0) {
      const add = (multiple - pages % multiple) / 2;
      const remove = (pages % multiple) / 2;
      const spreads = (n: number) => `${n} spread${n === 1 ? '' : 's'}`;
      problems.push(`The print shop needs the interior pages in steps of ${multiple}: `
        + `add ${spreads(add)} or delete ${spreads(remove)}`);
    }
    const flagged = problems.length > 0;
    this.spreadCountLabel.classList.toggle('over-limit', flagged);
    this.pageCountLabel.classList.toggle('over-limit', flagged);
    this.spreadCountLabel.title = problems.join('\n');
    this.pageCountLabel.title = flagged ? problems.join('\n') : 'Interior pages (covers not counted)';
  }

  /** Scrolls the strip just enough to show the current spread's thumbnail
   *  (with a neighbour's worth of margin when there is room), so keyboard and
   *  button navigation keep it in view. Scrolls only the strip, never the
   *  page around it. */
  private _revealCurrent(): void {
    const thumb = this._thumbDivs[this.currentIdx];
    if (!thumb) return;
    const strip = this.thumbsEl;
    const s = strip.getBoundingClientRect();
    const t = thumb.getBoundingClientRect();
    const margin = Math.min(t.width / 2, Math.max(0, (s.width - t.width) / 2));
    if (t.left < s.left + margin) {
      strip.scrollLeft -= s.left + margin - t.left;
    } else if (t.right > s.right - margin) {
      strip.scrollLeft += t.right - (s.right - margin);
    }
  }

  /** Move the photos the thumbnails in view (and half a strip either side)
   *  still wait for to the front of the load queue, the current spread's
   *  nearest first, so opening a project at spread 24 or scrolling the strip
   *  fills what is shown before the rest of the book. */
  private _prioritiseVisible(): void {
    if (!this.onImagesWanted || this._waiting.size === 0) return;
    const s = this.thumbsEl.getBoundingClientRect();
    if (s.width === 0) return;
    const lo = s.left - s.width / 2;
    const hi = s.right + s.width / 2;
    // Spread id → distance from the current spread, for thumbnails in range.
    const near = new Map<number, number>();
    this._thumbDivs.forEach((div, i) => {
      const r = div.getBoundingClientRect();
      const id = this._spreads[i]?.id;
      if (id !== undefined && r.right >= lo && r.left <= hi) near.set(id, Math.abs(i - this.currentIdx));
    });
    const wanted: [string, number][] = [];
    for (const [imageId, spreadIds] of this._waiting) {
      let best = Infinity;
      for (const id of spreadIds) best = Math.min(best, near.get(id) ?? Infinity);
      if (best < Infinity) wanted.push([imageId, best]);
    }
    if (wanted.length === 0) return;
    wanted.sort((a, b) => a[1] - b[1]);
    this.onImagesWanted(wanted.map(([id]) => id));
  }

  /** A photo a thumbnail was waiting for is cached now: repaint those thumbnails. */
  imageArrived(id: string): void {
    const spreads = this._waiting.get(id);
    if (!spreads) return;
    this._waiting.delete(id);
    for (const spreadId of spreads) this._pendingThumbs.add(spreadId);
    this._scheduleThumbRepaint();
  }

  /** Ask again for every photo a thumbnail is still waiting for (new photos
   *  became available, so a load that failed may succeed now). */
  retryWaiting(): void {
    for (const id of this._waiting.keys()) this.onImageMissing?.(id);
    this._prioritiseVisible();
  }

  private _awaitImage(id: string, spreadId: number): void {
    let spreads = this._waiting.get(id);
    if (!spreads) this._waiting.set(id, spreads = new Set());
    spreads.add(spreadId);
    this.onImageMissing?.(id);
  }

  /** Re-read the spread list and bring the strip in line with it: keep the
   *  thumbnail of every spread that is still there with the same shape (its
   *  canvas keeps its pixels when moved), create and paint the others, drop
   *  the removed ones. Returns the ids painted. */
  private _syncStrip(): Set<number> {
    this._spreads = getSpreadsInfo(this._editor);
    const count = this._spreads.length;
    const painted = new Set<number>();
    const next = new Map<number, Thumb>();
    const divs: HTMLElement[] = [];
    this._indexById.clear();
    this._spreads.forEach((spread, i) => {
      this._indexById.set(spread.id, i);
      const key = thumbKey(spread);
      let thumb = this._thumbs.get(spread.id);
      if (!thumb || thumb.key !== key) {
        thumb = this._createThumb(spread, key);
        painted.add(spread.id);
      }
      const label = this._spreadLabel(spread, i, count);
      if (thumb.label.textContent !== label) {
        thumb.label.textContent = label;
        thumb.div.title = label;
      }
      next.set(spread.id, thumb);
      divs.push(thumb.div);
    });
    // Forget photos only removed (or replaced) thumbnails were waiting for.
    for (const [imageId, ids] of this._waiting) {
      for (const id of ids) if (next.get(id) !== this._thumbs.get(id)) ids.delete(id);
      if (ids.size === 0) this._waiting.delete(imageId);
    }
    for (const id of painted) this._pendingThumbs.delete(id);
    this._thumbs = next;
    for (const id of this._selected) if (!next.has(id)) this._selected.delete(id);
    if (this._anchorId !== null && !next.has(this._anchorId)) this._anchorId = null;
    const orderChanged = divs.length !== this._thumbDivs.length
      || divs.some((d, i) => d !== this._thumbDivs[i]);
    if (orderChanged) {
      this._thumbDivs = divs;
      this.thumbsEl.replaceChildren(...divs);
    }
    for (const id of painted) this._renderThumbnail(id);
    return painted;
  }

  /** A blank thumbnail for `spread`. Its handlers look up the spread's
   *  current position, so the element survives moves. */
  private _createThumb(spread: SpreadSummary, key: string): Thumb {
    const thumbH = 160;
    // Per-spread aspect: single cover pages are half as wide as spreads.
    const thumbW = Math.round(thumbH * (spread.width_mm / spread.height_mm));
    const div = document.createElement('div');
    div.className = 'spread-thumb';
    div.style.width = Math.round(thumbW / 2) + 'px';

    const canvas = document.createElement('canvas');
    canvas.width  = thumbW;
    canvas.height = thumbH;
    div.appendChild(canvas);

    const label = document.createElement('div');
    label.className = 'spread-label';
    div.appendChild(label);

    const id = spread.id;
    const index = () => this._indexById.get(id) ?? -1;
    div.addEventListener('click', (e) => { const i = index(); if (i >= 0) this._onThumbClick(id, i, e); });

    // Only content spreads are draggable (covers keep their position).
    if (spread.kind === 'content' && this.onReorder) {
      div.draggable = true;
      div.addEventListener('dragstart', (e) => {
        const i = index();
        if (i < 0) { e.preventDefault(); return; }
        // A selected spread drags the whole selection (its content spreads);
        // any other spread drags alone.
        this._dragIndices = this._selected.has(id)
          ? this.selectedIndices().filter(k => this._spreads[k]?.kind === 'content')
          : [i];
        e.dataTransfer!.effectAllowed = 'move';
        e.dataTransfer!.setData('text/plain', this._dragIndices.join(','));
        for (const k of this._dragIndices) this._thumbDivs[k]?.classList.add('dragging');
      });
      div.addEventListener('dragend', () => this._endSpreadDrag());
    }
    return { div, canvas, label, key };
  }

  /** Click on a thumbnail: plain selects only that spread, Ctrl/Cmd toggles
   *  it in the selection, Shift selects the range from the last plain or
   *  Ctrl/Cmd click (added to the selection with Ctrl/Cmd too). The clicked
   *  spread becomes current unless a Ctrl/Cmd-click just deselected it. */
  private _onThumbClick(id: number, idx: number, e: MouseEvent): void {
    const toggle = e.ctrlKey || e.metaKey;
    const anchorIdx = this._anchorId !== null ? (this._indexById.get(this._anchorId) ?? -1) : -1;
    if (e.shiftKey && anchorIdx >= 0) {
      if (!toggle) this._selected.clear();
      const [lo, hi] = anchorIdx < idx ? [anchorIdx, idx] : [idx, anchorIdx];
      for (let k = lo; k <= hi; k++) this._selected.add(this._spreads[k].id);
    } else if (toggle) {
      this._anchorId = id;
      if (this._selected.has(id) && this._selected.size > 1) {
        this._selected.delete(id);
        if (idx === this.currentIdx) {
          // Hand "current" to the nearest spread still selected.
          const rest = this.selectedIndices();
          const next = rest.reduce((a, b) => Math.abs(b - idx) < Math.abs(a - idx) ? b : a);
          this.onSwitch(next);
        }
        this._paintSelection();
        return;
      }
      this._selected.add(id);
    } else {
      this._selected = new Set([id]);
      this._anchorId = id;
    }
    this._paintSelection();
    this.onSwitch(idx);
  }

  /** Select `count` spreads from strip index `first` at the next update
   *  (once the strip holds them). */
  selectAfterUpdate(first: number, count: number): void {
    this._pendingSelect = { first, count };
  }

  /** Strip indices of the selected spreads, in book order (covers included). */
  selectedIndices(): number[] {
    return [...this._selected]
      .map(id => this._indexById.get(id) ?? -1)
      .filter(i => i >= 0)
      .sort((a, b) => a - b);
  }

  private _paintSelection(): void {
    for (let i = 0; i < this._thumbDivs.length; i++) {
      const id = this._spreads[i]?.id;
      this._thumbDivs[i].classList.toggle('active', i === this.currentIdx);
      this._thumbDivs[i].classList.toggle('selected',
        i !== this.currentIdx && id !== undefined && this._selected.has(id));
    }
  }

  private _endSpreadDrag(): void {
    for (const d of this._thumbDivs) d.classList.remove('dragging');
    this._indicator.hidden = true;
    this._dragIndices = [];
  }

  /** Paint queued dirty thumbnails at most once per interval. The spread
   *  summaries are refreshed once per flush (labels/sizes may have changed). */
  private _scheduleThumbRepaint(): void {
    if (this._thumbTimer !== undefined) return;
    this._thumbTimer = window.setTimeout(() => {
      this._thumbTimer = undefined;
      if (this._pendingThumbs.size === 0) return;
      const painted = this._syncStrip();
      const pending = [...this._pendingThumbs].filter(id => !painted.has(id));
      this._pendingThumbs.clear();
      for (const id of pending) this._renderThumbnail(id);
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
      if (clientX >= r.left + edge && clientX <= r.right - edge && this._editor.can_reflow_spread(i)) {
        return { kind: 'reflow', spread: i };
      }
    }
    return { kind: 'insert', at: this._clampGap(this._hitTestGap(clientX), this._insertRange()) };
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

  private _renderThumbnail(spreadId: number): void {
    const thumb = this._thumbs.get(spreadId);
    const spreadIdx = this._indexById.get(spreadId);
    if (!thumb || spreadIdx === undefined) return;
    drawSpreadThumbnail(thumb.canvas, this._editor, this._renderer, spreadIdx, this._spreads[spreadIdx],
      (imageId) => this.photo?.(imageId), (imageId) => this._awaitImage(imageId, spreadId));
  }
}

/** Paint spread `spreadIdx` of `editor` into `canvas` (its full size): page
 *  colours, background photos, frames with the photos `photo` has (`onMissing`
 *  is told of the others; frames without one draw as a grey tone), the
 *  endpaper overlay and the fold. Shared by the footer strip and the
 *  import-spreads dialog, which draws another project's spreads. */
export function drawSpreadThumbnail(
  canvas: HTMLCanvasElement,
  editor: PhotobookEditor,
  renderer: CanvasRenderer,
  spreadIdx: number,
  spread: SpreadSummary | undefined,
  photo: (imageId: string) => HTMLImageElement | ImageBitmap | undefined,
  onMissing: (imageId: string) => void,
  /** True for a photo that can't be loaded: its frame gets a placeholder
   *  instead of the plain loading tone. */
  unavailable?: (imageId: string) => boolean,
): void {
  const ctx = canvas.getContext('2d')!;
  const W = canvas.width, H = canvas.height;

  const kind = spread?.kind ?? 'content';

  // Frames, page colours and background photos, all in px of the whole
  // thumbnail (Rust maps an endpaper's frames onto its printable page).
  // Pure reads — they do not mutate current_spread or selection.
  const renderList = getThumbnailData(editor, spreadIdx, W, H);
  const bgs = getThumbnailBackgrounds(editor, spreadIdx, W, H);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  for (const fill of bgs?.fills ?? []) {
    ctx.fillStyle = fill.color;
    ctx.fillRect(fill.rect.x, fill.rect.y, fill.rect.w, fill.rect.h);
  }

  for (const bg of bgs?.images ?? []) {
    if (bg.opacity <= 0) continue;
    const img = photo(bg.image_id);
    if (!img) { onMissing(bg.image_id); continue; }
    ctx.save();
    ctx.beginPath();
    ctx.rect(bg.clip.x, bg.clip.y, bg.clip.w, bg.clip.h);
    ctx.clip();
    ctx.globalAlpha = Math.min(1, bg.opacity);
    renderer._drawImageCover(ctx, img, bg.rect.x, bg.rect.y, bg.rect.w, bg.rect.h,
      bg.pan_x, bg.pan_y, 'cover', bg.scale, bg.rotation_deg, bg.flip_h, bg.flip_v);
    ctx.restore();
  }

  for (const frame of renderList) {
    const { x, y, w, h } = frame.rect;
    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    const img = frame.image_id ? photo(frame.image_id) : undefined;
    if (img) {
      renderer._drawImageCover(ctx, img, x, y, w, h,
        frame.pan_x, frame.pan_y, frame.object_fit, frame.scale, frame.rotation_deg);
    } else if (frame.image_id && unavailable?.(frame.image_id)) {
      drawPhotoPlaceholder(ctx, x, y, w, h);
    } else {
      if (frame.image_id) onMissing(frame.image_id);
      ctx.fillStyle = 'rgba(70, 70, 70, 0.45)';
      ctx.fillRect(x, y, w, h);
    }
    ctx.restore();
    ctx.strokeStyle = '#aaa';
    ctx.lineWidth = 0.5;
    ctx.strokeRect(x, y, w, h);
  }

  // Non-printable overlay: whatever lies outside the layout window (the
  // blank page of an endpaper spread).
  const win = bgs?.window;
  if (win) {
    ctx.fillStyle = 'rgba(80, 80, 80, 0.35)';
    if (win.x > 0.5) ctx.fillRect(0, 0, win.x, H);
    const right = win.x + win.w;
    if (right < W - 0.5) ctx.fillRect(right, 0, W - right, H);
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

/** A frame whose photo can't be loaded: a light fill with a small picture
 *  glyph (frame, mountain, sun), so it reads as "a photo, not available"
 *  rather than as an empty frame or one still loading. */
function drawPhotoPlaceholder(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  ctx.fillStyle = '#d4d4d4';
  ctx.fillRect(x, y, w, h);
  const size = Math.min(w, h) * 0.4;
  if (size < 6) return;
  const gw = size, gh = size * 0.78;
  const gx = x + (w - gw) / 2, gy = y + (h - gh) / 2;
  ctx.strokeStyle = '#8c8c8c';
  ctx.fillStyle = '#8c8c8c';
  ctx.lineWidth = Math.max(1, size / 14);
  ctx.lineJoin = 'round';
  ctx.strokeRect(gx, gy, gw, gh);
  ctx.beginPath();
  ctx.moveTo(gx, gy + gh);
  ctx.lineTo(gx + gw * 0.38, gy + gh * 0.45);
  ctx.lineTo(gx + gw * 0.62, gy + gh * 0.75);
  ctx.lineTo(gx + gw * 0.78, gy + gh * 0.58);
  ctx.lineTo(gx + gw, gy + gh * 0.85);
  ctx.lineTo(gx + gw, gy + gh);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.arc(gx + gw * 0.74, gy + gh * 0.28, gw * 0.09, 0, Math.PI * 2);
  ctx.fill();
}

/** A spread's thumbnail in the strip. */
interface Thumb {
  div: HTMLElement;
  canvas: HTMLCanvasElement;
  label: HTMLElement;
  /** What the thumbnail's shape depends on besides the spread's content
   *  (`thumbKey`); a change makes a new thumbnail. */
  key: string;
}

/** Thumbnail shape inputs that come from the spread's place in the book, not
 *  its content: kind, size (a cover's width follows the page count) and the
 *  endpaper side. */
function thumbKey(s: SpreadSummary): string {
  return `${s.kind}|${s.width_mm}|${s.height_mm}|${s.endpaper_side ?? ''}`;
}
