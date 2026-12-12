// layout-presets.ts — Authoring API for page-layout presets, and the
// built-in presets written with it. Pure data; no DOM, no WASM.
//
// A preset is written entirely as editor steps, so anything it produces could
// have been made by hand and the result is plain grid state:
//
// - the tiling: cut tool and pinwheel steps (`TilingStep`, run by
//   tiling.rs) from one full frame — `cut` makes several equal cuts at once
//   like the cut tool's multi-cut (`'grid'` = its quadrant mode), `cutAt`
//   one cut at a ratio, `pinwheel` the drag from an X-junction;
// - an optional recipe of frame operations (`LayoutOp`) run on the new
//   frames: frame-panel fields (margins, border widths, radii, rotation,
//   border colour/position), the Randomize dialog, the Randomize Layout tool,
//   layer shuffling and z-order.
//
// Frames are numbered in creation order (see `TilingStep`); recipe `cells`
// indices use those numbers. Lengths are mm, or percentages of the content
// box (`'12%'` of its shorter side, `'12%w'` width, `'12%h'` height) so
// presets scale with the page. Margin ops usually `add` to the margin the page
// already has (its spacing), rather than replace it.
//
// To check a preset, render the contact sheet: `node tools/layout-sheet.mjs`
// (realises every preset with the same WASM code a drop runs). To turn a
// tiling drawn in the editor into steps, call `tilingToSteps(cells)`
// (wasm-bridge.ts) on its cells.
//
// Steps are only the authoring language: layouts themselves (built-in,
// saved, exported) are stored as cells — layout-library.ts runs the steps
// once.

import type { FrameField, LayoutLen, LayoutOp, LayoutStyle, PageLayout, TilingStep } from './types.js';

// ---------------------------------------------------------------------------
// Tiling steps — the cut tool and the pinwheel drag
// ---------------------------------------------------------------------------

/** Cut tool: frame `cell` into `parts` equal pieces at once — `'v'` side by
 *  side, `'h'` stacked, `'grid'` the quadrant mode (`parts × parts`). */
export const cut = (cell: number, axis: 'v' | 'h' | 'grid', parts = 2): TilingStep => ({ op: 'cut', cell, axis, parts });

/** Cut tool: one cut through frame `cell` at `at` (0..1 of the frame). */
export const cutAt = (cell: number, axis: 'v' | 'h', at: number): TilingStep => ({ op: 'cut', cell, axis, at });

/** Pinwheel drag from the X-junction of frames `[tl, tr, bl, br]`, `drag`
 *  (content-box fractions) from it: up-right / down-left turns clockwise. */
export const pinwheel = (cells: [number, number, number, number], drag: [number, number]): TilingStep =>
  ({ op: 'pinwheel', cells, drag });

// ---------------------------------------------------------------------------
// Operations — one helper per editor tool
// ---------------------------------------------------------------------------

/** Frames an op applies to: cell indices, or all frames. */
type Cells = number[] | undefined;

/** Frame panel: set a field. */
export const set = (field: FrameField, value: LayoutLen, cells?: Cells): LayoutOp => ({ op: 'set', field, value, cells });

/** Frame panel: offset a field from its current value (per side). */
export const add = (field: FrameField, value: LayoutLen, cells?: Cells): LayoutOp => ({ op: 'set', field, add: value, cells });

/** Randomize dialog: each frame gets a value in [min, max]; with `offset`,
 *  added to the current value instead of replacing it. */
export const randomize = (field: FrameField, min: LayoutLen, max: LayoutLen, opts: { offset?: boolean; cells?: Cells } = {}): LayoutOp =>
  ({ op: 'randomize', field, min, max, add: opts.offset || undefined, cells: opts.cells });

/** Randomize Layout tool: random gaps between the frames, random rotation,
 *  shuffled layers. */
export const randomizeLayout = (gap: [number, number], rotation: [number, number], cells?: Cells): LayoutOp =>
  ({ op: 'randomize-layout', gap_min: gap[0], gap_max: gap[1], rot_min: rotation[0], rot_max: rotation[1], cells });

