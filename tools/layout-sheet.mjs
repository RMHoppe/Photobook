#!/usr/bin/env node
// layout-sheet.mjs — Contact sheet of the built-in page-layout presets, for
// authoring them (web/layout-presets.ts). Every preset is realised by the
// same WASM code a drop runs (`page_layout_preview`), several seeds each so
// randomized recipes show their range.
//
//   npx tsc && node tools/layout-sheet.mjs [out.html] [--page 210x297] [--gap 3] [--margin 10] [--seeds 3] [--style collage]
//
// Needs the release WASM build in web/pkg (./build.sh).

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'web');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : def;
};
const [pw, ph] = opt('page', '210x297').split('x').map(Number);
const gap = Number(opt('gap', '3'));
const margin = Number(opt('margin', '10'));
const seeds = Number(opt('seeds', '3'));
const style = opt('style', '');
const out = resolve(args[0] ?? 'layout-sheet.html');

const wasm = await import(join(web, 'pkg/photobook_core.js'));
wasm.initSync({ module: readFileSync(join(web, 'pkg/photobook_core_bg.wasm')) });
const { BUILTIN_PRESETS, hashSeed } = await import(join(web, 'layout-presets.js'));
const { framesSvg } = await import(join(web, 'layout-thumb.js'));

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
let errors = 0;
const stepText = (s) => s.op === 'pinwheel' ? `pinwheel(${s.cells.join(',')})` : `cut(${s.cell}${s.axis}${s.at !== undefined ? `@${+s.at.toFixed(4)}` : s.parts !== 2 ? `×${s.parts}` : ''})`;
const rows = BUILTIN_PRESETS.filter(l => !style || l.style === style).map(l => {
  const randomized = (l.ops ?? []).some(op => ['randomize', 'randomize-layout', 'shuffle-layers'].includes(op.op));
  let count = '?';
  const thumbs = Array.from({ length: randomized ? seeds : 1 }, (_, i) => {
    const req = { steps: l.steps, ops: l.ops, gap_mm: gap, margin_mm: margin, seed: hashSeed(l.id) + i, page_w_mm: pw, page_h_mm: ph };
    const res = JSON.parse(wasm.page_layout_preview(JSON.stringify(req)));
    if (!res.ok) { errors++; return `<div class="err">${esc(res.error)}</div>`; }
    count = res.frames.length;
    return framesSvg(res.frames, pw, ph, 160);
  }).join('');
  const steps = l.steps.map(stepText).join(' ') || 'single frame';
  return `<figure><div class="thumbs">${thumbs}</div><figcaption><b>${esc(l.name)}</b><br><code>${esc(l.id)}</code> · ${l.style} · ${count}<br><code>${esc(steps)}</code></figcaption></figure>`;
}).join('\n');

writeFileSync(out, `<!doctype html><meta charset="utf-8"><title>Layout presets</title>
<style>
  body { font: 13px system-ui, sans-serif; margin: 16px; background: #e8e8e8; }
  main { display: flex; flex-wrap: wrap; gap: 18px; }
  figure { margin: 0; background: #fff; padding: 8px; border-radius: 6px; }
  .thumbs { display: flex; gap: 8px; }
  figcaption { margin-top: 6px; color: #333; }
  code { color: #777; }
  .err { color: #b00; width: 120px; }
  .lt-page { fill: #f6f3ee; } .lt-cell { fill: #8ea1b8; }
  .lt-print { stroke: #c9c4b8; stroke-width: 0.3; } .lt-keyline { fill: none; stroke: #444; stroke-width: 0.4; }
</style>
<p>${pw} × ${ph} mm page, gap ${gap} mm, margin ${margin} mm.</p>
<main>${rows}</main>`);
console.log(`wrote ${out}${errors ? ` (${errors} errors)` : ''}`);
