// decode-worker.ts — decodes + downsizes image proxies off the main thread.
//
// `createImageBitmap` already decodes off-thread in modern browsers, but routing
// it through a worker also moves the resize/allocation work and any fallback
// path off the UI thread, keeping large-folder browsing smooth. The decoded
// ImageBitmap is transferred back (zero-copy). The source arrives either as a
// File/Blob (structured-cloned as a handle, so the bytes are read here rather
// than on the main thread) or as a transferred ArrayBuffer.
//
// HEIC photos are decoded by libheif in WASM (heic.ts), which takes about a
// second per photo and blocks the worker meanwhile. So they go to a pool of
// nested copies of this worker (started with `?heic`, which decode everything
// themselves), and JPEG tiles never wait behind them. Without nested workers
// they are decoded here.
//
// A `small` request (a small proxy) takes a HEIC's embedded thumbnail when it
// has one (proxy-decode.ts), decoded here in a few ms so it never waits
// behind the pool; anything else decodes as above.

import { HEIC_DECODE_WORKERS } from './constants.js';
import { decodeEmbeddedThumbnail, decodeProxy } from './proxy-decode.js';
import { isHeicBlob } from './heic.js';
import { workerClient } from './worker-client.js';
import type { WorkerCtx } from './worker-client.js';

const ctx = self as unknown as WorkerCtx;

export interface DecodeRequest { reqId: number; src: Blob | ArrayBuffer; maxSide: number; small?: boolean }
export type DecodeReply =
  | { reqId: number; ok: true; bitmap: ImageBitmap }
  | { reqId: number; ok: false; message: string };

const isHeicWorker = new URL(self.location.href).searchParams.has('heic');
const heicPool = isHeicWorker || typeof Worker === 'undefined' ? [] : Array.from({ length: HEIC_DECODE_WORKERS },
  () => workerClient<DecodeRequest, DecodeReply>(new URL('./decode-worker.js?heic', import.meta.url), 'HEIC decode', 3));
const heicBusy = heicPool.map(() => 0);

/** Decode a HEIC on the least busy pool worker; null when none is available. */
async function decodeInPool(blob: Blob, maxSide: number): Promise<ImageBitmap | null> {
  const i = heicBusy.indexOf(Math.min(...heicBusy));
  const reply = i < 0 ? null : heicPool[i].call({ src: blob, maxSide });
  if (!reply) return null;
  heicBusy[i]++;
  try {
    const m = await reply;
    if (!m.ok) throw new Error(m.message);
    return m.bitmap;
  } finally {
    heicBusy[i]--;
  }
}

ctx.addEventListener('message', async (e: MessageEvent) => {
  const msg = e.data as DecodeRequest;
  if (!msg || typeof msg.reqId !== 'number') return;

  try {
    const blob = msg.src instanceof Blob ? msg.src : new Blob([msg.src]);
    const embedded = msg.small ? await decodeEmbeddedThumbnail(blob, msg.maxSide) : null;
    const pooled = !embedded && heicPool.length > 0 && await isHeicBlob(blob)
      ? await decodeInPool(blob, msg.maxSide) : null;
    const bitmap = embedded ?? pooled ?? await decodeProxy(blob, msg.maxSide);
    ctx.postMessage({ reqId: msg.reqId, ok: true, bitmap }, [bitmap]);
  } catch (err) {
    ctx.postMessage({ reqId: msg.reqId, ok: false, message: err instanceof Error ? err.message : String(err) });
  }
});