/** "Randomize layering" button. */
export const shuffleLayers = (cells?: Cells): LayoutOp => ({ op: 'shuffle-layers', cells });

/** "Bring to front" on each cell in turn — the last ends on top. */
export const order = (...cells: number[]): LayoutOp => ({ op: 'order', cells });

/** White space added inside cells, per side (top, right, bottom, left);
 *  zero sides are skipped. */
export function whitespace(sides: [LayoutLen, LayoutLen, LayoutLen, LayoutLen], cells?: Cells): LayoutOp[] {
  const names = ['top', 'right', 'bottom', 'left'] as const;
  return sides.flatMap((v, i) => (v === 0 || v === '0%' ? [] : [add(`margin-${names[i]}`, v, cells)]));
}

/** A border: width (all sides, or top/right/bottom/left), colour, position. */
export function border(width: LayoutLen | [LayoutLen, LayoutLen, LayoutLen, LayoutLen], color: string,
  position: 'outer' | 'inner' | 'centered' = 'outer', cells?: Cells): LayoutOp[] {
  const widths = Array.isArray(width)
    ? (['top', 'right', 'bottom', 'left'] as const).map((s, i) => set(`bw-${s}`, width[i], cells))
    : [set('bw-all', width, cells)];
  return [...widths, { op: 'border-style', color, position, cells }];
}

/** A drop shadow: distance and blur in mm (or %), opacity 0..1 (0 = none);
 *  `angle` is where the light comes from (degrees counter-clockwise from
 *  3 o'clock, default 135 = top left) and `color` defaults to black. */
export function shadow(o: { distance: LayoutLen; blur: LayoutLen; opacity: number; angle?: number; color?: string },
  cells?: Cells): LayoutOp[] {
  const style: LayoutOp[] = o.angle !== undefined || o.color !== undefined
    ? [{ op: 'shadow-style', color: o.color, angle: o.angle, cells }] : [];
  return [
    set('shadow-distance', o.distance, cells),
    set('shadow-blur', o.blur, cells),
    set('shadow-opacity', o.opacity, cells),
    ...style,
  ];
}

/** A built-in layout as authored: steps instead of cells (layout-library.ts
 *  turns them into cells with `tilingFromSteps`). */
export type PresetLayout = Omit<PageLayout, 'cells'> & { steps: TilingStep[] };

/** A preset: tiling steps plus an optional recipe. */
export function preset(style: LayoutStyle, id: string, name: string, steps: TilingStep[], ops: LayoutOp[] = []): PresetLayout {
  return { id: `builtin:${id}`, name, steps, ...(ops.length ? { ops } : {}), builtin: true, style };
}

// ---------------------------------------------------------------------------
// Recipes shared by the built-ins
// ---------------------------------------------------------------------------

/** Matted print with a fine keyline: even white space on every side. */
const matted = (mat: LayoutLen): LayoutOp[] => [add('margin-all', mat), ...border(0.25, '#3a3a3a', 'outer')];

/** Off-white of the prints' border (pure white vanishes on a white page). */
const PRINT_WHITE = '#f3efe6';

/** Scattered prints, as with the randomize tools: each print (photo plus
 *  an outer border) is shrunk inside its tile — margins grow by `space`
 *  plus the border, so the whole print starts inside the tile — then nudged
 *  (Randomize dialog on the margins, as offsets) and scattered by Randomize
 *  Layout (random gaps, tilt, shuffled layers). Lengths in % of the content
 *  box's shorter side, `gap` in mm; `bottom` is an instant print's deep
 *  bottom border. */
function scattered(o: { space: number; wander: number; border: number; bottom?: number; gap: number; tilt: number }): LayoutOp[] {
  const pct = (v: number): LayoutLen => `${+v.toFixed(2)}%`;
  const sides = ['top', 'right', 'bottom', 'left'] as const;
  const bottom = o.bottom ?? o.border;
  // Randomize Layout sets the inner gaps, so it runs first; the margin
  // offsets after it then apply to every side alike.
  return [
    randomizeLayout([0, o.gap], [-o.tilt, o.tilt]),
    add('margin-all', pct(o.space + o.border)),
    ...(bottom > o.border ? [add('margin-bottom', pct(bottom - o.border))] : []),
    ...sides.map(s => randomize(`margin-${s}`, pct(-o.wander), pct(o.wander), { offset: true })),
    ...border([pct(o.border), pct(o.border), pct(bottom), pct(o.border)], PRINT_WHITE, 'outer'),
    ...PRINT_SHADOW,
  ];
}

