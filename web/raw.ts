// raw.ts — camera RAW photos (Canon CR2 and CR3) through the full-size JPEG
// the camera stores inside each one.
//
// The app never develops RAW data. A RAW file is used as that embedded JPEG
// everywhere, as if it were a JPEG beside the RAW: `photoBlob` turns the RAW
// into the JPEG (other files come back unchanged), and the few places that
// read a photo's bytes (proxy-decode.ts, exif.ts, heic.ts readPhotoBytes, the
// package and CEWE exports) call it first. The rest of the app is format-blind.
//
// The camera's JPEG carries no EXIF and no colour profile, so `photoBlob`
// gives it both, read from the RAW: the EXIF (orientation, capture time,
// GPS, camera and exposure, without the maker note), and an Adobe RGB profile
// when the camera was set to Adobe RGB (EXIF ColorSpace "uncalibrated"), since
// the preview is then in Adobe RGB. Only the RAW's header is read; the JPEG's
// bytes are a slice of the file, read when the result is.
//
//   CR2: a TIFF. IFD0's strip is the full-size JPEG (older bodies: ~1.5 MP).
//   CR3: an ISO BMFF file (brand `crx `). The first track's one sample is the
//        full-size JPEG; the EXIF is in TIFF blocks CMT1 (IFD0), CMT2 (Exif
//        IFD) and CMT4 (GPS IFD) in Canon's uuid box in `moov`.

import { boxes, type Box } from './heif-boxes.js';
import { openTiff, readAscii, TIFF_TYPE_SIZE, type Tiff, type TiffEntry } from './tiff.js';

/** True when the file head `dv` (at least 16 bytes) is a CR2 or CR3. */
export function isRaw(dv: DataView): boolean {
  return rawKind(dv) !== null;
}

function rawKind(dv: DataView): 'cr2' | 'cr3' | null {
  if (dv.byteLength < 16) return null;
  // CR2: little-endian TIFF header, then "CR" and major version 2.
  if (dv.getUint32(0) === 0x49492A00 && readAscii(dv, 8, 2) === 'CR' && dv.getUint8(10) === 2) return 'cr2';
  if (readAscii(dv, 4, 4) === 'ftyp' && readAscii(dv, 8, 4) === 'crx ') return 'cr3';
  return null;
}

const converted = new WeakMap<Blob, Promise<Blob>>();

/**
 * The photo in `blob` as the app reads it: a RAW file's embedded JPEG with
 * the RAW's EXIF and colour profile, any other file unchanged. Also unchanged
 * when a RAW has no JPEG to take (the decode then fails as for a broken file).
 */
export function photoBlob(blob: Blob): Promise<Blob> {
  let p = converted.get(blob);
  if (!p) {
    p = (async () => {
      const head = new DataView(await blob.slice(0, 16).arrayBuffer());
      const kind = rawKind(head);
      if (!kind) return blob;
      try {
        const raw = kind === 'cr2' ? await readCr2(blob) : await readCr3(blob);
        return raw ? await jpegOf(blob, raw) : blob;
      } catch (err) {
        console.warn('[raw] no embedded JPEG:', err);
        return blob;
      }
    })();
    converted.set(blob, p);
  }
  return p;
}

/** What a RAW file holds for us: where its JPEG is and the TIFF blocks with
 *  its IFD0, Exif IFD and GPS IFD (each with the IFD's offset in it). */
interface RawParts {
  jpeg: { offset: number; length: number };
  ifd0: IfdRef | null;
  exif: IfdRef | null;
  gps: IfdRef | null;
}
interface IfdRef { tiff: Tiff; off: number }

/** Header bytes read first; a CR2's IFDs and a CR3's `moov` sit near the start. */
const HEAD_BYTES = 256 * 1024;
/** Largest CR3 `moov` box read (bytes). */
const MAX_MOOV_BYTES = 8 * 1024 * 1024;

const TAG_STRIP_OFFSETS = 0x0111;
const TAG_STRIP_BYTE_COUNTS = 0x0117;
const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_COLOR_SPACE = 0xA001;

