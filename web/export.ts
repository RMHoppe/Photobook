// export.ts — orchestrates PDF export. The heavy work (PDF generation) runs in
// export-worker.ts so the UI thread stays responsive and a panic during export
// is isolated to the worker.
//
// Two entry points share the pipeline:
//   exportPdf()    — the Export dialog's "Print-ready PDF": toolbar progress bar + downloads.
//   generatePdfs() — produce the bytes only; used by the POD ordering flow
//                    (web/pod/) which uploads instead of downloading.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import { collectExportFonts } from './fonts.js';
import { showToast } from './toast.js';
import type { ExportedPdf, ExportWorkerTimings } from './export-worker.js';
import type { ImageSource, SpreadPhases } from './types.js';
import { getUsedImageIds } from './wasm-bridge.js';

export type { ExportedPdf };

/** The original file (or its bytes as a Blob, or in the desktop app its URL)
 *  for each used id that has one. The worker reads them page by page, so
 *  nothing is loaded up front. */
export type ImageFileSource = (usedIds: ReadonlySet<string>) =>
  Promise<{ id: string; source: ImageSource }[]>;

// --- Worker lifecycle (lazily created, recreated after a crash) ---------------

let worker: Worker | null = null;

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./export-worker.js', import.meta.url), { type: 'module' });
  }
  return worker;
}

function killWorker(): void {
  worker?.terminate();
  worker = null;
}

// --- Request ID (correlates messages to a single in-flight export) -----------

let _exportSeq = 0;

// --- Worker message protocol (mirrors export-worker.ts) ----------------------

type WorkerMessage =
  | { type: 'progress'; reqId: number; fraction: number }
  | { type: 'done';     reqId: number; pdfs: ExportedPdf[]; timings: ExportWorkerTimings }
  | { type: 'error';    reqId: number; message: string };

interface MainThreadTimings {
  collectImagesMs: number;
  collectFontsMs: number;
  workerRoundTripMs: number;
  totalMs: number;
}

function ms(n: number): string { return `${n.toFixed(1)} ms`; }

function spreadPhaseLine(p: SpreadPhases): string {
  const other = Math.max(0, (p.decode_ms + p.crop_ms + p.resample_ms + p.color_ms + p.encode_ms));
  return `decode ${ms(p.decode_ms)}  crop ${ms(p.crop_ms)}  resample ${ms(p.resample_ms)}  colour ${ms(p.color_ms)}  encode ${ms(p.encode_ms)}  (${p.image_count} img, sum ${ms(other)})`;
}

function logExportProfile(main: MainThreadTimings, worker: ExportWorkerTimings, imageCount: number, fontCount: number): void {
  const totalSpreadsMs = worker.perSpreadMs.reduce((a, b) => a + b, 0);
  const lines: string[] = [
    '┌─ PDF Export Profile ──────────────────────────────────',
    '│ Main thread',
    `│   collect images (${imageCount}):     ${ms(main.collectImagesMs)}`,
    `│   collect fonts  (${fontCount}):     ${ms(main.collectFontsMs)}`,
    `│   worker round-trip:         ${ms(main.workerRoundTripMs)}`,
    `│   total:                     ${ms(main.totalMs)}`,
    '│',
    '│ Worker',
    `│   WASM init:                 ${worker.wasmInitMs !== null ? ms(worker.wasmInitMs) : '— (cached)'}`,
    `│   load state:                ${ms(worker.loadStateMs)}`,
    `│   stage images:              ${ms(worker.stageImagesMs)}`,
    `│   stage fonts:               ${ms(worker.stageFontsMs)}`,
    `│   begin:                     ${ms(worker.beginMs)}`,
    `│   prep workers:              ${worker.prepWorkers} (pages waited ${ms(worker.waitPrepMs)})`,
    `│   spreads (${worker.perSpreadMs.length}):              ${ms(totalSpreadsMs)}`,
    ...worker.perSpreadMs.map((t, i) => {
      const p = worker.perSpreadPhases[i];
      const detail = p ? `  [${spreadPhaseLine(p)}]` : '';
      return `│     spread ${i + 1}:               ${ms(t)}${detail}`;
    }),
    `│   finish:                    ${ms(worker.finishMs)}`,
    `│   total:                     ${ms(worker.totalMs)}`,
    '└───────────────────────────────────────────────────────',
  ];
  console.log(lines.join('\n'));
}

// --- PDF production (shared by export-to-download and ordering) ---------------

export interface GeneratePdfOptions {
  /** Overall progress 0..1 (input gathering ≈ 0–0.1, worker 0.1–1). */
  onProgress: (fraction: number) => void;
  /** Aborting kills the worker (a fresh one is created for the next run)
   *  and rejects with Error('Export cancelled'). */
  signal?: AbortSignal;
}

