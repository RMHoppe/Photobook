// heic.ts — HEIC/HEIF photos (iPhones, many Android phones).
//
// Only Safari decodes HEIC natively, and the Rust export reads JPEG and PNG,
// so HEIC photos are decoded here with libheif: the LGPL Emscripten build from
// the libheif-js package, copied to web/lib/ by tools/vendor-libs.mjs and
// loaded on the first HEIC photo (~1.5 MB). Nothing is written to disk:
//   - proxies (proxy-decode.ts) are decoded to bitmaps;
//   - the export (`readPhotoBytes`) gets an in-memory JPEG of the full photo
//     that carries the photo's ICC profile (iPhones shoot Display P3), so the
//     Rust pipeline converts its colours like any other JPEG's.
// libheif applies the HEIF transforms (rotation, mirror, crop), so decoded
// pixels are upright and the HEIC's EXIF orientation must be ignored; the
// transcoded JPEG carries no EXIF.
//
// The size, colour profile and EXIF block are read from the file's boxes
// (`heifInfo`), so dimensions and capture dates need no decode.

import { readImageSource, type ImageSource } from './types.js';

/** Brands of HEIF files with HEVC images. AVIF (also HEIF) is left to the
 *  browser, which decodes it natively. */
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

/** JPEG quality of the in-memory copy the export decodes (it re-encodes
 *  after cropping and resampling anyway). */
const EXPORT_JPEG_QUALITY = 0.95;

/** True when the file head `dv` is a HEIC (HEIF with HEVC, not AVIF). */
export function isHeic(dv: DataView): boolean {
  if (dv.byteLength < 16 || ascii(dv, 4, 4) !== 'ftyp') return false;
  const size = Math.min(dv.getUint32(0), dv.byteLength);
  const brands = [ascii(dv, 8, 4)];
  for (let off = 16; off + 4 <= size; off += 4) brands.push(ascii(dv, off, 4));
  return !brands.some(b => AVIF_BRANDS.has(b)) && brands.some(b => HEIC_BRANDS.has(b));
}

/** True when `blob` is a HEIC (read by libheif, not the browser). */
export async function isHeicBlob(blob: Blob): Promise<boolean> {
  try {
    return isHeic(new DataView(await blob.slice(0, 64).arrayBuffer()));
  } catch {
    return false;
  }
}

/** What the boxes of a HEIC say about its primary image. */
export interface HeifInfo {
  /** Size as displayed (crop and rotation applied), 0 × 0 when not recorded. */
  width: number;
  height: number;
  /** The ICC profile (`colr` of type prof/rICC), if any. */
  icc: Uint8Array | null;
  /** File range of the EXIF item (a 4-byte offset, then the TIFF block). */
  exif: { offset: number; length: number } | null;
}

/** Parse the `meta` box at the head of a HEIC. `dv` must cover it (a few KB
 *  after `ftyp`); null when it doesn't or the file isn't a HEIF. */
export function heifInfo(dv: DataView): HeifInfo | null {
  try {
    const meta = boxes(dv, 0, dv.byteLength).find(b => b.type === 'meta');
    if (!meta || meta.end > dv.byteLength) return null;
    const children = boxes(dv, meta.body + 4, meta.end);   // meta is a FullBox
    const find = (type: string) => children.find(b => b.type === type);

    const pitm = find('pitm');
    const primary = pitm ? (dv.getUint8(pitm.body) === 0 ? dv.getUint16(pitm.body + 4) : dv.getUint32(pitm.body + 4)) : 1;

    // Properties of the primary item, in association order.
    const iprp = find('iprp');
    const iprpKids = iprp ? boxes(dv, iprp.body, iprp.end) : [];
    const ipco = iprpKids.find(b => b.type === 'ipco');
    const props = ipco ? boxes(dv, ipco.body, ipco.end) : [];
    const own: Box[] = [];
    for (const ipma of iprpKids.filter(b => b.type === 'ipma')) {
      const version = dv.getUint8(ipma.body), wide = (dv.getUint32(ipma.body) & 1) !== 0;
      let p = ipma.body + 4;
      const count = dv.getUint32(p); p += 4;
      for (let i = 0; i < count; i++) {
        const id = version < 1 ? dv.getUint16(p) : dv.getUint32(p);
        p += version < 1 ? 2 : 4;
        const n = dv.getUint8(p++);
        for (let k = 0; k < n; k++) {
          const index = wide ? dv.getUint16(p) & 0x7FFF : dv.getUint8(p) & 0x7F;
          p += wide ? 2 : 1;
          if (id === primary && index > 0 && props[index - 1]) own.push(props[index - 1]);
        }
      }
    }

    let width = 0, height = 0;
    const ispe = own.find(b => b.type === 'ispe');
    if (ispe) { width = dv.getUint32(ispe.body + 4); height = dv.getUint32(ispe.body + 8); }
    for (const b of own) {
      if (b.type === 'clap') {
        const frac = (off: number) => { const d = dv.getUint32(off + 4); return d ? dv.getUint32(off) / d : 0; };
        width = Math.round(frac(b.body)); height = Math.round(frac(b.body + 8));
      } else if (b.type === 'irot' && (dv.getUint8(b.body) & 1) === 1) {
        [width, height] = [height, width];
      }
    }

    // The primary's colour profile, else any ICC profile in the file.
    const isIcc = (b: Box) => b.type === 'colr' && ['prof', 'rICC'].includes(ascii(dv, b.body, 4));
    const colr = own.find(isIcc) ?? props.find(isIcc);
    const icc = colr ? new Uint8Array(dv.buffer.slice(dv.byteOffset + colr.body + 4, dv.byteOffset + colr.end)) : null;

    return { width, height, icc, exif: exifRange(dv, find('iinf'), find('iloc')) };
  } catch {
    return null;   // truncated or malformed boxes
  }
}