async function readCr2(blob: Blob): Promise<RawParts | null> {
  const tiff = openTiff(new DataView(await blob.slice(0, HEAD_BYTES).arrayBuffer()));
  if (!tiff) return null;
  const ifd0 = tiff.readIfd(tiff.ifd0Off);
  const offset = tiff.uint(ifd0.get(TAG_STRIP_OFFSETS));
  const length = tiff.uint(ifd0.get(TAG_STRIP_BYTE_COUNTS));
  if (!offset || !length) return null;
  const sub = (tag: number): IfdRef | null => {
    const off = tiff.uint(ifd0.get(tag));
    return off ? { tiff, off } : null;
  };
  return { jpeg: { offset, length }, ifd0: { tiff, off: tiff.ifd0Off }, exif: sub(TAG_EXIF_IFD), gps: sub(TAG_GPS_IFD) };
}

/** Canon's metadata box in a CR3's `moov`. */
const CANON_UUID = '85c0b687820f11e08111f4ce462b6a48';

async function readCr3(blob: Blob): Promise<RawParts | null> {
  let dv = new DataView(await blob.slice(0, HEAD_BYTES).arrayBuffer());
  let moov = boxes(dv, 0, dv.byteLength).find(b => b.type === 'moov');
  if (!moov) return null;
  if (moov.end > dv.byteLength) {
    if (moov.end > MAX_MOOV_BYTES) return null;
    dv = new DataView(await blob.slice(0, moov.end).arrayBuffer());
    moov = boxes(dv, 0, dv.byteLength).find(b => b.type === 'moov')!;
  }
  const inMoov = boxes(dv, moov.body, moov.end);

  const tiffs = new Map<string, Tiff>();
  const canon = inMoov.find(b => b.type === 'uuid' && uuidOf(dv, b) === CANON_UUID);
  if (canon) {
    for (const b of boxes(dv, canon.body + 16, canon.end)) {
      if (!/^CMT[124]$/.test(b.type)) continue;
      const t = openTiff(new DataView(dv.buffer, dv.byteOffset + b.body, b.end - b.body));
      if (t) tiffs.set(b.type, t);
    }
  }
  const ifd = (type: string): IfdRef | null => {
    const tiff = tiffs.get(type);
    return tiff ? { tiff, off: tiff.ifd0Off } : null;
  };

  const trak = inMoov.find(b => b.type === 'trak');
  const jpeg = trak ? firstSample(dv, trak) : null;
  return jpeg ? { jpeg, ifd0: ifd('CMT1'), exif: ifd('CMT2'), gps: ifd('CMT4') } : null;
}

function uuidOf(dv: DataView, b: Box): string {
  let s = '';
  for (let i = 0; i < 16 && b.body + i < b.end; i++) s += dv.getUint8(b.body + i).toString(16).padStart(2, '0');
  return s;
}

/** File range of a track's first sample (`stsz` + `stco`/`co64`). */
function firstSample(dv: DataView, trak: Box): { offset: number; length: number } | null {
  const child = (parent: Box | undefined, type: string): Box | undefined =>
    parent ? boxes(dv, parent.body, parent.end).find(b => b.type === type) : undefined;
  const stbl = child(child(child(trak, 'mdia'), 'minf'), 'stbl');
  const stsz = child(stbl, 'stsz');
  const stco = child(stbl, 'stco');
  const co64 = child(stbl, 'co64');
  if (!stsz || (!stco && !co64)) return null;
  // Full boxes: version + flags, then the fields.
  const fixed = dv.getUint32(stsz.body + 4);
  const count = dv.getUint32(stsz.body + 8);
  const length = fixed || (count > 0 ? dv.getUint32(stsz.body + 12) : 0);
  const offset = stco
    ? (dv.getUint32(stco.body + 4) > 0 ? dv.getUint32(stco.body + 8) : 0)
    : (dv.getUint32(co64!.body + 4) > 0 ? Number(dv.getBigUint64(co64!.body + 8)) : 0);
  return offset > 0 && length > 0 ? { offset, length } : null;
}

