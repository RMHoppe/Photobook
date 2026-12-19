// photo-meta.ts — What a project remembers about its photos besides their
// paths, so the missing-photo dialog can tell photos apart when the path no
// longer leads to them.
//
//   - Per photo id: file size in bytes, pixel size as displayed (EXIF
//     orientation applied) and the EXIF capture time. Saved in the project
//     file's envelope (`photos`, next to `document`) and in the autosave
//     record, never in the document: it describes the files, not the book,
//     so it has no undo and doesn't make a project "unsaved".
//   - Filled from the project file on open, then from the photos themselves
//     once each is available (main.ts `refreshPhotoMeta`, at most once per
//     photo and session), so it follows the file a photo is linked to.
//   - `pickPhoto` chooses among same-named files (a photo moved to another
//     sub-folder, or two cameras' IMG_1234.JPG) and `findRenamed` finds a
//     renamed photo by size and capture time (image-loader-modal.ts).

import type { ExifInfo } from './exif.js';
import { readExif } from './exif.js';
import { headerDisplayDims } from './proxy-decode.js';
import { desktopFileSizes } from './desktop.js';

export interface PhotoMeta {
  /** File size in bytes. */
  bytes?: number;
  /** Pixel size as displayed (EXIF orientation applied). */
  width?: number;
  height?: number;
  /** EXIF capture time as the camera wrote it (local, no zone): "YYYY-MM-DDTHH:MM:SS". */
  taken?: string;
}

/** The `photos` field of a project file: photo id → what is known about it. */
export type PhotoMetaMap = Record<string, PhotoMeta>;

/** A capture time as stored in PhotoMeta; undefined when the photo has no
 *  EXIF date (a file's modification time says nothing about the photo). */
export function takenOf(info: ExifInfo): string | undefined {
  const d = info.timestamp;
  if (!d || info.timestampIsFileTime || isNaN(d.getTime())) return undefined;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** The valid entries of a `photos` field read from a file (anything else is dropped). */
function parsePhotoMeta(raw: unknown): Map<string, PhotoMeta> {
  const out = new Map<string, PhotoMeta>();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) continue;
    const r = v as Record<string, unknown>;
    const m: PhotoMeta = {};
    if (isCount(r.bytes)) m.bytes = r.bytes;
    if (isCount(r.width) && isCount(r.height)) { m.width = r.width; m.height = r.height; }
    if (typeof r.taken === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(r.taken)) m.taken = r.taken;
    if (Object.keys(m).length > 0) out.set(id, m);
  }
  return out;
}

const sameMeta = (a: PhotoMeta, b: PhotoMeta): boolean =>
  a.bytes === b.bytes && a.width === b.width && a.height === b.height && a.taken === b.taken;

/** The photo details of the open project. */
class PhotoMetaStore {
  private meta = new Map<string, PhotoMeta>();
  private checked = new Set<string>();
  /** Bumped by every change, so a writer can tell whether it saved the latest. */
  revision = 0;

  /** Start over with the `photos` of a project file or autosave (none for a new book). */
  reset(raw?: unknown): void {
    this.meta = parsePhotoMeta(raw);
    this.checked.clear();
    this.revision++;
  }

  /** Add another project's details (imported spreads), each under the id
   *  `rename` gives it here (null: not imported). Known ids keep theirs. */
  merge(raw: unknown, rename: (id: string) => string | null): void {
    for (const [id, m] of parsePhotoMeta(raw)) {
      const to = rename(id);
      if (to === null || this.meta.has(to)) continue;
      this.meta.set(to, m);
      this.revision++;
    }
  }

  /** Move the details of renamed photos (old id → new) to their new ids. */
  rename(renames: ReadonlyMap<string, string>): void {
    for (const [from, to] of renames) {
      const m = this.meta.get(from);
      if (!m || from === to) continue;
      this.meta.delete(from);
      if (!this.meta.has(to)) this.meta.set(to, m);
      this.revision++;
    }
  }

  get(id: string): PhotoMeta | undefined {
    return this.meta.get(id);
  }

  /** Whether `id` was read from its file this session. */
  isChecked(id: string): boolean {
    return this.checked.has(id);
  }

