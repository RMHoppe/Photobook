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

    const [width, height] = displaySize(dv, own);

    // The primary's colour profile, else any ICC profile in the file.
    const isIcc = (b: Box) => b.type === 'colr' && ['prof', 'rICC'].includes(ascii(dv, b.body, 4));
    const colr = own.find(isIcc) ?? props.find(isIcc);
    const icc = colr ? new Uint8Array(dv.buffer.slice(dv.byteOffset + colr.body + 4, dv.byteOffset + colr.end)) : null;

    return { width, height, icc, exif: exifRange(dv, find('iinf'), find('iloc')) };
  } catch {
    return null;   // truncated or malformed boxes
  }
}

/** An item's size as displayed, from its properties (`ispe`, then `clap`
 *  and `irot` in association order); 0 × 0 when not recorded. */
function displaySize(dv: DataView, own: Box[]): [number, number] {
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
  return [width, height];
}

/** File range of the first `Exif` item, from `iinf` (item types) and `iloc`
 *  (where each item's bytes are). Only file-offset items (construction 0). */
function exifRange(dv: DataView, iinf: Box | undefined, iloc: Box | undefined): HeifInfo['exif'] {
  if (!iinf || !iloc) return null;
  const exifId = [...itemTypes(dv, iinf)].find(([, type]) => type === 'Exif')?.[0];
  if (exifId === undefined) return null;
  const extents = itemExtents(dv, iloc, exifId);
  return extents?.length === 1 ? extents[0] : null;
}

/** Item id → item type (`hvc1`, `grid`, `Exif`, …) from `iinf`. */
function itemTypes(dv: DataView, iinf: Box): Map<number, string> {
  const out = new Map<number, string>();
  const v = dv.getUint8(iinf.body);
  for (const infe of boxes(dv, iinf.body + 4 + (v === 0 ? 2 : 4), iinf.end)) {
    const iv = dv.getUint8(infe.body);
    if (infe.type !== 'infe' || iv < 2) continue;
    const id = iv === 2 ? dv.getUint16(infe.body + 4) : dv.getUint32(infe.body + 4);
    const typeAt = infe.body + 4 + (iv === 2 ? 2 : 4) + 2;
    out.set(id, ascii(dv, typeAt, 4));
  }
  return out;
}

/** File ranges of item `itemId`'s bytes, in order, from `iloc`; null when the
 *  item isn't listed or isn't stored at file offsets (construction 0). */
function itemExtents(dv: DataView, iloc: Box, itemId: number): { offset: number; length: number }[] | null {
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
    const extentCount = uint(2);
    const extents: { offset: number; length: number }[] = [];
    for (let e = 0; e < extentCount; e++) {
      uint(indexSize);
      const offset = base + uint(offSize), length = uint(lenSize);
      extents.push({ offset, length });
    }
    if (id === itemId) return method === 0 && extentCount > 0 && extents.every(x => x.length > 0) ? extents : null;
  }
  return null;
}

/** File head read for the thumbnail's boxes; a longer `meta` box is read whole. */
const THUMB_HEAD_BYTES = 64 * 1024;
/** Largest thumbnail item taken (bytes): a bigger one is no quick preview. */
const MAX_THUMB_BYTES = 512 * 1024;

/**
 * The primary image's embedded thumbnail (iPhones: 320 × 240 HEVC) as a
 * stand-alone HEIC holding only that item, with the item's own properties
 * (rotation, colour profile), so libheif decodes it upright in a few ms
 * instead of the full photo's ~1 s. Reads only the file's boxes and the
 * thumbnail's bytes; null when the file has no HEVC thumbnail.
 */
export async function heicThumbnailFile(blob: Blob): Promise<Uint8Array | null> {
  let head = new DataView(await blob.slice(0, THUMB_HEAD_BYTES).arrayBuffer());
  if (!isHeic(head)) return null;
  const meta = boxes(head, 0, head.byteLength).find(b => b.type === 'meta');
  if (meta && meta.end > head.byteLength && meta.end <= 4 * 1024 * 1024) {
    head = new DataView(await blob.slice(0, meta.end).arrayBuffer());
  }
  const item = thumbnailItem(head);
  if (!item) return null;
  const data = await Promise.all(item.extents.map(async x => {
    const bytes = new Uint8Array(await blob.slice(x.offset, x.offset + x.length).arrayBuffer());
    if (bytes.length !== x.length) throw new Error('HEIC thumbnail lies past the end of the file');
    return bytes;
  }));
  return thumbnailHeic(item.properties, data);
}

/** The largest HEVC thumbnail (`thmb` reference) of the primary item: its
 *  property boxes (raw, with their essential flags) and its file extents. */
