// import-spreads-dialog.ts — "Import spreads…": copy content spreads from
// another project file into this one.
//
// The source project is loaded into a throwaway PhotobookEditor only to list
// and draw its spreads; Rust (`import_spreads`, editor_import.rs) does the
// copy itself: fresh spread and text ids, endpaper spreads widened to two
// pages, text fitted to a different page size, one undo step.
//
// Photos are mapped into this project by `resolveSourcePhotos`
// (photo-folders.ts), from the source project's remembered folders.
// The thumbnails draw those photos too: each one found on disk is decoded
// small (PHOTO_PX) in the sidebar's decode worker, a few at a time in spread
// order, and only the thumbnails waiting for it are repainted. A photo that
// can't be loaded (not found, unreadable, or no known source folder) gets the
// "missing" placeholder (red); one still loading, the hourglass.

import { PhotobookEditor } from './pkg/photobook_core.js';
import type { ImportSpreadsRequest, SpreadSummary } from './types.js';
import { getPageSizeMm, getSpreadsInfo, getSpreadsImageIds, getUsedImageIds } from './wasm-bridge.js';
import { drawSpreadThumbnail } from './footer.js';
import type { CanvasRenderer } from './canvas.js';
import { isAbsoluteImageId } from './desktop.js';
import { resolveSourcePhotos, type PhotoFolders, type SourcePhotos } from './photo-folders.js';

/** Thumbnail height in the picker, px (canvas resolution; CSS scales it). */
const THUMB_H = 120;
/** Longest side of the photos decoded for the thumbnails, px. */
const PHOTO_PX = 240;
/** Photos decoded at once for the thumbnails. */
const LOAD_CONCURRENCY = 4;

/** A project file read for import. */
export interface ImportSource {
  documentJson: string;
  name: string;
  /** The source project's photo folders this browser remembers. */
  folders: PhotoFolders;
  /** The source file's `photos` (photo-meta.ts), as read. */
  photos?: unknown;
}

type InsertWhere = 'after' | 'start' | 'end';

export interface ImportSpreadsDeps {
  editor: PhotobookEditor;
  renderer: CanvasRenderer;
  /** This project's photo folders (its own is the one open in the sidebar). */
  photoFolders: () => PhotoFolders;
  /** Decode a photo file with its longest side ≤ `maxSide` (caller closes it). */
  decodePhoto: (blob: Blob, maxSide: number) => Promise<ImageBitmap>;
  /** Run the import; returns false when it failed (the dialog stays open). */
  onImport: (source: ImportSource, request: ImportSpreadsRequest, photos: SourcePhotos) => boolean;
}

export class ImportSpreadsDialog {
  private deps: ImportSpreadsDeps;
  private dialog: HTMLDialogElement;
  private title: HTMLElement;
  private grid: HTMLElement;
  private warning: HTMLElement;
  private whereSel: HTMLSelectElement;
  private coloursBox: HTMLInputElement;
  private backgroundsBox: HTMLInputElement;
  private textBox: HTMLInputElement;
  private allBtn: HTMLButtonElement;
  private importBtn: HTMLButtonElement;
  private source: ImportSource | null = null;
  private preview: PhotobookEditor | null = null;
  private spreads: SpreadSummary[] = [];
  private selected = new Set<number>();
  private photos: Promise<SourcePhotos> | null = null;
  /** `photos` once resolved, for drawing. */
  private resolved: SourcePhotos | null = null;
  /** Photos decoded for the thumbnails, by new id; closed on release. */
  private bitmaps = new Map<string, ImageBitmap>();
  /** Spread ids whose thumbnail waits for each photo (new id). */
  private waiting = new Map<string, Set<number>>();
  /** Photos to decode, in thumbnail order; `queued` also holds those loading or done. */
  private queue: string[] = [];
  private queued = new Set<string>();
  /** Photos (new ids) whose file couldn't be read or decoded. */
  private failed = new Set<string>();
  private loading = 0;
  /** Thumbnails to repaint at the next frame (spread ids). */
  private repaint = new Set<number>();
  private repaintFrame = 0;

