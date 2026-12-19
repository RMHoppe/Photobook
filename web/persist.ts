// persist.ts — Best-effort session persistence.
//
// IndexedDB stores what must survive a reload: the autosaved document
// (crash/close recovery) and FileSystemDirectoryHandle objects for recently
// opened image folders, FileSystemFileHandle objects for recently opened
// project files, and the image folder of each project file
// (one-click and automatic re-link; handles can only live in
// structured-clone storage, not localStorage). localStorage holds small view
// preferences. Everything here swallows failures — persistence must never
// break the editor (private windows, denied quota, browsers without the
// File System Access API…). Custom page layouts live in localStorage too.

import type { PageLayout, SimilarityLevel } from './types.js';
import type { ImageSortKey } from './sidebar-left.js';
import { reviveHandles } from './desktop.js';
import type { PhotoMetaMap } from './photo-meta.js';

const DB_NAME = 'photobook-persist';
const KV_STORE = 'kv';
const RECENT_FOLDER_MAX = 5;

let _db: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  _db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(KV_STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _db;
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  try {
    const store = (await db()).transaction(KV_STORE, 'readonly').objectStore(KV_STORE);
    return await new Promise((resolve, reject) => {
      const req = store.get(key);
      // Desktop-app handles come back as plain data (no-op in the browser).
      req.onsuccess = () => resolve(reviveHandles(req.result) as T | undefined);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return undefined;
  }
}

async function idbSet(key: string, value: unknown): Promise<void> {
  try {
    const tx = (await db()).transaction(KV_STORE, 'readwrite');
    tx.objectStore(KV_STORE).put(value, key);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Autosave — crash/close recovery for the current document
// ---------------------------------------------------------------------------

export interface Autosave {
  /** Raw editor.save_state() JSON. */
  json: string;
  /** Last project name the user saved under. */
  name: string;
  /** Epoch ms of the autosave. */
  saved: number;
  /** The `.photobook` file the document was last saved to or opened from, so a
   *  restored session keeps saving there. Absent for never-saved documents and
   *  in browsers without the File System Access API. */
  file?: FileSystemFileHandle | null;
  /** The photos' details (photo-meta.ts), as in a project file's `photos`. */
  photos?: PhotoMetaMap;
}

export async function readAutosave(): Promise<Autosave | null> {
  return (await idbGet<Autosave>('autosave')) ?? null;
}

export function writeAutosave(json: string, name: string, file: FileSystemFileHandle | null, photos?: PhotoMetaMap): Promise<void> {
  return idbSet('autosave', { json, name, saved: Date.now(), file, photos } satisfies Autosave);
}

/** The open project's document as it was read from its file ("Revert to
 *  Last Opened"). One record: opening another project replaces it, and a
 *  restored session uses it when it belongs to the same file. */
export interface LastOpened {
  /** The document JSON as read (`editor.save_state()` right after loading). */
  json: string;
  /** The `photos` details of the file. */
  photos?: PhotoMetaMap;
  /** The project file it was read from. */
  file: FileSystemFileHandle;
  /** Epoch ms of the opening. */
  opened: number;
}

export async function readLastOpened(): Promise<LastOpened | null> {
  return (await idbGet<LastOpened>('last-opened')) ?? null;
}

export function writeLastOpened(rec: LastOpened): Promise<void> {
  return idbSet('last-opened', rec);
}

/** Ask the browser not to evict our IndexedDB under storage pressure (granted
 *  silently by most browsers for an engaged site; never prompts in Chromium). */
export function requestPersistentStorage(): void {
  try {
    void navigator.storage?.persist?.().catch(() => { /* best effort */ });
  } catch {
    /* best effort */
  }
}

export async function clearAutosave(): Promise<void> {
  try {
    const tx = (await db()).transaction(KV_STORE, 'readwrite');
    tx.objectStore(KV_STORE).delete('autosave');
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Recent image folders — directory handles for one-click re-link
// ---------------------------------------------------------------------------

export async function recentFolders(): Promise<FileSystemDirectoryHandle[]> {
  return (await idbGet<FileSystemDirectoryHandle[]>('recent-folders')) ?? [];
}

/** Put `handle` at the front of the recent-folders list (deduplicated, capped). */
export async function rememberFolder(handle: FileSystemDirectoryHandle): Promise<void> {
  try {
    const kept: FileSystemDirectoryHandle[] = [];
    for (const h of await recentFolders()) {
      const same = await h.isSameEntry(handle).catch(() => false);
      if (!same) kept.push(h);
    }
    await idbSet('recent-folders', [handle, ...kept].slice(0, RECENT_FOLDER_MAX));
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Recent project files — file handles for the start screen and the Open menu
// (only where the browser hands out file handles: Chromium and the desktop app)
// ---------------------------------------------------------------------------

const RECENT_PROJECT_MAX = 8;

export interface RecentProject {
  file: FileSystemFileHandle;
  /** Epoch ms the project was last opened or saved. */
  used: number;
}

export async function recentProjects(): Promise<RecentProject[]> {
  return (await idbGet<RecentProject[]>('recent-projects')) ?? [];
}

/** Entries other than `file`. */
async function otherProjects(file: FileSystemFileHandle): Promise<RecentProject[]> {
  const kept: RecentProject[] = [];
  for (const entry of await recentProjects()) {
    if (!(await entry.file.isSameEntry(file).catch(() => false))) kept.push(entry);
  }
  return kept;
}

/** Put `file` at the front of the recent-projects list (deduplicated, capped). */
export async function rememberProject(file: FileSystemFileHandle): Promise<void> {
  try {
    const kept = await otherProjects(file);
    await idbSet('recent-projects', [{ file, used: Date.now() }, ...kept].slice(0, RECENT_PROJECT_MAX));
  } catch {
    /* best effort */
  }
}

/** Drop `file` from the recent-projects list. */
export async function forgetProject(file: FileSystemFileHandle): Promise<void> {
  try {
    await idbSet('recent-projects', await otherProjects(file));
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Image folder per project file — opening a project re-attaches its photos
// ---------------------------------------------------------------------------

const PROJECT_FOLDER_MAX = 20;

/** A photo folder a project uses besides its own: photos whose ids start
 *  with `prefix` + "/" lie below `folder` (spreads imported from a project
 *  with another image folder). */
export interface ExtraPhotoFolder {
  prefix: string;
  folder: FileSystemDirectoryHandle;
}

interface ProjectFolder {
  file: FileSystemFileHandle;
  /** The project's own image folder; null when only extra folders are known. */
  folder: FileSystemDirectoryHandle | null;
  extra?: ExtraPhotoFolder[];
}

async function projectFolders(): Promise<ProjectFolder[]> {
  return (await idbGet<ProjectFolder[]>('project-folders')) ?? [];
}

async function projectFolderEntry(file: FileSystemFileHandle): Promise<ProjectFolder | null> {
  for (const entry of await projectFolders()) {
    if (await entry.file.isSameEntry(file).catch(() => false)) return entry;
  }
  return null;
}

/** The image folder last used with the project `file`, if any. */
export async function projectFolder(file: FileSystemFileHandle): Promise<FileSystemDirectoryHandle | null> {
  return (await projectFolderEntry(file))?.folder ?? null;
}

/** The extra photo folders of the project `file`. */
export async function projectExtraFolders(file: FileSystemFileHandle): Promise<ExtraPhotoFolder[]> {
  return (await projectFolderEntry(file))?.extra ?? [];
}

/** Remember `folder` as the image folder of the project `file`, keeping its
 *  extra folders. */
export function rememberProjectFolder(file: FileSystemFileHandle, folder: FileSystemDirectoryHandle): Promise<void> {
  return updateProjectFolders(file, { folder });
}

/** Remember the extra photo folders of the project `file` (replacing the
 *  list), keeping its own folder. */
export function rememberProjectExtraFolders(file: FileSystemFileHandle, extra: ExtraPhotoFolder[]): Promise<void> {
  return updateProjectFolders(file, { extra });
}

/** Update the entry of `file` (most recent first, one entry per file, capped). */
async function updateProjectFolders(
  file: FileSystemFileHandle,
  patch: { folder?: FileSystemDirectoryHandle; extra?: ExtraPhotoFolder[] },
): Promise<void> {
  try {
    const kept: ProjectFolder[] = [];
    let entry: ProjectFolder = { file, folder: null };
    for (const e of await projectFolders()) {
      if (await e.file.isSameEntry(file).catch(() => false)) entry = { ...e, file };
      else kept.push(e);
    }
    if (patch.folder) entry.folder = patch.folder;
    if (patch.extra) entry.extra = patch.extra;
    await idbSet('project-folders', [entry, ...kept].slice(0, PROJECT_FOLDER_MAX));
  } catch {
    /* best effort */
  }
}

/**
 * Re-acquire read permission on a stored handle. With `ask` the browser may
 * show a permission prompt, which requires a user gesture; without it only
 * an already-granted permission succeeds.
 */
export async function folderPermission(handle: FileSystemDirectoryHandle, ask: boolean): Promise<boolean> {
  type WithPermissions = {
    queryPermission?(desc: { mode: string }): Promise<string>;
    requestPermission?(desc: { mode: string }): Promise<string>;
  };
  const h = handle as FileSystemDirectoryHandle & WithPermissions;
  try {
    if ((await h.queryPermission?.({ mode: 'read' })) === 'granted') return true;
    if (!ask) return false;
    return (await h.requestPermission?.({ mode: 'read' })) === 'granted';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Print-on-demand order history — device-local (an order belongs to a
// person/device/provider session, not to the project file)
// ---------------------------------------------------------------------------

const POD_ORDERS_MAX = 20;

export interface PodOrderRecord {
  /** Local record id (uuid). */
  id: string;
  providerId: string;
  /** Provider-side reference for status lookups / checkout reopening. */
  orderRef: string;
  specId: string;
  productId: string;
  options: Record<string, string>;
  pdfPageCount: number;
  quote: { currency: string; total: number } | null;
  checkoutUrl: string | null;
  /** OrderPhase, stored as a plain string to keep persist.ts dependency-free. */
  status: string;
  created: number;
  updated: number;
  projectName: string;
}

export async function readPodOrders(): Promise<PodOrderRecord[]> {
  return (await idbGet<PodOrderRecord[]>('pod-orders')) ?? [];
}

/** Insert or update (matched by `id`); newest first, capped. */
export async function upsertPodOrder(rec: PodOrderRecord): Promise<void> {
  try {
    const rest = (await readPodOrders()).filter(r => r.id !== rec.id);
    await idbSet('pod-orders', [rec, ...rest].slice(0, POD_ORDERS_MAX));
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// View preferences — localStorage (small, synchronous)
// ---------------------------------------------------------------------------

const PREFS_KEY = 'photobook-prefs';

export interface ViewPrefs {
  showBleed?: boolean;
  showSafeZone?: boolean;
  /** Last-used auto-layout dialog settings (auto-layout-dialog.ts). */
  autoLayout?: AutoLayoutPrefs;
  /** Layout browser photo-count filter (0 = all). */
  layoutFilter?: number;
  /** Layout browser style filter ('all', a `LayoutStyle`, or 'custom'). */
  layoutStyleFilter?: string;
  /** Image browser order (sidebar-left.ts). */
  imageSort?: { key: ImageSortKey; desc: boolean };
  /** Image browser "Group similar" toggle and its level (sidebar-left.ts). */
  imageGroup?: { on: boolean; level: SimilarityLevel };
  /** Write edits to the open `.photobook` file automatically (default on). */
  autosaveToFile?: boolean;
}

export interface AutoLayoutPrefs {
  minPerPage: number;
  maxPerPage: number;
  gapMm: number;
  marginMm: number;
  skipUsed: boolean;
  /** Lay out only the best photo of each series of near-identical ones. */
  onePerSeries: boolean;
  seriesLevel: SimilarityLevel;
}

export function readPrefs(): ViewPrefs {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as ViewPrefs;
  } catch {
    return {};
  }
}

export function writePrefs(patch: Partial<ViewPrefs>): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch }));
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Custom page layouts — localStorage (small; layout-library.ts owns the logic)
// ---------------------------------------------------------------------------

export const CUSTOM_LAYOUTS_KEY = 'photobook-layouts';

export function readCustomLayouts(): PageLayout[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(CUSTOM_LAYOUTS_KEY) ?? '[]');
    return Array.isArray(v) ? v as PageLayout[] : [];
  } catch {
    return [];
  }
}

export function writeCustomLayouts(layouts: PageLayout[]): void {
  try {
    localStorage.setItem(CUSTOM_LAYOUTS_KEY, JSON.stringify(layouts.map(({ id, name, cells, ops }) => ({ id, name, cells, ...(ops?.length ? { ops } : {}) }))));
  } catch (err) {
    console.warn('could not save custom layouts:', err);
  }
}
