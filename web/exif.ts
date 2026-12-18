// exif.ts — Minimal EXIF reader: capture timestamp + GPS position, plus the
// embedded JPEG preview used for instant sidebar thumbnails.
//
// Handles JPEG (APP1 "Exif" segment), PNG (eXIf chunk) and HEIC (the Exif
// item its `meta` box points to, read in a second slice). Reads just the
// file head so opening a 30 MB photo doesn't pull it fully into memory.
// Anything unparseable yields an empty result — never throws.

import { heifInfo, isHeic } from './heic.js';

export interface ExifInfo {
  /** Capture time (DateTimeOriginal, falling back to DateTime), local time. */
  timestamp: Date | null;
  /** True when `timestamp` is the file's modification time, not an EXIF date. */
  timestampIsFileTime?: boolean;
  /** WGS-84 decimal degrees; null when the file has no GPS tags. */
  location: { lat: number; lon: number } | null;
}

/** A fresh empty result — callers (ensureExif) fill in fallbacks, so never share one. */
const empty = (): ExifInfo => ({ timestamp: null, location: null });
/** EXIF must sit near the file start; 512 KB covers even large maker notes. */
const HEAD_BYTES = 512 * 1024;

export async function readExif(file: Blob): Promise<ExifInfo> {
  try {
    const head = new DataView(await file.slice(0, HEAD_BYTES).arrayBuffer());
    const tiff = isHeic(head) ? await heicTiffBlock(file, head) : findTiffBlock(head);
    return tiff ? parseTiff(tiff) : empty();
  } catch {
    return empty();
  }
}

export interface ExifThumbnail {
  /** The embedded JPEG preview (typically ~160×120). */
  blob: Blob;
  /** EXIF Orientation (1–8) of the main image; the preview is stored unrotated. */
  orientation: number;
  /** Main image width / height before orientation, when recorded. */
  aspect: number | null;
}

/** The preview lives in the APP1 segment, which is capped at 64 KB. */
const THUMB_HEAD_BYTES = 128 * 1024;

/** Extract a JPEG's embedded EXIF preview (IFD1), or null if it has none. */
export async function readExifThumbnail(file: Blob): Promise<ExifThumbnail | null> {
  try {
    const dv = new DataView(await file.slice(0, THUMB_HEAD_BYTES).arrayBuffer());
    if (dv.byteLength < 2 || dv.getUint16(0) !== 0xFFD8) return null;  // JPEG only
    const tiff = findTiffBlock(dv);
    return tiff ? parseThumbnail(tiff) : null;
  } catch {
    return null;
  }
}

/** EXIF Orientation (1–8) of a JPEG from its head bytes, 1 when absent. */
export function jpegOrientation(dv: DataView): number {
  try {
    if (dv.byteLength < 2 || dv.getUint16(0) !== 0xFFD8) return 1;
    const tiff = findTiffBlock(dv);
    const t = tiff ? openTiff(tiff) : null;
    const o = t?.uint(t.readIfd(t.ifd0Off).get(TAG_ORIENTATION));
    return o && o >= 1 && o <= 8 ? o : 1;
  } catch {
    return 1;
  }
}

/** Locate the embedded TIFF structure (starting at the byte-order mark). */
function findTiffBlock(dv: DataView): DataView | null {
  if (dv.byteLength < 8) return null;
  // JPEG: FF D8, then segments FF xx [len16 big-endian] ...
  if (dv.getUint16(0) === 0xFFD8) {
    let pos = 2;
    while (pos + 4 <= dv.byteLength) {
      if (dv.getUint8(pos) !== 0xFF) return null;
      const marker = dv.getUint8(pos + 1);
      if (marker === 0xDA || marker === 0xD9) return null;         // SOS / EOI — no EXIF ahead
      const len = dv.getUint16(pos + 2);
      if (marker === 0xE1 && pos + 10 <= dv.byteLength && readAscii(dv, pos + 4, 4) === 'Exif') {
        const start = pos + 10;
        const end   = Math.min(pos + 2 + len, dv.byteLength);
        return new DataView(dv.buffer, dv.byteOffset + start, end - start);
      }
      pos += 2 + len;
    }
    return null;
  }
  // PNG: 8-byte signature, then chunks [len32][type4][data][crc4]
  if (dv.getUint32(0) === 0x89504E47) {
    let pos = 8;
    while (pos + 8 <= dv.byteLength) {
      const len  = dv.getUint32(pos);
      const type = readAscii(dv, pos + 4, 4);
      if (type === 'eXIf') {
        const end = Math.min(pos + 8 + len, dv.byteLength);
        return new DataView(dv.buffer, dv.byteOffset + pos + 8, end - pos - 8);
      }
      if (type === 'IDAT' || type === 'IEND') return null;
      pos += 12 + len;
    }
  }
  return null;
}

