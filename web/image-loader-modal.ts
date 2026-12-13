// image-loader-modal.ts — Modal for locating project images on project open.
import { IMAGE_EXTS } from './constants.js';
//
// Workflow:
//   1. Caller supplies the list of missing image IDs and opens the modal.
//   2. User clicks "Select Folder"; the modal scans the chosen directory.
//   3. Each file is matched to a needed ID: exact relative-path match first,
//      then the longest matching end of the ID's path (IDs that are absolute
//      paths, saved by the desktop app, with "/" or "\" separators), then the
//      file name (case-insensitive).
//   4. Matched files (handles or Files, not read here) are passed to
//      onImagesFound in one batch; the caller makes them available, and they
//      are read only when a page, thumbnail or export needs them.
//   5. Resolved IDs are removed from the list. If none remain, the modal
//      closes automatically. Otherwise the user can select another folder or
//      click "Continue" to dismiss with some images still missing.

/** Path segments of an image ID ("/" or "\" separated). */
function idSegments(id: string): string[] {
  return id.split(/[\\/]/).filter(Boolean);
}

/** File name of an image ID. */
function idName(id: string): string {
  return idSegments(id).at(-1) ?? id;
}

/** The file for a needed ID among a scanned folder's files: the same path
 *  below the folder, else the longest end of the ID's path found there (an
 *  absolute path from the desktop app, or a sub-folder of the original
 *  folder), else the file name. */
function lookupId<T>(id: string, byPath: Map<string, T>, byName: Map<string, T>): T | null {
  const exact = byPath.get(id);
  if (exact) return exact;
  const segs = idSegments(id);
  for (let k = segs.length - 1; k >= 2; k--) {
    const hit = byPath.get(segs.slice(-k).join('/'));
    if (hit) return hit;
  }
  return byName.get(idName(id).toLowerCase()) ?? null;
}

export type ImagesFoundCallback = (found: Map<string, FileSystemFileHandle | File>) => void;

/** Folders listed at once while scanning a folder tree. */
const SCAN_CONCURRENCY = 8;
export type FolderPickedCallback = (handle: FileSystemDirectoryHandle) => Promise<void>;
export type FilePickedCallback = (files: FileList) => Promise<void>;

export class ImageLoaderModal {
  private dialog: HTMLDialogElement;
  private statusEl!: HTMLElement;
  private listEl!: HTMLUListElement;
  private selectBtn!: HTMLButtonElement;
  private continueBtn!: HTMLButtonElement;

  private _pending = new Set<string>();
  private _total   = 0;
  private _onImagesFound: ImagesFoundCallback;
  private _onClose: () => void;
  private _onFolderPicked?: FolderPickedCallback;
  private _onFilePicked?: FilePickedCallback;

  constructor(
    onImagesFound: ImagesFoundCallback,
    onClose: () => void,
    onFolderPicked?: FolderPickedCallback,
    onFilePicked?: FilePickedCallback,
  ) {
    this._onImagesFound  = onImagesFound;
    this._onClose        = onClose;
    this._onFolderPicked = onFolderPicked;
    this._onFilePicked   = onFilePicked;
    this.dialog          = this._build();
    document.body.appendChild(this.dialog);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  open(neededIds: string[]): void {
    this._pending = new Set(neededIds);
    this._total   = neededIds.length;
    this._render();
    this.dialog.showModal();
  }

  // ---------------------------------------------------------------------------
  // DOM construction
  // ---------------------------------------------------------------------------

  private _build(): HTMLDialogElement {
    const dialog = document.createElement('dialog');
    dialog.className = 'ilm-dialog';
    dialog.innerHTML = `
      <div class="ilm-header">
        <h2 class="ilm-title">Find project images</h2>
        <button class="ilm-close docs-close" title="Close">&#x2715;</button>
      </div>
      <p class="ilm-status"></p>
      <ul class="ilm-list"></ul>
      <p class="privacy-hint">Your photos stay on your computer — nothing is uploaded.</p>
      <div class="ilm-actions">
        <button class="ilm-select">Select Folder</button>
        <button class="ilm-continue">Continue</button>
      </div>
    `;

    this.statusEl   = dialog.querySelector('.ilm-status')!;
    this.listEl     = dialog.querySelector('.ilm-list')!;
    this.selectBtn  = dialog.querySelector('.ilm-select')!;
    this.continueBtn = dialog.querySelector('.ilm-continue')!;

    dialog.querySelector('.ilm-close')!.addEventListener('click', () => dialog.close());
    this.continueBtn.addEventListener('click', () => dialog.close());
    this.selectBtn.addEventListener('click', () => { void this._selectFolder(); });
    dialog.addEventListener('close', () => this._onClose());

    return dialog;
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  private _render(): void {
    const found = this._total - this._pending.size;

    if (found === 0) {
      this.statusEl.textContent =
        `${this._total} image${this._total === 1 ? '' : 's'} used in this project must be located:`;
    } else {
      this.statusEl.textContent =
        `${found} of ${this._total} found. Still missing:`;
    }

    this.listEl.innerHTML = '';
    for (const id of this._pending) {
      const li   = document.createElement('li');
      const name = idName(id);
      const nameSpan = document.createElement('span');
      nameSpan.className = 'ilm-filename';
      nameSpan.textContent = name;
      li.appendChild(nameSpan);
      if (id !== name) {
        const pathSpan = document.createElement('span');
        pathSpan.className = 'ilm-filepath';
        pathSpan.textContent = id;
        li.appendChild(pathSpan);
      }
      this.listEl.appendChild(li);
    }

    this.selectBtn.textContent = found === 0 ? 'Select Folder' : 'Select Another Folder';
  }

  // ---------------------------------------------------------------------------
  // Folder scanning and matching
  // ---------------------------------------------------------------------------

  private async _selectFolder(): Promise<void> {
    if ('showDirectoryPicker' in window) {
      await this._selectFolderViaAPI();
    } else {
      await this._selectFolderViaInput();
    }
  }

  private async _selectFolderViaAPI(): Promise<void> {
    let dirHandle: FileSystemDirectoryHandle;
    try {
      dirHandle = await (window as typeof window & {
        showDirectoryPicker(opts?: object): Promise<FileSystemDirectoryHandle>;
      }).showDirectoryPicker({ mode: 'read' });
    } catch {
      return; // user cancelled
    }

    void this._onFolderPicked?.(dirHandle);
    await this.scanHandle(dirHandle);
  }

  /** Recursively scan a directory handle and link every matching pending
   *  image. Public so a remembered recent folder can be applied without the
   *  picker; closes the modal automatically when nothing remains missing. */
  async scanHandle(dirHandle: FileSystemDirectoryHandle): Promise<void> {
    this.selectBtn.disabled   = true;
    this.continueBtn.disabled = true;
    this.statusEl.textContent = 'Scanning folder…';

    const t0 = performance.now();
    let files: Array<[string, FileSystemFileHandle]>;
    try {
      files = await this._scan(dirHandle);
    } catch (err) {
      console.warn('[images] folder scan failed', err);
      this._render();
      this.statusEl.textContent = `Could not read “${dirHandle.name}”. ${this.statusEl.textContent}`;
      this.selectBtn.disabled   = false;
      this.continueBtn.disabled = false;
      return;
    }
    // Sorted, so which of two same-named files a name match takes doesn't
    // depend on the order the folders were listed in.
    files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const byPath = new Map<string, FileSystemFileHandle>();
    const byName = new Map<string, FileSystemFileHandle>();
    for (const [path, fh] of files) {
      byPath.set(path, fh);
      const key = idName(path).toLowerCase();
      if (!byName.has(key)) byName.set(key, fh);
    }
    const linked = this._matchAndLink((id) => lookupId(id, byPath, byName));
    console.info(`[images] scanned ${files.length} photos in “${dirHandle.name}” and linked ${linked} in ${Math.round(performance.now() - t0)} ms`);
  }

  private _selectFolderViaInput(): Promise<void> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type  = 'file';
      (input as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
      input.addEventListener('change', () => {
        if (!input.files || input.files.length === 0) { resolve(); return; }
        void this._processFileList(input.files).then(resolve);
      });
      input.addEventListener('cancel', () => resolve());
      input.click();
    });
  }

