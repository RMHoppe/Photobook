// layout-library.ts — The page-layout library: built-in layouts plus the
// user's own, saved device-locally (localStorage, like other preferences —
// layouts belong to the person, not to one project).
//
// A layout is a tiling of the page's content box (cells in fractions, gap
// and margin applied on placement — editor_page_layouts.rs) plus an optional
// recipe of frame operations: the editor's frame tools as data (margins,
// borders, rotation, Randomize, Randomize Layout, layering — layout_ops.rs).
// The result is always plain grid state. Built-ins are authored in
// layout-presets.ts (tilings written as cut / pinwheel steps, turned into
// cells here); a saved page is read back as tiling + recipe. Used by the
// layout browser (drag onto a page) and the auto-layout dialog (plain tilings
// only, as candidates next to generated layouts).

import type { LayoutCell, LayoutOp, LayoutPreviewFrame, PageLayout } from './types.js';
import { readCustomLayouts, writeCustomLayouts, CUSTOM_LAYOUTS_KEY } from './persist.js';
import { BUILTIN_PRESETS, hashSeed, isPlainLayout } from './layout-presets.js';
import { framesSvg } from './layout-thumb.js';
import { pageLayoutPreview, tilingFromSteps } from './wasm-bridge.js';

export { isPlainLayout };

let builtins: PageLayout[] | null = null;

/** The built-in layouts, their authoring steps run into cells (once; needs
 *  WASM). Only the cells are kept — layouts are tilings, not step lists. */
export function builtinLayouts(): readonly PageLayout[] {
  if (!builtins) {
    builtins = [];
    for (const { steps, ...p } of BUILTIN_PRESETS) {
      const res = tilingFromSteps(steps);
      if (res.ok) builtins.push({ ...p, cells: res.cells });
      else console.warn(`layout ${p.id}:`, res.error);
    }
  }
  return builtins;
}

/** Drag type set by layout-browser tiles; the payload is the layout id. */
export const LAYOUT_DRAG_MIME = 'application/x-photobook-layout';

/** Whether a layout's recipe is random (each drop comes out different). */
export function isRandomized(l: PageLayout): boolean {
  return !!l.ops?.some(op => op.op === 'randomize' || op.op === 'randomize-layout' || op.op === 'shuffle-layers');
}

// ---------------------------------------------------------------------------
// Custom layouts
// ---------------------------------------------------------------------------

const listeners = new Set<() => void>();

/** Called whenever the custom layouts change (here or in another tab). */
export function onLayoutsChanged(cb: () => void): void {
  listeners.add(cb);
}

function notify(): void {
  for (const cb of listeners) cb();
}

// Layouts saved in another tab.
window.addEventListener('storage', (e) => {
  if (e.key === null || e.key === CUSTOM_LAYOUTS_KEY) notify();
});

export function customLayouts(): PageLayout[] {
  return readCustomLayouts().filter(isWellFormed).map(l => ({ ...l, builtin: false }));
}

/** Custom layouts first (newest first), then the built-ins. */
export function allLayouts(): PageLayout[] {
  return [...customLayouts().reverse(), ...builtinLayouts()];
}

export function layoutById(id: string): PageLayout | undefined {
  return allLayouts().find(l => l.id === id);
}

/** An existing layout with the same cells (in any order) and recipe, if any. */
export function findSameLayout(cells: LayoutCell[], ops: LayoutOp[] = []): PageLayout | undefined {
  const key = layoutKey(cells, ops);
  return allLayouts().find(l => layoutKey(l.cells, l.ops ?? []) === key);
}

/** Add a custom layout. Returns it, or the existing layout with the same
 *  cells (nothing is added then). */
export function addCustomLayout(name: string, cells: LayoutCell[], ops: LayoutOp[] = []): { layout: PageLayout; added: boolean } {
  const same = findSameLayout(cells, ops);
  if (same) return { layout: same, added: false };
  const layout: PageLayout = {
    id: `custom:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, cells,
    ...(ops.length ? { ops } : {}),
  };
  writeCustomLayouts([...readCustomLayouts(), layout]);
  notify();
  return { layout, added: true };
}

export function deleteCustomLayout(id: string): void {
  writeCustomLayouts(readCustomLayouts().filter(l => l.id !== id));
  notify();
}

/** The custom layouts as a JSON file body. */
export function exportCustomLayouts(): string {
  return JSON.stringify({ format: 'photobook-layouts', version: 1, layouts: customLayouts().map(({ id, name, cells, ops }) => ({ id, name, cells, ...(ops?.length ? { ops } : {}) })) }, null, 2);
}

/** Import layouts from an exported JSON file. Returns how many were new. */
export function importCustomLayouts(json: string): number {
  const parsed: unknown = JSON.parse(json);
  const list = (parsed as { layouts?: unknown })?.layouts;
  if (!Array.isArray(list)) throw new Error('not a layouts file');
  let added = 0;
  for (const raw of list as Partial<PageLayout>[]) {
    const candidate = { id: '', name: String(raw?.name ?? 'Imported layout'), cells: raw?.cells ?? [], ops: raw?.ops } as PageLayout;
    if (!isWellFormed(candidate)) continue;
    if (addCustomLayout(candidate.name, candidate.cells, candidate.ops).added) added++;
  }
  return added;
}

function isWellFormed(l: PageLayout): boolean {
  return typeof l?.name === 'string' && Array.isArray(l.cells) && l.cells.length > 0
    && l.cells.every(c => [c?.x, c?.y, c?.w, c?.h].every(v => typeof v === 'number' && Number.isFinite(v))
      && c.w > 0 && c.h > 0 && c.x >= -1e-4 && c.y >= -1e-4 && c.x + c.w <= 1 + 1e-4 && c.y + c.h <= 1 + 1e-4)
    // Ops are checked by the WASM side when the layout is placed.
    && (l.ops === undefined || (Array.isArray(l.ops) && l.ops.every(op => typeof op?.op === 'string')));
}

function layoutKey(cells: LayoutCell[], ops: LayoutOp[]): string {
  const r = (v: number) => Math.round(v * 1000);
  const tiling = cells.map(c => `${r(c.x)},${r(c.y)},${r(c.w)},${r(c.h)}`).sort().join(';');
  return ops.length ? `${tiling}|${JSON.stringify(ops)}` : tiling;
}

// ---------------------------------------------------------------------------
// Thumbnails
// ---------------------------------------------------------------------------

/** The page a thumbnail is drawn for (the book's page size and spacing). */
export interface ThumbPage { page_w_mm: number; page_h_mm: number; gap_mm: number; margin_mm: number; }

const thumbCache = new Map<string, LayoutPreviewFrame[] | null>();

/** An SVG thumbnail of `layout` realised on `page` by the same code a drop
 *  runs; random recipes show a fixed sample (seeded by the layout id). */
export function layoutThumbSvg(layout: PageLayout, page: ThumbPage, heightPx = 72): string {
  const key = `${layout.id}|${JSON.stringify(layout.ops ?? [])}|${page.page_w_mm},${page.page_h_mm},${page.gap_mm},${page.margin_mm}`;
  let frames = thumbCache.get(key);
  if (frames === undefined) {
    const res = pageLayoutPreview({ cells: layout.cells, ops: layout.ops, seed: hashSeed(layout.id), ...page });
    frames = res.ok ? res.frames : null;
    if (!res.ok) console.warn(`layout ${layout.id}:`, res.error);
    if (thumbCache.size > 2000) thumbCache.clear();
    thumbCache.set(key, frames);
  }
  return framesSvg(frames ?? [], page.page_w_mm, page.page_h_mm, heightPx);
}
