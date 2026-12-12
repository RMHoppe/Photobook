// fonts.ts — font bytes for the editor's Rust font registry.
//
// Text is laid out in Rust from registered font files, and the PDF embeds the
// same files, so the canvas must draw with them too:
//   - the bundled Noto Sans (web/fonts/) is registered at startup, both with
//     the editor and with the page via the FontFace API;
//   - a face a text element uses that has no bytes yet is fetched lazily from
//     the Local Font Access API (ensureDocumentFonts) and registered; until
//     then, and whenever it is unavailable, the text falls back to Noto Sans.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import { getMissingFontFaces, registerFont } from './wasm-bridge.js';

/** The bundled default family (also Rust's `DEFAULT_FAMILY`). */
export const DEFAULT_FONT_FAMILY = 'Noto Sans';

const BUNDLED_FACES = [
  { bold: false, italic: false, file: 'NotoSans-Regular.ttf' },
  { bold: true,  italic: false, file: 'NotoSans-Bold.ttf' },
  { bold: false, italic: true,  file: 'NotoSans-Italic.ttf' },
  { bold: true,  italic: true,  file: 'NotoSans-BoldItalic.ttf' },
];

/** A font file registered with the editor; export hands these to the worker. */
export interface RegisteredFont {
  family: string;
  bold: boolean;
  italic: boolean;
  buffer: ArrayBuffer;
}

const fontKey = (family: string, bold: boolean, italic: boolean) =>
  `${family}:${bold ? 1 : 0}:${italic ? 1 : 0}`;

const _registered = new Map<string, RegisteredFont>();
// One fetch per missing face; failed attempts stay here (so redraws don't
// retry them) until the local font list is reloaded.
const _fetches = new Map<string, Promise<boolean>>();

function register(
  editor: PhotobookEditor, family: string, bold: boolean, italic: boolean, buffer: ArrayBuffer,
): boolean {
  if (!registerFont(editor, family, bold, italic, new Uint8Array(buffer))) return false;
  _registered.set(fontKey(family, bold, italic), { family, bold, italic, buffer });
  return true;
}

/** Fetch the bundled Noto Sans faces and register them with the canvas and
 *  the editor. Resolves false if any face failed to load. */
export async function loadBundledFonts(editor: PhotobookEditor): Promise<boolean> {
  const results = await Promise.all(BUNDLED_FACES.map(async face => {
    if (_registered.has(fontKey(DEFAULT_FONT_FAMILY, face.bold, face.italic))) return true;
    try {
      const res = await fetch(new URL(`./fonts/${face.file}`, import.meta.url));
      if (!res.ok) return false;
      const buffer = await res.arrayBuffer();
      const ff = new FontFace(DEFAULT_FONT_FAMILY, buffer.slice(0), {
        weight: face.bold ? 'bold' : 'normal',
        style: face.italic ? 'italic' : 'normal',
      });
      await ff.load();
      document.fonts.add(ff);
      return register(editor, DEFAULT_FONT_FAMILY, face.bold, face.italic, buffer);
    } catch {
      return false;
    }
  }));
  return results.every(Boolean);
}

/**
 * Register bytes for every face the document uses that has none yet, from
 * the local fonts discovered so far. Resolves true if anything new was
 * registered, so the caller should redraw (the text re-lays out).
 */
export async function ensureDocumentFonts(editor: PhotobookEditor): Promise<boolean> {
  const jobs = getMissingFontFaces(editor).map(f => {
    const key = fontKey(f.family, f.bold, f.italic);
    let job = _fetches.get(key);
    if (!job) {
      job = getFontBytes(f.family, f.bold, f.italic)
        .then(buf => buf !== null && register(editor, f.family, f.bold, f.italic, buf))
        .catch(() => false);
      _fetches.set(key, job);
    }
    return job;
  });
  if (jobs.length === 0) return false;
  return (await Promise.all(jobs)).some(Boolean);
}

/** Every registered font, for the export worker. Throws if the bundled
 *  fallback is missing: the PDF would have no embeddable font for text. */