/** File range of the first `Exif` item, from `iinf` (item types) and `iloc`
 *  (where each item's bytes are). Only file-offset items (construction 0). */
function exifRange(dv: DataView, iinf: Box | undefined, iloc: Box | undefined): HeifInfo['exif'] {
  if (!iinf || !iloc) return null;
  const v = dv.getUint8(iinf.body);
  let exifId = -1;
  for (const infe of boxes(dv, iinf.body + 4 + (v === 0 ? 2 : 4), iinf.end)) {
    const iv = dv.getUint8(infe.body);
    if (infe.type !== 'infe' || iv < 2) continue;
    const id = iv === 2 ? dv.getUint16(infe.body + 4) : dv.getUint32(infe.body + 4);
    const typeAt = infe.body + 4 + (iv === 2 ? 2 : 4) + 2;
    if (ascii(dv, typeAt, 4) === 'Exif') { exifId = id; break; }
  }
  if (exifId < 0) return null;

  const version = dv.getUint8(iloc.body);
  let p = iloc.body + 4;
  const sizes = dv.getUint8(p), sizes2 = dv.getUint8(p + 1);
  p += 2;
  const offSize = sizes >> 4, lenSize = sizes & 15, baseSize = sizes2 >> 4;
  const indexSize = version >= 1 ? sizes2 & 15 : 0;
  const uint = (n: number): number => {
    let x = 0;
    for (let i = 0; i < n; i++) x = x * 256 + dv.getUint8(p + i);
    p += n;
    return x;
  };
  const count = uint(version < 2 ? 2 : 4);
  for (let i = 0; i < count; i++) {
    const id = uint(version < 2 ? 2 : 4);
    const method = version >= 1 ? uint(2) & 15 : 0;
    uint(2);                                  // data_reference_index
    const base = uint(baseSize);
    const extents = uint(2);
    let first: { offset: number; length: number } | null = null;
    for (let e = 0; e < extents; e++) {
      uint(indexSize);
      const offset = base + uint(offSize), length = uint(lenSize);
      first ??= { offset, length };
    }
    if (id === exifId) return method === 0 && extents === 1 ? first : null;
  }
  return null;
}

interface Box { type: string; body: number; end: number }

/** The boxes in [start, end): type, payload start, end. */
function boxes(dv: DataView, start: number, end: number): Box[] {
  const out: Box[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    let body = p + 8;
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); body += 8; }
    else if (size === 0) size = end - p;
    if (size < body - p) break;
    out.push({ type: ascii(dv, p + 4, 4), body, end: p + size });
    p += size;
  }
  return out;
}