  constructor(deps: ImportSpreadsDeps) {
    this.deps = deps;
    const d = document.createElement('dialog');
    d.className = 'confirm-dialog import-spreads-dialog';
    d.innerHTML = `
      <h3 class="export-title">Import spreads</h3>
      <p class="import-hint">Click the spreads to import. Covers can’t be imported.</p>
      <div class="import-grid" role="listbox" aria-multiselectable="true"></div>
      <p class="import-warning" hidden></p>
      <div class="import-options">
        <label class="export-field">Insert
          <select class="import-where">
            <option value="after">After the current spread</option>
            <option value="start">At the start of the book</option>
            <option value="end">At the end of the book</option>
          </select>
        </label>
        <label><input type="checkbox" class="import-colours" checked> Page colours</label>
        <label><input type="checkbox" class="import-backgrounds" checked> Background photos</label>
        <label><input type="checkbox" class="import-text" checked> Text</label>
      </div>
      <div class="confirm-dialog-actions">
        <button class="import-all">Select all</button>
        <span class="import-spacer"></span>
        <button class="import-cancel">Cancel</button>
        <button class="import-go btn-confirm" disabled>Import</button>
      </div>`;
    document.body.appendChild(d);
    this.dialog = d;
    this.title = d.querySelector('.export-title')!;
    this.grid = d.querySelector('.import-grid')!;
    this.warning = d.querySelector('.import-warning')!;
    this.whereSel = d.querySelector('.import-where')!;
    this.coloursBox = d.querySelector('.import-colours')!;
    this.backgroundsBox = d.querySelector('.import-backgrounds')!;
    this.textBox = d.querySelector('.import-text')!;
    this.allBtn = d.querySelector('.import-all')!;
    this.importBtn = d.querySelector('.import-go')!;
    d.querySelector('.import-cancel')!.addEventListener('click', () => d.close());
    this.allBtn.addEventListener('click', () => {
      const all = this.selected.size === this.spreads.length;
      this.selected = new Set(all ? [] : this.spreads.map(s => s.id));
      this.syncSelection();
    });
    this.importBtn.addEventListener('click', () => void this.run());
    d.addEventListener('close', () => this.release());
  }

  /** Show the spreads of `source`. Returns false when its document can't be
   *  read (the caller reports it). */
  open(source: ImportSource): boolean {
    this.release();
    const preview = new PhotobookEditor(210, 297, 3);
    if (!preview.load_state(source.documentJson)) {
      preview.free();
      return false;
    }
    this.source = source;
    this.preview = preview;
    this.spreads = getSpreadsInfo(preview).filter(s => s.kind === 'content');
    this.selected.clear();
    this.resolved = null;
    const photos = this.photos = resolveSourcePhotos(
      getSpreadsImageIds(preview, this.spreads.map(s => s.id)), source.folders,
      { ...this.deps.photoFolders(), usedIds: [...getUsedImageIds(this.deps.editor)] });

    this.title.textContent = `Import spreads from “${source.name}”`;
    const from = getPageSizeMm(preview);
    const to = getPageSizeMm(this.deps.editor);
    const differs = Math.abs(from.width_mm - to.width_mm) > 0.05 || Math.abs(from.height_mm - to.height_mm) > 0.05;
    this.warning.hidden = !differs;
    this.warning.textContent = differs
      ? `“${source.name}” has ${fmt(from.width_mm)} × ${fmt(from.height_mm)} mm pages, this book ` +
        `${fmt(to.width_mm)} × ${fmt(to.height_mm)} mm. The spreads are stretched to fit; text keeps its ` +
        'place and shrinks or grows with the page.'
      : '';

    this.buildGrid();
    this.syncSelection();
    this.dialog.showModal();
    // Once the photos are found, paint again: that queues their decodes.
    void photos.then((p) => {
      if (this.photos !== photos) return; // closed or reopened meanwhile
      this.resolved = p;
      this.paint();
    });
    return true;
  }

