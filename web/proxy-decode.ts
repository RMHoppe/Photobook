// proxy-decode.ts — decode an image into a proxy ImageBitmap whose longest side
// is at most `maxSide`, never upscaled. Shared by decode-worker.ts and the
// main-thread fallback in sidebar-left.ts.
//
// `createImageBitmap` can only be told one target side without knowing the
// aspect ratio, so the decode asks for `resizeWidth: maxSide` (letting the
// decoder downscale cheaply) and then fits the result: portraits come out
// taller than wide and are shrunk once more, bitmap → bitmap. Images whose
// header says they already fit are decoded as-is, so small images aren't
// blown up. A browser that rejects or ignores the resize options still ends up
// within bounds via the same fit step.
//
// A HEIC is decoded by the platform's HEVC decoder where there is one
// (heic-webcodecs.ts, already fitted), else by libheif (heic.ts) at full size
// and fitted the same way. When it has a colour profile (iPhones: Display P3) the proxy is re-encoded
// as a JPEG carrying it, so the browser converts its colours as it does for
// any tagged photo.
//
// Small proxies (`decodeSmallProxy`, SMALL_PROXY_MAX_PX) are decoded the same
// way, except that a HEIC's comes from its embedded thumbnail when that is at
// least half the size asked for: a few ms instead of the photo's ~1 s. This is
// the one place where a format chooses its small-proxy source.
//
// A RAW photo (CR2, CR3) is decoded and measured as the camera's JPEG inside
// it (raw.ts `photoBlob`), as everywhere else in the app.

import { PROXY_QUALITY } from './constants.js';
import { jpegOrientation } from './exif.js';
import { decodeHeic, encodeJpeg, heicThumbnailFile, heifInfo, isHeic, isHeicBlob, type HeicDecodeOptions } from './heic.js';
import { photoBlob } from './raw.js';

/** Decode `photo` to a bitmap no larger than `maxSide` × `maxSide`. */
export async function decodeProxy(photo: Blob, maxSide: number): Promise<ImageBitmap> {
  const blob = await photoBlob(photo);
  if (await isHeicBlob(blob)) return decodeHeicProxy(blob, maxSide);
  const longest = await readLongestSide(blob);
  let bitmap: ImageBitmap;
  if (longest !== null && longest <= maxSide) {
    bitmap = await createImageBitmap(blob);
  } else {
    try {
      bitmap = await createImageBitmap(blob, {
        resizeWidth: maxSide,
        resizeQuality: 'medium',
      } as ImageBitmapOptions);
    } catch {
      bitmap = await createImageBitmap(blob);
    }
  }
  return fitWithin(bitmap, maxSide);
}

async function decodeHeicProxy(blob: Blob, maxSide: number): Promise<ImageBitmap> {
  return decodeHeicBytes(new Uint8Array(await blob.arrayBuffer()), maxSide);
}

/** Decode `blob` to a small proxy no larger than `maxSide` × `maxSide`. */
export async function decodeSmallProxy(blob: Blob, maxSide: number): Promise<ImageBitmap> {
  return await decodeEmbeddedThumbnail(blob, maxSide) ?? decodeProxy(blob, maxSide);
}

/** A HEIC's embedded thumbnail (iPhones: 320 × 240) as a bitmap no larger
 *  than `maxSide`, colour-managed like a proxy; null when `blob` is no HEIC,
 *  has no thumbnail, or one under half of `maxSide`. */
export async function decodeEmbeddedThumbnail(blob: Blob, maxSide: number): Promise<ImageBitmap | null> {
  const thumb = await heicThumbnailFile(blob).catch(() => null);
  if (!thumb) return null;
  // libheif takes 10–40 ms for it; the hardware decoder's queue may be busy.
  const bitmap = await decodeHeicBytes(thumb, maxSide, { hardware: false }).catch(() => null);
  if (bitmap && Math.max(bitmap.width, bitmap.height) * 2 < maxSide) { bitmap.close(); return null; }
  return bitmap;
}

/** Decode the HEIC `bytes` to a proxy (see `decodeHeic` for the options). */
export async function decodeHeicBytes(bytes: Uint8Array, maxSide: number, options?: HeicDecodeOptions): Promise<ImageBitmap> {
  const { image, icc } = await decodeHeic(bytes, maxSide, options);
  const fitted = await fitWithin(await createImageBitmap(image), maxSide);
  if (!icc) return fitted;
  const jpeg = await encodeJpeg(fitted, PROXY_QUALITY, icc);
  fitted.close();
  return createImageBitmap(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }));
}

