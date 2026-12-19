// desktop.ts — Desktop app (Electron) integration, inert in the browser.
//
// The desktop wrapper (desktop/ in the repository) exposes a small API as
// `window.photobookDesktop`. When it is present this module
//
//   - installs `showOpenFilePicker`, `showSaveFilePicker` and
//     `showDirectoryPicker` backed by native dialogs. They return file and
//     folder handles that read and write by absolute path through the app, so
//     project-io.ts, the image browser and the image-loader modal run their
//     File System Access code unchanged, and permission is always granted
//     (no prompts, autosave to the project file never pauses);
//   - names every photo by its absolute path (forward slashes on Windows as
//     well): photos from the image browser and photos dropped from Finder or
//     Explorer alike, so ids never collide and a project finds its photos
//     again without any folder being open;
//   - revives handles read back from IndexedDB (they are stored as plain
//     data, see `reviveHandles`);
//   - forwards native menu commands and project files opened from the OS.
//
// In the browser `desktop` is null and every export here is a no-op, so the
// browser build behaves exactly as before.

/** What desktop/preload.cjs exposes (paths are absolute, with "/" separators). */
export interface DesktopApi {
  version: number;
  platform: string;
  pathForFile(file: File): string;
  openProjectDialog(): Promise<string | null>;
  saveProjectDialog(suggestedName: string): Promise<string | null>;
  openFolderDialog(): Promise<string | null>;
  listDir(path: string): Promise<{ name: string; kind: 'file' | 'directory' }[]>;
  stat(paths: string[]): Promise<({ size: number; mtimeMs: number } | null)[]>;
  isDirectory(path: string): Promise<boolean>;
  writeProject(path: string, text: string): Promise<boolean>;
  /** Copy a project file to "<path>.bak" (false: no file yet). Missing on
   *  shells before version 2. */
  backupProject?(path: string): Promise<boolean>;
  /** The text of "<path>.bak", or null. Missing on shells before version 2. */
  readProjectBackup?(path: string): Promise<string | null>;
  /** Save dialog for a project package; creates the folder (a free name next
   *  to an existing one) and returns its path. Missing on older shells. */
  packageFolderDialog?(suggestedName: string): Promise<string | null>;
  /** Write `<name>.photobook` or `photos/<name>.jpg` into a folder from
   *  packageFolderDialog, never over an existing file. Missing on older shells. */
  writePackageFile?(dir: string, rel: string, bytes: Uint8Array): Promise<boolean>;
  /** Show a photo selected in Finder / Explorer (false: the file is gone).
   *  Missing on shells before version 3. */
  showItemInFolder?(path: string): Promise<boolean>;
  setDocument(info: { path: string; edited: boolean }): Promise<void>;
  onMenuCommand(cb: (command: string) => void): () => void;
  onOpenFile(cb: (path: string) => void): void;
}

/** The desktop API, or null in the browser. */
export const desktop: DesktopApi | null =
  (globalThis as { photobookDesktop?: DesktopApi }).photobookDesktop ?? null;

/** URL path under which the app serves files by absolute path. */
const FILE_ROUTE = '/@file/';

/** URL that reads the file at `path` (photos and project files only). */
function fileUrl(path: string): string {
  return `${location.origin}${FILE_ROUTE}${encodeURIComponent(path)}`;
}

function baseName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

/** Path comparison as the file system does it: case-insensitive on macOS and
 *  Windows (their default volumes), exact on Linux. */
function pathKey(path: string): string {
  return desktop?.platform === 'linux' ? path : path.toLowerCase();
}

/** True for an image id that is an absolute path ("/…" or "C:/…"). */
export function isAbsoluteImageId(id: string): boolean {
  return id.startsWith('/') || /^[A-Za-z]:\//.test(id);
}

// ---------------------------------------------------------------------------
// File and folder handles by path
// ---------------------------------------------------------------------------

/** Recently read files, so the decode, EXIF and size reads of one photo that
 *  follow each other read it once. Entries expire quickly (files may change). */
const FILE_CACHE_MS = 15_000;
const FILE_CACHE_MAX = 8;
const fileCache = new Map<string, { at: number; file: Promise<File> }>();

async function readFile(path: string, name: string): Promise<File> {
  const res = await fetch(fileUrl(path));
  if (!res.ok) throw new DOMException(`Cannot read ${path}`, 'NotFoundError');
  const blob = await res.blob();
  const modified = Date.parse(res.headers.get('Last-Modified') ?? '');
  return new File([blob], name, { type: blob.type, lastModified: Number.isFinite(modified) ? modified : Date.now() });
}