  private buildGrid(): void {
    this.grid.replaceChildren(...this.spreads.map((s) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'import-thumb';
      item.dataset.id = String(s.id);
      item.setAttribute('role', 'option');
      const canvas = document.createElement('canvas');
      canvas.height = THUMB_H;
      canvas.width = Math.round(THUMB_H * (s.width_mm / s.height_mm));
      const label = document.createElement('span');
      label.className = 'import-thumb-label';
      label.textContent = s.label; // by position in the source book, as its footer shows it
      item.append(canvas, label);
      item.addEventListener('click', () => {
        if (!this.selected.delete(s.id)) this.selected.add(s.id);
        this.syncSelection();
      });
      return item;
    }));
    this.paint();
  }

  /** Draw the thumbnails (all, or the spreads `only`). Photos come from this
   *  book's canvas cache or the dialog's own decodes; a missing photo that was
   *  found on disk is queued for decoding. */
  private paint(only?: ReadonlySet<number>): void {
    const preview = this.preview;
    if (!preview) return;
    const all = getSpreadsInfo(preview);
    const cache = this.deps.renderer.imageCache;
    const resolved = this.resolved;
    // A browser id that wasn't resolved may name a different photo here.
    const mapped = (id: string) => resolved?.renames[id] ?? (isAbsoluteImageId(id) ? id : null);
    const lookup = (id: string) => {
      const m = mapped(id);
      return m ? cache.get(m) ?? this.bitmaps.get(m) : undefined;
    };
    for (const item of this.grid.querySelectorAll<HTMLElement>('.import-thumb')) {
      const spreadId = Number(item.dataset.id);
      if (only && !only.has(spreadId)) continue;
      const idx = all.findIndex(s => s.id === spreadId);
      if (idx < 0) continue;
      drawSpreadThumbnail(item.querySelector('canvas')!, preview, this.deps.renderer, idx, all[idx], lookup, (id) => {
        const m = mapped(id);
        if (m && resolved?.files.has(m)) this.request(m, spreadId);
      }, (id) => {
        // Until the photos are resolved every one may still load.
        if (!resolved) return false;
        const m = mapped(id);
        return !m || !resolved.files.has(m) || this.failed.has(m);
      });
    }
  }

  /** Decode photo `id` (new id) for the thumbnail of `spreadId`. */
  private request(id: string, spreadId: number): void {
    let spreads = this.waiting.get(id);
    if (!spreads) this.waiting.set(id, spreads = new Set());
    spreads.add(spreadId);
    if (this.queued.has(id)) return;
    this.queued.add(id);
    this.queue.push(id);
    this.pump();
  }

  private pump(): void {
    while (this.loading < LOAD_CONCURRENCY && this.queue.length > 0) {
      const id = this.queue.shift()!;
      this.loading++;
      void this.load(id).finally(() => {
        this.loading--;
        this.pump();
      });
    }
  }

  private async load(id: string): Promise<void> {
    const session = this.photos;
    const file = this.resolved?.files.get(id);
    if (!file) return;
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await this.deps.decodePhoto(await file.getFile(), PHOTO_PX);
    } catch {
      // Unreadable: its frames get the placeholder.
    }
    if (this.photos !== session) { bitmap?.close(); return; }
    if (bitmap) this.bitmaps.set(id, bitmap);
    else this.failed.add(id);
    for (const spreadId of this.waiting.get(id) ?? []) this.repaint.add(spreadId);
    this.waiting.delete(id);
    this.repaintFrame ||= requestAnimationFrame(() => {
      this.repaintFrame = 0;
      const only = this.repaint;
      this.repaint = new Set();
      this.paint(only);
    });
  }

  private syncSelection(): void {
    for (const item of this.grid.querySelectorAll<HTMLElement>('.import-thumb')) {
      const on = this.selected.has(Number(item.dataset.id));
      item.classList.toggle('selected', on);
      item.setAttribute('aria-selected', String(on));
    }
    const n = this.selected.size;
    this.importBtn.disabled = n === 0;
    this.importBtn.textContent = n === 0 ? 'Import' : `Import ${n} spread${n === 1 ? '' : 's'}`;
    this.allBtn.textContent = n === this.spreads.length && n > 0 ? 'Select none' : 'Select all';
  }

  private async run(): Promise<void> {
    const source = this.source;
    if (!source || !this.photos || this.selected.size === 0) return;
    this.importBtn.disabled = true;
    const photos = await this.photos;
    const { editor } = this.deps;
    const where = this.whereSel.value as InsertWhere;
    const insertAt = where === 'start' ? 0
      : where === 'end' ? editor.get_spread_count()
      : editor.get_current_spread_index() + 1;
    const ok = this.deps.onImport(source, {
      spread_ids: [...this.selected],
      insert_at: insertAt,
      colours: this.coloursBox.checked,
      backgrounds: this.backgroundsBox.checked,
      text: this.textBox.checked,
      image_ids: photos.renames,
    }, photos);
    if (ok) this.dialog.close();
    else this.syncSelection();
  }

  /** Drop the preview editor (its WASM memory) and the source. */
  private release(): void {
    this.preview?.free();
    this.preview = null;
    this.source = null;
    this.photos = null;
    this.resolved = null;
    for (const bitmap of this.bitmaps.values()) bitmap.close();
    this.bitmaps.clear();
    this.waiting.clear();
    this.queue = [];
    this.queued.clear();
    this.failed.clear();
    this.repaint.clear();
    cancelAnimationFrame(this.repaintFrame);
    this.repaintFrame = 0;
  }
}

function fmt(mm: number): string {
  return String(Math.round(mm * 10) / 10);
}
