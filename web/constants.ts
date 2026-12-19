// constants.ts — Shared UI constants for the photobook editor.

/** Padding around the spread on the canvas (px). */
export const PAD = 24;

/** Height/width of the ruler strip (px). Must match --ruler-size in CSS. */
export const RULER_SIZE = 18;

/** Sentinel node ID meaning "no selection" (matches Rust NULL_ROOM = u32::MAX). */
export const NULL_ID = 0xFFFFFFFF;

/** Minimum canvas zoom level. */
export const ZOOM_MIN = 0.1;

/** Maximum canvas zoom level. */
export const ZOOM_MAX = 4.0;

/** Maximum side length for proxy (downsampled) images used on canvas. */
export const PROXY_MAX_PX = 800;

/** Maximum side length for small proxies: sidebar tiles, footer thumbnails,
 *  and the canvas until a photo's proxy arrives. A HEIC's comes from its
 *  embedded thumbnail (320 px on iPhones), so it needs no full decode. */
export const SMALL_PROXY_MAX_PX = 320;

/** Maximum side length for sidebar grid thumbnails (smaller than canvas proxy). */
export const THUMB_MAX_PX = 160;

/** JPEG quality for proxy images. */
export const PROXY_QUALITY = 0.85;

/** Maximum concurrent image decodes (createImageBitmap calls). */
export const DECODE_CONCURRENCY = 4;

/** Most nested workers decode-worker.ts shares a HEIC's tiles across when
 *  libheif decodes it (hardware threads − 2, at least 2): ~0.8 s for a 12 MP
 *  photo in one worker, ~0.25 s in four. */
export const HEIC_TILE_WORKERS_MAX = 4;

/** Image file extensions recognised by the sidebar and image-loader modal.
 *  HEIC/HEIF are decoded by heic.ts, CR2/CR3 (Canon RAW) are read as the
 *  JPEG inside them (raw.ts), the rest by the browser. */
export const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif', '.cr2', '.cr3'] as const;

/** File name of an image id (a relative or absolute path, `/` or `\\`). */
export function imageName(id: string): string {
  return id.split(/[\\/]/).at(-1) || id;
}

/** An image id or path in the form to compare it in: Unicode NFC. macOS
 *  often writes names decomposed ("u" + U+0308 for "ü") while Windows and
 *  the cloud drives list them composed, so a project made on a Mac names its
 *  photos differently from the same folder seen elsewhere. Only for matching:
 *  ids are stored as they came. */
export function imagePathKey(path: string): string {
  return path.normalize('NFC');
}

/** True when `name` has one of IMAGE_EXTS, the formats the app decodes. */
export function isImageName(name: string): boolean {
  const lower = name.toLowerCase();
  return IMAGE_EXTS.some(ext => lower.endsWith(ext));
}

/** Delay before an edited panel or tool-dialog field is applied. */
export const EDIT_DEBOUNCE_MS = 150;

/** Byte budget for the canvas decoded-image cache (LRU-evicted). */
export const CANVAS_IMAGE_BUDGET_BYTES = 192 * 1024 * 1024;

/** Byte budget for the sidebar proxy-bitmap cache (LRU-evicted). */
export const PROXY_CACHE_BUDGET_BYTES = 128 * 1024 * 1024;

/** Byte budget for the small-proxy cache (~300 photos at 320 × 240). */
export const SMALL_PROXY_CACHE_BUDGET_BYTES = 96 * 1024 * 1024;

/** Byte budget for the sidebar raw-file-buffer cache (LRU-evicted; refilled from disk on miss). */
export const BUFFER_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;