  /** What the photo `id` is linked to now (read from its file). */
  record(id: string, m: PhotoMeta): void {
    this.checked.add(id);
    const old = this.meta.get(id);
    if (old && sameMeta(old, m)) return;
    this.meta.set(id, m);
    this.revision++;
  }

  /** The `photos` field for a file holding `ids`, each under `renames`' id
   *  when it has one (with `bytes` from `sizes` there, for converted copies);
   *  undefined when nothing is known. */
  forIds(ids: Iterable<string>, renames?: ReadonlyMap<string, string>, sizes?: ReadonlyMap<string, number>): PhotoMetaMap | undefined {
    const out: PhotoMetaMap = {};
    for (const id of [...new Set(ids)].sort()) {
      const m = this.meta.get(id);
      const to = renames?.get(id) ?? id;
      const bytes = sizes?.get(id);
      if (m) out[to] = bytes === undefined ? { ...m } : { ...m, bytes };
      else if (bytes !== undefined) out[to] = { bytes };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
}

/** The open project's photo details (one project is open at a time). */
export const photoMeta = new PhotoMetaStore();

// ---------------------------------------------------------------------------
// Matching files to remembered photos
// ---------------------------------------------------------------------------

/** A candidate file's facts, each read once and only when asked for. */
export class FileFacts {
  private file?: Promise<File | null>;
  private _bytes?: Promise<number | null>;
  private _taken?: Promise<string | null>;
  private _dims?: Promise<[number, number] | null>;

  constructor(private readonly source: FileSystemFileHandle | File) {}

  private getFile(): Promise<File | null> {
    const s = this.source;
    return this.file ??= s instanceof File ? Promise.resolve(s) : s.getFile().catch(() => null);
  }

  bytes(): Promise<number | null> {
    return this._bytes ??= desktopFileSizes([this.source]).then(sizes =>
      sizes ? sizes[0] : this.getFile().then(f => f?.size ?? null));
  }

  /** The byte size, when the caller already knows it (a batch stat). */
  knowBytes(bytes: number | null): void {
    this._bytes ??= Promise.resolve(bytes);
  }

  taken(): Promise<string | null> {
    return this._taken ??= this.getFile().then(async f => (f ? takenOf(await readExif(f)) : undefined) ?? null);
  }

  dims(): Promise<[number, number] | null> {
    return this._dims ??= this.getFile().then(f => (f ? headerDisplayDims(f) : null));
  }
}

/** How well a file fits what is remembered of a photo: 4 same size in bytes,
 *  2 same capture time, 1 same pixel size, 0 nothing to compare, null a
 *  different photo (another capture time, or else another pixel size). A
 *  different byte size alone doesn't rule a file out: an edited copy keeps
 *  the capture time. */
async function likeness(meta: PhotoMeta, f: FileFacts): Promise<number | null> {
  if (meta.bytes !== undefined && (await f.bytes()) === meta.bytes) return 4;
  if (meta.taken) {
    const t = await f.taken();
    if (t) return t === meta.taken ? 2 : null;
  }
  if (meta.width && meta.height) {
    const d = await f.dims();
    if (d) return d[0] === meta.width && d[1] === meta.height ? 1 : null;
  }
  return 0;
}

/** The best of `candidates` (files with the photo's name) for a photo with
 *  details `meta`: the first with the same byte size, else the closest; null
 *  when every one is a different photo. */
export async function pickPhoto<T>(meta: PhotoMeta, candidates: readonly T[], facts: (c: T) => FileFacts): Promise<T | null> {
  let best: T | null = null;
  let bestScore = -1;
  for (const c of candidates) {
    const score = await likeness(meta, facts(c));
    if (score === 4) return c;
    if (score !== null && score > bestScore) { best = c; bestScore = score; }
  }
  return best;
}

/** A renamed photo: among `sameSize` (files with its byte size), the one
 *  with its capture time, or, when it has none, its pixel size. */
export async function findRenamed<T>(meta: PhotoMeta, sameSize: readonly T[], facts: (c: T) => FileFacts): Promise<T | null> {
  for (const c of sameSize) {
    const f = facts(c);
    if (meta.taken) {
      if ((await f.taken()) === meta.taken) return c;
    } else if (meta.width && meta.height) {
      const d = await f.dims();
      if (d && d[0] === meta.width && d[1] === meta.height) return c;
    }
  }
  return null;
}
