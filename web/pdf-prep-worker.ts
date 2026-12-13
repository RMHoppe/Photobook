// pdf-prep-worker.ts — prepares photos for the PDF export in parallel.
//
// The export worker (export-worker.ts) starts a few of these. Each has its own
// WASM instance and turns photo placements (`PrepTask`s from
// `pdf_export_tasks`) into ready JPEG image objects with `pdf_prepare_task`:
// decode at the needed scale, crop, resample, sRGB, encode. The export worker
// stages the results and only assembles the pages.

import init, { pdf_prepare_task } from './pkg/photobook_core.js';
import { readImageSource, type ImageSource } from './types.js';

interface WorkerCtx {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}
const ctx = self as unknown as WorkerCtx;

/** Messages from the export worker. */
export type PrepRequest =
  | { type: 'init'; images: { id: string; source: ImageSource }[] }
  | { type: 'task'; seq: number; imageId: string; task: string };

/** Reply to a task: the prepared bytes, or empty when the export worker has
 *  to prepare this photo itself. */
export interface PrepResult { seq: number; bytes: Uint8Array }

const ready = init();
let sources = new Map<string, ImageSource>();
/** The last photo's bytes: consecutive placements of one photo read it once. */
let last: { id: string; bytes: Uint8Array } | null = null;

ctx.addEventListener('message', async (e: MessageEvent) => {
  const msg = e.data as PrepRequest;
  if (msg.type === 'init') {
    sources = new Map(msg.images.map(im => [im.id, im.source]));
    last = null;
    return;
  }
  let bytes: Uint8Array = new Uint8Array(0);
  try {
    await ready;
    if (last?.id !== msg.imageId) {
      const source = sources.get(msg.imageId);
      last = source ? { id: msg.imageId, bytes: new Uint8Array(await readImageSource(source)) } : null;
    }
    if (last) bytes = pdf_prepare_task(msg.task, last.bytes);
  } catch {
    bytes = new Uint8Array(0);  // the export worker prepares it instead
  }
  const reply: PrepResult = { seq: msg.seq, bytes };
  ctx.postMessage(reply, [bytes.buffer as ArrayBuffer]);
});
