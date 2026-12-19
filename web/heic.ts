// heic.ts — HEIC/HEIF photos (iPhones, many Android phones).
//
// Only Safari decodes HEIC natively, and the Rust export reads JPEG and PNG,
// so HEIC photos are decoded here: by the platform's HEVC decoder where it can
// (heic-webcodecs.ts, ~0.1 s), else by libheif, the LGPL Emscripten build from
// the libheif-js package, copied to web/lib/ by tools/vendor-libs.mjs and
// loaded on the first HEIC photo that needs it (~1.5 MB, ~0.8 s per photo; the
// decode worker shares a photo's tiles across workers, `decodeHeicTiles`).
// Nothing is written to disk:
//   - proxies (proxy-decode.ts) are decoded to bitmaps;
//   - the export (`readPhotoBytes`) gets an in-memory JPEG of the full photo
//     that carries the photo's ICC profile (iPhones shoot Display P3), so the
//     Rust pipeline converts its colours like any other JPEG's.
// Both decoders apply the HEIF transforms (rotation, mirror, crop), so decoded
// pixels are upright and the HEIC's EXIF orientation must be ignored; the
// transcoded JPEG carries no EXIF.
//
// The size, colour profile and EXIF block are read from the file's boxes
// (`heifInfo`, heif-boxes.ts), so dimensions and capture dates need no decode.

import { readImageSource, type ImageSource } from './types.js';
import {
  ascii, boxes, displaySize, itemExtents, itemProperties, itemReferences, itemTypes, readMeta,
  type Box, type Extent, type ItemProperty,
} from './heif-boxes.js';
import { decodeHeicHardware } from './heic-webcodecs.js';
import { isRaw, photoBlob } from './raw.js';

/** Brands of HEIF files with HEVC images. AVIF (also HEIF) is left to the
 *  browser, which decodes it natively. */
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

/** JPEG quality of the in-memory copy the export decodes (it re-encodes
 *  after cropping and resampling anyway). */
export const EXPORT_JPEG_QUALITY = 0.95;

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
    const meta = readMeta(dv);
    if (!meta) return null;
    const iprp = meta.find('iprp');
    const all = iprp ? itemProperties(dv, iprp) : new Map<number, ItemProperty[]>();
    const own = (all.get(meta.primary) ?? []).map(p => p.box);

    const [width, height] = displaySize(dv, own);

    // The primary's colour profile, else any ICC profile in the file.
    const isIcc = (b: Box) => b.type === 'colr' && ['prof', 'rICC'].includes(ascii(dv, b.body, 4));
    const colr = own.find(isIcc) ?? [...all.values()].flat().map(p => p.box).find(isIcc);
    const icc = colr ? new Uint8Array(dv.buffer.slice(dv.byteOffset + colr.body + 4, dv.byteOffset + colr.end)) : null;

    return { width, height, icc, exif: exifRange(dv, meta.find('iinf'), meta.find('iloc')) };
  } catch {
    return null;   // truncated or malformed boxes
  }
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

/** File head read for the thumbnail's boxes; a longer `meta` box is read whole. */
const THUMB_HEAD_BYTES = 64 * 1024;
/** Largest thumbnail item taken (bytes): a bigger one is no quick preview. */
const MAX_THUMB_BYTES = 512 * 1024;

/**
 * The primary image's embedded thumbnail (iPhones: 320 × 240 HEVC) as a
 * stand-alone HEIC holding only that item, with the item's own properties
 * (rotation, colour profile), so libheif decodes it upright in a few ms
 * instead of the full photo's ~0.8 s. Reads only the file's boxes and the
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
export function thumbnailItem(dv: DataView): { properties: { box: Uint8Array; essential: boolean }[]; extents: Extent[] } | null {
  try {
    const meta = readMeta(dv);
    const iref = meta?.find('iref'), iinf = meta?.find('iinf'), iloc = meta?.find('iloc'), iprp = meta?.find('iprp');
    if (!meta || !iref || !iinf || !iloc || !iprp) return null;

    // Thumbnails: `thmb` references from the thumbnail to the primary.
    const types = itemTypes(dv, iinf);
    const candidates = itemReferences(dv, iref, 'thmb')
      .filter(r => r.to.includes(meta.primary) && types.get(r.from) === 'hvc1')
      .map(r => r.from);
    const own = itemProperties(dv, iprp, candidates);

    // The canvas fits a photo by its bitmap's aspect, so a thumbnail must
    // have the photo's (a cropped primary may not).
    const info = heifInfo(dv);
    const aspect = info && info.width > 0 && info.height > 0 ? info.width / info.height : 0;
    let best: { properties: { box: Uint8Array; essential: boolean }[]; extents: Extent[] } | null = null;
    let bestPx = 0;
    for (const c of candidates) {
      const list = own.get(c) ?? [];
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

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/** The parts of libheif-js's API used here: the embind wrapper, and for the
 *  tile decode a few functions of libheif's C API (`heif_error` results come
 *  back through a pointer, the first argument). */
