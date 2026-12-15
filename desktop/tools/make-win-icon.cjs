#!/usr/bin/env node
// Builds build/icon.ico, the Windows app icon, from the logo mark in
// web/logo-mark.svg. Run with `npm run icon:win` after changing the mark.
//
// The macOS icon (build/icon.svg → icon.png) keeps Apple's ~10 % transparent
// margin; on Windows that makes the icon look small, and electron-builder's
// downscaled .ico blurs the gaps between the rectangles. So each size here is
// drawn on its own pixel grid: the tile fills the square, every rectangle edge
// lands on a whole pixel and every gap is at least one pixel wide. A slightly
// lighter rim keeps the dark tile visible on a dark taskbar. No dependencies.

'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const MARK_SVG = path.join(ROOT, '..', 'web', 'logo-mark.svg');
const OUT = path.join(ROOT, 'build', 'icon.ico');

const SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const MARK_UNITS = 64;  // logo-mark.svg viewBox
const MARK_GAP = 4;     // gap between the mark's rectangles, in mark units
const TILE = '#2a2a2a';
const RIM = '#555555';

/** Rectangles of the mark (the background rect is skipped). */
function readMark() {
  const svg = fs.readFileSync(MARK_SVG, 'utf8');
  const rects = [];
  for (const m of svg.matchAll(/<rect\b([^>]*)\/>/g)) {
    const attr = (n) => { const a = m[1].match(new RegExp(`\\b${n}="([^"]*)"`)); return a ? a[1] : undefined; };
    const w = +attr('width'), h = +attr('height');
    if (w >= MARK_UNITS && h >= MARK_UNITS) continue;
    rects.push({ x: +(attr('x') || 0), y: +(attr('y') || 0), w, h, fill: attr('fill') });
  }
  if (rects.length === 0) throw new Error(`no rectangles in ${MARK_SVG}`);
  return rects;
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Is (px, py) inside the rounded rectangle? */
function inRRect(px, py, r) {
  if (px < r.x0 || px > r.x1 || py < r.y0 || py > r.y1) return false;
  const rad = r.rad;
  if (rad <= 0) return true;
  const cx = Math.min(Math.max(px, r.x0 + rad), r.x1 - rad);
  const cy = Math.min(Math.max(py, r.y0 + rad), r.y1 - rad);
  return (px - cx) ** 2 + (py - cy) ** 2 <= rad * rad;
}

/** RGBA pixels of the icon at `size` px. */
function render(size, mark) {
  const pad = Math.max(2, Math.round(size * 0.14));
  const n = size - 2 * pad;                              // mark extent, px
  const gap = Math.max(1, Math.round(MARK_GAP * n / MARK_UNITS));
  // Map the mark plus one trailing gap onto n + gap pixels, so each rectangle
  // with its following gap becomes a whole number of pixels.
  const k = (n + gap) / (MARK_UNITS + MARK_GAP);
  const cell = (v) => pad + Math.round(v * k);
  const markRad = size >= 64 ? Math.max(1, size / 256 * 2.5) : 0;

  const tileRad = size * 0.2;
  const rimW = Math.max(1, size / 128);
  const shapes = [
    { x0: 0, y0: 0, x1: size, y1: size, rad: tileRad, color: rgb(RIM) },
    { x0: rimW, y0: rimW, x1: size - rimW, y1: size - rimW, rad: tileRad - rimW, color: rgb(TILE) },
    ...mark.map((r) => ({
      x0: cell(r.x), y0: cell(r.y),
      x1: cell(r.x + r.w + MARK_GAP) - gap, y1: cell(r.y + r.h + MARK_GAP) - gap,
      rad: markRad, color: rgb(r.fill),
    })),
  ];

  const SS = 8; // supersamples per axis
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const fx = x + (sx + 0.5) / SS, fy = y + (sy + 0.5) / SS;
          let hit = null;
          for (const s of shapes) if (inRRect(fx, fy, s)) hit = s.color;
          if (hit) { r += hit[0]; g += hit[1]; b += hit[2]; a++; }
        }
      }
      const o = (y * size + x) * 4;
      if (a > 0) { px[o] = Math.round(r / a); px[o + 1] = Math.round(g / a); px[o + 2] = Math.round(b / a); }
      px[o + 3] = Math.round(255 * a / (SS * SS));
    }
  }
  return px;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** An .ico with one PNG-compressed image per size (Windows Vista and later). */
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + 16 * images.length;
  for (const { size, data } of images) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

const mark = readMark();
const images = SIZES.map((size) => ({ size, data: png(size, render(size, mark)) }));
fs.writeFileSync(OUT, ico(images));
// `--png <dir>` also writes each size as a PNG there, for a look.
const pngDir = process.argv[process.argv.indexOf('--png') + 1];
if (process.argv.includes('--png') && pngDir) {
  for (const { size, data } of images) fs.writeFileSync(path.join(pngDir, `icon-${size}.png`), data);
}
console.log(`wrote ${path.relative(process.cwd(), OUT)} (${SIZES.join(', ')} px)`);