/** A file in the desktop app, used where the web app expects a
 *  FileSystemFileHandle. Plain data fields only, so it survives IndexedDB. */
class DesktopFileHandle {
  readonly kind = 'file';
  readonly name: string;
  readonly desktopPath: string;

  constructor(path: string) {
    this.desktopPath = path;
    this.name = baseName(path);
  }

  getFile(): Promise<File> {
    const now = Date.now();
    const hit = fileCache.get(this.desktopPath);
    if (hit && now - hit.at < FILE_CACHE_MS) return hit.file;
    const file = readFile(this.desktopPath, this.name);
    fileCache.set(this.desktopPath, { at: now, file });
    file.catch(() => fileCache.delete(this.desktopPath));
    while (fileCache.size > FILE_CACHE_MAX) fileCache.delete(fileCache.keys().next().value!);
    return file;
  }

  /** Collects the written data and writes the project file on close (the
   *  app writes a temporary file and renames it over the old one). */
  async createWritable(): Promise<{ write(data: Blob | string): Promise<void>; close(): Promise<void> }> {
    const parts: (Blob | string)[] = [];
    const path = this.desktopPath;
    return {
      async write(data) { parts.push(data); },
      async close() {
        await desktop!.writeProject(path, await new Blob(parts).text());
        fileCache.delete(path);
      },
    };
  }

  async queryPermission(): Promise<PermissionState> { return 'granted'; }
  async requestPermission(): Promise<PermissionState> { return 'granted'; }

  async isSameEntry(other: unknown): Promise<boolean> {
    return other instanceof DesktopFileHandle && pathKey(other.desktopPath) === pathKey(this.desktopPath);
  }
}

/** A folder in the desktop app, used where the web app expects a
 *  FileSystemDirectoryHandle. Lists sub-folders and photos only. */
class DesktopDirectoryHandle {
  readonly kind = 'directory';
  readonly name: string;
  readonly desktopPath: string;

  constructor(path: string) {
    this.desktopPath = path;
    this.name = baseName(path) || path;
  }

  async *entries(): AsyncGenerator<[string, DesktopFileHandle | DesktopDirectoryHandle]> {
    for (const e of await desktop!.listDir(this.desktopPath)) {
      const p = joinPath(this.desktopPath, e.name);
      yield [e.name, e.kind === 'directory' ? new DesktopDirectoryHandle(p) : new DesktopFileHandle(p)];
    }
  }

  async *values(): AsyncGenerator<DesktopFileHandle | DesktopDirectoryHandle> {
    for await (const [, h] of this.entries()) yield h;
  }

  async *keys(): AsyncGenerator<string> {
    for await (const [name] of this.entries()) yield name;
  }

  [Symbol.asyncIterator](): AsyncGenerator<[string, DesktopFileHandle | DesktopDirectoryHandle]> {
    return this.entries();
  }

  async getDirectoryHandle(name: string): Promise<DesktopDirectoryHandle> {
    const p = joinPath(this.desktopPath, name);
    if (!(await desktop!.isDirectory(p).catch(() => false))) {
      throw new DOMException(`No folder ${p}`, 'NotFoundError');
    }
    return new DesktopDirectoryHandle(p);
  }

  /** Path segments from this folder to `child`, or null when it lies outside. */
  async resolve(child: unknown): Promise<string[] | null> {
    if (!(child instanceof DesktopFileHandle || child instanceof DesktopDirectoryHandle)) return null;
    const base = pathKey(this.desktopPath.replace(/\/+$/, ''));
    const target = pathKey(child.desktopPath);
    if (target === base) return [];
    if (!target.startsWith(`${base}/`)) return null;
    return child.desktopPath.slice(base.length + 1).split('/');
  }

  /** Granted while the folder exists; a folder that was moved or deleted
   *  reads as denied, so callers fall back as for a lapsed permission. */
  async queryPermission(): Promise<PermissionState> {
    return (await desktop!.isDirectory(this.desktopPath).catch(() => false)) ? 'granted' : 'denied';
  }
  requestPermission(): Promise<PermissionState> { return this.queryPermission(); }

  async isSameEntry(other: unknown): Promise<boolean> {
    return other instanceof DesktopDirectoryHandle && pathKey(other.desktopPath) === pathKey(this.desktopPath);
  }
}

/** Desktop app: the absolute path of `rel` ("/"-separated) inside the folder
 *  `dir`. Null in the browser, where folder handles have no path. */
