// face-detect.ts — main-thread front end for face-worker.ts.
//
// Results are cached per image id for the session, so re-opening the
// auto-layout dialog (or dropping the same photos again) never re-detects.
// If the worker or the model cannot load, detection is disabled for the rest
// of the session and every call resolves to `null` ("unknown").

import type { AutoLayoutFaceBox } from './types.js';
import type { FaceDetectReply } from './face-worker.js';

/** Longest side of the bitmap handed to the detector. Faces narrower than
 *  ~3 % of the photo (20 px here) are too small to matter for cropping. */
const DETECT_PX = 640;

const cache = new Map<string, AutoLayoutFaceBox[]>();
const pending = new Map<number, (r: FaceDetectReply) => void>();
let worker: Worker | null = null;
let failed = false;
let nextReqId = 1;

function getWorker(): Worker | null {
  if (failed) return null;
  if (!worker) {
    try {
      worker = new Worker(new URL('./face-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      console.warn('face detection unavailable:', err);
      failed = true;
      return null;
    }
    worker.addEventListener('message', (e: MessageEvent) => {
      const reply = e.data as FaceDetectReply;
      pending.get(reply.reqId)?.(reply);
      pending.delete(reply.reqId);
    });
    worker.addEventListener('error', (e) => {
      console.warn('face worker crashed:', e.message);
      disable();
    });
  }
  return worker;
}

/** Give up for the session: resolve everything in flight as unknown. */
function disable(): void {
  failed = true;
  worker?.terminate();
  worker = null;
  for (const resolve of pending.values()) resolve({ reqId: 0, error: 'face detection disabled' });
  pending.clear();
}

/** Faces already known for `id` (undefined = not detected yet). */
export function cachedFaces(id: string): AutoLayoutFaceBox[] | undefined {
  return cache.get(id);
}

export function faceDetectionAvailable(): boolean {
  return !failed;
}

/** Detect faces in `source` (any resolution of photo `id`). Resolves to
 *  normalised boxes, or `null` when detection is unavailable. */
export async function detectFaces(id: string, source: ImageBitmap): Promise<AutoLayoutFaceBox[] | null> {
  const hit = cache.get(id);
  if (hit) return hit;
  const w = getWorker();
  if (!w) return null;

  const scale = Math.min(1, DETECT_PX / Math.max(source.width, source.height));
  const bitmap = await createImageBitmap(source, {
    resizeWidth: Math.max(1, Math.round(source.width * scale)),
    resizeHeight: Math.max(1, Math.round(source.height * scale)),
    resizeQuality: 'medium',
  });
  if (failed) { bitmap.close(); return null; }

  const reqId = nextReqId++;
  const reply = await new Promise<FaceDetectReply>((resolve) => {
    pending.set(reqId, resolve);
    w.postMessage({ reqId, bitmap }, [bitmap]);
  });
  if ('error' in reply) {
    // A model/WASM load failure repeats for every photo — stop trying.
    if (!failed) { console.warn('face detection failed:', reply.error); disable(); }
    return null;
  }
  cache.set(id, reply.faces);
  return reply.faces;
}
