// decode-worker.ts — decodes + downsizes image proxies off the main thread.
//
// `createImageBitmap` already decodes off-thread in modern browsers, but routing
// it through a worker also moves the resize/allocation work and any fallback
// path off the UI thread, keeping large-folder browsing smooth. The decoded
// ImageBitmap is transferred back (zero-copy). The source arrives either as a
// File/Blob (structured-cloned as a handle, so the bytes are read here rather
// than on the main thread) or as a transferred ArrayBuffer.

import { decodeProxy } from './proxy-decode.js';
import type { WorkerCtx } from './worker-client.js';

const ctx = self as unknown as WorkerCtx;

export interface DecodeRequest { reqId: number; src: Blob | ArrayBuffer; maxSide: number; }
export type DecodeReply =
  | { reqId: number; ok: true; bitmap: ImageBitmap }
  | { reqId: number; ok: false; message: string };

ctx.addEventListener('message', async (e: MessageEvent) => {
  const msg = e.data as DecodeRequest;
  if (!msg || typeof msg.reqId !== 'number') return;

  try {
    const blob = msg.src instanceof Blob ? msg.src : new Blob([msg.src]);
    const bitmap = await decodeProxy(blob, msg.maxSide);
    ctx.postMessage({ reqId: msg.reqId, ok: true, bitmap }, [bitmap]);
  } catch (err) {
    ctx.postMessage({ reqId: msg.reqId, ok: false, message: err instanceof Error ? err.message : String(err) });
  }
});
