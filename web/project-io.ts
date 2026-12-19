// project-io.ts — Save and load .photobook project files.
//
// The .photobook format is a JSON envelope:
//   { "format": "photobook", "version": 1, "saved": "<ISO date>", "document": { ... } }
//
// The "document" field is the raw output of editor.save_state() (a PhotobookDocument).
// Image data is NOT embedded — images must be re-linked via the image folder picker.
// The optional "photos" field holds each photo's byte size, pixel size and
// capture time (photo-meta.ts), so the re-link can tell photos apart.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { PhotoMetaMap } from './photo-meta.js';
import { downloadBlob, isCancelled } from './utils.js';

export interface SaveFile {
  format: 'photobook';
  version: 1;
  saved: string;
  document: unknown;
  /** What is known about each photo besides its id; absent in older files. */
  photos?: PhotoMetaMap;
}

/** A file the browser lets us write again without a picker (File System
 *  Access API; Chromium only). */
type WritableFileHandle = FileSystemFileHandle & {
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
  queryPermission?(desc: { mode: string }): Promise<string>;
  requestPermission?(desc: { mode: string }): Promise<string>;
};

/** `handle` is set when the file can be written again in place (Save, autosave). */
type SaveResult =
  | { ok: true; handle: FileSystemFileHandle | null; name: string }
  | { ok: false; reason: 'cancelled' | 'write_error' };
type OpenResult =
  | { ok: true; file: SaveFile; handle: FileSystemFileHandle | null; name: string }
  | { ok: false; reason: 'cancelled' | 'read_error' | 'invalid_json' | 'wrong_format' | 'version_too_new' | 'load_failed' };
/** A project file read but not loaded: `documentJson` is its document, for
 *  `load_state` or `import_spreads`. */
export type ReadResult =
  | { ok: true; file: SaveFile; documentJson: string; handle: FileSystemFileHandle | null; name: string }
  | { ok: false; reason: 'cancelled' | 'read_error' | 'invalid_json' | 'wrong_format' | 'version_too_new' };

/** Project name from a file name ("Holiday.photobook" → "Holiday"). */
function baseName(filename: string): string {
  return filename.replace(/\.(photobook|json)$/i, '') || 'project';
}

/** The `.photobook` envelope around a document (`editor.save_state()` JSON)
 *  and its photos' details. */
export function serializeProject(documentJson: string, photos?: PhotoMetaMap): string {
  const envelope: SaveFile = {
    format: 'photobook',
    version: 1,
    saved: new Date().toISOString(),
    document: JSON.parse(documentJson),
    ...(photos ? { photos } : {}),
  };
  return JSON.stringify(envelope, null, 2);
}

/** Write `content` to a file handle. `createWritable` writes a swap file and
 *  replaces the original on close, so an interrupted write leaves the old file. */
export async function writeProjectFile(handle: FileSystemFileHandle, content: string): Promise<void> {
  const writable = await (handle as WritableFileHandle).createWritable();
  await writable.write(new Blob([content], { type: 'application/json' }));
  await writable.close();
}

/** Read-write permission on a project file handle. With `ask` the browser may
 *  prompt (needs a user gesture); without it only a granted permission counts. */
