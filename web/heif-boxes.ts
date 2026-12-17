// heif-boxes.ts — reading the boxes of a HEIF file (ISO/IEC 23008-12): the
// `meta` box's items, their types, where their bytes are, their properties.
// Shared by heic.ts (size, ICC, EXIF, embedded thumbnail) and
// heic-webcodecs.ts (the coded tiles of the primary image).

export interface Box { type: string; body: number; end: number }

/** The boxes in [start, end): type, payload start, end. */
export function boxes(dv: DataView, start: number, end: number): Box[] {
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

export function ascii(dv: DataView, off: number, n: number): string {
  let s = '';
  for (let i = 0; i < n && off + i < dv.byteLength; i++) s += String.fromCharCode(dv.getUint8(off + i));
  return s;
}

/** The children of the file's `meta` box, by type, and the primary item id;
 *  null when `dv` doesn't hold a whole `meta` box. */
export function readMeta(dv: DataView): { find(type: string): Box | undefined; primary: number } | null {
  const meta = boxes(dv, 0, dv.byteLength).find(b => b.type === 'meta');
  if (!meta || meta.end > dv.byteLength) return null;
  const children = boxes(dv, meta.body + 4, meta.end);   // meta is a FullBox
  const find = (type: string) => children.find(b => b.type === type);
  const pitm = find('pitm');
  const primary = pitm ? (dv.getUint8(pitm.body) === 0 ? dv.getUint16(pitm.body + 4) : dv.getUint32(pitm.body + 4)) : 1;
  return { find, primary };
}

/** Item id → item type (`hvc1`, `grid`, `Exif`, …) from `iinf`. */
export function itemTypes(dv: DataView, iinf: Box): Map<number, string> {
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

export interface Extent { offset: number; length: number }

/** Where item `itemId`'s bytes are, from `iloc`: the construction method
 *  (0 = file offsets, 1 = offsets into `idat`) and the extents in order (a
 *  length of 0 means "to the end"); null when the item isn't listed. */
export function itemLocation(dv: DataView, iloc: Box, itemId: number): { method: number; extents: Extent[] } | null {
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
    const extents: Extent[] = [];
    for (let e = 0; e < extentCount; e++) {
      uint(indexSize);
      const offset = base + uint(offSize), length = uint(lenSize);
      extents.push({ offset, length });
    }
    if (id === itemId) return { method, extents };
  }
  return null;
}

/** File ranges of item `itemId`'s bytes, in order; null when the item isn't
 *  listed or isn't stored at file offsets with known lengths. */
export function itemExtents(dv: DataView, iloc: Box, itemId: number): Extent[] | null {
  const loc = itemLocation(dv, iloc, itemId);
  return loc && loc.method === 0 && loc.extents.length > 0 && loc.extents.every(x => x.length > 0) ? loc.extents : null;
}

export interface ItemProperty { box: Box; essential: boolean }

/** The properties of each item in `ids` (all items when omitted), in
 *  association order, from `iprp` (`ipco` + `ipma`). */
export function itemProperties(dv: DataView, iprp: Box, ids?: Iterable<number>): Map<number, ItemProperty[]> {
  const wanted = ids ? new Set(ids) : null;
  const iprpKids = boxes(dv, iprp.body, iprp.end);
  const ipco = iprpKids.find(b => b.type === 'ipco');
  const props = ipco ? boxes(dv, ipco.body, ipco.end) : [];
  const out = new Map<number, ItemProperty[]>();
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
        if (index === 0 || !props[index - 1] || (wanted && !wanted.has(item))) continue;
        let list = out.get(item);
        if (!list) out.set(item, list = []);
        list.push({ box: props[index - 1], essential: (raw & (wide ? 0x8000 : 0x80)) !== 0 });
      }
    }
  }
  return out;
}

/** References of `type` (`thmb`, `dimg`, `auxl`, …) from `iref`: from → to[]. */
export function itemReferences(dv: DataView, iref: Box, type: string): { from: number; to: number[] }[] {
  const wide = dv.getUint8(iref.body) !== 0;
  const id = (p: number) => wide ? dv.getUint32(p) : dv.getUint16(p);
  const size = wide ? 4 : 2;
  const out: { from: number; to: number[] }[] = [];
  for (const ref of boxes(dv, iref.body + 4, iref.end)) {
    if (ref.type !== type) continue;
    const count = dv.getUint16(ref.body + size);
    const to: number[] = [];
    for (let i = 0; i < count; i++) to.push(id(ref.body + size + 2 + i * size));
    out.push({ from: id(ref.body), to });
  }
  return out;
}

/** An item's size as displayed, from its properties (`ispe`, then `clap`
 *  and `irot` in association order); 0 × 0 when not recorded. */
export function displaySize(dv: DataView, own: Box[]): [number, number] {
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
