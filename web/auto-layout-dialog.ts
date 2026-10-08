// auto-layout-dialog.ts — "Add photos as spreads" dialog, opened when images
// are dropped into the footer strip: between spreads (insert new spreads) or
// onto a spread thumbnail (re-flow: that spread's photos plus the dropped
// ones are laid out afresh; the spread keeps its backgrounds and text, and
// overflow becomes new spreads after it).
//
// Flow: read every photo's proxy (for the aspect ratio and the preview) and
// EXIF capture time, then plan live in Rust (plan_auto_layout) on every
// setting change and draw the planned spreads as mini thumbnails. With "Keep
// faces in frame" on, faces are detected in a worker after loading (cached
// per photo for the session) and the plan is redone with them; Create waits
// for detection. Create hands the plan to main.ts, which inserts it as one
// undo step.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { AutoLayoutImage, AutoLayoutOptions, AutoLayoutPlan, PlanNode, SpreadImage } from './types.js';
import type { ImageDropTarget } from './image-drop.js';
import type { ExifInfo } from './exif.js';
import { planAutoLayout, getSpreadSpacing, getUsedImageIds, getSpreadImages } from './wasm-bridge.js';
import { numInput } from './ui-fields.js';
import { readPrefs, writePrefs, type AutoLayoutPrefs } from './persist.js';
import { cachedFaces, detectFaces, faceDetectionAvailable } from './face-detect.js';

export interface AutoLayoutDialogDeps {
  editor: PhotobookEditor;
  ensureProxy: (id: string) => Promise<ImageBitmap | null>;
  ensureExif: (id: string) => Promise<ExifInfo>;
  /** Insert the plan / re-flow the target spread (one undo step). */
  onApply: (plan: AutoLayoutPlan, target: ImageDropTarget) => void;
}

const DEFAULTS: AutoLayoutPrefs = {
  minPerPage: 1,
  maxPerPage: 4,
  splitEvents: true,
  eventSensitivity: 0.5,
  gapMm: 3,
  marginMm: 10,
  skipUsed: true,
  keepFaces: true,
};

/** Concurrent proxy decodes while reading the dropped photos. */
const LOAD_CONCURRENCY = 4;
/** Longest side of the preview bitmaps kept by the dialog. */
const PREVIEW_PX = 240;
/** CSS height of one preview spread. */
const PREVIEW_SPREAD_H = 96;
const REPLAN_DEBOUNCE_MS = 120;

interface PhotoMeta {
  width: number;
  height: number;
  timestamp: number | null;
  /** Null for a spread photo that could not be read (sized from the editor). */
  preview: ImageBitmap | null;
}

export class AutoLayoutDialog {
  private deps: AutoLayoutDialogDeps;
  private dialog: HTMLDialogElement;
  private summaryEl: HTMLElement;
  private errorEl: HTMLElement;
  private previewEl: HTMLElement;
  private createBtn: HTMLButtonElement;
  private shuffleBtn: HTMLButtonElement;
  private skipRow: HTMLElement;

  private ids: string[] = [];
  private target: ImageDropTarget = { kind: 'insert', at: 0 };
  /** Photos already on the re-flow target: always laid out, never skipped. */
  private fixed = new Map<string, SpreadImage>();
  private titleEl: HTMLElement;
  private meta = new Map<string, PhotoMeta>();
  private used = new Set<string>();
  private plan: AutoLayoutPlan | null = null;
  private seed = 0;
  private loading = false;
  private detecting = false;
  private faceStatusEl: HTMLElement;
  /** Bumped on every open/close so stale async loads drop their results. */
  private session = 0;
  private replanTimer: number | undefined;