/** A HEIC's Exif item: a 4-byte offset to the TIFF header, then the block. */
async function heicTiffBlock(file: Blob, head: DataView): Promise<DataView | null> {
  const range = heifInfo(head)?.exif;
  if (!range || range.length < 12 || range.length > HEAD_BYTES) return null;
  const item = new DataView(await file.slice(range.offset, range.offset + range.length).arrayBuffer());
  const start = 4 + item.getUint32(0);
  return start + 8 <= item.byteLength
    ? new DataView(item.buffer, item.byteOffset + start, item.byteLength - start)
    : null;
}

function readAscii(dv: DataView, off: number, n: number): string {
  let s = '';
  for (let i = 0; i < n && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
  return s;
}

const TAG_DATETIME          = 0x0132;
const TAG_EXIF_IFD          = 0x8769;
const TAG_GPS_IFD           = 0x8825;
const TAG_DATETIME_ORIGINAL = 0x9003;
const TAG_ORIENTATION       = 0x0112;
const TAG_THUMB_OFFSET      = 0x0201;
const TAG_THUMB_LENGTH      = 0x0202;
const TAG_PIXEL_X           = 0xA002;
const TAG_PIXEL_Y           = 0xA003;
const GPS_LAT_REF = 0x0001, GPS_LAT = 0x0002, GPS_LON_REF = 0x0003, GPS_LON = 0x0004;

interface Entry { type: number; count: number; valueOff: number }

interface Tiff {
  le: boolean;
  /** Offset of IFD0 from the TIFF start. */
  ifd0Off: number;
  readIfd(off: number): Map<number, Entry>;
  /** Offset of the IFD chained after the one at `off` (0 = none). */
  nextIfd(off: number): number;
  /** Follow a pointer tag (Exif/GPS IFD) to its sub-IFD. */
  subIfd(en: Entry | undefined): Map<number, Entry>;
  /** A single SHORT or LONG value. */
  uint(en: Entry | undefined): number | null;
}

function openTiff(dv: DataView): Tiff | null {
  if (dv.byteLength < 8) return null;
  const bom = dv.getUint16(0);
  const le  = bom === 0x4949;
  if (!le && bom !== 0x4D4D) return null;
  if (dv.getUint16(2, le) !== 42) return null;

  const readIfd = (off: number): Map<number, Entry> => {
    const entries = new Map<number, Entry>();
    if (off <= 0 || off + 2 > dv.byteLength) return entries;
    const n = dv.getUint16(off, le);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > dv.byteLength) break;
      entries.set(dv.getUint16(e, le), {
        type:     dv.getUint16(e + 2, le),
        count:    dv.getUint32(e + 4, le),
        valueOff: e + 8,
      });
    }
    return entries;
  };
  const nextIfd = (off: number): number => {
    if (off <= 0 || off + 2 > dv.byteLength) return 0;
    const p = off + 2 + dv.getUint16(off, le) * 12;
    return p + 4 <= dv.byteLength ? dv.getUint32(p, le) : 0;
  };
  const subIfd = (en: Entry | undefined): Map<number, Entry> =>
    en && (en.type === 4 || en.type === 13) ? readIfd(dv.getUint32(en.valueOff, le)) : new Map();
  const uint = (en: Entry | undefined): number | null => {
    if (!en || en.count < 1) return null;
    if (en.type === 3) return dv.getUint16(en.valueOff, le);
    if (en.type === 4) return dv.getUint32(en.valueOff, le);
    return null;
  };
  return { le, ifd0Off: dv.getUint32(4, le), readIfd, nextIfd, subIfd, uint };
}

function parseThumbnail(dv: DataView): ExifThumbnail | null {
  const t = openTiff(dv);
  if (!t) return null;
  const ifd0 = t.readIfd(t.ifd0Off);
  const ifd1 = t.readIfd(t.nextIfd(t.ifd0Off));
  const off = t.uint(ifd1.get(TAG_THUMB_OFFSET));
  const len = t.uint(ifd1.get(TAG_THUMB_LENGTH));
  if (!off || !len || off + len > dv.byteLength) return null;
  if (dv.getUint16(off) !== 0xFFD8) return null;
  const start = dv.byteOffset + off;
  const bytes = (dv.buffer as ArrayBuffer).slice(start, start + len);

  const exif = t.subIfd(ifd0.get(TAG_EXIF_IFD));
  const w = t.uint(exif.get(TAG_PIXEL_X)), h = t.uint(exif.get(TAG_PIXEL_Y));
  const o = t.uint(ifd0.get(TAG_ORIENTATION));
  return {
    blob: new Blob([bytes], { type: 'image/jpeg' }),
    orientation: o && o >= 1 && o <= 8 ? o : 1,
    aspect: w && h ? w / h : null,
  };
}

