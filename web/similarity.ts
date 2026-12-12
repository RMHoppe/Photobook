// similarity.ts — main-thread front end for near-duplicate grouping: a
// signature (fingerprint + quality) per photo, computed in similar-worker.ts
// and cached per image id for the session, and the grouping call into Rust.
//
// Signatures come from the cheapest rendition at hand: the JPEG's embedded
// EXIF preview (~160 px, read from the file head without decoding the photo),
// else the decoded proxy. Both give (almost) the same fingerprint, because
// the worker crops the preview's letterbox and applies its orientation.
// Used by the image browser ("Group similar") and the auto-layout dialog
// ("One photo per series"). If the worker cannot start, every photo stays
// unsigned and nothing is grouped.

import type { PhotoFingerprint, PhotoQuality, SimilarGroup, SimilarityLevel } from './types.js';
import type { SignReply } from './similar-worker.js';
import { readExifThumbnail } from './exif.js';
import { groupSimilarPhotos } from './wasm-bridge.js';

/** Longest side of a decoded rendition sent to the worker: the fingerprint
 *  needs 16×16 cells and the quality score caps at 384 px. */
const SIGN_PX = 384;

export interface PhotoSignature {
  fp: PhotoFingerprint;
  q: PhotoQuality | null;
}

/** Where a photo's pixels can come from (either may yield null). */
export interface SignatureSource {
  /** The original file, for its EXIF preview. */
  file: () => Promise<Blob | null>;
  /** The decoded, upright proxy (expensive when not cached). */
  proxy: () => Promise<ImageBitmap | null>;
}

/** null = tried and failed (unreadable), so it isn't retried. */
const cache = new Map<string, PhotoSignature | null>();
const inFlight = new Map<string, Promise<PhotoSignature | null>>();
const pending = new Map<number, (r: SignReply) => void>();
let worker: Worker | null = null;
let failed = false;
let nextReqId = 1;

function getWorker(): Worker | null {
  if (failed) return null;
  if (!worker) {
    try {
      worker = new Worker(new URL('./similar-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      console.warn('similar-photo grouping unavailable:', err);
      failed = true;
      return null;
    }
    worker.addEventListener('message', (e: MessageEvent) => {
      const reply = e.data as SignReply;
      pending.get(reply.reqId)?.(reply);
      pending.delete(reply.reqId);
    });
    worker.addEventListener('error', (e) => {
      console.warn('similar worker crashed:', e.message);
      disable();
    });
  }
  return worker;
}

function disable(): void {
  failed = true;
  worker?.terminate();
  worker = null;
  for (const resolve of pending.values()) resolve({ reqId: 0, error: 'similar-photo grouping disabled' });
  pending.clear();
}

/** Whether signatures can be computed this session. */
export function similarityAvailable(): boolean {
  return !failed;
}

/** Signature already known for `id` (undefined = not tried yet). */
export function cachedSignature(id: string): PhotoSignature | null | undefined {
  return cache.get(id);
}

/** Sign `bitmap` (not consumed). `orientation`/`aspect` describe a raw EXIF
 *  preview; leave them at 1/0 for an upright bitmap. */
async function signBitmap(bitmap: ImageBitmap, orientation = 1, aspect = 0): Promise<PhotoSignature | null> {
  const w = getWorker();
  if (!w) return null;
  const scale = Math.min(1, SIGN_PX / Math.max(bitmap.width, bitmap.height));
  const copy = await createImageBitmap(bitmap, {
    resizeWidth: Math.max(1, Math.round(bitmap.width * scale)),
    resizeHeight: Math.max(1, Math.round(bitmap.height * scale)),
    resizeQuality: 'medium',
  });
  if (failed) { copy.close(); return null; }
  const reqId = nextReqId++;
  const reply = await new Promise<SignReply>((resolve) => {
    pending.set(reqId, resolve);
    w.postMessage({ reqId, bitmap: copy, orientation, aspect }, [copy]);
  });
  if ('error' in reply) {
    if (!failed) { console.warn('photo signature failed:', reply.error); disable(); }
    return null;
  }
  return reply.fp ? { fp: reply.fp, q: reply.q } : null;
}

/** Sign an upright bitmap of photo `id` (e.g. a proxy already in hand). */
export async function signPhotoBitmap(id: string, bitmap: ImageBitmap): Promise<PhotoSignature | null> {
  if (cache.has(id)) return cache.get(id)!;
  const sig = await signBitmap(bitmap);
  if (sig || !failed) cache.set(id, sig);
  return sig;
}

/** The signature of photo `id`, from its EXIF preview or else its proxy. */
export function ensureSignature(id: string, src: SignatureSource): Promise<PhotoSignature | null> {
  if (cache.has(id)) return Promise.resolve(cache.get(id)!);
  let p = inFlight.get(id);
  if (!p) {
    p = (async () => {
      let sig: PhotoSignature | null = null;
      const file = await src.file().catch(() => null);
      const thumb = file ? await readExifThumbnail(file) : null;
      if (thumb) {
        try {
          const bmp = await createImageBitmap(thumb.blob);
          sig = await signBitmap(bmp, thumb.orientation, thumb.aspect ?? 0);
          bmp.close();
        } catch { /* a broken preview: fall back to the proxy */ }
      }
      if (!sig && !failed) {
        const proxy = await src.proxy().catch(() => null);
        if (proxy) sig = await signBitmap(proxy);
      }
      // A failed worker is not the photo's fault: don't remember it.
      if (sig || !failed) cache.set(id, sig);
      return sig;
    })().finally(() => inFlight.delete(id));
    inFlight.set(id, p);
  }
  return p;
}

/** Series among `items` (only signed photos can group), best photo first. */
export function groupSimilar(
  level: SimilarityLevel,
  items: Array<{ id: string; t: number | null; faces?: number | null }>,
): SimilarGroup[] {
  const signed = items.flatMap(({ id, t, faces }) => {
    const s = cache.get(id);
    return s ? [{ id, fp: s.fp, q: s.q, t, faces: faces ?? null }] : [];
  });
  if (signed.length < 2) return [];
  try {
    return groupSimilarPhotos({ level, items: signed });
  } catch (err) {
    console.warn('similar-photo grouping failed:', err);
    return [];
  }
}

export const SIMILARITY_LEVELS: Array<{ value: SimilarityLevel; label: string; hint: string }> = [
  { value: 'identical', label: 'Identical', hint: 'Copies of the same shot' },
  { value: 'similar', label: 'Very similar', hint: 'Bursts and repeats of one framing' },
  { value: 'series', label: 'Same scene', hint: 'The same scene, re-framed' },
];
