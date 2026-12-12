// pdf-prep-worker.ts — prepares photos for the PDF export in parallel.
//
// The export worker (export-worker.ts) starts a few of these. Each has its own
// WASM instance and turns photo placements (`PrepTask`s from
// `pdf_export_tasks`) into ready JPEG image objects with `pdf_prepare_task`:
// decode at the needed scale, crop, resample, sRGB, encode. The export worker
// stages the results and only assembles the pages.

import init, { pdf_prepare_task } from './pkg/photobook_core.js';

interface WorkerCtx {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}
const ctx = self as unknown as WorkerCtx;

/** Messages from the export worker. */
export type PrepRequest =
  | { type: 'init'; images: { id: string; blob: Blob }[] }
  | { type: 'task'; seq: number; imageId: string; task: string };

/** Reply to a task: the prepared bytes, or empty when the export worker has
 *  to prepare this photo itself. */
export interface PrepResult { seq: number; bytes: Uint8Array }

const ready = init();
let blobs = new Map<string, Blob>();
/** The last photo's bytes: consecutive placements of one photo read it once. */
let last: { id: string; bytes: Uint8Array } | null = null;

ctx.addEventListener('message', async (e: MessageEvent) => {
  const msg = e.data as PrepRequest;
  if (msg.type === 'init') {
    blobs = new Map(msg.images.map(im => [im.id, im.blob]));
    last = null;
    return;
  }
  let bytes: Uint8Array = new Uint8Array(0);
  try {
    await ready;
    if (last?.id !== msg.imageId) {
      const blob = blobs.get(msg.imageId);
      last = blob ? { id: msg.imageId, bytes: new Uint8Array(await blob.arrayBuffer()) } : null;
    }
    if (last) bytes = pdf_prepare_task(msg.task, last.bytes);
  } catch {
    bytes = new Uint8Array(0);  // the export worker prepares it instead
  }
  const reply: PrepResult = { seq: msg.seq, bytes };
  ctx.postMessage(reply, [bytes.buffer as ArrayBuffer]);
});
