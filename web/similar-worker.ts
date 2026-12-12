// similar-worker.ts — photo signatures for near-duplicate grouping, off the
// main thread: the visual fingerprint and the quality score (similarity.rs)
// of one small rendition (an EXIF preview or a downsized proxy).
//
// Owns its own WASM instance. Requests carry a transferred ImageBitmap plus
// the EXIF orientation and main-image aspect needed to show it upright
// (1 and 0 for an already-upright bitmap); a WASM failure replies with an
// error string.

import init, { image_fingerprint_rgba, image_quality_rgba } from './pkg/photobook_core.js';
import type { PhotoFingerprint, PhotoQuality } from './types.js';

interface WorkerCtx {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}
const ctx = self as unknown as WorkerCtx;

export interface SignRequest {
  reqId: number;
  bitmap: ImageBitmap;
  /** EXIF orientation of the pixels as stored (1 = upright). */
  orientation: number;
  /** Main image width / height before orientation, to crop a preview's letterbox (0 = none). */
  aspect: number;
}

export type SignReply =
  | { reqId: number; fp: PhotoFingerprint | null; q: PhotoQuality | null }
  | { reqId: number; error: string };

let wasmPromise: Promise<unknown> | null = null;

ctx.addEventListener('message', async (e: MessageEvent) => {
  const { reqId, bitmap, orientation, aspect } = e.data as SignRequest;
  try {
    wasmPromise ??= init();
    await wasmPromise;
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(bitmap, 0, 0);
    bitmap.close();
    const rgba = new Uint8Array(g.getImageData(0, 0, width, height).data.buffer);
    const fp = JSON.parse(image_fingerprint_rgba(rgba, width, height, orientation, aspect)) as PhotoFingerprint | null;
    const q = JSON.parse(image_quality_rgba(rgba, width, height, aspect)) as PhotoQuality | null;
    ctx.postMessage({ reqId, fp, q } satisfies SignReply);
  } catch (err) {
    bitmap.close();
    ctx.postMessage({ reqId, error: String(err) } satisfies SignReply);
  }
});