/** Produce the export PDFs (one file, or cover/body when split is enabled)
 *  without delivering them anywhere. Throws on worker failure or abort. */
export async function generatePdfs(
  editor: PhotobookEditor,
  getFiles: ImageFileSource,
  opts: GeneratePdfOptions,
): Promise<ExportedPdf[]> {
  const { onProgress, signal } = opts;
  const tExportStart = performance.now();

  // --- Gather inputs on the main thread (cheap: IDs, JSON, buffer refs) ---
  const usedIds = getUsedImageIds(editor);
  const documentJson = editor.save_state();

  const tImagesStart = performance.now();
  const images = await getFiles(usedIds);
  const collectImagesMs = performance.now() - tImagesStart;

  // The worker's editor needs the same registered fonts as this one (text
  // layout must match the canvas); Noto Sans is always among them.
  const tFontsStart = performance.now();
  const fonts = await collectExportFonts(editor);
  const collectFontsMs = performance.now() - tFontsStart;

  if (signal?.aborted) throw new Error('Export cancelled');
  onProgress(0.1);

  // --- Hand off to the worker. Files and Blobs are posted as handles (no
  // bytes copied); font buffers are copied so the editor's stay intact. ---
  const reqId = ++_exportSeq;
  const w = getWorker();
  const tWorkerStart = performance.now();
  const { pdfs, timings: workerTimings } = await new Promise<{ pdfs: ExportedPdf[]; timings: ExportWorkerTimings }>((resolve, reject) => {
    const onMessage = (e: MessageEvent) => {
      const m = e.data as WorkerMessage;
      if (m.reqId !== reqId) return;  // stale response from a previous export
      if (m.type === 'progress') onProgress(m.fraction);
      else if (m.type === 'done') { cleanup(); resolve({ pdfs: m.pdfs, timings: m.timings }); }
      else if (m.type === 'error') { cleanup(); reject(new Error(m.message)); }
    };
    const onError = (ev: ErrorEvent) => {
      cleanup();
      killWorker();  // poisoned WASM instance — drop it so the next export is fresh
      reject(new Error(ev.message || 'Export worker crashed'));
    };
    const onAbort = () => {
      cleanup();
      killWorker();
      reject(new Error('Export cancelled'));
    };
    const cleanup = () => {
      w.removeEventListener('message', onMessage);
      w.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    w.postMessage({ type: 'export', reqId, documentJson, images, fonts });
  });
  const workerRoundTripMs = performance.now() - tWorkerStart;
  const totalMs = performance.now() - tExportStart;

  logExportProfile({ collectImagesMs, collectFontsMs, workerRoundTripMs, totalMs }, workerTimings, images.length, fonts.length);
  return pdfs;
}

// --- Export-to-download flow (Export dialog → Print-ready PDF) ---------------------------

export async function exportPdf(
  editor: PhotobookEditor,
  getFiles: ImageFileSource,
): Promise<void> {
  const btn       = document.getElementById('btn-export') as HTMLButtonElement;
  const cancelBtn = document.getElementById('btn-cancel-export') as HTMLButtonElement | null;
  const progress  = document.getElementById('export-progress')!;
  const bar       = progress.querySelector('.export-progress-bar') as HTMLElement;

  const setProgress = (fraction: number) => {
    bar.style.width = `${Math.round(fraction * 100)}%`;
  };

  const controller = new AbortController();
  const onCancel = () => controller.abort();

  const label = btn.querySelector('.btn-label') ?? btn;
  btn.disabled = true;
  label.textContent = 'Exporting…';
  if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.addEventListener('click', onCancel, { once: true }); }
  setProgress(0);
  progress.hidden = false;

  try {
    const pdfs = await generatePdfs(editor, getFiles, {
      onProgress: setProgress,
      signal: controller.signal,
    });

    // --- Trigger downloads (two files for a split cover/body export) ---
    for (const pdf of pdfs) {
      const blob = new Blob([pdf.bytes as unknown as BlobPart], { type: 'application/pdf' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = pdf.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
  } catch (err) {
    const msg = (err as Error).message;
    if (msg !== 'Export cancelled') {
      console.error('PDF export failed', err);
      showToast('PDF export failed: ' + msg, 'error');
    }
  } finally {
    btn.disabled    = false;
    label.textContent = 'Export…';
    if (cancelBtn) { cancelBtn.hidden = true; cancelBtn.removeEventListener('click', onCancel); }
    progress.hidden = true;
    setProgress(0);
  }
}
