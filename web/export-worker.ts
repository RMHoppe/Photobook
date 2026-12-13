// export-worker.ts — runs the PDF export off the main thread.
//
// The main thread stays responsive: this worker owns its own WASM instance,
// rebuilds the document via `load_state`, registers the main thread's fonts
// and runs PDF generation here. Photos arrive as File/Blob handles (posting
// them copies no pixels), or in the desktop app as URLs; each page reads only the photos it draws, and Rust
// frees them after their last page, so memory stays flat for any book size.
// The photo work itself (decode, crop, resample, colour, JPEG encode) runs in
// a pool of preparation workers (pdf-prep-worker.ts) several pages ahead;
// this worker stages their results and assembles the pages. A photo the pool
// can't prepare is prepared here, so the export also works without it.
// A Rust panic aborts only
// this worker (the main editor survives); the orchestrator recreates the worker
// on error.

import init, { PhotobookEditor } from './pkg/photobook_core.js';
import type { PrepRequest, PrepResult } from './pdf-prep-worker.js';
import { readImageSource, type ImageSource } from './types.js';

// Worker globals aren't in the DOM lib used by the rest of the app; cast a
// minimal typed view of the dedicated-worker scope.
interface WorkerCtx {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}
const ctx = self as unknown as WorkerCtx;

interface ExportImage { id: string; source: ImageSource; }
interface ExportFont  { family: string; bold: boolean; italic: boolean; buffer: ArrayBuffer; }
interface ExportRequest {
  type: 'export';
  reqId: number;
  documentJson: string;
  images: ExportImage[];
  fonts: ExportFont[];
}

export interface SpreadPhases {
  decode_ms: number;
  crop_ms: number;
  resample_ms: number;
  color_ms: number;
  encode_ms: number;
  image_count: number;
}

export interface ExportWorkerTimings {
  wasmInitMs: number | null;
  loadStateMs: number;
  stageImagesMs: number;
  stageFontsMs: number;
  beginMs: number;
  /** Preparation workers used, and time pages spent waiting for them. */
  prepWorkers: number;
  waitPrepMs: number;
  perSpreadMs: number[];
  perSpreadPhases: SpreadPhases[];
  finishMs: number;
  totalMs: number;
}

/** One finished PDF (a split export produces a cover file and a body file). */
export interface ExportedPdf {
  name: string;
  bytes: Uint8Array;
}

let initialized = false;

/** Most preparation workers; each holds its own WASM instance (memory). */
const MAX_PREP_WORKERS = 4;
/** Placements queued per preparation worker ahead of the page being drawn. */
const TASKS_AHEAD_PER_WORKER = 4;

/** Preparation workers, fed placements in page order. A worker that fails
 *  leaves the pool; its placements (and all of them once the pool is empty)
 *  resolve empty and are prepared by the export worker. */
class PrepPool {
  private idle: Worker[] = [];
  private all: Worker[] = [];
  private queue: { seq: number; msg: PrepRequest }[] = [];
  private waiting = new Map<number, { resolve: (b: Uint8Array) => void; worker?: Worker }>();
  private seq = 0;

  constructor(size: number, images: ExportImage[]) {
    for (let n = 0; n < size; n++) {
      let w: Worker;
      try {
        w = new Worker(new URL('./pdf-prep-worker.js', import.meta.url), { type: 'module' });
      } catch {
        break;  // no nested workers: everything is prepared in this worker
      }
      w.addEventListener('message', (e: MessageEvent) => {
        const r = e.data as PrepResult;
        this.settle(r.seq, r.bytes);
        this.idle.push(w);
        this.pump();
      });
      w.addEventListener('error', () => this.drop(w));
      const init: PrepRequest = { type: 'init', images };
      w.postMessage(init);
      this.all.push(w);
      this.idle.push(w);
    }
  }

  get size(): number { return this.all.length; }

  prepare(imageId: string, task: string): Promise<Uint8Array> {
    if (this.all.length === 0) return Promise.resolve(new Uint8Array(0));
    const seq = ++this.seq;
    return new Promise(resolve => {
      this.waiting.set(seq, { resolve });
      this.queue.push({ seq, msg: { type: 'task', seq, imageId, task } });
      this.pump();
    });
  }

  close(): void {
    for (const w of this.all) w.terminate();
    this.all = [];
    this.idle = [];
    for (const { seq } of this.queue) this.settle(seq, new Uint8Array(0));
    this.queue = [];
  }

  private pump(): void {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const w = this.idle.pop()!;
      const { seq, msg } = this.queue.shift()!;
      const entry = this.waiting.get(seq);
      if (entry) entry.worker = w;
      w.postMessage(msg);
    }
  }

  private settle(seq: number, bytes: Uint8Array): void {
    const entry = this.waiting.get(seq);
    if (!entry) return;
    this.waiting.delete(seq);
    entry.resolve(bytes);
  }

  private drop(w: Worker): void {
    w.terminate();
    this.all = this.all.filter(x => x !== w);
    this.idle = this.idle.filter(x => x !== w);
    for (const [seq, entry] of this.waiting) {
      if (entry.worker === w) this.settle(seq, new Uint8Array(0));
    }
    if (this.all.length === 0) this.close();
  }
}

interface PrepTaskJson { image_id: string }

