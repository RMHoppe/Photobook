// image-loader-modal.ts — Modal for locating project images on project open.
import { imageName, imagePathKey, isImageName } from './constants.js';
import { FileFacts, findRenamed, photoMeta, pickPhoto } from './photo-meta.js';
import { pickFolder } from './utils.js';
import { desktopFileSizes } from './desktop.js';
//
// Workflow:
//   1. Caller supplies the list of missing image IDs and opens the modal.
//   2. User clicks "Select Folder"; the modal scans the chosen directory.
//   3. Each file is matched to a needed ID: exact relative-path match first,
//      then the longest matching end of the ID's path (IDs that are absolute
//      paths, saved by the desktop app, with "/" or "\" separators), then the
//      file name (case-insensitive), checked against the photo's saved size
//      and capture time when the project has them, then those alone (a
//      renamed photo). Paths and names compare in Unicode NFC.
//   4. Matched files (handles or Files, not read here) are passed to
//      onImagesFound in one batch; the caller makes them available, and they
//      are read only when a page, thumbnail or export needs them.
//   5. Resolved IDs are removed from the list. If none remain, the modal
//      closes automatically. Otherwise the user can select another folder or
//      click "Continue" to dismiss with some images still missing.
//   The buttons stay usable while a folder is scanned (a large folder on a
//   cloud drive can take minutes): closing the modal or picking another
//   folder abandons the running scan.

/** Path segments of an image ID ("/" or "\" separated). */
function idSegments(id: string): string[] {
  return id.split(/[\\/]/).filter(Boolean);
}

/** Map keys for a scanned file: its folder-relative path, its file name.
 *  Unicode NFC (imagePathKey), so a Mac's decomposed "ü" matches. */
const pathKey = (path: string): string => imagePathKey(path);
const nameKey = (path: string): string => imagePathKey(imageName(path)).toLowerCase();

/** Files read at once while collecting byte sizes for renamed photos. */
const SIZE_CONCURRENCY = 16;
/** Files per stat call in the desktop app. */
const STAT_BATCH = 256;

/** A scanned folder's photo files, for finding the project's photos in it. */
class ScannedFolder<T extends FileSystemFileHandle | File> {
  private byPath = new Map<string, T>();
  /** Every file of a name, in path order. */
  private byName = new Map<string, T[]>();
  private facts = new Map<T, FileFacts>();
  private bySize: Promise<Map<number, T[]>> | null = null;

  /** `files` as [folder-relative path, file], sorted by path. */
  constructor(private readonly files: ReadonlyArray<readonly [string, T]>) {
    for (const [path, f] of files) {
      this.byPath.set(pathKey(path), f);
      const key = nameKey(path);
      const list = this.byName.get(key);
      if (list) list.push(f); else this.byName.set(key, [f]);
    }
  }

  private factsOf = (f: T): FileFacts => {
    let facts = this.facts.get(f);
    if (!facts) { facts = new FileFacts(f); this.facts.set(f, facts); }
    return facts;
  };

  /** The file for a needed ID: the same path below the folder, else the
   *  longest end of the ID's path found there (an absolute path from the
   *  desktop app, or a sub-folder of the original folder), else a file of
   *  that name. With the photo's saved details (photo-meta.ts) the name
   *  match takes the file that fits them and skips different photos, and a
   *  photo with no name match is looked for by byte size and capture time
   *  (renamed). Without, the first file of that name in path order. */
  async find(id: string): Promise<T | null> {
    const key = pathKey(id);
    const exact = this.byPath.get(key);
    if (exact) return exact;
    const segs = idSegments(key);
    for (let k = segs.length - 1; k >= 2; k--) {
      const hit = this.byPath.get(segs.slice(-k).join('/'));
      if (hit) return hit;
    }
    const named = this.byName.get(nameKey(key)) ?? [];
    const meta = photoMeta.get(id);
    if (!meta) return named[0] ?? null;
    const picked = await pickPhoto(meta, named, this.factsOf);
    if (picked || meta.bytes === undefined || !(meta.taken || meta.width)) return picked;
    const sameSize = (await this.sizes()).get(meta.bytes) ?? [];
    return findRenamed(meta, sameSize.filter(f => !named.includes(f)), this.factsOf);
  }

