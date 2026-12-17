// layout-thumb.ts — SVG drawing of a realised page layout (the frames of
// `page_layout_preview`, in page mm). Pure; used by the layout browser and
// by the preset contact sheet (tools/layout-sheet.mjs).
//
// Styled by classes: `.lt-page` (also a background border), `.lt-cell` (photo), `.lt-print` (a border
// wide enough to read as a print), `.lt-keyline` (a hairline border),
// `.lt-shadow` (a drop shadow, a plain offset outline at this size).

import type { LayoutPreviewFrame, RRect } from './types.js';

/** Border widths below this (mm) are drawn as a keyline. */
const KEYLINE_MAX_MM = 1;

/** An SVG of `frames` on a `pageW × pageH` mm page, `heightPx` tall. */
export function framesSvg(frames: LayoutPreviewFrame[], pageW: number, pageH: number, heightPx = 72): string {
  const k = 100 / pageH; // mm → viewBox units (page is 100 tall)
  const w = pageW * k, h = 100;
  const f = (v: number) => (v * k).toFixed(2);
  // A rounded rect as a path with one arc per corner (`rect rx` can only
  // round all four alike); radii are resolved and fitted by Rust.
  const path = (r: RRect) => {
    const [tl, tr, br, bl] = r.radii;
    const [x0, y0, x1, y1] = [r.x, r.y, r.x + r.w, r.y + r.h];
    const arc = (rad: number, x: number, y: number) => `A${f(rad)} ${f(rad)} 0 0 1 ${f(x)} ${f(y)}`;
    return `M${f(x0 + tl)} ${f(y0)}H${f(x1 - tr)}${arc(tr, x1, y0 + tr)}V${f(y1 - br)}${arc(br, x1 - br, y1)}` +
      `H${f(x0 + bl)}${arc(bl, x0, y1 - bl)}V${f(y0 + tl)}${arc(tl, x0 + tl, y0)}Z`;
  };
  const shapes = frames.map(fr => {
    const clip = fr.clip;
    // A background border shows the page under the whole bordered shape
    // (drawn first, as the editor does).
    let s = fr.border && fr.border_background ? `<path class="lt-page" d="${path(fr.border.outer)}"/>` : '';
    if (clip.radii.some(r => r > 0)) {
      s += `<path class="lt-cell" d="${path(clip)}"/>`;
    } else {
      // Plain cells get a slight rounding so tiny thumbnails read softly.
      s += `<rect class="lt-cell" x="${f(clip.x)}" y="${f(clip.y)}" width="${f(Math.max(clip.w, 0.5 / k))}" height="${f(Math.max(clip.h, 0.5 / k))}" rx="1"/>`;
    }
    const ring = fr.border;
    const ringD = ring ? `d="${path(ring.outer)}${ring.inner.w > 0 && ring.inner.h > 0 ? path(ring.inner) : ''}" fill-rule="evenodd"` : '';
    if (ring && fr.border_background) {
      // Its part over the photo (inner or centred), again on top.
      const r = ring.inner;
      if (r.x !== clip.x || r.y !== clip.y || r.w !== clip.w || r.h !== clip.h) s += `<path class="lt-page" ${ringD}/>`;
    } else if (ring && fr.border_width >= KEYLINE_MAX_MM) {
      s += `<path class="lt-print" ${ringD} fill="${fr.border_color}"/>`;
    } else if (ring) {
      // Too thin to see at this size: a hairline along its outer edge.
      s += `<path class="lt-keyline" d="${path(ring.outer)}"/>`;
    }
    const cx = f(fr.x + fr.w / 2), cy = f(fr.y + fr.h / 2);
    const rotate = (inner: string) => fr.rotation_deg
      ? `<g transform="rotate(${(-fr.rotation_deg).toFixed(2)} ${cx} ${cy})">${inner}</g>` : inner;
    let shadow = '';
    const sh = fr.shadow;
    if (sh && sh.opacity > 0) {
      // Geometry resolved by Rust; the offset is in page axes (the light
      // does not turn with the frame).
      const [dx, dy] = fr.shadow_offset;
      const outline = `<path class="lt-shadow" d="${path(fr.outline)}" fill="${sh.color}" fill-opacity="${sh.opacity.toFixed(2)}"/>`;
      shadow = `<g transform="translate(${f(dx)} ${f(dy)})">${rotate(outline)}</g>`;
    }
    const opacity = fr.opacity ?? 1;
    const frame = rotate(s);
    return shadow + (opacity < 1 ? `<g opacity="${opacity.toFixed(2)}">${frame}</g>` : frame);
  }).join('');
  const widthPx = Math.round(heightPx * pageW / pageH);
  return `<svg viewBox="0 0 ${w.toFixed(2)} ${h}" width="${widthPx}" height="${heightPx}" aria-hidden="true">` +
    `<rect class="lt-page" x="0" y="0" width="${w.toFixed(2)}" height="${h}" rx="2"/>${shapes}</svg>`;
}