export function desktopChildPath(dir: FileSystemDirectoryHandle, rel: string): string | null {
  const d = dir as unknown;
  return d instanceof DesktopDirectoryHandle ? joinPath(d.desktopPath, rel) : null;
}

function abortError(): DOMException {
  return new DOMException('The user aborted a request.', 'AbortError');
}

// Native-dialog versions of the File System Access pickers. In the app they
// are only used for project files (open, save) and image folders.
if (desktop) {
  const api = desktop;
  Object.assign(window, {
    async showOpenFilePicker(): Promise<FileSystemFileHandle[]> {
      const path = await api.openProjectDialog();
      if (!path) throw abortError();
      return [new DesktopFileHandle(path) as unknown as FileSystemFileHandle];
    },
    async showSaveFilePicker(opts?: { suggestedName?: string }): Promise<FileSystemFileHandle> {
      const path = await api.saveProjectDialog(opts?.suggestedName ?? 'project.photobook');
      if (!path) throw abortError();
      return new DesktopFileHandle(path) as unknown as FileSystemFileHandle;
    },
    async showDirectoryPicker(): Promise<FileSystemDirectoryHandle> {
      const path = await api.openFolderDialog();
      if (!path) throw abortError();
      return new DesktopDirectoryHandle(path) as unknown as FileSystemDirectoryHandle;
    },
  });
}

/** IndexedDB keeps handles as plain objects (structured clone drops the
 *  class); turn them back into handles. Returns `value` unchanged in the
 *  browser and for anything that isn't a desktop handle. */
export function reviveHandles<T>(value: T): T {
  if (!desktop || value === null || typeof value !== 'object') return value;
  if (value instanceof DesktopFileHandle || value instanceof DesktopDirectoryHandle) return value;
  if (Array.isArray(value)) return value.map(v => reviveHandles(v)) as T;
  const v = value as { kind?: unknown; desktopPath?: unknown };
  if (typeof v.desktopPath === 'string') {
    if (v.kind === 'file') return new DesktopFileHandle(v.desktopPath) as T;
    if (v.kind === 'directory') return new DesktopDirectoryHandle(v.desktopPath) as T;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(value)) out[k] = reviveHandles(x);
  return out as T;
}

/** A project file handle for a path the OS asked us to open. */
function projectHandle(path: string): FileSystemFileHandle {
  return new DesktopFileHandle(path) as unknown as FileSystemFileHandle;
}

// ---------------------------------------------------------------------------
// Image ids
// ---------------------------------------------------------------------------

/** The image id of a photo found in a folder: its absolute path in the app,
 *  null in the browser (the caller uses the folder-relative path). */
export function desktopImageId(handle: FileSystemHandle): string | null {
  const h = handle as unknown;
  return h instanceof DesktopFileHandle ? h.desktopPath : null;
}

/** The absolute path behind a photo's id or file handle: the id itself when
 *  it is one, else the handle's path in the app. Null in the browser. */
export function desktopPathOf(id: string, handle?: FileSystemFileHandle | File | null): string | null {
  if (!desktop) return null;
  if (isAbsoluteImageId(id)) return id;
  const h = handle as unknown;
  return h instanceof DesktopFileHandle ? h.desktopPath : null;
}

/** Whether this shell can show a file in Finder / Explorer. */
export function canShowInFolder(): boolean {
  return typeof desktop?.showItemInFolder === 'function';
}

/** Show the file at `path` selected in Finder / Explorer (false: it is gone). */
export async function showInFolder(path: string): Promise<boolean> {
  return (await desktop?.showItemInFolder?.(path).catch(() => false)) ?? false;
}

/** The image id of a photo dropped from the OS: its absolute path in the app,
 *  null in the browser (or for a file without a path). */
export function droppedImageId(file: File): string | null {
  return desktop?.pathForFile(file) || null;
}

/** File handles for the ids among `ids` that name photos that exist: absolute
 *  paths, and relative ids below the folder of `projectFile` (a project
 *  package's `photos/…`). Empty in the browser. */
export async function imageHandlesForIds(
  ids: Iterable<string>, projectFile?: FileSystemFileHandle | null,
): Promise<Map<string, FileSystemFileHandle>> {
  const out = new Map<string, FileSystemFileHandle>();
  if (!desktop) return out;
  const pf = projectFile as unknown;
  const base = pf instanceof DesktopFileHandle ? pf.desktopPath.replace(/\/[^/]*$/, '') : null;
  const paths = new Map<string, string>();
  for (const id of new Set(ids)) {
    if (isAbsoluteImageId(id)) paths.set(id, id);
    else if (base && !id.includes('\\') && !id.split('/').some(s => s === '..' || s === '')) paths.set(id, joinPath(base, id));
  }
  if (paths.size === 0) return out;
  const entries = [...paths];
  const stats = await desktop.stat(entries.map(([, p]) => p)).catch(() => entries.map(() => null));
  entries.forEach(([id, p], i) => {
    if (stats[i]) out.set(id, new DesktopFileHandle(p) as unknown as FileSystemFileHandle);
  });
  return out;
}

