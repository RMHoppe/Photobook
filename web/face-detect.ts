// face-detect.ts — main-thread front end for face-worker.ts: per-photo
// analysis for smart framing (detected faces + the salient main subject).
//
// Results are cached per image id for the session, so re-opening the
// auto-layout dialog (or dropping the same photos again) never re-analyses.
// If the face model cannot load, face detection is off for the session but
// subjects are still found; if the worker itself fails, analysis is disabled
// and every call resolves to `null` ("unknown").

import type { AutoLayoutFaceBox } from './types.js';
import type { FaceDetectReply, FaceDetectRequest } from './face-worker.js';
import { downscaleBitmap, workerClient } from './worker-client.js';

/** Longest side of the bitmap handed to the worker. Faces narrower than
 *  ~3 % of the photo (20 px here) are too small to matter for cropping. */
const DETECT_PX = 640;

export interface PhotoAnalysis {
  faces: AutoLayoutFaceBox[];
  /** Main subject (saliency), or null when the photo has none. */
  subject: AutoLayoutFaceBox | null;
}

const cache = new Map<string, PhotoAnalysis>();
const client = workerClient<FaceDetectRequest, FaceDetectReply>(
  new URL('./face-worker.js', import.meta.url), 'photo analysis');
let facesFailed = false;

/** Analysis already known for `id` (undefined = not analysed yet). */
export function cachedAnalysis(id: string): PhotoAnalysis | undefined {
  return cache.get(id);
}

/** Whether photos can be analysed at all this session. */
export function analysisAvailable(): boolean {
  return client.available();
}

/** Whether faces are detected (false once the face model failed to load). */
export function faceDetectionAvailable(): boolean {
  return client.available() && !facesFailed;
}

/** Analyse `source` (any resolution of photo `id`). Resolves to normalised
 *  faces + subject, or `null` when analysis is unavailable. */
export async function analyzePhoto(id: string, source: ImageBitmap): Promise<PhotoAnalysis | null> {
  const hit = cache.get(id);
  if (hit) return hit;
  if (!client.available()) return null;

  const bitmap = await downscaleBitmap(source, DETECT_PX);
  // A crash or a start failure means unknown (the client is then off).
  const reply = await client.call({ bitmap }, [bitmap])?.catch(() => null);
  if (!reply) { bitmap.close(); return null; }
  if ('error' in reply) {
    // A WASM load failure repeats for every photo — stop trying.
    if (client.available()) { console.warn('photo analysis failed:', reply.error); client.disable(); }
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
