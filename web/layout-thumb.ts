// layout-thumb.ts — SVG drawing of a realised page layout (the frames of
// `page_layout_preview`, in page mm). Pure; used by the layout browser and
// by the preset contact sheet (tools/layout-sheet.mjs).
//
// Styled by classes: `.lt-page`, `.lt-cell` (photo), `.lt-print` (a border
// wide enough to read as a print), `.lt-keyline` (a hairline border).

import type { LayoutPreviewFrame } from './types.js';

/** Border widths below this (mm) are drawn as a keyline. */
const KEYLINE_MAX_MM = 1;

/** An SVG of `frames` on a `pageW × pageH` mm page, `heightPx` tall. */
export function framesSvg(frames: LayoutPreviewFrame[], pageW: number, pageH: number, heightPx = 72): string {
  const k = 100 / pageH; // mm → viewBox units (page is 100 tall)
  const w = pageW * k, h = 100;
  const f = (v: number) => (v * k).toFixed(2);
  const shapes = frames.map(fr => {
    const b = fr.border;
    const widest = Math.max(b.width_top, b.width_right, b.width_bottom, b.width_left);
    // Outer extent of the border (an inner border lies over the photo).
    const out = (v: number) => b.position === 'outer' ? v : b.position === 'centered' ? v / 2 : 0;
    const [ot, or, ob, ol] = [b.width_top, b.width_right, b.width_bottom, b.width_left].map(out);
    let s = '';
    if (widest >= KEYLINE_MAX_MM) {
      s += `<rect class="lt-print" x="${f(fr.x - ol)}" y="${f(fr.y - ot)}" width="${f(fr.w + ol + or)}" height="${f(fr.h + ot + ob)}" fill="${b.color}"/>`;
    }
    const rx = Math.max(b.radius_tl, b.radius_tr, b.radius_br, b.radius_bl);
    s += `<rect class="lt-cell" x="${f(fr.x)}" y="${f(fr.y)}" width="${f(Math.max(fr.w, 0.5 / k))}" height="${f(Math.max(fr.h, 0.5 / k))}" rx="${widest > 0 ? f(rx) : 1}"/>`;
    if (widest > 0 && widest < KEYLINE_MAX_MM) {
      const p = 0.6 / k;
      s += `<rect class="lt-keyline" x="${f(fr.x - p)}" y="${f(fr.y - p)}" width="${f(fr.w + 2 * p)}" height="${f(fr.h + 2 * p)}"/>`;
    }
    const cx = f(fr.x + fr.w / 2), cy = f(fr.y + fr.h / 2);
    return fr.rotation_deg ? `<g transform="rotate(${(-fr.rotation_deg).toFixed(2)} ${cx} ${cy})">${s}</g>` : s;
  }).join('');
  const widthPx = Math.round(heightPx * pageW / pageH);
  return `<svg viewBox="0 0 ${w.toFixed(2)} ${h}" width="${widthPx}" height="${heightPx}" aria-hidden="true">` +
    `<rect class="lt-page" x="0" y="0" width="${w.toFixed(2)}" height="${h}" rx="2"/>${shapes}</svg>`;
}
