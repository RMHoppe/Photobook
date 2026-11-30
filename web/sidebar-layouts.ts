// sidebar-layouts.ts — Layout browser in the left sidebar (the "Layouts"
// button next to "Open Folder"): built-in and saved page layouts, filterable
// by style (grid / editorial / framed / collage / the user's own) and by
// photos per page. Tiles are dragged onto a page of the canvas like photos
// (main.ts handles the drop via `dragging`); the footer saves a page of the
// current spread to the library. Custom layouts can be deleted, exported and
// imported (layout-library.ts).

import type { LayoutPageSide, LayoutStyle, PageLayout, PageLayoutReadResult } from './types.js';
import {
  LAYOUT_DRAG_MIME, allLayouts, addCustomLayout, deleteCustomLayout, exportCustomLayouts,
  importCustomLayouts, isRandomized, layoutThumbSvg, onLayoutsChanged, type ThumbPage,
} from './layout-library.js';
import { readPrefs, writePrefs } from './persist.js';
import { showToast } from './toast.js';

export interface LayoutBrowserDeps {
  /** Page size and spacing the thumbnails are drawn for. */
  thumbPage: () => ThumbPage;
  /** Pages of the current spread that take a layout. */
  layoutPages: () => LayoutPageSide[];
  /** Read a page of the current spread back as a layout. */
  readPage: (side: LayoutPageSide) => PageLayoutReadResult;
}

/** Counts offered by the filter; the last one means "this many or more". */
const FILTER_COUNTS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/** Built-in styles in browser order, with their section title and hint. */
const STYLES: { id: LayoutStyle; label: string; hint: string }[] = [
  { id: 'grid', label: 'Grid', hint: 'Photos fill the page, separated by the gap.' },
  { id: 'editorial', label: 'Editorial', hint: 'Wide, asymmetric white space — room to breathe or for a caption.' },
  { id: 'framed', label: 'Framed', hint: 'Every photo matted with even white space and a fine keyline.' },
  { id: 'collage', label: 'Collage', hint: 'Tilted, overlapping prints — scattered differently on every drop. Looks best on a coloured page.' },
];
type StyleFilter = 'all' | LayoutStyle | 'custom';
const STYLE_FILTERS: StyleFilter[] = ['all', ...STYLES.map(s => s.id), 'custom'];

/** A layout being dragged, with the seed its recipe's randomize operations
 *  draw from (so the drop matches the preview). */
export interface LayoutDrag { layout: PageLayout; seed: number; }
const SIDE_LABEL: Record<LayoutPageSide, string> = { left: 'Left page', right: 'Right page', page: 'This page' };

export class LayoutBrowser {
  /** The layout being dragged from the browser (drag data is unreadable during dragover). */
  dragging: LayoutDrag | null = null;

  private deps: LayoutBrowserDeps;
  private root: HTMLElement;
  private customGrid: HTMLElement;
  private customSection: HTMLElement;
  private builtinEl: HTMLElement;
  private customEmpty: HTMLElement;
  private filterEl: HTMLSelectElement;
  private styleEl: HTMLSelectElement;
  private saveEl: HTMLElement;
  private filter: number;
  private styleFilter: StyleFilter;

