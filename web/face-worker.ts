// face-worker.ts — photo analysis for smart framing, off the main thread:
// frontal face detection (rustface in WASM) and the salient main subject
// (saliency.rs).
//
// Owns its own WASM instance and a single FaceDetector. The ~1.2 MB SeetaFace
// model is fetched on the first request, so sessions that never auto-lay-out
// never download it. Requests carry a transferred ImageBitmap; replies carry
// faces and the subject box normalised to that bitmap (0..1). If the model
// cannot load, `faces` is null and the subject is still found; a WASM
// failure replies with an error string.

import init, { FaceDetector, detect_subject_rgba } from './pkg/photobook_core.js';
import type { AutoLayoutFaceBox } from './types.js';

interface WorkerCtx {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}
const ctx = self as unknown as WorkerCtx;

export interface FaceDetectRequest {
  reqId: number;
  bitmap: ImageBitmap;
}

export type FaceDetectReply =
  | { reqId: number; faces: AutoLayoutFaceBox[] | null; faceError?: string; subject: AutoLayoutFaceBox | null; ms: number }
  | { reqId: number; error: string };

const MODEL_URL = new URL('./models/seeta_fd_frontal_v1.0.bin', import.meta.url);

let detectorPromise: Promise<FaceDetector> | null = null;
let wasmPromise: Promise<unknown> | null = null;

function ensureWasm(): Promise<unknown> {
  wasmPromise ??= init();
  return wasmPromise;
}

function getDetector(): Promise<FaceDetector> {
  detectorPromise ??= (async () => {
    const [, res] = await Promise.all([ensureWasm(), fetch(MODEL_URL)]);
    if (!res.ok) throw new Error(`face model: HTTP ${res.status}`);
    return new FaceDetector(new Uint8Array(await res.arrayBuffer()));
  })();
  // A failed load stays failed for this worker; the main thread then gives up
  // on face detection for the session rather than refetching per photo.
  return detectorPromise;
}

ctx.addEventListener('message', async (e: MessageEvent) => {
  const { reqId, bitmap } = e.data as FaceDetectRequest;
  try {
    await ensureWasm();
    const t0 = performance.now();
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(bitmap, 0, 0);
    bitmap.close();
    const rgba = new Uint8Array(g.getImageData(0, 0, width, height).data.buffer);
    const subject = JSON.parse(detect_subject_rgba(rgba, width, height)) as AutoLayoutFaceBox | null;

    let faces: AutoLayoutFaceBox[] | null = null;
    let faceError: string | undefined;
    try {
      const detector = await getDetector();
      const raw = JSON.parse(detector.detect_rgba(rgba, width, height)) as Array<AutoLayoutFaceBox & { score: number }>;
      faces = raw.map(({ x, y, w, h }) => ({ x, y, w, h }));
    } catch (err) {
      faceError = String(err);
    }
    ctx.postMessage({ reqId, faces, faceError, subject, ms: performance.now() - t0 } satisfies FaceDetectReply);
  } catch (err) {
    bitmap.close();
    ctx.postMessage({ reqId, error: String(err) } satisfies FaceDetectReply);
  }
});