// ---------------------------------------------------------------------------
// The JPEG
// ---------------------------------------------------------------------------

/** JPEG head bytes searched for the preview's own APPn segments. */
const JPEG_HEAD_BYTES = 64 * 1024;

/** The embedded JPEG as a Blob: SOI, our EXIF and ICC segments, then the
 *  preview after its own APPn segments (a slice of the RAW, not read here). */
async function jpegOf(blob: Blob, raw: RawParts): Promise<Blob> {
  const { offset, length } = raw.jpeg;
  if (offset + length > blob.size) throw new Error('JPEG lies past the end of the file');
  const head = new DataView(await blob.slice(offset, offset + Math.min(length, JPEG_HEAD_BYTES)).arrayBuffer());
  if (head.byteLength < 4 || head.getUint16(0) !== 0xFFD8) throw new Error('not a JPEG');
  let skip = 2;
  while (skip + 4 <= head.byteLength && head.getUint8(skip) === 0xFF) {
    const marker = head.getUint8(skip + 1);
    if (marker < 0xE0 || marker > 0xEF) break;
    skip += 2 + head.getUint16(skip + 2);
  }
  const parts: BlobPart[] = [new Uint8Array([0xFF, 0xD8])];
  const exif = exifTiff(raw);
  if (exif) parts.push(segment(0xE1, [EXIF_ID, exif]) as BlobPart);
  if (isAdobeRgb(raw.exif)) parts.push(segment(0xE2, [ICC_ID, adobeRgbIcc()]) as BlobPart);
  parts.push(blob.slice(offset + skip, offset + length));
  return new Blob(parts, { type: 'image/jpeg' });
}

const EXIF_ID = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0]);                 // "Exif\0\0"
const ICC_ID = new Uint8Array([...'ICC_PROFILE'].map(c => c.charCodeAt(0)).concat([0, 1, 1])); // one chunk of one

/** A JPEG marker segment holding `data`. */
function segment(marker: number, data: Uint8Array[]): Uint8Array {
  const len = 2 + data.reduce((n, d) => n + d.length, 0);
  const out = new Uint8Array(2 + len);
  out.set([0xFF, marker, len >> 8, len & 0xFF]);
  let o = 4;
  for (const d of data) { out.set(d, o); o += d.length; }
  return out;
}

/** Canon writes ColorSpace 0xFFFF (uncalibrated) for Adobe RGB, 1 for sRGB. */
function isAdobeRgb(exif: IfdRef | null): boolean {
  return !!exif && exif.tiff.uint(exif.tiff.readIfd(exif.off).get(TAG_COLOR_SPACE)) === 0xFFFF;
}

// ---------------------------------------------------------------------------
// The EXIF block
// ---------------------------------------------------------------------------

/** IFD0 tags left out: the RAW's image structure, pointers, XMP and print data. */
const IFD0_SKIP = new Set([
  0x00FE, 0x0100, 0x0101, 0x0102, 0x0103, 0x0106, 0x0111, 0x0115, 0x0116, 0x0117,
  0x011C, 0x014A, 0x0201, 0x0202, 0x02BC, 0x8769, 0x8825, 0xC4A5,
]);
/** Exif IFD tags left out: the maker note (offsets into the RAW) and the
 *  interoperability pointer. */
const EXIF_SKIP = new Set([0x927C, 0xA005]);

/** Largest TIFF block an APP1 segment holds (length field, "Exif\0\0"). */
const APP1_TIFF_MAX = 65535 - 2 - 6;

interface OutEntry { tag: number; type: number; count: number; data: Uint8Array }