/** Shrink `bitmap` (closing it) so its longest side is ≤ maxSide. */
async function fitWithin(bitmap: ImageBitmap, maxSide: number): Promise<ImageBitmap> {
  const scale = maxSide / Math.max(bitmap.width, bitmap.height);
  if (scale >= 1) return bitmap;
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));

  try {
    const out = await createImageBitmap(bitmap, {
      resizeWidth: w, resizeHeight: h, resizeQuality: 'high',
    } as ImageBitmapOptions);
    if (out.width === w && out.height === h) { bitmap.close(); return out; }
    out.close();  // options ignored — fall through to the canvas path
  } catch { /* resize options unsupported */ }

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();
      return canvas.transferToImageBitmap();
    }
  }
  return bitmap;  // last resort: full size beats no image
}

/** Header bytes searched for the dimensions; covers large APPn segments (ICC, MPF). */
const HEAD_BYTES = 256 * 1024;

/**
 * Longest side in pixels read from the file header (JPEG, PNG, GIF, WebP),
 * or null when the format is unknown or the header is unparseable. The longest
 * side is orientation-independent, so EXIF rotation doesn't matter here.
 */
export async function readLongestSide(blob: Blob): Promise<number | null> {
  try {
    const dv = new DataView(await blob.slice(0, HEAD_BYTES).arrayBuffer());
    const dims = headerDims(dv);
    return dims ? Math.max(dims[0], dims[1]) : null;
  } catch {
    return null;
  }
}

/** [width, height] from an image header, or null. Exported for tests. */
export function headerDims(dv: DataView): [number, number] | null {
  const n = dv.byteLength;
  if (n < 30) return null;
  const ascii = (off: number, len: number): string => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(dv.getUint8(off + i));
    return s;
  };

  // PNG: signature, then IHDR with big-endian width/height.
  if (dv.getUint32(0) === 0x89504E47 && ascii(12, 4) === 'IHDR') {
    return valid(dv.getUint32(16), dv.getUint32(20));
  }

  // GIF: logical screen size, little-endian.
  if (ascii(0, 4) === 'GIF8') {
    return valid(dv.getUint16(6, true), dv.getUint16(8, true));
  }

  // WebP: RIFF container, first chunk is VP8 / VP8L / VP8X.
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4);
    if (chunk === 'VP8 ') {
      // Frame tag (3) + start code (3) at 20, then 14-bit width/height.
      return valid(dv.getUint16(26, true) & 0x3FFF, dv.getUint16(28, true) & 0x3FFF);
    }
    if (chunk === 'VP8L') {
      const bits = dv.getUint32(21, true);
      return valid((bits & 0x3FFF) + 1, ((bits >>> 14) & 0x3FFF) + 1);
    }
    if (chunk === 'VP8X') {
      const u24 = (off: number) => dv.getUint8(off) | (dv.getUint8(off + 1) << 8) | (dv.getUint8(off + 2) << 16);
      return valid(u24(24) + 1, u24(27) + 1);
    }
    return null;
  }

  // JPEG: walk the segments to the first SOFn frame header.
  if (dv.getUint16(0) === 0xFFD8) {
    let off = 2;
    while (off + 4 <= n) {
      if (dv.getUint8(off) !== 0xFF) return null;
      const marker = dv.getUint8(off + 1);
      if (marker === 0xFF) { off++; continue; }                    // fill byte
      if (marker === 0xD8 || (marker >= 0xD0 && marker <= 0xD7)) { off += 2; continue; }
      if (marker === 0xD9 || marker === 0xDA) return null;          // EOI / scan before SOF
      const len = dv.getUint16(off + 2);
      const isSof = marker >= 0xC0 && marker <= 0xCF
        && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;   // DHT, JPG, DAC
      if (isSof) {
        if (off + 9 > n) return null;
        return valid(dv.getUint16(off + 7), dv.getUint16(off + 5));  // [width, height]
      }
      off += 2 + len;
    }
    return null;
  }

  return null;
}

function valid(w: number, h: number): [number, number] | null {
  return w > 0 && h > 0 ? [w, h] : null;
}

/** Header bytes searched for the frame size; covers large JPEG APPn
 *  segments and a HEIC's `meta` box. */
const DIMS_HEAD_BYTES = 256 * 1024;

/** A JPEG's displayed [width, height] from its header and EXIF orientation
 *  (a RAW's: its embedded JPEG's), a HEIC's from its boxes (crop and rotation
 *  applied), or null for other formats (and unreadable headers). */
export async function headerDisplayDims(photo: Blob): Promise<[number, number] | null> {
  try {
    const blob = await photoBlob(photo);
    const dv = new DataView(await blob.slice(0, DIMS_HEAD_BYTES).arrayBuffer());
    if (isHeic(dv)) {
      const info = heifInfo(dv);
      return info && info.width > 0 && info.height > 0 ? [info.width, info.height] : null;
    }
    if (dv.byteLength < 2 || dv.getUint16(0) !== 0xFFD8) return null;
    const dims = headerDims(dv);
    if (!dims) return null;
    return jpegOrientation(dv) >= 5 ? [dims[1], dims[0]] : dims;
  } catch {
    return null;
  }
}
