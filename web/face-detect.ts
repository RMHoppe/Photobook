// face-detect.ts — main-thread front end for face-worker.ts: per-photo
// analysis for smart framing (detected faces + the salient main subject).
//
// Results are cached per image id for the session, so re-opening the
// auto-layout dialog (or dropping the same photos again) never re-analyses.
// If the face model cannot load, face detection is off for the session but
// subjects are still found; if the worker itself fails, analysis is disabled
// and every call resolves to `null` ("unknown").

import type { AutoLayoutFaceBox } from './types.js';
import type { FaceDetectReply } from './face-worker.js';

/** Longest side of the bitmap handed to the worker. Faces narrower than
 *  ~3 % of the photo (20 px here) are too small to matter for cropping. */
const DETECT_PX = 640;

export interface PhotoAnalysis {
  faces: AutoLayoutFaceBox[];
  /** Main subject (saliency), or null when the photo has none. */
  subject: AutoLayoutFaceBox | null;
}

const cache = new Map<string, PhotoAnalysis>();
const pending = new Map<number, (r: FaceDetectReply) => void>();
let worker: Worker | null = null;
let failed = false;
let facesFailed = false;
let nextReqId = 1;

function getWorker(): Worker | null {
  if (failed) return null;
  if (!worker) {
    try {
      worker = new Worker(new URL('./face-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      console.warn('photo analysis unavailable:', err);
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
  for (const resolve of pending.values()) resolve({ reqId: 0, error: 'photo analysis disabled' });
  pending.clear();
}

/** Analysis already known for `id` (undefined = not analysed yet). */
export function cachedAnalysis(id: string): PhotoAnalysis | undefined {
  return cache.get(id);
}

/** Whether photos can be analysed at all this session. */
export function analysisAvailable(): boolean {
  return !failed;
}

/** Whether faces are detected (false once the face model failed to load). */
export function faceDetectionAvailable(): boolean {
  return !failed && !facesFailed;
}

/** Analyse `source` (any resolution of photo `id`). Resolves to normalised
 *  faces + subject, or `null` when analysis is unavailable. */
export async function analyzePhoto(id: string, source: ImageBitmap): Promise<PhotoAnalysis | null> {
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
    // A WASM load failure repeats for every photo — stop trying.
    if (!failed) { console.warn('photo analysis failed:', reply.error); disable(); }
    return null;
  }
  if (reply.faces === null && !facesFailed) {
    console.warn('face detection unavailable; framing uses the main subject only:', reply.faceError);
    facesFailed = true;
  }
  const result: PhotoAnalysis = { faces: reply.faces ?? [], subject: reply.subject };
  cache.set(id, result);
  return result;
}