/** The prints' drop shadow: soft and close, lit from the top left. */
const PRINT_SHADOW = shadow({ distance: 1, blur: 2, opacity: 0.35 });

/** Instant prints: narrow sides, a deep bottom border. */
const instant = (tilt = 7): LayoutOp[] => scattered({ space: 1, wander: 3, border: 2.5, bottom: 9, gap: 6, tilt });
/** Snapshots: an even white border. */
const snapshots = (tilt = 6): LayoutOp[] => scattered({ space: 1, wander: 3, border: 1.8, gap: 6, tilt });

// ---------------------------------------------------------------------------
// Built-in presets
// ---------------------------------------------------------------------------

type Steps = TilingStep[];
const G = (id: string, name: string, steps: Steps) => preset('grid', id, name, steps);
const E = (id: string, name: string, steps: Steps, ops: LayoutOp[]) => preset('editorial', id, name, steps, ops);
const F = (id: string, name: string, steps: Steps, mat: LayoutLen) => preset('framed', id, name, steps, matted(mat));
const C = (id: string, name: string, steps: Steps, ops: LayoutOp[]) => preset('collage', id, name, steps, ops);

export const BUILTIN_PRESETS: readonly PresetLayout[] = [
  // Grid — photos fill the page, separated by the gap.
  G('1-full', 'Full page', []),

  G('2-cols', 'Two columns', [cut(0, 'v')]),
  G('2-rows', 'Two rows', [cut(0, 'h')]),
  G('2-wide-narrow', 'Wide + narrow', [cutAt(0, 'v', 2 / 3)]),
  G('2-tall-short', 'Tall + short', [cutAt(0, 'h', 2 / 3)]),

  G('3-cols', 'Three columns', [cut(0, 'v', 3)]),
  G('3-rows', 'Three rows', [cut(0, 'h', 3)]),
  G('3-hero-left', 'Hero left, two stacked', [cut(0, 'v'), cut(1, 'h')]),
  G('3-hero-right', 'Two stacked, hero right', [cut(0, 'v'), cut(0, 'h')]),
  G('3-hero-top', 'Hero top, pair below', [cut(0, 'h'), cut(1, 'v')]),
  G('3-hero-bottom', 'Pair above, hero below', [cut(0, 'h'), cut(0, 'v')]),
  G('3-feature', 'Feature + sidebar', [cutAt(0, 'v', 2 / 3), cut(1, 'h')]),
  G('3-banner', 'Banner + pair', [cutAt(0, 'h', 2 / 3), cut(1, 'v')]),

  G('4-grid', 'Grid 2 × 2', [cut(0, 'grid')]),
  G('4-cols', 'Four columns', [cut(0, 'v', 4)]),
  G('4-rows', 'Four rows', [cut(0, 'h', 4)]),
  G('4-hero-strip', 'Hero + strip of three', [cutAt(0, 'h', 2 / 3), cut(1, 'v', 3)]),
  G('4-hero-column', 'Hero + column of three', [cutAt(0, 'v', 2 / 3), cut(1, 'h', 3)]),
  G('4-staggered', 'Staggered', [cut(0, 'v'), cutAt(0, 'h', 0.6), cutAt(1, 'h', 0.4)]),
  G('4-mosaic', 'Mosaic', [cutAt(0, 'v', 2 / 3), cut(0, 'h'), cut(2, 'v')]),

  G('5-pinwheel', 'Pinwheel', [cut(0, 'grid'), pinwheel([0, 1, 2, 3], [1 / 6, 1 / 6])]),
  G('5-two-three', 'Two over three', [cut(0, 'h'), cut(0, 'v'), cut(1, 'v', 3)]),
  G('5-hero-quad', 'Hero + four', [cutAt(0, 'v', 0.5), cut(1, 'grid')]),
  G('5-centre', 'Centre column', [cutAt(0, 'v', 0.25), cut(0, 'h'), cutAt(1, 'v', 2 / 3), cut(3, 'h')]),
  G('5-hero-strip', 'Hero + strip of four', [cutAt(0, 'h', 2 / 3), cut(1, 'v', 4)]),

  G('6-grid-2x3', 'Grid 2 × 3', [cut(0, 'v'), cut(0, 'h', 3), cut(1, 'h', 3)]),
  G('6-grid-3x2', 'Grid 3 × 2', [cut(0, 'v', 3), cut(0, 'h'), cut(1, 'h'), cut(2, 'h')]),
  G('6-hero-l', 'Hero + L', [cutAt(0, 'v', 2 / 3), cutAt(0, 'h', 2 / 3), cut(2, 'v'), cut(1, 'h', 3)]),
  G('6-staggered', 'Staggered six', [cut(0, 'v', 3), cutAt(0, 'h', 0.6), cutAt(1, 'h', 0.4), cutAt(2, 'h', 0.6)]),
  G('6-band', 'Hero band', [cutAt(0, 'h', 0.25), cut(0, 'v', 3), cutAt(1, 'h', 2 / 3), cut(4, 'v')]),

  G('7-hero-six', 'Hero + six', [cutAt(0, 'h', 0.5), cut(1, 'v', 3), cut(1, 'h'), cut(2, 'h'), cut(3, 'h')]),
  G('7-corner', 'Hero corner', [cutAt(0, 'v', 0.75), cutAt(0, 'h', 2 / 3), cut(2, 'v', 3), cut(1, 'h', 3)]),
  G('7-centre', 'Centre hero', [cutAt(0, 'v', 0.25), cut(0, 'h', 3), cutAt(1, 'v', 2 / 3), cut(4, 'h', 3)]),

  G('8-grid-2x4', 'Grid 2 × 4', [cut(0, 'v'), cut(0, 'h', 4), cut(1, 'h', 4)]),
  G('8-grid-4x2', 'Grid 4 × 2', [cut(0, 'v', 4), cut(0, 'h'), cut(1, 'h'), cut(2, 'h'), cut(3, 'h')]),
  G('8-wide-hero', 'Grid with wide hero', [cut(0, 'h', 3), cutAt(0, 'v', 2 / 3), cut(1, 'v', 3), cut(2, 'v', 3)]),

  G('9-grid', 'Grid 3 × 3', [cut(0, 'grid', 3)]),
  G('9-contact-hero', 'Contact sheet + hero', [cutAt(0, 'v', 0.25), cut(0, 'h', 3), cutAt(1, 'v', 2 / 3), cutAt(1, 'h', 2 / 3), cut(5, 'v'), cut(4, 'h', 3)]),

  // Editorial — generous, deliberately unbalanced white space.
  E('ed-1-offset-right', 'Offset print', [], whitespace(['6%h', '6%w', '36%h', '32%w'])),
  E('ed-1-offset-left', 'Offset print, left', [], whitespace(['6%h', '32%w', '36%h', '6%w'])),
  E('ed-1-gallery', 'Gallery mat', [], whitespace(['20%h', '18%w', '30%h', '18%w'])),
  E('ed-1-low', 'Low horizon', [], whitespace(['44%h', 0, 0, 0])),
  E('ed-1-high', 'Top band', [], whitespace([0, 0, '50%h', 0])),
  E('ed-1-column', 'Half-page column', [], whitespace([0, 0, 0, '50%w'])),
  E('ed-1-column-left', 'Half-page column, left', [], whitespace([0, '50%w', 0, 0])),
  E('ed-2-diagonal', 'Diagonal pair', [cut(0, 'v')], [
    ...whitespace(['4%h', '2%w', '42%h', 0], [0]),
    ...whitespace(['42%h', 0, '4%h', '2%w'], [1]),
  ]),
  E('ed-2-band', 'Pair on a band', [cut(0, 'v')], whitespace(['30%h', 0, '30%h', 0])),
  E('ed-2-large-small', 'Large + small', [cutAt(0, 'v', 2 / 3)], [
    ...whitespace([0, 0, '20%h', 0], [0]),
    ...whitespace(['52%h', 0, '20%h', '3%w'], [1]),
  ]),
  E('ed-2-stacked', 'Stacked, offset', [cut(0, 'h')], [
    ...whitespace(['4%h', '30%w', 0, 0], [0]),
    ...whitespace([0, 0, '4%h', '30%w'], [1]),
  ]),
  E('ed-3-steps', 'Steps', [cut(0, 'v', 3)], [
    ...whitespace(['6%h', 0, '58%h', 0], [0]),
    ...whitespace(['32%h', 0, '32%h', 0], [1]),
    ...whitespace(['58%h', 0, '6%h', 0], [2]),
  ]),
  E('ed-3-row-low', 'Row of three, low', [cut(0, 'v', 3)], whitespace(['52%h', 0, '12%h', 0])),
  E('ed-3-column', 'Offset column', [cut(0, 'h', 3)], whitespace([0, 0, 0, '45%w'])),
  E('ed-4-block', 'Block of four', [cut(0, 'grid')], [
    ...whitespace(['16%h', 0, 0, '14%w'], [0]),
    ...whitespace(['16%h', '14%w', 0, 0], [1]),
    ...whitespace([0, 0, '26%h', '14%w'], [2]),
    ...whitespace([0, '14%w', '26%h', 0], [3]),
  ]),
  E('ed-4-strip', 'Strip with white space', [cut(0, 'v', 4)], whitespace(['36%h', 0, '36%h', 0])),

  // Framed — matted prints with a fine keyline, like a classic album.
  F('fr-1', 'Matted print', [], '10%'),
  F('fr-2-cols', 'Two matted, side by side', [cut(0, 'v')], '5%'),
  F('fr-2-rows', 'Two matted, stacked', [cut(0, 'h')], '5%'),
  F('fr-3-hero', 'Matted hero + two', [cut(0, 'v'), cut(1, 'h')], '4%'),
  F('fr-3-rows', 'Three matted rows', [cut(0, 'h', 3)], '4%'),
  F('fr-4-grid', 'Matted 2 × 2', [cut(0, 'grid')], '4.5%'),
  F('fr-6-grid', 'Matted 2 × 3', [cut(0, 'v'), cut(0, 'h', 3), cut(1, 'h', 3)], '3.5%'),
  F('fr-9-grid', 'Matted 3 × 3', [cut(0, 'grid', 3)], '3%'),

  // Collage — the randomize tools applied to bordered prints: every drop
  // scatters them anew (tilted, overlapping, shuffled).
  C('co-instant-1', 'Instant print', [], [...whitespace(['14%', '14%', '14%', '14%']), ...instant(5)]),
  C('co-instant-2', 'Two instant prints', [cut(0, 'h')], instant()),
  C('co-instant-3', 'Three instant prints', [cut(0, 'h'), cut(0, 'v')], [...whitespace([0, '18%w', 0, '18%w'], [1]), ...instant()]),
  C('co-instant-4', 'Instant print pile', [cut(0, 'grid')], instant()),
  C('co-instant-5', 'Five instant prints', [cut(0, 'h'), cut(0, 'v', 3), cut(1, 'v')], instant(8)),
  C('co-instant-6', 'Six instant prints', [cut(0, 'v'), cut(0, 'h', 3), cut(1, 'h', 3)], instant(8)),
  C('co-prints-2', 'Two snapshots', [cut(0, 'h')], snapshots()),
  C('co-prints-3', 'Scattered snapshots', [cut(0, 'h', 3)], snapshots()),
  C('co-prints-5', 'Snapshot pile', [cut(0, 'h'), cut(0, 'v'), cut(1, 'v', 3)], snapshots(7)),
  C('co-prints-8', 'Shoebox of snapshots', [cut(0, 'v'), cut(0, 'h', 4), cut(1, 'h', 4)], snapshots(8)),
];

/** Whether a layout is a plain tiling (usable as an auto-layout template). */
export function isPlainLayout(l: Pick<PageLayout, 'ops'>): boolean {
  return !l.ops?.length;
}

/** A stable seed from a string (thumbnails show the same scatter each time). */
export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