  constructor(deps: AutoLayoutDialogDeps) {
    this.deps = deps;
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'auto-layout-dialog';
    this.dialog.innerHTML = `
      <div class="al-header">
        <h2 class="al-title"></h2>
        <button class="al-close docs-close" title="Close">&#x2715;</button>
      </div>
      <div class="al-body">
        <div class="al-settings">
          <div class="al-section-label">Photos per page</div>
          <div class="bm-grid">
            <div class="bm-field"><label>Min</label>${numInput('min="1" max="9" step="1" data-field="min"')}</div>
            <div class="bm-field"><label>Max</label>${numInput('min="1" max="9" step="1" data-field="max"')}</div>
          </div>

          <div class="al-section-label">Events</div>
          <label class="al-check"><input type="checkbox" data-field="split-events" /> New page per event</label>
          <div class="al-indent al-range">
            <span>Fewer</span>
            <input type="range" min="0" max="1" step="0.05" data-field="event-sensitivity"
                   title="How readily a pause in shooting starts a new event" />
            <span>More</span>
          </div>
          <p class="al-hint al-indent">Events are found from pauses that stand out from the shooting pace around them.</p>

          <div class="al-section-label">Spacing (mm)</div>
          <div class="bm-grid">
            <div class="bm-field"><label>Gap</label>${numInput('min="0" max="50" step="0.5" data-field="gap"')}</div>
            <div class="bm-field"><label>Page margin</label>${numInput('min="0" max="60" step="0.5" data-field="margin"')}</div>
          </div>
          <p class="al-hint">Margin 0 = photos bleed off the page edge.</p>

          <div class="al-section-label">Faces</div>
          <label class="al-check"><input type="checkbox" data-field="keep-faces" /> Keep faces in frame</label>
          <p class="al-hint al-faces-status"></p>

          <label class="al-check al-skip"><input type="checkbox" data-field="skip-used" /> <span class="al-skip-label"></span></label>
        </div>
        <div class="al-preview-col">
          <div class="al-summary"></div>
          <div class="al-preview"></div>
          <div class="al-error" hidden></div>
        </div>
      </div>
      <div class="al-actions">
        <button class="al-shuffle" title="Try a different arrangement"><i class="ti ti-arrows-shuffle"></i> Shuffle</button>
        <span class="al-spacer"></span>
        <button class="al-cancel">Cancel</button>
        <button class="al-create btn-confirm">Create spreads</button>
      </div>
    `;
    document.body.appendChild(this.dialog);

    this.summaryEl  = this.dialog.querySelector('.al-summary')!;
    this.errorEl    = this.dialog.querySelector('.al-error')!;
    this.previewEl  = this.dialog.querySelector('.al-preview')!;
    this.createBtn  = this.dialog.querySelector('.al-create')!;
    this.titleEl    = this.dialog.querySelector('.al-title')!;
    this.shuffleBtn = this.dialog.querySelector('.al-shuffle')!;
    this.skipRow    = this.dialog.querySelector('.al-skip')!;
    this.faceStatusEl = this.dialog.querySelector('.al-faces-status')!;

    this.dialog.querySelector('.al-close')!.addEventListener('click', () => this.close());
    this.dialog.querySelector('.al-cancel')!.addEventListener('click', () => this.close());
    this.dialog.addEventListener('close', () => this._teardown());
    this.shuffleBtn.addEventListener('click', () => {
      this.seed = 1 + Math.floor(Math.random() * 0x7fffffff);
      this._replan();
    });
    this.createBtn.addEventListener('click', () => this._create());
    for (const el of this.dialog.querySelectorAll<HTMLInputElement>('.al-settings input')) {
      el.addEventListener('input', () => this._scheduleReplan());
      el.addEventListener('change', () => this._scheduleReplan());
    }
    this._input('keep-faces').addEventListener('change', () => {
      if (this._input('keep-faces').checked) void this._detectFaces(this.session);
      else this._updateFaceStatus(null);
    });
  }

