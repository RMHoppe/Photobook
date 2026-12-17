// heic-webcodecs.ts — HEIC decoding by the platform's HEVC decoder (WebCodecs).
//
// A HEIC photo is HEVC intra frames: iPhones store a grid of 512 × 512 tiles,
// each a separate `hvc1` item. Chrome and Electron decode HEVC in hardware
// where the GPU or OS can (most machines since ~2016), so the tiles are fed
// to a `VideoDecoder` as key frames and drawn into a canvas: ~40–90 ms for a
// 12 MP photo against ~0.8 s for libheif in WASM (heic.ts), which remains the
// fallback for everything this path declines.
//
// Colours: the canvas takes the frames' primaries (iPhones: Display P3), so
// its pixels are the raw RGB of the photo, as libheif returns them, and the
// caller tags them with the file's ICC profile as before.
//
// The HEIF transforms (crop, rotation, mirror) and the fit to `maxSide` are
// one canvas transform, drawn once. Decodes run one at a time per thread
// (parallel decoders were slower); the first one in a session takes ~0.6 s
// longer while the decoder starts. A decoder that fails or stalls three times
// is not used again in that thread.

import { ascii, itemLocation, itemProperties, itemReferences, itemTypes, readMeta, type Box } from './heif-boxes.js';

/** A decoder that hasn't flushed after this long is given up (the first
 *  decode includes the decoder's start-up). */
const DECODE_TIMEOUT_MS = 10_000;
/** Failed decodes after which this thread stops trying the hardware. */
const MAX_FAILURES = 3;
/** Properties a tile or the primary may mark essential that this path
 *  handles (anything else goes to libheif). */
const KNOWN_PROPERTIES = new Set(['hvcC', 'ispe', 'colr', 'pixi', 'irot', 'imir', 'clap', 'rloc', 'lsel']);

type Transform =
  | { type: 'clap'; w: number; h: number; hoff: number; voff: number }
  | { type: 'irot'; angle: number }      // anticlockwise degrees
  | { type: 'imir'; axis: number };      // 0: left ↔ right, 1: top ↔ bottom

/** The coded primary image of a HEIC: a grid of HEVC tiles (or one tile). */
export interface HevcImage {
  codec: string;
  description: Uint8Array;
  tileW: number; tileH: number;
  cols: number; rows: number;
  /** Size of the reconstructed image before its transforms. */
  width: number; height: number;
  tiles: Uint8Array[];
  transforms: Transform[];
}

/** The primary image of the HEIC `bytes` as HEVC tiles; throws when it is
 *  anything this path doesn't handle (alpha, non-HEVC tiles, unknown
 *  essential properties, …). Exported for tests. */
export function parseHevcImage(bytes: Uint8Array): HevcImage {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const meta = readMeta(dv);
  const iinf = meta?.find('iinf'), iloc = meta?.find('iloc'), iprp = meta?.find('iprp'), iref = meta?.find('iref');
  if (!meta || !iinf || !iloc || !iprp) throw new Error('no HEIF item boxes');
  const types = itemTypes(dv, iinf);
  const props = itemProperties(dv, iprp);
  const own = (id: number) => props.get(id) ?? [];
  const prop = (id: number, type: string) => own(id).find(p => p.box.type === type)?.box;
  const idat = meta.find('idat');

  const itemData = (id: number): Uint8Array => {
    const loc = itemLocation(dv, iloc, id);
    if (!loc || loc.extents.length === 0) throw new Error(`item ${id} has no data`);
    const base = loc.method === 0 ? 0 : loc.method === 1 && idat ? idat.body : -1;
    if (base < 0) throw new Error(`construction method ${loc.method}`);
    const limit = loc.method === 1 ? idat!.end : bytes.length;
    const parts = loc.extents.map(x => {
      const start = base + x.offset, end = x.length ? start + x.length : limit;
      if (end > limit) throw new Error(`item ${id} lies past the end of the file`);
      return bytes.subarray(start, end);
    });
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of parts) { out.set(a, o); o += a.length; }
    return out;
  };

  const primary = meta.primary;
  const kind = types.get(primary);
  let tileIds: number[], cols = 1, rows = 1, width = 0, height = 0;
  if (kind === 'grid') {
    tileIds = (iref && itemReferences(dv, iref, 'dimg').find(r => r.from === primary)?.to) ?? [];
    const g = itemData(primary);
    const gv = new DataView(g.buffer, g.byteOffset, g.byteLength);
    const large = (gv.getUint8(1) & 1) !== 0;
    rows = gv.getUint8(2) + 1; cols = gv.getUint8(3) + 1;
    width = large ? gv.getUint32(4) : gv.getUint16(4);
    height = large ? gv.getUint32(8) : gv.getUint16(6);
    if (tileIds.length !== rows * cols) throw new Error('grid tile count');
  } else if (kind === 'hvc1') {
    tileIds = [primary];
  } else {
    throw new Error(`primary item type ${kind}`);
  }

  // An alpha plane (an `auxl` item of the primary) needs libheif.
  if (iref) {
    for (const r of itemReferences(dv, iref, 'auxl')) {
      const auxC = r.to.includes(primary) ? prop(r.from, 'auxC') : undefined;
      if (auxC && ascii(dv, auxC.body + 4, auxC.end - auxC.body - 4).includes('alpha')) throw new Error('alpha');
    }
  }
  for (const id of [primary, ...tileIds]) {
    const unknown = own(id).find(p => p.essential && !KNOWN_PROPERTIES.has(p.box.type));
    if (unknown) throw new Error(`essential property ${unknown.box.type}`);
  }

  const hvcC = prop(tileIds[0], 'hvcC'), ispe = prop(tileIds[0], 'ispe');
  if (!hvcC || !ispe) throw new Error('tile without hvcC or ispe');
  const tileW = dv.getUint32(ispe.body + 4), tileH = dv.getUint32(ispe.body + 8);
  for (const id of tileIds) {
    const i = prop(id, 'ispe');
    if (types.get(id) !== 'hvc1' || prop(id, 'hvcC') !== hvcC || !i
      || dv.getUint32(i.body + 4) !== tileW || dv.getUint32(i.body + 8) !== tileH) throw new Error('mixed tiles');
    if (id !== primary && own(id).some(p => ['irot', 'imir', 'clap'].includes(p.box.type))) throw new Error('transformed tile');
  }
  if (kind === 'hvc1') { width = tileW; height = tileH; }
  if (!width || !height || width > cols * tileW || height > rows * tileH) throw new Error('grid size');

  const description = bytes.slice(hvcC.body, hvcC.end);
  return {
    codec: hevcCodecString(description), description, tileW, tileH, cols, rows, width, height,
    tiles: tileIds.map(itemData),
    transforms: own(primary).map(p => p.box).flatMap(b => transformOf(dv, b)),
  };
}