  /** Files by byte size, read once (only when a photo wasn't found by name). */
  private sizes(): Promise<Map<number, T[]>> {
    return this.bySize ??= (async () => {
      const out = new Map<number, T[]>();
      // Desktop app: sizes by stat, a batch at a time, without reading files.
      for (let i = 0; i < this.files.length; i += STAT_BATCH) {
        const batch = this.files.slice(i, i + STAT_BATCH).map(([, f]) => f);
        const sizes = await desktopFileSizes(batch);
        if (!sizes) break;
        batch.forEach((f, j) => this.factsOf(f).knowBytes(sizes[j]));
      }
      let next = 0;
      const run = async (): Promise<void> => {
        while (next < this.files.length) {
          const f = this.files[next++][1];
          const bytes = await this.factsOf(f).bytes();
          if (bytes === null) continue;
          const list = out.get(bytes);
          if (list) list.push(f); else out.set(bytes, [f]);
        }
      };
      await Promise.all(Array.from({ length: SIZE_CONCURRENCY }, run));
      return out;
    })();
  }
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
  /** Bumped when a scan starts or the modal closes; a scan whose number is
   *  no longer current has been abandoned and stops without linking. */
  private _scanGen = 0;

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
    dialog.addEventListener('close', () => {
      this._scanGen++; // abandon a running scan
      this._onClose();
    });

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
      const name = imageName(id);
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
    const picked = await pickFolder();
    if (!picked) return;
    if (picked.kind === 'handle') {
      void this._onFolderPicked?.(picked.handle);
      await this.scanHandle(picked.handle);
    } else {
      await this._processFileList(picked.files);
    }
  }

  /** Recursively scan a directory handle and link every matching pending
   *  image. Public so a remembered recent folder can be applied without the
   *  picker; closes the modal automatically when nothing remains missing. */
  async scanHandle(dirHandle: FileSystemDirectoryHandle): Promise<void> {
    if (!this.dialog.open) return;
    const gen = ++this._scanGen;
    const alive = (): boolean => gen === this._scanGen;
    this.statusEl.textContent = `Scanning “${dirHandle.name}”…`;

    const t0 = performance.now();
    let files: Array<[string, FileSystemFileHandle]>;
    try {
      files = await this._scan(dirHandle, alive);
    } catch (err) {
      if (!alive()) return;
      console.warn('[images] folder scan failed', err);
      this._render();
      this.statusEl.textContent = `Could not read “${dirHandle.name}”. ${this.statusEl.textContent}`;
      return;
    }
    if (!alive()) {
      console.info(`[images] scan of “${dirHandle.name}” abandoned after ${Math.round(performance.now() - t0)} ms`);
      return;
    }
    // Sorted, so which of two same-named files a name match takes doesn't
    // depend on the order the folders were listed in.
    files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const linked = await this._matchAndLink(new ScannedFolder(files), alive);
    if (linked === null) return;
    console.info(`[images] scanned ${files.length} photos in “${dirHandle.name}” and linked ${linked} in ${Math.round(performance.now() - t0)} ms`);
  }

  private async _processFileList(files: FileList): Promise<void> {
    const gen = ++this._scanGen;
    this.statusEl.textContent = 'Scanning folder…';

    void this._onFilePicked?.(files);

    // The images below the picked folder, by path without the root folder's name.
    const found: Array<[string, File]> = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!isImageName(file.name)) continue;
      const relPath = file.webkitRelativePath;
      found.push([relPath.slice(relPath.indexOf('/') + 1), file]);
    }
    found.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    await this._matchAndLink(new ScannedFolder(found), () => gen === this._scanGen);
  }

  /** Link every pending image found in `folder` in one batch; returns how
   *  many were found, or null when the scan was abandoned (`alive` false). */
  private async _matchAndLink<T extends FileSystemFileHandle | File>(
    folder: ScannedFolder<T>, alive: () => boolean,
  ): Promise<number | null> {
    const ids = [...this._pending];
    const found = new Map<string, FileSystemFileHandle | File>();
    for (let i = 0; i < ids.length; i++) {
      if (!alive()) return null;
      this.statusEl.textContent = `Matching photos… ${i + 1} / ${ids.length}`;
      const entry = await folder.find(ids[i]).catch(() => null);
      if (entry) found.set(ids[i], entry);
    }
    if (!alive()) return null;
    if (found.size > 0) {
      this._onImagesFound(found);
      for (const id of found.keys()) this._pending.delete(id);
    }
    this._render();

    if (this._pending.size === 0) {
      this.dialog.close();
    }
    return found.size;
  }

  /** Every image file below `root` with its path relative to `root` ("/"
   *  separated), listing up to SCAN_CONCURRENCY folders at once. The status
   *  line counts the photos found so far. */
  private async _scan(root: FileSystemDirectoryHandle, alive: () => boolean): Promise<Array<[string, FileSystemFileHandle]>> {
    type DirEntries = AsyncIterable<[string, FileSystemHandle]>;
    const files: Array<[string, FileSystemFileHandle]> = [];
    const queue: Array<[FileSystemDirectoryHandle, string]> = [[root, '']];
    let active = 0;
    let lastStatus = 0;

    await new Promise<void>((resolve, reject) => {
      const pump = (): void => {
        if (!alive() || (queue.length === 0 && active === 0)) { resolve(); return; }
        while (active < SCAN_CONCURRENCY && queue.length > 0) {
          const [dir, prefix] = queue.shift()!;
          active++;
          void (async () => {
            for await (const [name, handle] of (dir as unknown as DirEntries)) {
              if (handle.kind === 'directory') {
                queue.push([handle as FileSystemDirectoryHandle, `${prefix}${name}/`]);
              } else if (isImageName(name)) {
                files.push([prefix + name, handle as FileSystemFileHandle]);
              }
            }
          })().then(() => {
            active--;
            if (!alive()) { resolve(); return; }
            const now = performance.now();
            if (now - lastStatus > 100) {
              lastStatus = now;
              this.statusEl.textContent = `Scanning “${root.name}”… ${files.length} photos found`;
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