/** Desktop app: the byte sizes of the files behind `handles` from one stat
 *  call, without reading them (null for a missing file). Reading a file just
 *  for its size would download it from a cloud drive (Google Drive, OneDrive).
 *  Null in the browser, or when a handle isn't one of the app's, where
 *  `getFile()` gives the size without reading. */
export async function desktopFileSizes(handles: readonly (FileSystemFileHandle | File)[]): Promise<(number | null)[] | null> {
  if (!desktop || !handles.every(h => (h as unknown) instanceof DesktopFileHandle)) return null;
  const paths = handles.map(h => (h as unknown as DesktopFileHandle).desktopPath);
  const stats = await desktop.stat(paths).catch(() => null);
  return stats ? stats.map(s => s?.size ?? null) : null;
}

/** Desktop app: copy the project file to "<file>.bak" before this session
 *  first writes it, so the project as it was opened stays on disk. False in
 *  the browser, on older shells, or when the file couldn't be copied. */
export async function backupProjectFile(file: FileSystemFileHandle): Promise<boolean> {
  const f = file as unknown;
  if (!desktop?.backupProject || !(f instanceof DesktopFileHandle)) return false;
  return desktop.backupProject(f.desktopPath).catch((e) => {
    console.warn('Backing up the project file failed:', e);
    return false;
  });
}

/** Desktop app: the text of the project file's "<file>.bak", or null. */
export async function readProjectBackup(file: FileSystemFileHandle): Promise<string | null> {
  const f = file as unknown;
  if (!desktop?.readProjectBackup || !(f instanceof DesktopFileHandle)) return null;
  return desktop.readProjectBackup(f.desktopPath).catch(() => null);
}

/** Whether this app can keep a ".bak" copy of project files. */
export function canBackupProjects(): boolean {
  return !!desktop?.backupProject;
}

/** For the PDF export: a URL the export workers read the photo from when its
 *  page comes up (nothing is read now), or null for a browser handle. */
export function exportUrl(handle: FileSystemFileHandle): string | null {
  const h = handle as unknown;
  return h instanceof DesktopFileHandle ? fileUrl(h.desktopPath) : null;
}

// ---------------------------------------------------------------------------
// Window, menu and files opened from the OS
// ---------------------------------------------------------------------------

/** Show the project file and its unsaved state in the window (macOS title
 *  bar: the file's icon and the edited dot). */
export function showDesktopDocument(file: FileSystemFileHandle | null, edited: boolean): void {
  if (!desktop) return;
  const h = file as unknown;
  const path = h instanceof DesktopFileHandle ? h.desktopPath : '';
  void desktop.setDocument({ path, edited }).catch(() => { /* cosmetic */ });
}

/** Actions the native menu can ask for. */
export interface DesktopActions {
  open(): void;
  save(): void;
  saveAs(): void;
  openFolder(): void;
  exportBook(): void;
  undo(): void;
  redo(): void;
  docs(): void;
  /** Revert to Last Opened (File menu). */
  revert(): void;
  /** Open this project file (double-clicked in Finder or Explorer). */
  openFile(file: FileSystemFileHandle): void;
}

/** Connect the native menu and OS file opening to the page's actions. */
export function connectDesktop(actions: DesktopActions): void {
  if (!desktop) return;
  // Undo and Redo from the menu act on a text field being edited, else on the book.
  const editing = (): boolean => {
    const el = document.activeElement as HTMLElement | null;
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  };
  const commands: Record<string, () => void> = {
    'open': actions.open,
    'save': actions.save,
    'save-as': actions.saveAs,
    'open-folder': actions.openFolder,
    'export': actions.exportBook,
    'undo': () => { if (editing()) document.execCommand('undo'); else actions.undo(); },
    'redo': () => { if (editing()) document.execCommand('redo'); else actions.redo(); },
    'docs': actions.docs,
    'revert': actions.revert,
  };
  desktop.onMenuCommand((command) => commands[command]?.());
  desktop.onOpenFile((path) => actions.openFile(projectHandle(path)));
}