export async function filePermission(handle: FileSystemFileHandle, ask: boolean): Promise<boolean> {
  const h = handle as WritableFileHandle;
  try {
    if ((await h.queryPermission?.({ mode: 'readwrite' })) === 'granted') return true;
    if (!ask) return false;
    return (await h.requestPermission?.({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

/** True when the browser can save to a chosen file and write it again later. */
export function canWriteFiles(): boolean {
  return 'showSaveFilePicker' in window;
}

/** Save a document (`editor.save_state()` JSON) under a new file: the save
 *  picker, or a download where the API is missing. */
export async function saveProject(documentJson: string, name = 'project', photos?: PhotoMetaMap): Promise<SaveResult> {
  const filename = name.trim() || 'project';
  const content = serializeProject(documentJson, photos);

  if (canWriteFiles()) {
    try {
      const handle = await (window as typeof window & {
        showSaveFilePicker(opts?: object): Promise<FileSystemFileHandle>;
      }).showSaveFilePicker({
        suggestedName: `${filename}.photobook`,
        types: [{ description: 'Photobook project', accept: { 'application/json': ['.photobook'] } }],
      });
      await writeProjectFile(handle, content);
      return { ok: true, handle, name: baseName(handle.name) };
    } catch (e) {
      if (isCancelled(e)) return { ok: false, reason: 'cancelled' };
      // Fall through to download fallback on other errors.
    }
  }

  // Fallback: trigger a browser download.
  downloadBlob(new Blob([content], { type: 'application/json' }), `${filename}.photobook`);
  return { ok: true, handle: null, name: filename };
}

/** Open a project: the open picker, or `given` when set (a project the
 *  desktop app was asked to open from Finder or Explorer). `beforeLoad` runs
 *  once the file is read, before the open document is replaced; false
 *  cancels (unsaved changes the user wants to keep). */
export async function openProject(
  editor: PhotobookEditor, given?: FileSystemFileHandle, beforeLoad?: () => Promise<boolean>,
): Promise<OpenResult> {
  const read = await readProject(given);
  if (!read.ok) return read;
  if (beforeLoad && !(await beforeLoad())) return { ok: false, reason: 'cancelled' };
  if (!editor.load_state(read.documentJson)) {
    return { ok: false, reason: 'load_failed' };
  }
  return { ok: true, file: read.file, handle: read.handle, name: read.name };
}

/** Pick a project file (or read `given`) and check its envelope, without
 *  loading it. */
export async function readProject(given?: FileSystemFileHandle): Promise<ReadResult> {
  let text: string;
  let handle: FileSystemFileHandle | null = given ?? null;
  let name = 'project';

  if (handle || 'showOpenFilePicker' in window) {
    try {
      handle ??= (await (window as typeof window & {
        showOpenFilePicker(opts?: object): Promise<FileSystemFileHandle[]>;
      }).showOpenFilePicker({
        types: [{ description: 'Photobook project', accept: { 'application/json': ['.photobook'] } }],
        multiple: false,
      }))[0];
      const file = await handle.getFile();
      name = baseName(file.name);
      text = await file.text();
    } catch (e) {
      if (isCancelled(e)) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: 'read_error' };
    }
  } else {
    // Fallback: hidden <input type="file">.
    try {
      text = await new Promise<string>((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.photobook';
        input.addEventListener('change', async () => {
          const file = input.files?.[0];
          if (!file) { reject(new Error('no_file')); return; }
          name = baseName(file.name);
          resolve(await file.text());
        });
        // Some browsers don't fire 'cancel'; treat focus-return with no file as cancel.
        window.addEventListener('focus', function onFocus() {
          window.removeEventListener('focus', onFocus);
          setTimeout(() => { if (!input.files?.length) reject(new Error('cancelled')); }, 300);
        }, { once: true });
        input.click();
      });
    } catch (e) {
      return { ok: false, reason: (e as Error).message === 'cancelled' ? 'cancelled' : 'read_error' };
    }
  }

  return parseProject(text, handle, name);
}

/** Check a project file's text (its envelope) and take out its document. */
export function parseProject(text: string, handle: FileSystemFileHandle | null, name: string): ReadResult {
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  if (
    typeof envelope !== 'object' || envelope === null ||
    (envelope as Record<string, unknown>)['format'] !== 'photobook'
  ) {
    return { ok: false, reason: 'wrong_format' };
  }

  const env = envelope as Record<string, unknown>;
  if (typeof env['version'] === 'number' && env['version'] > 1) {
    return { ok: false, reason: 'version_too_new' };
  }

  const documentJson = JSON.stringify(env['document'] ?? {});
  return { ok: true, file: envelope as SaveFile, documentJson, handle, name };
}
