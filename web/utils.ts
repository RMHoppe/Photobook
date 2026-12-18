// utils.ts — Shared utility functions.

export function debounce<T extends unknown[]>(
  fn: (...args: T) => void,
  ms: number,
): (...args: T) => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (...args: T) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/** Thrown when the user cancels a long-running job (export, CEWE ZIP, order).
 *  Cancellation never crosses a worker boundary as a message: aborting an
 *  export terminates its worker, and the main thread throws this itself. */
export class CancelledError extends Error {
  constructor(message = 'Export cancelled') {
    super(message);
    this.name = 'CancelledError';
  }
}

/** True for a user cancellation: a CancelledError, or a DOM AbortError (an
 *  aborted fetch, a closed file picker, an aborted provider upload). */
export function isCancelled(err: unknown): boolean {
  return err instanceof CancelledError
    || (err instanceof Error || err instanceof DOMException) && err.name === 'AbortError';
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** A picked folder: a directory handle (File System Access API, or the
 *  desktop app's native dialog, which replaces `showDirectoryPicker`), or the
 *  FileList of an `<input webkitdirectory>` in browsers without the API. */
export type PickedFolder =
  | { kind: 'handle'; handle: FileSystemDirectoryHandle }
  | { kind: 'files'; files: FileList };

/** Ask the user for a folder to read. Null when they cancel. */
export async function pickFolder(): Promise<PickedFolder | null> {
  if ('showDirectoryPicker' in window) {
    try {
      const handle = await (window as typeof window & {
        showDirectoryPicker(opts?: object): Promise<FileSystemDirectoryHandle>;
      }).showDirectoryPicker({ mode: 'read' });
      return { kind: 'handle', handle };
    } catch {
      return null; // user cancelled
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    (input as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
    input.addEventListener('change', () => {
      resolve(input.files && input.files.length > 0 ? { kind: 'files', files: input.files } : null);
    });
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Ask the user for a folder to write into (File System Access API only).
 *  Null when they cancel or the browser has no such picker. */
export async function pickWritableFolder(id: string): Promise<FileSystemDirectoryHandle | null> {
  if (!('showDirectoryPicker' in window)) return null;
  try {
    return await (window as typeof window & {
      showDirectoryPicker(opts?: object): Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker({ mode: 'readwrite', id, startIn: 'documents' });
  } catch {
    return null; // user cancelled
  }
}

/** Save `blob` as a download named `name`. The desktop app turns the download
 *  into a native save dialog (`will-download`). The object URL is revoked a
 *  minute later, long after the download has read it. */
export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---------------------------------------------------------------------------
// Confirm dialog
// ---------------------------------------------------------------------------

export interface ConfirmButton<T extends string> {
  id: T;
  label: string;
  /** Extra class, e.g. 'btn-danger' or 'btn-confirm'. */
  className?: string;
}

export interface ConfirmDialogOptions {
  /** Extra class on the dialog (e.g. 'preflight-dialog'). */
  className?: string;
  /** Content shown between the message and the buttons. */
  content?: Node;
}

/** A modal `confirm-dialog` with `message` and one button per entry, in
 *  order (the first one takes the focus, as before). Resolves with the id of
 *  the button pressed, or null when Escape closes it. The dialog is removed
 *  from the page afterwards. */
export function confirmDialog<T extends string>(
  message: string,
  buttons: ReadonlyArray<ConfirmButton<T>>,
  opts: ConfirmDialogOptions = {},
): Promise<T | null> {
  const dialog = document.createElement('dialog');
  dialog.className = opts.className ? `confirm-dialog ${opts.className}` : 'confirm-dialog';
  const p = document.createElement('p');
  p.textContent = message;
  dialog.appendChild(p);
  if (opts.content) dialog.appendChild(opts.content);
  const actions = document.createElement('div');
  actions.className = 'confirm-dialog-actions';
  dialog.appendChild(actions);
  document.body.appendChild(dialog);

  return new Promise<T | null>((resolve) => {
    let result: T | null = null;
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.textContent = b.label;
      if (b.className) btn.className = b.className;
      btn.addEventListener('click', () => { result = b.id; dialog.close(); });
      actions.appendChild(btn);
    }
    dialog.addEventListener('close', () => { dialog.remove(); resolve(result); }, { once: true });
    dialog.showModal();
  });
}

/** `s` escaped for HTML text and double-quoted attribute values. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}