interface LibHeif {
  HeifDecoder: new () => HeifDecoder;
  heif_context_free(context: unknown): void;
  HEAPU8: Uint8Array;
  _malloc(n: number): number;
  _free(p: number): void;
  _heif_context_alloc(): number;
  _heif_context_free(ctx: number): void;
  _heif_context_read_from_memory_without_copy(err: number, ctx: number, data: number, size: number, options: number): void;
  _heif_context_get_primary_image_handle(err: number, ctx: number, out: number): void;
  _heif_image_handle_release(handle: number): void;
  _heif_image_handle_get_image_tiling(err: number, handle: number, transformed: number, out: number): void;
  _heif_image_handle_decode_image_tile(err: number, handle: number, out: number, colorspace: number, chroma: number, options: number, x: number, y: number): void;
  _heif_image_get_width(image: number, channel: number): number;
  _heif_image_get_height(image: number, channel: number): number;
  _heif_image_get_plane_readonly2(image: number, channel: number, stride: number): number;
  _heif_image_release(image: number): void;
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

/** How `decodeHeic` decodes. */
export interface HeicDecodeOptions {
  /** Try the platform's HEVC decoder first (default true). */
  hardware?: boolean;
  /** Full-size decode otherwise (default: libheif in this thread). */
  fallback?: (bytes: Uint8Array) => Promise<ImageData>;
}

/**
 * Decode the primary image of a HEIC, upright. The platform's HEVC decoder
 * (heic-webcodecs.ts) is tried first and returns the image fitted within
 * `maxSide`; otherwise the fallback (libheif) returns it at full size, and
 * the caller fits it.
 */
export async function decodeHeic(bytes: Uint8Array, maxSide = Infinity, options: HeicDecodeOptions = {}): Promise<DecodedHeic> {
  const icc = heifInfo(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))?.icc ?? null;
  const hardware = options.hardware === false ? null : await decodeHeicHardware(bytes, maxSide);
  const image = hardware ?? await (options.fallback ?? decodeHeicLibheif)(bytes);
  return { image, icc };
}

/** Decode the primary image of a HEIC at full size with libheif. */
export async function decodeHeicLibheif(bytes: Uint8Array): Promise<ImageData> {
  const lib = await loadLibheif();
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
    return new ImageData(data, width, height);
  } finally {
    for (const im of images) im.free();
    if (decoder.decoder) lib.heif_context_free(decoder.decoder);
  }
}

/** A decoded tile of a HEIC's primary image: RGBA pixels and where they go
 *  in the upright image (`x`/`y` may be negative: the part outside is cut). */
export interface HeicTile { x: number; y: number; width: number; height: number; data: Uint8ClampedArray }

/**
 * Decode share `part` of `parts` of the tiles of a HEIC's primary image with
 * libheif (tiles part, part + parts, …), in upright coordinates. Workers that
 * each decode a share make one photo several times faster; the pixels equal
 * a whole decode's. Also returns the upright size.
 */