/** The RAW's EXIF as a little-endian TIFF block, or null when it has none. */
function exifTiff(raw: RawParts): Uint8Array | null {
  const ifd0 = copyIfd(raw.ifd0, IFD0_SKIP);
  const exif = copyIfd(raw.exif, EXIF_SKIP);
  const gps = copyIfd(raw.gps, new Set());
  if (ifd0.length + exif.length + gps.length === 0) return null;
  // Too big for one APP1 (a very long comment): drop the largest values.
  while (tiffSize(ifd0, exif, gps) > APP1_TIFF_MAX) {
    const lists = [ifd0, exif, gps];
    let best: { list: OutEntry[]; i: number } | null = null;
    for (const list of lists) {
      list.forEach((e, i) => { if (!best || e.data.length > best.list[best.i].data.length) best = { list, i }; });
    }
    const b = best as { list: OutEntry[]; i: number } | null;
    if (!b || b.list[b.i].data.length <= 4) return null;
    b.list.splice(b.i, 1);
  }
  return writeTiff(ifd0, exif, gps);
}

/** The entries of an IFD with their values, converted to little-endian. */
function copyIfd(ref: IfdRef | null, skip: ReadonlySet<number>): OutEntry[] {
  if (!ref) return [];
  const { tiff } = ref;
  const out: OutEntry[] = [];
  for (const [tag, en] of tiff.readIfd(ref.off)) {
    if (skip.has(tag)) continue;
    const data = valueBytes(tiff, en);
    if (data) out.push({ tag, type: en.type, count: en.count, data });
  }
  return out;
}

function valueBytes(tiff: Tiff, en: TiffEntry): Uint8Array | null {
  const off = tiff.valueOffset(en);
  const size = TIFF_TYPE_SIZE[en.type];
  if (off === null || !size || en.type === 13) return null;
  const n = size * en.count;
  const data = new Uint8Array(tiff.dv.buffer.slice(tiff.dv.byteOffset + off, tiff.dv.byteOffset + off + n) as ArrayBuffer);
  // Rationals are two 4-byte values; every other type is one value per unit.
  const unit = en.type === 5 || en.type === 10 ? 4 : size;
  if (!tiff.le && unit > 1) {
    for (let i = 0; i < n; i += unit) data.subarray(i, i + unit).reverse();
  }
  return data;
}

/** Bytes an IFD takes: count, entries, next pointer, then out-of-line values. */
function ifdSize(entries: OutEntry[]): number {
  return 2 + 12 * entries.length + 4 + entries.reduce((n, e) => n + (e.data.length > 4 ? (e.data.length + 1) & ~1 : 0), 0);
}

function tiffSize(ifd0: OutEntry[], exif: OutEntry[], gps: OutEntry[]): number {
  const pointers = (exif.length ? 1 : 0) + (gps.length ? 1 : 0);
  return 8 + ifdSize(ifd0) + 12 * pointers + (exif.length ? ifdSize(exif) : 0) + (gps.length ? ifdSize(gps) : 0);
}

function writeTiff(ifd0: OutEntry[], exif: OutEntry[], gps: OutEntry[]): Uint8Array {
  const out = new Uint8Array(tiffSize(ifd0, exif, gps));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x49492A00);
  dv.setUint32(4, 8, true);

  const pointer = (tag: number): OutEntry => ({ tag, type: 4, count: 1, data: new Uint8Array(4) });
  const main = [...ifd0];
  const exifPtr = exif.length ? pointer(TAG_EXIF_IFD) : null;
  const gpsPtr = gps.length ? pointer(TAG_GPS_IFD) : null;
  if (exifPtr) main.push(exifPtr);
  if (gpsPtr) main.push(gpsPtr);

  const exifOff = 8 + ifdSize(main);
  const gpsOff = exifOff + (exif.length ? ifdSize(exif) : 0);
  if (exifPtr) new DataView(exifPtr.data.buffer).setUint32(0, exifOff, true);
  if (gpsPtr) new DataView(gpsPtr.data.buffer).setUint32(0, gpsOff, true);

  const writeIfd = (entries: OutEntry[], at: number): void => {
    entries.sort((a, b) => a.tag - b.tag);
    dv.setUint16(at, entries.length, true);
    let data = at + 2 + 12 * entries.length + 4;
    entries.forEach((e, i) => {
      const p = at + 2 + 12 * i;
      dv.setUint16(p, e.tag, true);
      dv.setUint16(p + 2, e.type, true);
      dv.setUint32(p + 4, e.count, true);
      if (e.data.length <= 4) {
        out.set(e.data, p + 8);
      } else {
        dv.setUint32(p + 8, data, true);
        out.set(e.data, data);
        data += (e.data.length + 1) & ~1;
      }
    });
    dv.setUint32(at + 2 + 12 * entries.length, 0, true);
  };
  writeIfd(main, 8);
  if (exif.length) writeIfd(exif, exifOff);
  if (gps.length) writeIfd(gps, gpsOff);
  return out;
}