  private async _processFileList(files: FileList): Promise<void> {
    this.selectBtn.disabled   = true;
    this.continueBtn.disabled = true;
    this.statusEl.textContent = 'Scanning folder…';

    void this._onFilePicked?.(files);

    // Build lookup tables from FileList, stripping the root folder prefix.
    const byPath = new Map<string, File>();
    const byName = new Map<string, File>();
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!IMAGE_EXTS.some(ext => file.name.toLowerCase().endsWith(ext))) continue;
      const relPath   = file.webkitRelativePath;
      const prefixLen = relPath.indexOf('/') + 1;
      byPath.set(relPath.slice(prefixLen), file);
      const key = file.name.toLowerCase();
      if (!byName.has(key)) byName.set(key, file);
    }

    this._matchAndLink((id) => lookupId(id, byPath, byName));
  }

  /** Link every pending image found by `lookup` in one batch; returns how
   *  many were found. */
  private _matchAndLink(lookup: (id: string) => FileSystemFileHandle | File | null): number {
    const found = new Map<string, FileSystemFileHandle | File>();
    for (const id of this._pending) {
      const entry = lookup(id);
      if (entry) found.set(id, entry);
    }
    if (found.size > 0) {
      this._onImagesFound(found);
      for (const id of found.keys()) this._pending.delete(id);
    }
    this._render();

    this.selectBtn.disabled   = false;
    this.continueBtn.disabled = false;

    if (this._pending.size === 0) {
      this.dialog.close();
    }
    return found.size;
  }

  /** Every image file below `root` with its path relative to `root` ("/"
   *  separated), listing up to SCAN_CONCURRENCY folders at once. The status
   *  line counts the photos found so far. */
  private async _scan(root: FileSystemDirectoryHandle): Promise<Array<[string, FileSystemFileHandle]>> {
    type DirEntries = AsyncIterable<[string, FileSystemHandle]>;
    const files: Array<[string, FileSystemFileHandle]> = [];
    const queue: Array<[FileSystemDirectoryHandle, string]> = [[root, '']];
    let active = 0;
    let lastStatus = 0;

    await new Promise<void>((resolve, reject) => {
      const pump = (): void => {
        if (queue.length === 0 && active === 0) { resolve(); return; }
        while (active < SCAN_CONCURRENCY && queue.length > 0) {
          const [dir, prefix] = queue.shift()!;
          active++;
          void (async () => {
            for await (const [name, handle] of (dir as unknown as DirEntries)) {
              if (handle.kind === 'directory') {
                queue.push([handle as FileSystemDirectoryHandle, `${prefix}${name}/`]);
              } else if (IMAGE_EXTS.some(ext => name.toLowerCase().endsWith(ext))) {
                files.push([prefix + name, handle as FileSystemFileHandle]);
              }
            }
          })().then(() => {
            active--;
            const now = performance.now();
            if (now - lastStatus > 100) {
              lastStatus = now;
              this.statusEl.textContent = `Scanning folder… ${files.length} photos found`;
            }
            pump();
          }, reject);
        }
      };
      pump();
    });
    return files;
  }
}