function transformOf(dv: DataView, b: Box): Transform[] {
  if (b.type === 'irot') return [{ type: 'irot', angle: (dv.getUint8(b.body) & 3) * 90 }];
  if (b.type === 'imir') return [{ type: 'imir', axis: dv.getUint8(b.body) & 1 }];
  if (b.type !== 'clap') return [];
  const frac = (off: number) => {
    const d = dv.getUint32(off + 4);
    if (!d) throw new Error('clap');
    return dv.getInt32(off) / d;
  };
  return [{ type: 'clap', w: frac(b.body), h: frac(b.body + 8), hoff: frac(b.body + 16), voff: frac(b.body + 24) }];
}

/** RFC 6381 codec string (`hvc1.…`) of an HEVC decoder configuration record
 *  (ISO/IEC 14496-15, annex E). Exported for tests. */
export function hevcCodecString(h: Uint8Array): string {
  const space = h[1] >> 6, tier = (h[1] >> 5) & 1, profile = h[1] & 31;
  let compat = ((h[2] << 24) | (h[3] << 16) | (h[4] << 8) | h[5]) >>> 0, reversed = 0;
  for (let i = 0; i < 32; i++) { reversed = ((reversed << 1) | (compat & 1)) >>> 0; compat >>>= 1; }
  const constraints = [...h.subarray(6, 12)];
  while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
  return `hvc1.${['', 'A', 'B', 'C'][space]}${profile}.${reversed.toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${h[12]}`
    + constraints.map(b => '.' + b.toString(16).toUpperCase()).join('');
}

/** A 2D affine transform [a, b, c, d, e, f] as the canvas takes it. */
type Matrix = [number, number, number, number, number, number];

/** `t` applied after `m`. */
function then(m: Matrix, t: Matrix): Matrix {
  return [
    t[0] * m[0] + t[2] * m[1], t[1] * m[0] + t[3] * m[1],
    t[0] * m[2] + t[2] * m[3], t[1] * m[2] + t[3] * m[3],
    t[0] * m[4] + t[2] * m[5] + t[4], t[1] * m[4] + t[3] * m[5] + t[5],
  ];
}

/** Where the reconstructed image goes: the output size and the transform
 *  from image pixels to output pixels (crop, rotation, mirror in order, then
 *  the fit to `maxSide`). Exported for tests. */
export function outputLayout(width: number, height: number, transforms: Transform[], maxSide: number): { width: number; height: number; matrix: Matrix } {
  let m: Matrix = [1, 0, 0, 1, 0, 0], w = width, h = height;
  for (const t of transforms) {
    if (t.type === 'clap') {
      const cw = Math.round(t.w), ch = Math.round(t.h);
      const x = Math.round((w - 1) / 2 + t.hoff - (cw - 1) / 2), y = Math.round((h - 1) / 2 + t.voff - (ch - 1) / 2);
      m = then(m, [1, 0, 0, 1, -x, -y]);
      w = cw; h = ch;
    } else if (t.type === 'irot') {
      if (t.angle === 90) { m = then(m, [0, -1, 1, 0, 0, w]); [w, h] = [h, w]; }
      else if (t.angle === 180) m = then(m, [-1, 0, 0, -1, w, h]);
      else if (t.angle === 270) { m = then(m, [0, 1, -1, 0, h, 0]); [w, h] = [h, w]; }
    } else {
      m = then(m, t.axis === 0 ? [-1, 0, 0, 1, w, 0] : [1, 0, 0, -1, 0, h]);
    }
  }
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const ow = Math.max(1, Math.round(w * scale)), oh = Math.max(1, Math.round(h * scale));
  return { width: ow, height: oh, matrix: then(m, [ow / w, 0, 0, oh / h, 0, 0]) };
}