  /** Open for dropped `ids` and `target`. Spacing is prefilled from the
   *  re-flowed spread, else the neighbouring spread when it holds photos,
   *  else last-used. */
  async open(ids: string[], target: ImageDropTarget): Promise<void> {
    const session = ++this.session;
    this.target = target;
    const editor = this.deps.editor;
    const reflow = target.kind === 'reflow';
    this.fixed = new Map(reflow ? getSpreadImages(editor, target.spread).map(im => [im.id, im]) : []);
    this.ids = [...new Set([...this.fixed.keys(), ...ids])];
    this.plan = null;
    this.seed = 0;
    this.used = getUsedImageIds(editor);
    this.titleEl.textContent = reflow ? `Re-lay out Spread ${target.spread}` : 'Add photos as new spreads';
    this.createBtn.textContent = reflow ? 'Re-lay out spread' : 'Create spreads';

    const prefs = { ...DEFAULTS, ...readPrefs().autoLayout };
    const spacing = this._prefillSpacing(target);
    if (spacing) { prefs.gapMm = spacing.gap_mm; prefs.marginMm = spacing.margin_mm; }
    this._writeSettings(prefs);

    const usedCount = this.ids.filter(id => !this.fixed.has(id) && this.used.has(id)).length;
    this.skipRow.hidden = usedCount === 0;
    this.skipRow.querySelector('.al-skip-label')!.textContent =
      `Skip ${usedCount} photo${usedCount === 1 ? '' : 's'} already in the book`;

    this.previewEl.innerHTML = '';
    this._setError(null);
    this._updateFaceStatus(null);
    if (!this.dialog.open) this.dialog.showModal();
    await this._loadPhotos(session);
    if (session !== this.session) return;
    this._replan();
    if (this._input('keep-faces').checked) await this._detectFaces(session);
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }

  // -------------------------------------------------------------------------
  // Loading
  // -------------------------------------------------------------------------