ctx.addEventListener('message', async (e: MessageEvent) => {
  const msg = e.data as ExportRequest;
  if (!msg || msg.type !== 'export') return;

  const { reqId } = msg;
  let pool: PrepPool | null = null;

  try {
    const workerStart = performance.now();

    let wasmInitMs: number | null = null;
    if (!initialized) {
      const t = performance.now();
      await init();
      initialized = true;
      wasmInitMs = performance.now() - t;
    }

    const editor = new PhotobookEditor(297, 210, 3);

    let t = performance.now();
    if (!editor.load_state(msg.documentJson)) {
      throw new Error('Failed to load document state for export.');
    }
    const loadStateMs = performance.now() - t;

    const sources = new Map(msg.images.map(im => [im.id, im.source]));
    const poolSize = Math.max(1, Math.min(MAX_PREP_WORKERS, (navigator.hardwareConcurrency || 2) - 1));
    const prepPool = new PrepPool(poolSize, msg.images);
    pool = prepPool;
    const prepWorkers = prepPool.size;
    let stageImagesMs = 0;
    // Read the photos the next page draws (raw encoded bytes, no base64). An
    // unreadable file leaves its frames empty, as a missing photo does.
    const stagePending = async (): Promise<void> => {
      const t0 = performance.now();
      const ids = JSON.parse(editor.pdf_export_pending_images()) as string[];
      const reads = await Promise.all(ids.map(async id => {
        const source = sources.get(id);
        try { return source ? { id, bytes: new Uint8Array(await readImageSource(source)) } : null; }
        catch { return null; }
      }));
      for (const r of reads) if (r) editor.pdf_stage_image(r.id, r.bytes);
      stageImagesMs += performance.now() - t0;
    };

    t = performance.now();
    for (const f of msg.fonts) {
      editor.register_font(f.family, f.bold, f.italic, new Uint8Array(f.buffer));
    }
    const stageFontsMs = performance.now() - t;

    // 0.0–0.15 covers staging/setup; spreads fill the remaining 0.15–1.0.
    ctx.postMessage({ type: 'progress', reqId, fraction: 0.15 });

    // A split export runs the pipeline twice (cover, then body); fonts stay
    // registered and each pass stages its own pages' photos.
    const settings = JSON.parse(editor.get_export_settings()) as { split_cover: boolean };
    const passes: { target: string; name: string }[] = settings.split_cover
      ? [{ target: 'cover', name: 'photobook-cover.pdf' },
         { target: 'body',  name: 'photobook-body.pdf' }]
      : [{ target: 'all',   name: 'photobook.pdf' }];

    let beginMs = 0;
    let waitPrepMs = 0;
    let finishMs = 0;
    const perSpreadMs: number[] = [];
    const perSpreadPhases: SpreadPhases[] = [];
    const pdfs: ExportedPdf[] = [];

    for (let pi = 0; pi < passes.length; pi++) {
      t = performance.now();
      const total = editor.pdf_export_begin_target(passes[pi].target);
      beginMs += performance.now() - t;

      // Placements go to the pool in page order, a few per worker ahead of
      // the page being drawn; a page waits only for its own.
      const tasks = JSON.parse(editor.pdf_export_tasks()) as PrepTaskJson[][];
      const results: Promise<Uint8Array>[][] = [];
      let dispatched = 0;
      let queued = 0;
      const dispatch = (page: number) => {
        while (dispatched < total &&
               (dispatched <= page || queued < prepPool.size * TASKS_AHEAD_PER_WORKER)) {
          const list = tasks[dispatched] ?? [];
          results[dispatched] = list.map(t => prepPool.prepare(t.image_id, JSON.stringify(t)));
          queued += list.length;
          dispatched++;
        }
      };

      for (let i = 0; i < total; i++) {
        dispatch(i);
        const tw = performance.now();
        const prepared = await Promise.all(results[i] ?? []);
        waitPrepMs += performance.now() - tw;
        queued -= prepared.length;
        results[i] = [];
        prepared.forEach((bytes, k) => {
          if (bytes.length > 0) editor.pdf_stage_prepared(i, k, bytes);
        });
        await stagePending();
        const ts = performance.now();
        const phasesJson = editor.pdf_export_spread();
        perSpreadMs.push(performance.now() - ts);
        try { perSpreadPhases.push(JSON.parse(phasesJson) as SpreadPhases); }
        catch { perSpreadPhases.push({ decode_ms: 0, crop_ms: 0, resample_ms: 0, color_ms: 0, encode_ms: 0, image_count: 0 }); }
        const passFraction = (pi + (i + 1) / Math.max(total, 1)) / passes.length;
        ctx.postMessage({ type: 'progress', reqId, fraction: 0.15 + passFraction * 0.85 });
      }

      t = performance.now();
      pdfs.push({ name: passes[pi].name, bytes: editor.pdf_export_finish() });
      finishMs += performance.now() - t;
    }

    prepPool.close();
    pool = null;
    editor.free();

    const timings: ExportWorkerTimings = {
      wasmInitMs,
      loadStateMs,
      stageImagesMs,
      stageFontsMs,
      beginMs,
      prepWorkers,
      waitPrepMs,
      perSpreadMs,
      perSpreadPhases,
      finishMs,
      totalMs: performance.now() - workerStart,
    };

    // wasm-bindgen returns fresh Uint8Arrays; transfer their buffers back.
    ctx.postMessage({ type: 'done', reqId, pdfs, timings }, pdfs.map(p => p.bytes.buffer));
  } catch (err) {
    pool?.close();
    ctx.postMessage({ type: 'error', reqId, message: err instanceof Error ? err.message : String(err) });
  }
});