let failures = 0;
const supported = new Map<string, Promise<boolean>>();
let queue: Promise<unknown> = Promise.resolve();

/**
 * Decode the primary image of the HEIC `bytes` with the platform's HEVC
 * decoder, transformed upright and fitted within `maxSide`: raw RGBA in the
 * photo's own colour space (tag it with the file's ICC). Null when this
 * thread has no usable decoder for it; the caller then uses libheif.
 */
export async function decodeHeicHardware(bytes: Uint8Array, maxSide = Infinity): Promise<ImageData | null> {
  if (typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined' || failures >= MAX_FAILURES) return null;
  let image: HevcImage;
  try { image = parseHevcImage(bytes); } catch { return null; }
  const config: VideoDecoderConfig = {
    codec: image.codec, description: image.description,
    codedWidth: image.tileW, codedHeight: image.tileH, optimizeForLatency: true,
  };
  if (!await isSupported(config)) return null;
  const run = queue.then(() => decodeImage(image, config, maxSide));
  queue = run.catch(() => undefined);
  try {
    return await run;
  } catch (err) {
    failures++;
    console.warn(`[heic] hardware decode failed (${failures}/${MAX_FAILURES}), using libheif:`, err);
    return null;
  }
}

function isSupported(config: VideoDecoderConfig): Promise<boolean> {
  const key = `${config.codec} ${config.codedWidth}x${config.codedHeight}`;
  let p = supported.get(key);
  if (!p) {
    p = VideoDecoder.isConfigSupported(config).then(r => r.supported === true, () => false);
    supported.set(key, p);
  }
  return p;
}

async function decodeImage(image: HevcImage, config: VideoDecoderConfig, maxSide: number): Promise<ImageData> {
  // The tiles go into a canvas in the frames' colour space, created at the
  // first frame (only then is it known).
  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;
  let colorSpace: PredefinedColorSpace = 'srgb';
  let frames = 0, failed: unknown = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fail: (err: unknown) => void = () => undefined;
  const failure = new Promise<never>((_, reject) => { fail = reject; });

  const decoder = new VideoDecoder({
    output: frame => {
      try {
        if (!ctx) {
          const primaries: string | null = frame.colorSpace.primaries;   // the DOM types lack smpte432
          if (primaries === 'smpte432') colorSpace = 'display-p3';
          else if (primaries && primaries !== 'bt709') throw new Error(`colour primaries ${primaries}`);
          canvas = new OffscreenCanvas(image.width, image.height);
          ctx = canvas.getContext('2d', { colorSpace });
          if (!ctx) throw new Error('no 2D canvas');
        }
        const i = Math.round(frame.timestamp);
        ctx.drawImage(frame, (i % image.cols) * image.tileW, Math.floor(i / image.cols) * image.tileH);
        frames++;
      } catch (err) {
        failed ??= err;
        fail(err);
      } finally {
        frame.close();
      }
    },
    error: err => { failed ??= err; fail(err); },
  });
  try {
    decoder.configure(config);
    image.tiles.forEach((data, i) => decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: i, data })));
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the decoder stalled')), DECODE_TIMEOUT_MS);
    });
    await Promise.race([decoder.flush(), failure, timeout]);
  } finally {
    clearTimeout(timer);
    if (decoder.state !== 'closed') decoder.close();
  }
  if (failed) throw failed;
  if (frames !== image.tiles.length || !canvas || !ctx) throw new Error(`${frames} of ${image.tiles.length} tiles decoded`);
  const source: OffscreenCanvas = canvas;

  const out = outputLayout(image.width, image.height, image.transforms, maxSide);
  let target = source, tctx: OffscreenCanvasRenderingContext2D = ctx;
  const identity = out.matrix.every((v, i) => v === [1, 0, 0, 1, 0, 0][i]);
  if (!identity || out.width !== image.width || out.height !== image.height) {
    target = new OffscreenCanvas(out.width, out.height);
    const c = target.getContext('2d', { colorSpace });
    if (!c) throw new Error('no 2D canvas');
    c.imageSmoothingQuality = 'high';
    c.setTransform(...out.matrix);
    c.drawImage(source, 0, 0);
    source.width = source.height = 0;   // free the full-size tiles now
    tctx = c;
  }
  const pixels = tctx.getImageData(0, 0, out.width, out.height, { colorSpace });
  target.width = target.height = 0;
  // Untagged, like libheif's output: the caller attaches the file's profile.
  return new ImageData(pixels.data, out.width, out.height);
}
