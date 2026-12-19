// package-export.ts — "Project package": the book as one folder holding
// everything it needs, `<name>.photobook` plus `photos/`, every photo a JPEG.
//
//   - Only the photos the book uses (frames and background photos).
//   - A JPEG is copied byte for byte, a RAW (CR2/CR3) as the camera's JPEG
//     inside it with the RAW's EXIF (raw.ts). Anything else (HEIC, PNG, WebP, …) is
//     decoded upright at full size, flattened onto white and encoded at
//     EXPORT_JPEG_QUALITY with its ICC profile (HEIC) and its EXIF, with the
//     orientation reset to 1 (capture time and GPS stay for auto-layout).
//   - Photo ids in the package's document become `photos/<name>.jpg`
//     (flat names, clashes numbered), relative so the package works wherever
//     it is moved: the browser re-links it through the folder, the desktop app
//     finds the photos beside the project file (imageHandlesForIds).
//   - Written into a new folder (File System Access API, or the desktop
//     app's package dialog) or downloaded as a ZIP with the folder inside.

import { imageName } from './constants.js';
import { desktop } from './desktop.js';
import { exifForUprightCopy, withExif } from './exif.js';
import { EXPORT_JPEG_QUALITY, isHeic, readPhotoBytes } from './heic.js';
import { rememberProjectFolder } from './persist.js';
import { photoBlob } from './raw.js';
import type { PhotoMetaMap } from './photo-meta.js';
import { serializeProject } from './project-io.js';
import { readImageSource, type ImageSource } from './types.js';
import { CancelledError, pickWritableFolder } from './utils.js';

export const PACKAGE_PHOTO_DIR = 'photos';

/** Package path of every id (`photos/<name>.jpg`), names unique regardless of case. */
export function packagePhotoNames(ids: readonly string[]): Map<string, string> {
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const id of [...ids].sort()) {
    const stem = imageName(id).replace(/\.[^.]*$/, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'photo';
    let name = `${stem}.jpg`;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${stem} (${i}).jpg`;
    taken.add(name.toLowerCase());
    out.set(id, `${PACKAGE_PHOTO_DIR}/${name}`);
  }
  return out;
}

/** A photo as the package's JPEG: a JPEG as it is, anything else converted. */
export async function packagePhoto(source: ImageSource): Promise<{ data: Blob; converted: boolean }> {
  // A RAW photo is its embedded JPEG (with the RAW's EXIF and profile), so it is copied.
  const blob = await photoBlob(typeof source === 'string' ? new Blob([await readImageSource(source)]) : source);
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  if (head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return { data: blob, converted: false };
  let jpeg: Uint8Array;
  if (isHeic(new DataView(head.buffer))) {
    jpeg = await readPhotoBytes(blob);
  } else {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('No 2D canvas for JPEG encoding');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, bitmap.width, bitmap.height);
      ctx.drawImage(bitmap, 0, 0);
      const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: EXPORT_JPEG_QUALITY });
      jpeg = new Uint8Array(await out.arrayBuffer());
    } finally {
      bitmap.close();
    }
  }
  const exif = await exifForUprightCopy(blob);
  return { data: new Blob([(exif ? withExif(jpeg, exif) : jpeg) as BlobPart], { type: 'image/jpeg' }), converted: true };
}

/** Where a package is written: files by package path ('/'-separated). */
export interface PackageFolder {
  /** The folder's name as created (may carry a number when the name was taken). */
  name: string;
  write(rel: string, data: Blob): Promise<void>;
  /** After the project file is written: remember the folder as its photo folder. */
  finish(projectFileName: string): Promise<void>;
}

type DirHandle = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
type WritableFile = FileSystemFileHandle & {
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
};

/** True when a package can be written as a folder here. */
export function canWritePackageFolder(): boolean {
  if (desktop) return !!desktop.packageFolderDialog && !!desktop.writePackageFile;
  return 'showDirectoryPicker' in window; // pickWritableFolder
}

/** Ask where to put the package and create its folder `<name>` (or `<name> 2`, …).
 *  Null when the user cancels. */
export async function createPackageFolder(name: string): Promise<PackageFolder | null> {
  if (desktop) {
    const dir = await desktop.packageFolderDialog!(name);
    if (!dir) return null;
    return {
      name: dir.replace(/\/+$/, '').split('/').at(-1) ?? name,
      write: async (rel, data) => {
        await desktop!.writePackageFile!(dir, rel, new Uint8Array(await data.arrayBuffer()));
      },
      finish: async () => { /* the app finds the photos beside the project file */ },
    };
  }
  const parent = await pickWritableFolder('photobook-package') as DirHandle | null;
  if (!parent) return null;
  const taken = new Set<string>();
  for await (const k of parent.keys()) taken.add(k.toLowerCase());
  let dirName = name;
  for (let i = 2; taken.has(dirName.toLowerCase()); i++) dirName = `${name} ${i}`;
  const root = await parent.getDirectoryHandle(dirName, { create: true });
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  const dirOf = (path: string[]): Promise<FileSystemDirectoryHandle> => {
    if (path.length === 0) return Promise.resolve(root);
    const key = path.join('/');
    let d = dirs.get(key);
    if (!d) {
      d = dirOf(path.slice(0, -1)).then(p => p.getDirectoryHandle(path.at(-1)!, { create: true }));
      dirs.set(key, d);
    }
    return d;
  };
  return {
    name: dirName,
    write: async (rel, data) => {
      const parts = rel.split('/');
      const dir = await dirOf(parts.slice(0, -1));
      const file = await dir.getFileHandle(parts.at(-1)!, { create: true }) as WritableFile;
      const w = await file.createWritable();
      await w.write(data);
      await w.close();
    },
    // Opening the package's project in this browser then lists its folder.
    finish: async (projectFileName) => {
      await rememberProjectFolder(await root.getFileHandle(projectFileName), root);
    },
  };
}

/** The package's project file: the document with its photos renamed, and
 *  their details under the new ids. */
export function packageProjectFile(documentJson: string, photos?: PhotoMetaMap): Blob {
  return new Blob([serializeProject(documentJson, photos)], { type: 'application/json' });
}

/** Run `fn` over `items` with at most `limit` at a time, in order of start. */
export async function eachLimited<T>(
  items: readonly T[], limit: number, signal: AbortSignal, fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      if (signal.aborted) throw new CancelledError();
      await fn(items[next++]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}