export async function decodeHeicTiles(bytes: Uint8Array, part: number, parts: number): Promise<{ width: number; height: number; tiles: HeicTile[] }> {
  const lib = await loadLibheif();
  const HEIF_COLORSPACE_RGB = 1, HEIF_CHROMA_RGBA = 11, HEIF_CHANNEL_INTERLEAVED = 10;
  const err = lib._malloc(16), out = lib._malloc(8), tiling = lib._malloc(128), data = lib._malloc(bytes.length);
  const view = () => new DataView(lib.HEAPU8.buffer);   // the heap may grow
  const check = (what: string) => {
    const code = view().getInt32(err, true);
    if (code) throw new Error(`HEIC ${what} failed (${code})`);
  };
  let ctx = 0, handle = 0;
  try {
    lib.HEAPU8.set(bytes, data);
    ctx = lib._heif_context_alloc();
    lib._heif_context_read_from_memory_without_copy(err, ctx, data, bytes.length, 0); check('reading');
    lib._heif_context_get_primary_image_handle(err, ctx, out); check('reading');
    handle = view().getUint32(out, true);
    view().setInt32(tiling, 1, true);   // struct version
    lib._heif_image_handle_get_image_tiling(err, handle, 1, tiling); check('tiling');
    const v = view(), u32 = (o: number) => v.getUint32(tiling + o, true);
    const cols = u32(4), rows = u32(8), tileW = u32(12), tileH = u32(16);
    const width = u32(20), height = u32(24), top = u32(28), left = u32(32);
    // After a crop or rotation the first column/row may be partly cut off.
    const x0 = (tileW - left) % tileW, y0 = (tileH - top) % tileH;
    const tiles: HeicTile[] = [];
    for (let i = part; i < cols * rows; i += parts) {
      const tx = i % cols, ty = Math.floor(i / cols);
      lib._heif_image_handle_decode_image_tile(err, handle, out, HEIF_COLORSPACE_RGB, HEIF_CHROMA_RGBA, 0, tx, ty); check('decoding');
      const image = view().getUint32(out, true);
      try {
        const w = lib._heif_image_get_width(image, HEIF_CHANNEL_INTERLEAVED);
        const h = lib._heif_image_get_height(image, HEIF_CHANNEL_INTERLEAVED);
        const plane = lib._heif_image_get_plane_readonly2(image, HEIF_CHANNEL_INTERLEAVED, out);
        const stride = view().getUint32(out, true);
        const pixels = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) pixels.set(lib.HEAPU8.subarray(plane + y * stride, plane + y * stride + w * 4), y * w * 4);
        tiles.push({ x: tx * tileW - x0, y: ty * tileH - y0, width: w, height: h, data: pixels });
      } finally {
        lib._heif_image_release(image);
      }
    }
    return { width, height, tiles };
  } finally {
    if (handle) lib._heif_image_handle_release(handle);
    if (ctx) lib._heif_context_free(ctx);
    for (const p of [err, out, tiling, data]) lib._free(p);
  }
}

/** The upright image from all tiles of `decodeHeicTiles` shares. */
export function assembleHeicTiles(width: number, height: number, tiles: HeicTile[]): ImageData {
  const out = new Uint8ClampedArray(width * height * 4);
  for (const t of tiles) {
    const xa = Math.max(0, t.x), xb = Math.min(width, t.x + t.width);
    if (xb <= xa) continue;
    for (let y = Math.max(0, -t.y); y < t.height && t.y + y < height; y++) {
      const row = (y * t.width + xa - t.x) * 4;
      out.set(t.data.subarray(row, row + (xb - xa) * 4), ((t.y + y) * width + xa) * 4);
    }
  }
  return new ImageData(out, width, height);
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
 *  is, for a RAW its embedded JPEG (raw.ts), for a HEIC a full-size JPEG made
 *  in memory. */
export async function readPhotoBytes(source: ImageSource): Promise<Uint8Array> {
  const blob = typeof source === 'string' ? null : await photoBlob(source);
  let bytes = new Uint8Array(await readImageSource(blob ?? source));
  if (!blob && isRaw(new DataView(bytes.buffer, 0, Math.min(bytes.length, 16)))) {
    bytes = new Uint8Array(await (await photoBlob(new Blob([bytes as BlobPart]))).arrayBuffer());
  }
  if (!isHeic(new DataView(bytes.buffer, 0, Math.min(bytes.length, 64)))) return bytes;
  const { image, icc } = await decodeHeic(bytes);
  return encodeJpeg(image, EXPORT_JPEG_QUALITY, icc);
}
