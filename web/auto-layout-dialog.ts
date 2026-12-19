// auto-layout-dialog.ts — "Add photos as spreads" dialog, opened when images
// are dropped into the footer strip: between spreads (insert new spreads) or
// onto a spread thumbnail (re-flow: that spread's photos plus the dropped
// ones are laid out afresh; the spread keeps its backgrounds and text, and
// overflow becomes new spreads after it).
//
// Flow: read every photo's proxy (for the aspect ratio and the preview) and
// EXIF capture time, then plan live in Rust (plan_auto_layout) on every
// setting change and draw the planned spreads as mini thumbnails. Event
// splitting, smart framing and library layouts are always on (fixed
// settings below): each photo is analysed in a worker after loading —
// detected faces plus the salient main subject, cached per photo for the
// session — and the plan is redone with them; Create waits for the analysis.
// Library page layouts (layout-library.ts) compete with generated ones.
// "One photo per series" signs every photo while loading (similarity.ts) and
// lays out only the best photo of each series of near-identical ones.
// Create hands the plan to main.ts, which inserts it as one undo step.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { AutoLayoutImage, AutoLayoutOptions, AutoLayoutPlan, PlanNode, SimilarGroup, SimilarityLevel, SpreadImage } from './types.js';
import type { ImageDropTarget } from './image-drop.js';
import type { ExifInfo } from './exif.js';
import { planAutoLayout, getSpreadSpacing, getUsedImageIds, getSpreadImages } from './wasm-bridge.js';
import { numInput } from './ui-fields.js';
import { readPrefs, writePrefs, type AutoLayoutPrefs } from './persist.js';
import { cachedAnalysis, analyzePhoto, analysisAvailable } from './face-detect.js';
import { allLayouts, isPlainLayout, onLayoutsChanged } from './layout-library.js';
import { cachedSignature, signPhotoBitmap, groupSimilar, similarityAvailable, SIMILARITY_LEVELS } from './similarity.js';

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
  gapMm: 3,
  marginMm: 10,
  skipUsed: true,
  onePerSeries: false,
  seriesLevel: 'similar',
};

/** Event clustering sensitivity (0 fewer … 1 more events). 0.25 is the best
 *  trade-off on synthetic photo years (`eval_event_clustering` in
 *  auto_layout.rs): it keeps same-day occasions apart (~95%) while rarely
 *  splitting one party at a lull; 0.5 split most parties. */