  constructor(root: HTMLElement, deps: LayoutBrowserDeps) {
    this.root = root;
    this.deps = deps;
    const prefs = readPrefs();
    this.filter = prefs.layoutFilter ?? 0;
    this.styleFilter = STYLE_FILTERS.includes(prefs.layoutStyleFilter as StyleFilter)
      ? prefs.layoutStyleFilter as StyleFilter : 'all';
    root.innerHTML = `
      <div class="lb-filters">
        <label class="lb-filter">
          <span class="lb-filter-label">Style</span>
          <select data-filter="style">
            <option value="all">All styles</option>
            ${STYLES.map(st => `<option value="${st.id}">${st.label}</option>`).join('')}
            <option value="custom">My layouts</option>
          </select>
        </label>
        <label class="lb-filter">
          <span class="lb-filter-label">Photos per page</span>
          <select data-filter="count">
            <option value="0">All</option>
            ${FILTER_COUNTS.map((n, i) => `<option value="${n}">${n}${i === FILTER_COUNTS.length - 1 ? ' or more' : ''}</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="lb-scroll">
        <div class="lb-custom-section">
          <div class="lb-section">
            <span>My layouts</span>
            <span class="lb-section-tools">
              <button type="button" class="lb-icon" data-action="import" title="Import layouts from a file"><i class="ti ti-upload"></i></button>
              <button type="button" class="lb-icon" data-action="export" title="Export my layouts to a file"><i class="ti ti-download"></i></button>
            </span>
          </div>
          <div class="lb-grid lb-custom"></div>
          <p class="lb-empty">Save a page you like below to reuse its layout.</p>
        </div>
        <div class="lb-builtin"></div>
      </div>
      <div class="lb-footer">
        <p class="lb-hint">Drag a layout onto a page. Its photos move into the new frames.</p>
        <div class="lb-save-label">Save as layout</div>
        <div class="lb-save"></div>
      </div>
    `;
    this.filterEl = root.querySelector('[data-filter="count"]')!;
    this.styleEl = root.querySelector('[data-filter="style"]')!;
    this.customGrid = root.querySelector('.lb-custom')!;
    this.customSection = root.querySelector('.lb-custom-section')!;
    this.builtinEl = root.querySelector('.lb-builtin')!;
    this.customEmpty = root.querySelector('.lb-empty')!;
    this.saveEl = root.querySelector('.lb-save')!;

    this.filterEl.addEventListener('change', () => {
      this.filter = Number(this.filterEl.value);
      writePrefs({ layoutFilter: this.filter });
      this.render();
    });
    this.styleEl.addEventListener('change', () => {
      this.styleFilter = this.styleEl.value as StyleFilter;
      writePrefs({ layoutStyleFilter: this.styleFilter });
      this.render();
    });
    root.querySelector('[data-action="export"]')!.addEventListener('click', () => this._export());
    root.querySelector('[data-action="import"]')!.addEventListener('click', () => this._import());
    this.saveEl.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-side]');
      if (btn) this._savePage(btn.dataset.side as LayoutPageSide);
    });
    const scroll = root.querySelector<HTMLElement>('.lb-scroll')!;
    scroll.addEventListener('dragstart', (e) => {
      const tile = (e.target as HTMLElement).closest<HTMLElement>('[data-layout]');
      const layout = tile && allLayouts().find(l => l.id === tile.dataset.layout);
      if (!layout || !e.dataTransfer) return;
      this.dragging = { layout, seed: Math.floor(Math.random() * 0x100000000) };
      e.dataTransfer.setData(LAYOUT_DRAG_MIME, layout.id);
      e.dataTransfer.effectAllowed = 'copy';
    });
    scroll.addEventListener('dragend', () => { this.dragging = null; });
    scroll.addEventListener('click', (e) => {
      const del = (e.target as HTMLElement).closest<HTMLElement>('[data-delete]');
      if (!del) return;
      const layout = allLayouts().find(l => l.id === del.dataset.delete);
      if (layout && confirm(`Delete the layout “${layout.name}”?`)) deleteCustomLayout(layout.id);
    });
    // The spread (save buttons) or page size (thumbnails) may have changed.
    root.addEventListener('pointerenter', () => this.render());
    onLayoutsChanged(() => this.render());
  }

  /** Redraw everything (filter, tiles, save buttons). */
  render(): void {
    this.filterEl.value = String(this.filter);
    this.styleEl.value = this.styleFilter;
    const max = FILTER_COUNTS[FILTER_COUNTS.length - 1];
    const shown = allLayouts().filter(l => this.filter === 0
      || l.cells.length === this.filter
      || (this.filter === max && l.cells.length > max));
    const page = this.deps.thumbPage();
    const all = this.styleFilter === 'all';

    const custom = shown.filter(l => !l.builtin);
    this.customSection.hidden = !all && this.styleFilter !== 'custom';
    this.customGrid.innerHTML = custom.map(l => this._tile(l, page)).join('');
    this.customEmpty.hidden = custom.length > 0;
    this.customEmpty.textContent = allLayouts().some(l => !l.builtin)
      ? 'None of your layouts has this many photos.'
      : 'Save a page you like below to reuse its layout.';

    const sections = STYLES.filter(st => all || this.styleFilter === st.id).map(st => {
      const tiles = shown.filter(l => l.builtin && (l.style ?? 'grid') === st.id).map(l => this._tile(l, page)).join('');
      if (!tiles && all) return '';
      return `
        <div class="lb-section"><span>${st.label}</span></div>
        ${all ? '' : `<p class="lb-hint lb-style-hint">${st.hint}</p>`}
        ${tiles ? `<div class="lb-grid">${tiles}</div>` : '<p class="lb-empty">No layouts in this style have this many photos.</p>'}`;
    }).join('');
    this.builtinEl.innerHTML = sections;
    this.renderSaveButtons();
  }

  /** One button per page of the current spread that can be saved. */
  renderSaveButtons(): void {
    const sides = this.deps.layoutPages();
    this.saveEl.innerHTML = sides.length === 0
      ? '<span class="lb-hint">Not available on the wraparound cover.</span>'
      : sides.map(s => `<button type="button" data-side="${s}"><i class="ti ti-device-floppy"></i> ${SIDE_LABEL[s]}</button>`).join('');
  }

  private _tile(l: PageLayout, page: ThumbPage): string {
    const n = l.cells.length;
    return `
      <div class="lb-tile" draggable="true" data-layout="${l.id}" title="${escapeHtml(l.name)} · ${n} photo${n === 1 ? '' : 's'}${isRandomized(l) ? ' · scattered anew on every drop' : ''}">
        ${layoutThumbSvg(l, page, 64)}
        <span class="lb-name">${escapeHtml(l.name)}</span>
        ${l.builtin ? '' : `<button type="button" class="lb-delete" data-delete="${l.id}" title="Delete layout"><i class="ti ti-trash"></i></button>`}
      </div>`;
  }

  private _savePage(side: LayoutPageSide): void {
    const res = this.deps.readPage(side);
    if (!res.ok) { showToast(res.error, 'error', 5000); return; }
    const n = res.cells.length;
    const name = prompt('Name for this layout:', `My ${n}-photo layout`);
    if (name === null) return;
    const { layout, added } = addCustomLayout(name.trim() || `My ${n}-photo layout`, res.cells, res.ops);
    if (!added) {
      showToast(`This layout is already in the library as “${layout.name}”.`, 'info');
      return;
    }
    // Make sure the new layout is visible.
    const countHides = this.filter !== 0 && this.filter !== Math.min(n, FILTER_COUNTS[FILTER_COUNTS.length - 1]);
    const styleHides = this.styleFilter !== 'all' && this.styleFilter !== 'custom';
    if (countHides || styleHides) {
      if (countHides) this.filter = 0;
      if (styleHides) this.styleFilter = 'custom';
      writePrefs({ layoutFilter: this.filter, layoutStyleFilter: this.styleFilter });
      this.render();
    }
    showToast(`Saved “${layout.name}”.`);
  }

  private _export(): void {
    if (!allLayouts().some(l => !l.builtin)) { showToast('You have no saved layouts yet.', 'info'); return; }
    const blob = new Blob([exportCustomLayouts()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'photobook-layouts.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  private _import(): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const added = importCustomLayouts(await file.text());
        showToast(added > 0 ? `Imported ${added} layout${added === 1 ? '' : 's'}.` : 'No new layouts in that file.', 'info');
      } catch {
        showToast('That file is not a layouts export.', 'error');
      }
    });
    input.click();
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