export async function collectExportFonts(editor: PhotobookEditor): Promise<RegisteredFont[]> {
  await ensureDocumentFonts(editor);
  if (!_registered.has(fontKey(DEFAULT_FONT_FAMILY, false, false))) {
    await loadBundledFonts(editor);
  }
  if (!_registered.has(fontKey(DEFAULT_FONT_FAMILY, false, false))) {
    throw new Error(`the bundled font ${DEFAULT_FONT_FAMILY} could not be loaded`);
  }
  return [..._registered.values()];
}

// Minimal interface for the Local Font Access API (Chrome 103+).
interface FontData {
  readonly family: string;
  readonly fullName: string;
  readonly postscriptName: string;
  readonly style: string;
  blob(): Promise<Blob>;
}

declare global {
  interface Window {
    queryLocalFonts?(options?: { postscriptNames?: string[] }): Promise<FontData[]>;
  }
}

// Indexed by family name → list of faces.
let _fontsByFamily: Map<string, FontData[]> = new Map();

// Byte cache: postscriptName → ArrayBuffer.
const _fontBytes: Map<string, ArrayBuffer> = new Map();

/** Returns sorted unique family names, or [] if the API is unavailable / denied. */
export async function loadLocalFonts(): Promise<string[]> {
  if (typeof window.queryLocalFonts !== 'function') return [];
  let faces: FontData[];
  try {
    faces = await window.queryLocalFonts();
  } catch {
    // User denied permission or API threw.
    return [];
  }

  indexFaces(faces);
  return [..._fontsByFamily.keys()].sort((a, b) => a.localeCompare(b));
}

function indexFaces(faces: FontData[]): void {
  _fontsByFamily = new Map();
  for (const face of faces) {
    const list = _fontsByFamily.get(face.family) ?? [];
    list.push(face);
    _fontsByFamily.set(face.family, list);
  }
  // Faces that failed before may be available now.
  _fetches.clear();
}

/** True if the Local Font Access API is supported in this browser. */
export function localFontsSupported(): boolean {
  return typeof window.queryLocalFonts === 'function';
}

export type FontLoadErrorCode = 'not_supported' | 'denied';

export interface FontLoadResult {
  families: string[];
  error: FontLoadErrorCode | null;
}

/**
 * Like loadLocalFonts() but returns an error code instead of silently returning [].
 * Use this when you need to distinguish "not supported" from "denied".
 */
export async function tryLoadLocalFonts(): Promise<FontLoadResult> {
  if (typeof window.queryLocalFonts !== 'function') {
    return { families: [], error: 'not_supported' };
  }
  let faces: FontData[];
  try {
    faces = await window.queryLocalFonts();
  } catch {
    return { families: [], error: 'denied' };
  }
  indexFaces(faces);
  return { families: [..._fontsByFamily.keys()].sort((a, b) => a.localeCompare(b)), error: null };
}

/**
 * Return the raw TTF/OTF bytes for the best-matching face of `family`.
 * Returns null if the family was not discovered or the blob read fails.
 */
export async function getFontBytes(
  family: string,
  bold: boolean,
  italic: boolean,
): Promise<ArrayBuffer | null> {
  const faces = _fontsByFamily.get(family);
  if (!faces || faces.length === 0) return null;

  // Score each face by how well its style string matches bold/italic.
  const score = (f: FontData): number => {
    const s = f.style.toLowerCase();
    const hasBold   = s.includes('bold')   || s.includes('heavy') || s.includes('black');
    const hasItalic = s.includes('italic') || s.includes('oblique');
    return (hasBold === bold ? 2 : 0) + (hasItalic === italic ? 1 : 0);
  };
  const best = faces.reduce((a, b) => (score(a) >= score(b) ? a : b));

  const cached = _fontBytes.get(best.postscriptName);
  if (cached) return cached;

  try {
    const blob = await best.blob();
    const buf = await blob.arrayBuffer();
    _fontBytes.set(best.postscriptName, buf);
    return buf;
  } catch {
    return null;
  }
}
