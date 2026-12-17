// decode-worker.ts — decodes + downsizes image proxies off the main thread.
//
// `createImageBitmap` already decodes off-thread in modern browsers, but routing
// it through a worker also moves the resize/allocation work and any fallback
// path off the UI thread, keeping large-folder browsing smooth. The decoded
// ImageBitmap is transferred back (zero-copy). The source arrives either as a
// File/Blob (structured-cloned as a handle, so the bytes are read here rather
// than on the main thread) or as a transferred ArrayBuffer.
//
// HEIC photos are decoded by the platform's HEVC decoder where it can
// (heic-webcodecs.ts, ~0.1 s), here. Otherwise libheif in WASM takes ~0.8 s
// per photo, so its tiles are split across a pool of nested copies of this
// worker (started with `?heic`, which only decode tile shares) and the photo
// is ready several times sooner; JPEG tiles never wait behind it. Without
// nested workers libheif decodes here.
//
// A `small` request (a small proxy) takes a HEIC's embedded thumbnail when it
// has one (proxy-decode.ts), decoded here in a few ms; anything else decodes
// as above.

import { HEIC_TILE_WORKERS_MAX } from './constants.js';
import { decodeEmbeddedThumbnail, decodeHeicBytes, decodeProxy } from './proxy-decode.js';
import { assembleHeicTiles, decodeHeicLibheif, decodeHeicTiles, isHeicBlob, type HeicTile } from './heic.js';
import { workerClient } from './worker-client.js';
import type { WorkerCtx } from './worker-client.js';

const ctx = self as unknown as WorkerCtx;

export interface DecodeRequest { reqId: number; src: Blob | ArrayBuffer; maxSide: number; small?: boolean }
export type DecodeReply =
  | { reqId: number; ok: true; bitmap: ImageBitmap }
  | { reqId: number; ok: false; message: string };

/** A share of a HEIC's tiles, for a `?heic` pool worker (`decodeHeicTiles`). */
interface TileRequest { reqId: number; src: Blob; part: number; parts: number }
type TileReply =
  | { reqId: number; ok: true; width: number; height: number; tiles: HeicTile[] }
  | { reqId: number; ok: false; message: string };

const isHeicWorker = new URL(self.location.href).searchParams.has('heic');
const poolSize = Math.min(HEIC_TILE_WORKERS_MAX, Math.max(2, (navigator.hardwareConcurrency || 4) - 2));
const heicPool = isHeicWorker || typeof Worker === 'undefined' ? [] : Array.from({ length: poolSize },
  () => workerClient<TileRequest, TileReply>(new URL('./decode-worker.js?heic', import.meta.url), 'HEIC decode', 3));

/** Decode a HEIC at full size with libheif, its tiles shared across the
 *  pool; in this worker when the pool is unavailable or fails. */
async function decodeHeicInPool(blob: Blob, bytes: Uint8Array): Promise<ImageData> {
  const calls = heicPool.map((w, part) => w.call({ src: blob, part, parts: heicPool.length }));
  if (calls.length > 0 && calls.every(c => c)) {
    try {
      const replies = await Promise.all(calls as Promise<TileReply>[]);
      const tiles: HeicTile[] = [];
      for (const r of replies) {
        if (!r.ok) throw new Error(r.message);
        tiles.push(...r.tiles);
      }
      const first = replies[0] as Extract<TileReply, { ok: true }>;
      return assembleHeicTiles(first.width, first.height, tiles);
    } catch (err) {
      console.warn('[heic] tile decode failed, decoding in one worker:', err);
    }
  } else {
    calls.forEach(c => c?.catch(() => undefined));
  }
  return decodeHeicLibheif(bytes);
}

ctx.addEventListener('message', async (e: MessageEvent) => {
  const msg = e.data as DecodeRequest | TileRequest;
  if (!msg || typeof msg.reqId !== 'number') return;

  if ('part' in msg) {
    try {
      const { width, height, tiles } = await decodeHeicTiles(new Uint8Array(await msg.src.arrayBuffer()), msg.part, msg.parts);
      ctx.postMessage({ reqId: msg.reqId, ok: true, width, height, tiles }, tiles.map(t => t.data.buffer));
    } catch (err) {
      ctx.postMessage({ reqId: msg.reqId, ok: false, message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  try {
    const blob = msg.src instanceof Blob ? msg.src : new Blob([msg.src]);
    const embedded = msg.small ? await decodeEmbeddedThumbnail(blob, msg.maxSide) : null;
    let bitmap = embedded;
    if (!bitmap && await isHeicBlob(blob)) {
      bitmap = await decodeHeicBytes(new Uint8Array(await blob.arrayBuffer()), msg.maxSide,
        { fallback: bytes => decodeHeicInPool(blob, bytes) });
    }
    bitmap ??= await decodeProxy(blob, msg.maxSide);
    ctx.postMessage({ reqId: msg.reqId, ok: true, bitmap }, [bitmap]);
  } catch (err) {
    ctx.postMessage({ reqId: msg.reqId, ok: false, message: err instanceof Error ? err.message : String(err) });
  }
});