const EVENT_SENSITIVITY = 0.25;
/** How strongly library layouts win over generated ones (0..1). */
const LIBRARY_PREFERENCE = 0.5;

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
  /** Last grouping, reused while its inputs (level, photos, faces) are unchanged. */
  private seriesCache: { key: string; groups: SimilarGroup[] } | null = null;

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

          <div class="al-section-label">Spacing (mm)</div>
          <div class="bm-grid">
            <div class="bm-field"><label>Gap</label>${numInput('min="0" max="50" step="0.5" data-field="gap"')}</div>
            <div class="bm-field"><label>Page margin</label>${numInput('min="0" max="60" step="0.5" data-field="margin"')}</div>
          </div>
          <p class="al-hint">Margin 0 = photos bleed off the page edge.</p>

          <label class="al-check al-skip"><input type="checkbox" data-field="skip-used" /> <span class="al-skip-label"></span></label>
          <label class="al-check al-series" title="Of photos that are near-identical, lay out only the sharpest one">
            <input type="checkbox" data-field="one-per-series" /> One photo per series
          </label>
          <select class="al-series-level" data-field="series-level" aria-label="How similar photos must be">
            ${SIMILARITY_LEVELS.map(l => `<option value="${l.value}" title="${l.hint}">${l.label}</option>`).join('')}
          </select>
        </div>
        <div class="al-preview-col">
          <div class="al-summary"></div>
          <div class="al-hint al-faces-status"></div>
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
    for (const el of this.dialog.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.al-settings input, .al-settings select')) {
      el.addEventListener('input', () => this._scheduleReplan());
      el.addEventListener('change', () => this._scheduleReplan());
    }
    onLayoutsChanged(() => {
      if (this.dialog.open) this._scheduleReplan();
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
    await this._detectFaces(session);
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
            // Cheap (a 384 px copy in a worker); only used by "One photo per series".
            if (cachedSignature(id) === undefined && similarityAvailable()) await signPhotoBitmap(id, proxy);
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

  /** Analyse (faces + main subject) every loaded photo not yet in the
   *  session cache, then replan with the results. Runs one photo at a time
   *  (the worker is serial). */
  private async _detectFaces(session: number): Promise<void> {
    if (this.detecting || this.loading) return;
    const todo = [...this.meta.keys()].filter(id => cachedAnalysis(id) === undefined);
    if (todo.length === 0 || !analysisAvailable()) {
      this._updateFaceStatus(null);
      return;
    }
    this.detecting = true;
    this._updateButtons();
    let done = 0;
    this._updateFaceStatus(`Analysing photos… 0 / ${todo.length}`);
    for (const id of todo) {
      if (session !== this.session) break;
      try {
        const proxy = await this.deps.ensureProxy(id);
        if (proxy && (await analyzePhoto(id, proxy)) === null) break; // unavailable
      } catch (err) {
        console.warn('auto-layout: photo analysis failed for', id, err);
      }
      done++;
      if (session === this.session) this._updateFaceStatus(`Analysing photos… ${done} / ${todo.length}`);
    }
    if (session !== this.session) return;
    this.detecting = false;
    this._updateFaceStatus(null);
    this._replan();
  }

  /** Show analysis `progress`; null clears the line once analysis is done. */
  private _updateFaceStatus(progress: string | null): void {
    this.faceStatusEl.textContent = progress ?? '';
  }

  private _teardown(): void {
    this.session++;
    this.loading = false;
    this.detecting = false;
    clearTimeout(this.replanTimer);
    for (const m of this.meta.values()) m.preview?.close();
    this.meta.clear();
    this.seriesCache = null;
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
      gapMm: Math.max(0, this._num('gap', DEFAULTS.gapMm)),
      marginMm: Math.max(0, this._num('margin', DEFAULTS.marginMm)),
      skipUsed: this._input('skip-used').checked,
      onePerSeries: this._input('one-per-series').checked,
      seriesLevel: this._seriesSelect().value as SimilarityLevel,
    };
  }

  private _seriesSelect(): HTMLSelectElement {
    return this.dialog.querySelector<HTMLSelectElement>('[data-field="series-level"]')!;
  }

  private _writeSettings(p: AutoLayoutPrefs): void {
    this._input('min').value = String(p.minPerPage);
    this._input('max').value = String(p.maxPerPage);
    this._input('gap').value = String(p.gapMm);
    this._input('margin').value = String(p.marginMm);
    this._input('skip-used').checked = p.skipUsed;
    this._input('one-per-series').checked = p.onePerSeries;
    this._seriesSelect().value = p.seriesLevel;
    this._seriesSelect().disabled = !p.onePerSeries;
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
    clearTimeout(this.replanTimer);
    this.replanTimer = window.setTimeout(() => this._replan(), REPLAN_DEBOUNCE_MS);
  }

  private _replan(): void {
    if (this.loading || !this.dialog.open) return;
    const s = this._readSettings();
    this._seriesSelect().disabled = !s.onePerSeries;
    const skipped = (id: string) => s.skipUsed && !this.fixed.has(id) && this.used.has(id);
    const similar = s.onePerSeries ? this._similarToDrop(s.seriesLevel, skipped) : new Set<string>();

    const images: AutoLayoutImage[] = [];
    for (const id of this.ids) {
      const m = this.meta.get(id);
      if (!m || skipped(id) || similar.has(id)) continue;
      const a = cachedAnalysis(id);
      images.push({ id, width: m.width, height: m.height, timestamp_ms: m.timestamp, faces: a?.faces ?? [], subject: a?.subject ?? null });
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
      event_sensitivity: EVENT_SENSITIVITY,
      gap_mm: s.gapMm,
      margin_mm: s.marginMm,
      seed: this.seed,
      // Plain tilings only: the planner knows nothing of white space or tilt.
      templates: allLayouts()
        .filter(l => isPlainLayout(l) && l.cells.length >= s.minPerPage && l.cells.length <= s.maxPerPage)
        .map(({ id, cells }) => ({ id, cells: cells.map(({ x, y, w, h }) => ({ x, y, w, h })) })),
      generated: true,
      library_preference: LIBRARY_PREFERENCE,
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
    summary += ` · ${p.event_count} event${p.event_count === 1 ? '' : 's'}`;
    summary += ` → ${pages} page${pages === 1 ? '' : 's'}`;
    if (reflow) {
      const extra = p.spread_count - 1;
      if (extra > 0) summary += ` (this spread + ${extra} new)`;
    } else {
      summary += ` (${p.spread_count} spread${p.spread_count === 1 ? '' : 's'})`;
    }
    if (blank > 0) summary += ` · ${blank} blank`;
    if (similar.size > 0) summary += ` · ${similar.size} similar left out`;
    if (unreadable > 0) summary += ` · ${unreadable} unreadable skipped`;
    if (!this.detecting && p.face_cut_count > 0) {
      summary += ` · ${p.face_cut_count} photo${p.face_cut_count === 1 ? '' : 's'} crop a face`;
    }
    this.summaryEl.textContent = summary;

    // The maximum is advisory: the book may pass it (the footer counts turn red).
    this._setError(p.fits_page_limit ? null
      : 'This takes the book past the print shop’s maximum page count. Allow more photos per page, or drop fewer photos, to stay within it.');
    this._renderPreview(p);
    this._updateButtons();
  }

  /** Photos to leave out as near-duplicates: each series keeps its best
   *  photo, unless the series is already represented, by a photo of the
   *  re-flowed spread or (when skipped) one already in the book. Spread
   *  photos are never left out. Photos `skipped` anyway are not counted. */
  private _similarToDrop(level: SimilarityLevel, skipped: (id: string) => boolean): Set<string> {
    const items = this.ids.flatMap(id => {
      const m = this.meta.get(id);
      return m ? [{ id, t: m.timestamp, faces: cachedAnalysis(id)?.faces.length ?? null }] : [];
    });
    const key = `${level}|${items.map(it => `${it.id}:${it.faces ?? '-'}`).join('/')}`;
    if (this.seriesCache?.key !== key) this.seriesCache = { key, groups: groupSimilar(level, items) };
    const drop = new Set<string>();
    for (const g of this.seriesCache.groups) {
      const represented = g.ids.some(id => this.fixed.has(id) || skipped(id));
      const keep = represented ? null : g.ids[0];
      for (const id of g.ids) {
        if (id !== keep && !this.fixed.has(id) && !skipped(id)) drop.add(id);
      }
    }
    return drop;
  }

  private _setError(msg: string | null): void {
    this.errorEl.hidden = msg === null;
    this.errorEl.textContent = msg ?? '';
  }

  private _updateButtons(): void {
    const ok = !this.loading && !this.detecting && this.plan !== null && this.plan.pages.length > 0;
    this.createBtn.disabled = !ok;
    this.shuffleBtn.disabled = this.loading || this.plan === null;
  }

  private _create(): void {
    if (!this.plan) return;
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
    if (node.type !== 'leaf') {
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