function ascii(dv: DataView, off: number, n: number): string {
  let s = '';
  for (let i = 0; i < n && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
  return s;
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/** The parts of libheif-js's API used here. */
interface LibHeif {
  HeifDecoder: new () => HeifDecoder;
  heif_context_free(context: unknown): void;
}
interface HeifDecoder { decoder: unknown; decode(bytes: Uint8Array): HeifImage[] }
interface HeifImage {
  is_primary(): boolean;
  get_width(): number;
  get_height(): number;
  display(target: { data: Uint8ClampedArray; width: number; height: number }, done: (ok: unknown) => void): void;
  free(): void;
}

let libheif: Promise<LibHeif> | null = null;

/** libheif, loaded on first use (once per worker / the main thread). */
function loadLibheif(): Promise<LibHeif> {
  libheif ??= (async () => {
    const lib = new URL('./lib/', import.meta.url);
    const [mod, wasmBinary] = await Promise.all([
      import(new URL('libheif.js', lib).href) as Promise<{ default: (o: { wasmBinary: ArrayBuffer }) => Promise<LibHeif> }>,
      fetch(new URL('libheif.wasm', lib)).then(r => {
        if (!r.ok) throw new Error(`HEIC decoder unavailable (${r.status})`);
        return r.arrayBuffer();
      }),
    ]);
    return mod.default({ wasmBinary });
  })();
  libheif.catch(() => { libheif = null; });   // a failed load is retried with the next photo
  return libheif;
}

/** A decoded HEIC: upright RGBA pixels, and the profile they are in. */
export interface DecodedHeic { image: ImageData; icc: Uint8Array | null }

/** Decode the primary image of a HEIC at full size. */
export async function decodeHeic(bytes: Uint8Array): Promise<DecodedHeic> {
  const lib = await loadLibheif();
  const icc = heifInfo(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))?.icc ?? null;
  const decoder = new lib.HeifDecoder();
  let images: HeifImage[] = [];
  try {
    images = decoder.decode(bytes);
    const primary = images.find(im => im.is_primary()) ?? images[0];
    if (!primary) throw new Error('No image in this HEIC file');
    const width = primary.get_width(), height = primary.get_height();
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => primary.display({ data, width, height },
      ok => ok ? resolve() : reject(new Error('HEIC decoding failed'))));
    return { image: new ImageData(data, width, height), icc };
  } finally {
    for (const im of images) im.free();
    if (decoder.decoder) lib.heif_context_free(decoder.decoder);
  }
}

/** JPEG bytes of `src`, tagged with `icc` when given so that readers
 *  (the browser, the Rust export) convert its colours. */
export async function encodeJpeg(src: ImageData | ImageBitmap, quality: number, icc: Uint8Array | null): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(src.width, src.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No 2D canvas for JPEG encoding');
  if (src instanceof ImageData) ctx.putImageData(src, 0, 0);
  else ctx.drawImage(src, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  const jpeg = new Uint8Array(await blob.arrayBuffer());
  return icc ? withIccProfile(jpeg, icc) : jpeg;
}

/** `jpeg` with `icc` as its APP2 ICC_PROFILE segments (after the leading
 *  APPn segments, replacing any profile the encoder wrote). Exported for tests. */
export function withIccProfile(jpeg: Uint8Array, icc: Uint8Array): Uint8Array {
  const CHUNK = 65535 - 2 - 14;   // segment length field, "ICC_PROFILE\0", seq, count
  const chunks = Math.ceil(icc.length / CHUNK);
  if (chunks === 0 || chunks > 255 || jpeg[0] !== 0xFF || jpeg[1] !== 0xD8) return jpeg;
  const parts: Uint8Array[] = [jpeg.subarray(0, 2)];
  let p = 2;
  while (p + 4 <= jpeg.length && jpeg[p] === 0xFF && jpeg[p + 1] >= 0xE0 && jpeg[p + 1] <= 0xEF) {
    const end = p + 2 + ((jpeg[p + 2] << 8) | jpeg[p + 3]);
    const seg = jpeg.subarray(p, end);
    const isIcc = jpeg[p + 1] === 0xE2 && String.fromCharCode(...seg.subarray(4, 16)) === 'ICC_PROFILE\0';
    if (!isIcc) parts.push(seg);
    p = end;
  }
  for (let i = 0; i < chunks; i++) {
    const data = icc.subarray(i * CHUNK, (i + 1) * CHUNK);
    const seg = new Uint8Array(18 + data.length);
    const len = 16 + data.length;
    seg.set([0xFF, 0xE2, len >> 8, len & 0xFF]);
    for (let k = 0; k < 12; k++) seg[4 + k] = 'ICC_PROFILE\0'.charCodeAt(k);
    seg[16] = i + 1;
    seg[17] = chunks;
    seg.set(data, 18);
    parts.push(seg);
  }
  parts.push(jpeg.subarray(p));
  const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of parts) { out.set(a, o); o += a.length; }
  return out;
}

/** A photo's bytes for the export (Rust reads JPEG and PNG): the file as it
 *  is, or for a HEIC a full-size JPEG made in memory. */
export async function readPhotoBytes(source: ImageSource): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readImageSource(source));
  if (!isHeic(new DataView(bytes.buffer, 0, Math.min(bytes.length, 64)))) return bytes;
  const { image, icc } = await decodeHeic(bytes);
  return encodeJpeg(image, EXPORT_JPEG_QUALITY, icc);
}