// ---------------------------------------------------------------------------
// Adobe RGB colour profile
// ---------------------------------------------------------------------------

let adobeRgb: Uint8Array | null = null;

/**
 * An ICC v2 display profile with the Adobe RGB (1998) primaries and white
 * (adapted to D50, as in Adobe's own profile) and its 563/256 gamma, built
 * here from those published numbers so no profile file is shipped.
 */
export function adobeRgbIcc(): Uint8Array {
  if (adobeRgb) return adobeRgb;
  const desc = 'Adobe RGB (1998) compatible';
  const cprt = 'No copyright, use freely';
  const xyz = (x: number, y: number, z: number): Uint8Array => {
    const b = new Uint8Array(20);
    const dv = new DataView(b.buffer);
    b.set([0x58, 0x59, 0x5A, 0x20]);                                  // 'XYZ '
    [x, y, z].forEach((v, i) => dv.setInt32(8 + 4 * i, Math.round(v * 65536)));
    return b;
  };
  const text = (type: string, s: string, trailer: number): Uint8Array => {
    const b = new Uint8Array(8 + (type === 'desc' ? 4 : 0) + s.length + 1 + trailer);
    b.set([...type].map(c => c.charCodeAt(0)));
    let o = 8;
    if (type === 'desc') { new DataView(b.buffer).setUint32(8, s.length + 1); o = 12; }
    b.set([...s].map(c => c.charCodeAt(0)), o);
    return b;
  };
  const curv = new Uint8Array([0x63, 0x75, 0x72, 0x76, 0, 0, 0, 0, 0, 0, 0, 1, 0x02, 0x33]);  // gamma 2.19921875
  // desc: ASCII, then empty Unicode (lang + count) and ScriptCode (code, count, 67 bytes).
  const tags: [string, Uint8Array][] = [
    ['desc', text('desc', desc, 4 + 4 + 2 + 1 + 67)],
    ['cprt', text('text', cprt, 0)],
    ['wtpt', xyz(0.95045, 1.0, 1.08905)],
    ['rXYZ', xyz(0.60974, 0.31111, 0.01947)],
    ['gXYZ', xyz(0.20528, 0.62567, 0.06087)],
    ['bXYZ', xyz(0.14919, 0.06322, 0.74457)],
    ['rTRC', curv], ['gTRC', curv], ['bTRC', curv],
  ];
  const align = (n: number) => (n + 3) & ~3;
  let size = 128 + 4 + 12 * tags.length;
  const offsets = new Map<Uint8Array, number>();
  for (const [, data] of tags) {
    if (offsets.has(data)) continue;
    offsets.set(data, size);
    size = align(size + data.length);
  }
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  const sig = (at: number, s: string) => out.set([...s].map(c => c.charCodeAt(0)), at);
  dv.setUint32(0, size);
  dv.setUint32(8, 0x02100000);                                         // version 2.1
  sig(12, 'mntr'); sig(16, 'RGB '); sig(20, 'XYZ ');
  dv.setUint16(24, 2000); dv.setUint16(26, 1); dv.setUint16(28, 1);    // date
  sig(36, 'acsp');
  dv.setInt32(68, Math.round(0.9642 * 65536)); dv.setInt32(72, 65536); dv.setInt32(76, Math.round(0.8249 * 65536));
  dv.setUint32(128, tags.length);
  tags.forEach(([name, data], i) => {
    const p = 132 + 12 * i;
    sig(p, name);
    dv.setUint32(p + 4, offsets.get(data)!);
    dv.setUint32(p + 8, data.length);
  });
  for (const [data, off] of offsets) out.set(data, off);
  return adobeRgb = out;
}
