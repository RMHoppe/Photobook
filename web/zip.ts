// zip.ts — A minimal ZIP writer (stored entries, no compression).
//
// Photos are already compressed, so storing is as small as deflating and
// needs no codec. The archive is assembled as a Blob of parts: each entry's
// data is the caller's Blob/File itself, read once to compute its CRC-32 and
// otherwise never copied, so a book's worth of photos is not held in memory.
// No ZIP64: entries and the archive must stay below 4 GiB.

import { CancelledError } from './utils.js';

export interface ZipEntry {
  /** Path inside the archive, '/'-separated. */
  name: string;
  data: Blob;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of a Blob, streamed. `onBytes` reports each chunk's length. */
export async function crc32(blob: Blob, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<number> {
  let c = 0xffffffff;
  const reader = blob.stream().getReader();
  for (;;) {
    if (signal?.aborted) { await reader.cancel(); throw new CancelledError(); }
    const { done, value } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.length; i++) c = CRC_TABLE[(c ^ value[i]) & 0xff] ^ (c >>> 8);
    onBytes?.(value.length);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** MS-DOS date and time fields for `d` (local time, 2 s resolution). */
function dosDateTime(d: Date): [number, number] {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

const LIMIT = 0xffffffff;

/** Build a ZIP of `entries`. `onProgress` gets 0..1 over the bytes read. */
export async function buildZip(
  entries: ZipEntry[],
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  if (entries.length > 0xffff) throw new Error('Too many files for a ZIP archive');
  const enc = new TextEncoder();
  const [time, date] = dosDateTime(new Date());
  const total = entries.reduce((s, e) => s + e.data.size, 0) || 1;
  let read = 0;

  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    if (e.data.size >= LIMIT) throw new Error(`${e.name} is too large for a ZIP archive (4 GB)`);
    const crc = await crc32(e.data, n => { read += n; onProgress?.(read / total); }, signal);
    const name = enc.encode(e.name);
    const size = e.data.size;

    // Local file header.
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);          // version needed (2.0)
    local.setUint16(6, 0x0800, true);      // flags: UTF-8 names
    local.setUint16(8, 0, true);           // method: stored
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);       // compressed size
    local.setUint32(22, size, true);       // uncompressed size
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);          // extra field length
    parts.push(local.buffer, name, e.data);

    // Central directory record.
    const cd = new DataView(new ArrayBuffer(46 + name.length));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);             // version made by
    cd.setUint16(6, 20, true);             // version needed
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, name.length, true);
    // extra, comment, disk start, internal attrs: 0
    cd.setUint32(38, 0, true);             // external attributes
    cd.setUint32(42, offset, true);        // local header offset
    new Uint8Array(cd.buffer, 46).set(name);
    central.push(new Uint8Array(cd.buffer));

    offset += 30 + name.length + size;
    if (offset >= LIMIT) throw new Error('The archive would be larger than 4 GB');
  }

  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);  // entries on this disk
  end.setUint16(10, entries.length, true); // entries total
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);         // central directory offset
  parts.push(...central.map(c => c.buffer as ArrayBuffer), end.buffer);
  onProgress?.(1);
  return new Blob(parts, { type: 'application/zip' });
}