export function thumbnailItem(dv: DataView): { properties: { box: Uint8Array; essential: boolean }[]; extents: { offset: number; length: number }[] } | null {
  try {
    const meta = boxes(dv, 0, dv.byteLength).find(b => b.type === 'meta');
    if (!meta || meta.end > dv.byteLength) return null;
    const children = boxes(dv, meta.body + 4, meta.end);
    const find = (type: string) => children.find(b => b.type === type);
    const pitm = find('pitm'), iref = find('iref'), iinf = find('iinf'), iloc = find('iloc'), iprp = find('iprp');
    if (!pitm || !iref || !iinf || !iloc || !iprp) return null;
    const primary = dv.getUint8(pitm.body) === 0 ? dv.getUint16(pitm.body + 4) : dv.getUint32(pitm.body + 4);

    // Thumbnails: `thmb` references from the thumbnail to the primary.
    const wideIds = dv.getUint8(iref.body) !== 0;
    const id = (p: number) => wideIds ? dv.getUint32(p) : dv.getUint16(p);
    const idSize = wideIds ? 4 : 2;
    const types = itemTypes(dv, iinf);
    const candidates: number[] = [];
    for (const ref of boxes(dv, iref.body + 4, iref.end)) {
      if (ref.type !== 'thmb') continue;
      const from = id(ref.body);
      const count = dv.getUint16(ref.body + idSize);
      for (let i = 0; i < count; i++) {
        if (id(ref.body + idSize + 2 + i * idSize) === primary && types.get(from) === 'hvc1') candidates.push(from);
      }
    }

    // Each candidate's properties, from ipco + ipma.
    const iprpKids = boxes(dv, iprp.body, iprp.end);
    const ipco = iprpKids.find(b => b.type === 'ipco');
    const props = ipco ? boxes(dv, ipco.body, ipco.end) : [];
    const own = new Map<number, { box: Box; essential: boolean }[]>(candidates.map(c => [c, []]));
    for (const ipma of iprpKids.filter(b => b.type === 'ipma')) {
      const version = dv.getUint8(ipma.body), wide = (dv.getUint32(ipma.body) & 1) !== 0;
      let p = ipma.body + 4;
      const count = dv.getUint32(p); p += 4;
      for (let i = 0; i < count; i++) {
        const item = version < 1 ? dv.getUint16(p) : dv.getUint32(p);
        p += version < 1 ? 2 : 4;
        const n = dv.getUint8(p++);
        for (let k = 0; k < n; k++) {
          const raw = wide ? dv.getUint16(p) : dv.getUint8(p);
          p += wide ? 2 : 1;
          const index = raw & (wide ? 0x7FFF : 0x7F);
          const essential = (raw & (wide ? 0x8000 : 0x80)) !== 0;
          if (index > 0 && props[index - 1]) own.get(item)?.push({ box: props[index - 1], essential });
        }
      }
    }

    // The canvas fits a photo by its bitmap's aspect, so a thumbnail must
    // have the photo's (a cropped primary may not).
    const info = heifInfo(dv);
    const aspect = info && info.width > 0 && info.height > 0 ? info.width / info.height : 0;
    let best: { properties: { box: Uint8Array; essential: boolean }[]; extents: { offset: number; length: number }[] } | null = null;
    let bestPx = 0;
    for (const c of candidates) {
      const list = own.get(c)!;
      const [w, h] = displaySize(dv, list.map(x => x.box));
      const extents = itemExtents(dv, iloc, c);
      if (!w || !h || !aspect || Math.abs(w / h / aspect - 1) > 0.01) continue;
      if (!extents || !list.some(x => x.box.type === 'hvcC')) continue;
      if (extents.reduce((n, x) => n + x.length, 0) > MAX_THUMB_BYTES) continue;
      const px = w * h;
      if (px <= bestPx) continue;
      bestPx = px;
      best = {
        properties: list.map(x => ({ box: new Uint8Array(dv.buffer.slice(dv.byteOffset + x.box.body - 8, dv.byteOffset + x.box.end)), essential: x.essential })),
        extents,
      };
    }
    return best;
  } catch {
    return null;   // truncated or malformed boxes
  }
}

/** A minimal HEIC whose primary (and only) item is one `hvc1` image with
 *  `properties` (raw boxes) and the coded bytes `data` (its extents in order). */
export function thumbnailHeic(properties: { box: Uint8Array; essential: boolean }[], data: Uint8Array[]): Uint8Array {
  const u8 = (x: number) => [x & 0xFF];
  const u16 = (x: number) => [(x >> 8) & 0xFF, x & 0xFF];
  const u32 = (x: number) => [(x >>> 24) & 0xFF, (x >> 16) & 0xFF, (x >> 8) & 0xFF, x & 0xFF];
  const str = (s: string) => [...s].map(c => c.charCodeAt(0));
  const box = (type: string, ...parts: (number[] | Uint8Array)[]): Uint8Array => {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    out.set([...u32(size), ...str(type)]);
    let o = 8;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const full = (type: string, version: number, ...parts: (number[] | Uint8Array)[]) =>
    box(type, [version, 0, 0, 0], ...parts);

  const ftyp = box('ftyp', str('heic'), u32(0), str('mif1'), str('heic'));
  const meta = (dataOffset: number) => {
    let offset = dataOffset;
    const extents = data.flatMap(d => { const e = [...u32(offset), ...u32(d.length)]; offset += d.length; return e; });
    return full('meta', 0,
      full('hdlr', 0, u32(0), str('pict'), u32(0), u32(0), u32(0), [0]),
      full('pitm', 0, u16(1)),
      full('iloc', 0, [0x44, 0x00], u16(1), u16(1), u16(0), u16(data.length), extents),
      full('iinf', 0, u16(1), full('infe', 2, u16(1), u16(0), str('hvc1'), [0])),
      box('iprp',
        box('ipco', ...properties.map(p => p.box)),
        full('ipma', 0, u32(1), u16(1), u8(properties.length),
          properties.map((p, i) => (p.essential ? 0x80 : 0) | (i + 1)))),
    );
  };
  // The meta box's size doesn't depend on the offsets it holds.
  const metaSize = meta(0).length;
  const mdat = box('mdat', ...data);
  const out = new Uint8Array(ftyp.length + metaSize + mdat.length);
  out.set(ftyp, 0);
  out.set(meta(ftyp.length + metaSize + 8), ftyp.length);
  out.set(mdat, ftyp.length + metaSize);
  return out;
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
