// face-worker.ts — frontal face detection (rustface in WASM) off the main thread.
//
// Owns its own WASM instance and a single FaceDetector. The ~1.2 MB SeetaFace
// model is fetched on the first request, so sessions that never auto-lay-out
// never download it. Requests carry a transferred ImageBitmap; replies carry
// faces normalised to that bitmap (0..1), or an error string.

import init, { FaceDetector } from './pkg/photobook_core.js';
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
  | { reqId: number; faces: AutoLayoutFaceBox[]; ms: number }
  | { reqId: number; error: string };

const MODEL_URL = new URL('./models/seeta_fd_frontal_v1.0.bin', import.meta.url);

let detectorPromise: Promise<FaceDetector> | null = null;

function getDetector(): Promise<FaceDetector> {
  detectorPromise ??= (async () => {
    const [, res] = await Promise.all([init(), fetch(MODEL_URL)]);
    if (!res.ok) throw new Error(`face model: HTTP ${res.status}`);
    return new FaceDetector(new Uint8Array(await res.arrayBuffer()));
  })();
  // A failed load stays failed for this worker; the main thread then gives up
  // on detection for the session rather than refetching per photo.
  return detectorPromise;
}

ctx.addEventListener('message', async (e: MessageEvent) => {
  const { reqId, bitmap } = e.data as FaceDetectRequest;
  try {
    const detector = await getDetector();
    const t0 = performance.now();
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.drawImage(bitmap, 0, 0);
    bitmap.close();
    const rgba = g.getImageData(0, 0, width, height).data;
    const raw = JSON.parse(detector.detect_rgba(new Uint8Array(rgba.buffer), width, height)) as
      Array<AutoLayoutFaceBox & { score: number }>;
    const faces = raw.map(({ x, y, w, h }) => ({ x, y, w, h }));
    ctx.postMessage({ reqId, faces, ms: performance.now() - t0 } satisfies FaceDetectReply);
  } catch (err) {
    bitmap.close();
    ctx.postMessage({ reqId, error: String(err) } satisfies FaceDetectReply);
  }
});