function parseTiff(dv: DataView): ExifInfo {
  const t = openTiff(dv);
  if (!t) return empty();
  const { le, readIfd, subIfd } = t;
  // Values ≤ 4 bytes are stored inline; larger ones via offset from TIFF start.
  const dataOff = (en: Entry, size: number): number =>
    size * en.count <= 4 ? en.valueOff : dv.getUint32(en.valueOff, le);

  const ascii = (en: Entry | undefined): string | null => {
    if (!en || en.type !== 2) return null;
    const off = dataOff(en, 1);
    if (off + en.count > dv.byteLength) return null;
    return readAscii(dv, off, en.count).replace(/\0+$/, '');
  };
  const rationals = (en: Entry | undefined): number[] | null => {
    if (!en || en.type !== 5) return null;
    const off = dataOff(en, 8);
    if (off + en.count * 8 > dv.byteLength) return null;
    const out: number[] = [];
    for (let i = 0; i < en.count; i++) {
      const num = dv.getUint32(off + i * 8, le), den = dv.getUint32(off + i * 8 + 4, le);
      out.push(den === 0 ? 0 : num / den);
    }
    return out;
  };
  const ifd0 = readIfd(t.ifd0Off);
  const exif = subIfd(ifd0.get(TAG_EXIF_IFD));
  const gps  = subIfd(ifd0.get(TAG_GPS_IFD));

  const timestamp = parseExifDate(ascii(exif.get(TAG_DATETIME_ORIGINAL)) ?? ascii(ifd0.get(TAG_DATETIME)));

  let location: ExifInfo['location'] = null;
  const lat = rationals(gps.get(GPS_LAT)), lon = rationals(gps.get(GPS_LON));
  if (lat && lon && lat.length >= 3 && lon.length >= 3) {
    let latD = lat[0] + lat[1] / 60 + lat[2] / 3600;
    let lonD = lon[0] + lon[1] / 60 + lon[2] / 3600;
    if ((ascii(gps.get(GPS_LAT_REF)) ?? 'N').toUpperCase().startsWith('S')) latD = -latD;
    if ((ascii(gps.get(GPS_LON_REF)) ?? 'E').toUpperCase().startsWith('W')) lonD = -lonD;
    if (Number.isFinite(latD) && Number.isFinite(lonD) && (latD !== 0 || lonD !== 0)) {
      location = { lat: latD, lon: lonD };
    }
  }
  return { timestamp, location };
}

/** EXIF dates are "YYYY:MM:DD HH:MM:SS" with no zone — treat as local time. */
function parseExifDate(s: string | null): Date | null {
  if (!s) return null;
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(d.getTime()) || +m[1] < 1900 ? null : d;
}

/** Largest TIFF block an APP1 segment holds (length field, "Exif\0\0"). */
const APP1_TIFF_MAX = 65535 - 2 - 6;

/**
 * A photo's EXIF (TIFF block) for a JPEG made from its upright pixels: a copy
 * with Orientation set to 1 and the preview IFD dropped (it is stored
 * unrotated). Null when the file has none or it does not fit one APP1 segment.
 */
export async function exifForUprightCopy(file: Blob): Promise<Uint8Array | null> {
  try {
    const head = new DataView(await file.slice(0, HEAD_BYTES).arrayBuffer());
    const block = isHeic(head) ? await heicTiffBlock(file, head) : findTiffBlock(head);
    if (!block || block.byteLength > APP1_TIFF_MAX) return null;
    const out = new Uint8Array(block.buffer.slice(block.byteOffset, block.byteOffset + block.byteLength) as ArrayBuffer);
    const dv = new DataView(out.buffer);
    const t = openTiff(dv);
    if (!t) return null;
    const o = t.readIfd(t.ifd0Off).get(TAG_ORIENTATION);
    if (o?.type === 3) dv.setUint16(o.valueOff, 1, t.le);
    const next = t.ifd0Off + 2 + dv.getUint16(t.ifd0Off, t.le) * 12;
    if (next + 4 <= out.length) dv.setUint32(next, 0, t.le);
    return out;
  } catch {
    return null;
  }
}

/** `jpeg` with `tiff` as its EXIF APP1 segment, right after SOI. */
export function withExif(jpeg: Uint8Array, tiff: Uint8Array): Uint8Array {
  if (jpeg[0] !== 0xFF || jpeg[1] !== 0xD8 || tiff.length > APP1_TIFF_MAX) return jpeg;
  const len = 2 + 6 + tiff.length;
  const out = new Uint8Array(jpeg.length + 2 + len);
  out.set([0xFF, 0xD8, 0xFF, 0xE1, len >> 8, len & 0xFF, 0x45, 0x78, 0x69, 0x66, 0, 0]);
  out.set(tiff, 12);
  out.set(jpeg.subarray(2), 12 + tiff.length);
  return out;
}
