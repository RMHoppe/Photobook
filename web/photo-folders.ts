// photo-folders.ts — Photos from more than one folder in a browser project.
//
// A browser project names its photos by their path below its own image
// folder. Spreads imported from a project with another folder bring photos
// that lie elsewhere; they are named `<prefix>/<path>`, and the project keeps
// an *extra folder* per prefix (`ExtraPhotoFolder`, stored per project file in
// IndexedDB by persist.ts, since folder access can't go into the file).
// Opening the project looks those photos up directly in their folder
// (`findInExtraFolders`). Desktop projects name photos by absolute path and
// need none of this.

import { imagePathKey } from './constants.js';
import { desktopChildPath, imageHandlesForIds, isAbsoluteImageId } from './desktop.js';
import type { ExtraPhotoFolder } from './persist.js';

/** A project's photo folders: its own and the extra ones. */
export interface PhotoFolders {
  folder: FileSystemDirectoryHandle | null;
  extra: ExtraPhotoFolder[];
}

/** This project, for `resolveSourcePhotos`: its folders and the photo ids it
 *  uses (a new prefix must not be the start of one of them). */
export interface TargetProject extends PhotoFolders {
  usedIds: readonly string[];
}

/** How another project's photos map into this project. */
export interface SourcePhotos {
  /** Old id → new id, for the ids that change. */
  renames: Record<string, string>;
  /** New id → file, for the photos found: in the source's folders, or by
   *  absolute path in the desktop app. */
  files: Map<string, FileSystemFileHandle>;
  /** Extra folders the new ids refer to (new ones and ones this project
   *  already had); the caller keeps those its imported photos use. */
  extra: ExtraPhotoFolder[];
}

/** The file at `path` ("/"-separated) below `dir`, or null. */
async function fileAt(dir: FileSystemDirectoryHandle, path: string): Promise<FileSystemFileHandle | null> {
  // As written, then composed, then decomposed: a path from a Mac project is
  // often decomposed ("u" + U+0308) where Windows lists the name composed.
  for (const form of new Set([path, imagePathKey(path), path.normalize('NFD')])) {
    const segs = form.split('/').filter(Boolean);
    const name = segs.pop();
    if (!name) return null;
    try {
      let d = dir;
      for (const s of segs) d = await d.getDirectoryHandle(s);
      return await d.getFileHandle(name);
    } catch { /* next form */ }
  }
  return null;
}

function sameEntry(a: FileSystemDirectoryHandle, b: FileSystemDirectoryHandle | null): Promise<boolean> {
  return b ? a.isSameEntry(b).catch(() => false) : Promise.resolve(false);
}

/** True when `prefix` can't name a new extra folder: another extra folder
 *  has it, or this project's photos or own folder already use the name (a
 *  photo `Trip/a.jpg` of a sub-folder Trip must not look imported). */
async function prefixTaken(
  prefix: string,
  known: readonly ExtraPhotoFolder[],
  roots: readonly { target: string }[],
  target: TargetProject,
): Promise<boolean> {
  if (known.some(e => e.prefix === prefix) || roots.some(r => r.target === prefix)) return true;
  if (target.usedIds.some(id => id.startsWith(`${prefix}/`))) return true;
  if (!target.folder) return false;
  try {
    await target.folder.getDirectoryHandle(prefix);
    return true;
  } catch {
    return false;
  }
}

/** The extra folder photo `id` belongs to, if any. */
export function extraFolderOf(id: string, extra: readonly ExtraPhotoFolder[]): ExtraPhotoFolder | null {
  return extra.find(e => id.startsWith(`${e.prefix}/`)) ?? null;
}

/** Photos among `ids` found in their extra folders (permission is the
 *  caller's to ask). */
export async function findInExtraFolders(
  ids: readonly string[],
  extra: readonly ExtraPhotoFolder[],
): Promise<Map<string, FileSystemFileHandle>> {
  const found = new Map<string, FileSystemFileHandle>();
  await Promise.all(ids.map(async (id) => {
    const e = extraFolderOf(id, extra);
    const file = e ? await fileAt(e.folder, id.slice(e.prefix.length + 1)) : null;
    if (file) found.set(id, file);
  }));
  return found;
}

/** Map another project's photo `ids` into this project. Each photo is looked
 *  up in the source's folder it belongs to (an extra folder by its prefix,
 *  else the source's own folder) and renamed to its path below this project's
 *  folder when it lies there, else to `<prefix>/<path>` with the prefix of an
 *  extra folder: the one this project already has for that folder, or a new
 *  one named after it (made unique). Photos of a source folder that isn't
 *  known keep their ids; the missing-photo dialog then asks for them. */
export async function resolveSourcePhotos(
  ids: string[],
  source: PhotoFolders,
  target: TargetProject,
): Promise<SourcePhotos> {
  const out: SourcePhotos = { renames: {}, files: new Map(), extra: [] };
  const known = [...target.extra];

  // The source's folders, extra ones first (their prefixes are specific),
  // each with the prefix it gets here ('' = this project's own folder).
  const roots: { prefix: string; folder: FileSystemDirectoryHandle; target: string }[] = [];
  const sourceRoots = [...source.extra, ...(source.folder ? [{ prefix: '', folder: source.folder }] : [])];
  for (const root of sourceRoots) {
    let prefix: string | null = null;
    if (await sameEntry(root.folder, target.folder)) prefix = '';
    for (const e of known) {
      if (prefix === null && await sameEntry(root.folder, e.folder)) prefix = e.prefix;
    }
    if (prefix === null) {
      const base = root.folder.name || 'Photos';
      prefix = base;
      for (let n = 2; await prefixTaken(prefix, known, roots, target); n++) prefix = `${base} ${n}`;
      known.push({ prefix, folder: root.folder });
    }
    roots.push({ ...root, target: prefix });
  }

  const used = new Set<string>();
  await Promise.all(ids.filter(id => !isAbsoluteImageId(id)).map(async (id) => {
    const root = roots.find(r => r.prefix === '' || id.startsWith(`${r.prefix}/`));
    if (!root) return;
    const rel = root.prefix ? id.slice(root.prefix.length + 1) : id;
    // Desktop app: the absolute path is the id.
    const absolute = desktopChildPath(root.folder, rel);
    if (absolute) { out.renames[id] = absolute; return; }
    const file = await fileAt(root.folder, rel);
    let newId: string;
    if (root.target === '') {
      newId = rel;
    } else {
      const parts = file && target.folder ? await target.folder.resolve(file).catch(() => null) : null;
      newId = parts ? parts.join('/') : `${root.target}/${rel}`;
      if (!parts) used.add(root.target);
    }
    if (newId !== id) out.renames[id] = newId;
    if (file) out.files.set(newId, file);
  }));
  out.extra = known.filter(e => used.has(e.prefix));

  // Desktop app: photos named by absolute path (the source's own, or found above).
  const absolute = ids.map(id => out.renames[id] ?? id).filter(isAbsoluteImageId);
  for (const [id, file] of await imageHandlesForIds(absolute)) out.files.set(id, file);
  return out;
}
