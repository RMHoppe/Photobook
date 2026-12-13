// image-drop.ts — Reading image drags (sidebar tiles or OS files) from a DataTransfer.
//
// Sidebar tiles tag their drag with IMAGE_DRAG_MIME so drop targets can tell
// an image drag from other drags (e.g. a spread-thumbnail reorder) during
// `dragover`, when only the types — not the data — are readable.

import { isImageName } from './constants.js';

/** Drag type set by sidebar image tiles; the payload is a JSON array of image ids. */
export const IMAGE_DRAG_MIME = 'application/x-photobook-images';

export type ImageDropPayload =
  | { kind: 'ids'; ids: string[] }
  | { kind: 'files'; files: File[] };

/** Where images dropped on the footer go: new spreads before spread `at`, or
 *  a re-flow of spread `spread` (its photos + the dropped ones). */
export type ImageDropTarget =
  | { kind: 'insert'; at: number }
  | { kind: 'reflow'; spread: number };

/** True when the drag carries images (readable during dragover). */
export function isImageDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return dt.types.includes(IMAGE_DRAG_MIME) || dt.types.includes('Files');
}

/** Extract the dropped images. Call synchronously inside the `drop` handler —
 *  the DataTransfer is emptied once the event returns. */
export function readImageDrop(dt: DataTransfer | null): ImageDropPayload | null {
  if (!dt) return null;
  const raw = dt.getData(IMAGE_DRAG_MIME) || dt.getData('text/plain');
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return { kind: 'ids', ids: parsed.map(String) };
    } catch { /* not JSON — a bare id */ }
    return { kind: 'ids', ids: [raw] };
  }
  // The same rule as a folder scan: by extension, the formats the app decodes.
  // An image/* MIME type alone would let HEIC, TIFF or BMP through, which no
  // folder ever shows and the decoder can't read.
  const files = Array.from(dt.files).filter(f => isImageName(f.name));
  return files.length > 0 ? { kind: 'files', files } : null;
}
