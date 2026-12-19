// tiff.ts — reading TIFF structures: the EXIF block of a JPEG/PNG/HEIC
// (exif.ts) and the RAW files that are TIFFs or hold TIFF blocks (raw.ts).

export interface TiffEntry { type: number; count: number; valueOff: number }

export interface Tiff {
  dv: DataView;
  le: boolean;
  /** Offset of IFD0 from the TIFF start. */
  ifd0Off: number;
  readIfd(off: number): Map<number, TiffEntry>;
  /** Offset of the IFD chained after the one at `off` (0 = none). */
  nextIfd(off: number): number;
  /** Follow a pointer tag (Exif/GPS IFD) to its sub-IFD. */
  subIfd(en: TiffEntry | undefined): Map<number, TiffEntry>;
  /** A single SHORT or LONG value. */
  uint(en: TiffEntry | undefined): number | null;
  /** Where an entry's value bytes start (inline when they fit 4 bytes);
   *  null for an unknown type or a value past the end of `dv`. */
  valueOffset(en: TiffEntry): number | null;
}

/** Bytes per value of each TIFF field type (BYTE … DOUBLE, IFD). */
export const TIFF_TYPE_SIZE: Readonly<Record<number, number>> = {
  1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4,
};

export function readAscii(dv: DataView, off: number, n: number): string {
  let s = '';
  for (let i = 0; i < n && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
  return s;
}

/** Open the TIFF structure starting at the byte-order mark of `dv`, or null. */
export function openTiff(dv: DataView): Tiff | null {
  if (dv.byteLength < 8) return null;
  const bom = dv.getUint16(0);
  const le  = bom === 0x4949;
  if (!le && bom !== 0x4D4D) return null;
  if (dv.getUint16(2, le) !== 42) return null;

  const readIfd = (off: number): Map<number, TiffEntry> => {
    const entries = new Map<number, TiffEntry>();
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
  const subIfd = (en: TiffEntry | undefined): Map<number, TiffEntry> =>
    en && (en.type === 4 || en.type === 13) ? readIfd(dv.getUint32(en.valueOff, le)) : new Map();
  const uint = (en: TiffEntry | undefined): number | null => {
    if (!en || en.count < 1) return null;
    if (en.type === 3) return dv.getUint16(en.valueOff, le);
    if (en.type === 4) return dv.getUint32(en.valueOff, le);
    return null;
  };
  const valueOffset = (en: TiffEntry): number | null => {
    const size = (TIFF_TYPE_SIZE[en.type] ?? 0) * en.count;
    if (size === 0) return null;
    const off = size <= 4 ? en.valueOff : dv.getUint32(en.valueOff, le);
    return off + size <= dv.byteLength ? off : null;
  };
  return { dv, le, ifd0Off: dv.getUint32(4, le), readIfd, nextIfd, subIfd, uint, valueOffset };
}
