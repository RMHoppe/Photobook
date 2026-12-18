// cewe-photo-worker.ts — renders the CEWE export's baked photos off the main
// thread: a photo turned or mirrored inside its frame, or stretched to it,
// becomes a JPEG of exactly what the frame shows (cewe_export.rs
// `render_photo`), since a CEWE cutout can only place and scale. Own WASM
// instance; export-dialog.ts renders on the main thread when this worker is
// unavailable.

import init from './pkg/photobook_core.js';
import { renderCewePhoto } from './wasm-bridge.js';
import type { CeweRender } from './types.js';
import type { WorkerCtx } from './worker-client.js';

const ctx = self as unknown as WorkerCtx;

export interface CewePhotoRequest { reqId: number; render: CeweRender; bytes: Uint8Array }
/** The JPEG, empty when the photo couldn't be decoded. */
export interface CewePhotoReply { reqId: number; bytes: Uint8Array }

const ready = init();

ctx.addEventListener('message', async (e: MessageEvent) => {
  const { reqId, render, bytes } = e.data as CewePhotoRequest;
  let out: Uint8Array = new Uint8Array(0);
  try {
    await ready;
    out = renderCewePhoto(render, bytes);
  } catch (err) {
    console.warn('CEWE photo render failed:', err);
  }
  const reply: CewePhotoReply = { reqId, bytes: out };
  ctx.postMessage(reply, [out.buffer as ArrayBuffer]);
});