  /** Decode proxies + read capture times for every photo not yet known. */
  private async _loadPhotos(session: number): Promise<void> {
    const todo = this.ids.filter(id => !this.meta.has(id));
    if (todo.length === 0) return;
    this.loading = true;
    this._updateButtons();
    let done = this.ids.length - todo.length;
    const total = this.ids.length;
    this.summaryEl.textContent = `Reading photos… ${done} / ${total}`;

    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < todo.length && session === this.session) {
        const id = todo[next++];
        try {
          const proxy = await this.deps.ensureProxy(id);
          if (proxy && session === this.session) {
            const exif = await this.deps.ensureExif(id);
            const scale = Math.min(1, PREVIEW_PX / Math.max(proxy.width, proxy.height));
            const preview = await createImageBitmap(proxy, {
              resizeWidth: Math.max(1, Math.round(proxy.width * scale)),
              resizeHeight: Math.max(1, Math.round(proxy.height * scale)),
              resizeQuality: 'medium',
            });
            if (session !== this.session) { preview.close(); return; }
            this.meta.set(id, {
              width: proxy.width,
              height: proxy.height,
              timestamp: exif.timestamp?.getTime() ?? null,
              preview,
            });
          }
        } catch (err) {
          console.warn('auto-layout: could not read', id, err);
        }
        // A spread photo must survive the re-flow even when its file is gone:
        // lay it out from the editor's registered size (else 3:2).
        const f = this.fixed.get(id);
        if (f && !this.meta.has(id) && session === this.session) {
          const known = f.width > 0 && f.height > 0;
          this.meta.set(id, { width: known ? f.width : 3, height: known ? f.height : 2, timestamp: null, preview: null });
        }
        done++;
        if (session === this.session) this.summaryEl.textContent = `Reading photos… ${done} / ${total}`;
      }
    };
    await Promise.all(Array.from({ length: LOAD_CONCURRENCY }, worker));
    if (session === this.session) {
      this.loading = false;
      this._updateButtons();
    }
  }

  /** Detect faces in every loaded photo not yet in the session cache, then
   *  replan with them. Runs one photo at a time (the worker is serial). */
  private async _detectFaces(session: number): Promise<void> {
    if (this.detecting || this.loading) return;
    const todo = [...this.meta.keys()].filter(id => cachedFaces(id) === undefined);
    if (todo.length === 0 || !faceDetectionAvailable()) {
      this._updateFaceStatus(null);
      return;
    }
    this.detecting = true;
    this._updateButtons();
    let done = 0;
    this._updateFaceStatus(`Detecting faces… 0 / ${todo.length}`);
    for (const id of todo) {
      if (session !== this.session || !this._input('keep-faces').checked) break;
      try {
        const proxy = await this.deps.ensureProxy(id);
        if (proxy && (await detectFaces(id, proxy)) === null) break; // unavailable
      } catch (err) {
        console.warn('auto-layout: face detection failed for', id, err);
      }
      done++;
      if (session === this.session) this._updateFaceStatus(`Detecting faces… ${done} / ${todo.length}`);
    }
    if (session !== this.session) return;
    this.detecting = false;
    this._updateFaceStatus(null);
    this._replan();
  }

  /** Show `progress`, or (null) a summary of what detection found. */
  private _updateFaceStatus(progress: string | null): void {
    const el = this.faceStatusEl;
    if (progress !== null) { el.textContent = progress; return; }
    if (!this._input('keep-faces').checked) { el.textContent = 'Photos are centred.'; return; }
    if (!faceDetectionAvailable()) { el.textContent = 'Face detection is unavailable; photos are centred.'; return; }
    let faces = 0, photos = 0, known = 0;
    for (const id of this.meta.keys()) {
      const f = cachedFaces(id);
      if (f === undefined) continue;
      known++;
      if (f.length > 0) { photos++; faces += f.length; }
    }
    el.textContent = known === 0 ? ''
      : `${faces} face${faces === 1 ? '' : 's'} found in ${photos} photo${photos === 1 ? '' : 's'}.`;
  }

  private _teardown(): void {
    this.session++;
    this.loading = false;
    this.detecting = false;
    clearTimeout(this.replanTimer);
    for (const m of this.meta.values()) m.preview?.close();
    this.meta.clear();
    this.previewEl.innerHTML = '';
    this.plan = null;
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  private _input(field: string): HTMLInputElement {
    return this.dialog.querySelector<HTMLInputElement>(`[data-field="${field}"]`)!;
  }

  private _num(field: string, fallback: number): number {
    const v = parseFloat(this._input(field).value);
    return Number.isFinite(v) ? v : fallback;
  }

  private _readSettings(): AutoLayoutPrefs {
    const min = Math.round(Math.min(9, Math.max(1, this._num('min', DEFAULTS.minPerPage))));
    const max = Math.round(Math.min(9, Math.max(1, this._num('max', DEFAULTS.maxPerPage))));
    return {
      minPerPage: Math.min(min, max),
      maxPerPage: Math.max(min, max),
      splitEvents: this._input('split-events').checked,
      eventSensitivity: Math.min(1, Math.max(0, this._num('event-sensitivity', DEFAULTS.eventSensitivity))),
      gapMm: Math.max(0, this._num('gap', DEFAULTS.gapMm)),
      marginMm: Math.max(0, this._num('margin', DEFAULTS.marginMm)),
      skipUsed: this._input('skip-used').checked,
      keepFaces: this._input('keep-faces').checked,
    };
  }

  private _writeSettings(p: AutoLayoutPrefs): void {
    this._input('min').value = String(p.minPerPage);
    this._input('max').value = String(p.maxPerPage);
    this._input('split-events').checked = p.splitEvents;
    this._input('event-sensitivity').value = String(p.eventSensitivity);
    this._input('gap').value = String(p.gapMm);
    this._input('margin').value = String(p.marginMm);
    this._input('skip-used').checked = p.skipUsed;
    this._input('keep-faces').checked = p.keepFaces;
  }

  /** Spacing to prefill: the re-flowed spread's own (else a neighbour's), or
   *  for an insert the spread just before the gap (or just after, at the
   *  start of the book) — only from spreads that were actually designed. */
  private _prefillSpacing(target: ImageDropTarget): { gap_mm: number; margin_mm: number } | null {
    const count = this.deps.editor.get_spread_count();
    const candidates = target.kind === 'reflow'
      ? [target.spread, target.spread - 1, target.spread + 1]
      : [target.at - 1, target.at];
    for (const idx of candidates) {
      if (idx < 0 || idx >= count) continue;
      const s = getSpreadSpacing(this.deps.editor, idx);
      if (s.has_images) return s;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Planning
  // -------------------------------------------------------------------------

  private _scheduleReplan(): void {
    this._input('event-sensitivity').disabled = !this._input('split-events').checked;
    clearTimeout(this.replanTimer);
    this.replanTimer = window.setTimeout(() => this._replan(), REPLAN_DEBOUNCE_MS);
  }

  private _replan(): void {
    if (this.loading || !this.dialog.open) return;
    const s = this._readSettings();
    this._input('event-sensitivity').disabled = !s.splitEvents;

    const images: AutoLayoutImage[] = [];
    for (const id of this.ids) {
      const m = this.meta.get(id);
      if (!m || (s.skipUsed && !this.fixed.has(id) && this.used.has(id))) continue;
      const faces = s.keepFaces ? cachedFaces(id) ?? [] : [];
      images.push({ id, width: m.width, height: m.height, timestamp_ms: m.timestamp, faces });
    }
    const unreadable = this.ids.length - this.meta.size;

    if (images.length === 0) {
      this.plan = null;
      this.previewEl.innerHTML = '';
      this.summaryEl.textContent = unreadable === this.ids.length
        ? 'None of the dropped photos could be read.'
        : 'All dropped photos are already in the book.';
      this._setError(null);
      this._updateButtons();
      return;
    }

    const options: AutoLayoutOptions = {
      min_per_page: s.minPerPage,
      max_per_page: s.maxPerPage,
      event_sensitivity: s.splitEvents ? s.eventSensitivity : null,
      gap_mm: s.gapMm,
      margin_mm: s.marginMm,
      seed: this.seed,
    };
    const reflow = this.target.kind === 'reflow';
    this.plan = planAutoLayout(this.deps.editor, { images, options, replace_spreads: reflow ? 1 : 0 });
    if (!this.plan) {
      this.summaryEl.textContent = '';
      this._setError('Could not plan a layout for these photos.');
      this._updateButtons();
      return;
    }

    const p = this.plan;
    const pages = p.pages.length;
    const blank = p.pages.filter(pg => !pg.root).length;
    let summary = `${p.image_count} photo${p.image_count === 1 ? '' : 's'}`;
    if (s.splitEvents) summary += ` · ${p.event_count} event${p.event_count === 1 ? '' : 's'}`;
    summary += ` → ${pages} page${pages === 1 ? '' : 's'}`;
    if (reflow) {
      const extra = p.spread_count - 1;
      if (extra > 0) summary += ` (this spread + ${extra} new)`;
    } else {
      summary += ` (${p.spread_count} spread${p.spread_count === 1 ? '' : 's'})`;
    }
    if (blank > 0) summary += ` · ${blank} blank`;
    if (unreadable > 0) summary += ` · ${unreadable} unreadable skipped`;
    if (s.keepFaces && !this.detecting && p.face_cut_count > 0) {
      summary += ` · ${p.face_cut_count} photo${p.face_cut_count === 1 ? '' : 's'} crop a face`;
    }
    this.summaryEl.textContent = summary;

    this._setError(p.fits_page_limit ? null
      : 'This exceeds the print shop’s maximum page count. Allow more photos per page, or drop fewer photos.');
    this._renderPreview(p);
    this._updateButtons();
  }

  private _setError(msg: string | null): void {
    this.errorEl.hidden = msg === null;
    this.errorEl.textContent = msg ?? '';
  }

  private _updateButtons(): void {
    const waitFaces = this.detecting && this._input('keep-faces').checked;
    const ok = !this.loading && !waitFaces && this.plan !== null && this.plan.fits_page_limit && this.plan.pages.length > 0;
    this.createBtn.disabled = !ok;
    this.shuffleBtn.disabled = this.loading || this.plan === null;
  }

  private _create(): void {
    if (!this.plan || !this.plan.fits_page_limit) return;
    writePrefs({ autoLayout: this._readSettings() });
    const plan = this.plan;
    const target = this.target;
    this.close();
    this.deps.onApply(plan, target);
  }

  // -------------------------------------------------------------------------
  // Preview
  // -------------------------------------------------------------------------

  private _renderPreview(plan: AutoLayoutPlan): void {
    const dpr = window.devicePixelRatio || 1;
    const pageW = plan.page_w_mm, pageH = plan.page_h_mm;
    const cssH = PREVIEW_SPREAD_H;
    const cssW = Math.round(cssH * (2 * pageW) / pageH);
    const k = (cssH * dpr) / pageH; // px per mm

    this.previewEl.innerHTML = '';
    for (let s = 0; s * 2 < plan.pages.length; s++) {
      const fig = document.createElement('figure');
      fig.className = 'al-spread';
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      for (let side = 0; side < 2; side++) {
        const page = plan.pages[s * 2 + side];
        const ox = side * pageW * k;
        if (!page?.root) {
          ctx.fillStyle = '#e6e6e6';
          ctx.fillRect(ox, 0, pageW * k, pageH * k);
          continue;
        }
        ctx.save();
        // Clip to the page trim: full-bleed cells extend into the bleed.
        ctx.beginPath();
        ctx.rect(ox, 0, pageW * k, pageH * k);
        ctx.clip();
        this._drawNode(ctx, page.root, ox, k);
        ctx.restore();
      }

      ctx.strokeStyle = 'rgba(0,0,0,0.25)';
      ctx.setLineDash([3 * dpr, 3 * dpr]);
      ctx.beginPath();
      ctx.moveTo(canvas.width / 2, 0);
      ctx.lineTo(canvas.width / 2, canvas.height);
      ctx.stroke();

      const cap = document.createElement('figcaption');
      const events = [...new Set(plan.pages.slice(s * 2, s * 2 + 2).filter(p => p.root).map(p => p.event + 1))];
      const name = this.target.kind === 'reflow'
        ? (s === 0 ? `Spread ${this.target.spread}` : `New spread ${s}`)
        : `Spread ${s + 1}`;
      cap.textContent = name + (plan.event_count > 1 && events.length ? ` · event ${events.join('/')}` : '');
      fig.append(canvas, cap);
      this.previewEl.appendChild(fig);
    }
  }

  private _drawNode(ctx: CanvasRenderingContext2D, node: PlanNode, ox: number, k: number): void {
    if (node.type === 'split') {
      for (const c of node.children) this._drawNode(ctx, c, ox, k);
      return;
    }
    const x = ox + node.rect.x * k, y = node.rect.y * k;
    const w = node.rect.w * k, h = node.rect.h * k;
    const img = this.meta.get(node.image_id)?.preview;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    if (img) {
      // Same cover/pan maths as the canvas renderer (rotation 0, scale 1).
      const s = Math.max(w / img.width, h / img.height);
      const sw = img.width * s, sh = img.height * s;
      ctx.drawImage(img, x - (sw - w) * node.pan_x, y - (sh - h) * node.pan_y, sw, sh);
    } else {
      ctx.fillStyle = '#999';
      ctx.fillRect(x, y, w, h);
    }
    ctx.restore();
  }
}
