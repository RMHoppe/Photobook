// main.ts — App bootstrap: initialises Wasm and wires all UI modules together.

import init, { PhotobookEditor, init_panic_hook } from './pkg/photobook_core.js';
import './num-input.js';
import { CanvasRenderer } from './canvas.js';
import { ImageSidebar } from './sidebar-left.js';
import { PhotoPreview } from './photo-preview.js';
import { BoxModelEditor, DividerPanel, ProjectSettingsPanel, SpreadSettingsPanel, TextElementEditor, SidebarPhotoInfoPanel, FrameImagePanel } from './sidebar-right.js';
import type { ProjectSettingsData, SpreadSettingsData } from './sidebar-right.js';
import { Footer } from './footer.js';
import { NULL_ID, ZOOM_MIN, ZOOM_MAX } from './constants.js';
import { confirmDialog, type ConfirmButton } from './utils.js';
import { idleMode, cutToolMode, textPlaceMode, dividerDragMode, getSelectedTwinEdgeId, setSwapToolActive, setNewFrameToolActive, getSwapMark, setSwapMark, swapSourceOverlay, dropTargetAt, showDropPreview, setMarginAutoBorder, setBgAdjustActive, isBgAdjustActive } from './interaction.js';
import type { InteractionMode, ModeState, InteractionContext } from './interaction.js';
import { getSpreadInfo, getSpreadsInfo, getTextElements, addTextElement, deleteTextElement, updateTextElement, getAllSelected, getPageSizeMm, getExportSettings, getPreflightReport, getUsedImageIds, getBoxModel, splitFaceForMultiDrop, getRenderList, getFrameTransform, getSelectedSegmentHalfGaps, getEdgePairHalfGaps, setSelectedSegmentHalfGapAAxis, setSelectedSegmentHalfGapBAxis, setSelectionOuterMargins, setSelectionInnerGaps, clearSelectionGaps, selectionHasTransformations, getBoundaryChainGap, isSelectedSegmentBoundary, getInnerEdgeOffsets, setSelectionOuterMarginsAndAdjust, getSelectionOuterMargins, copySelectedLayout, getLayoutPasteError, pasteLayout, getFrameImageInfo, insertAutoLayoutSpreads, reflowAutoLayoutSpread, planImageIds, getSpreadSpacing, getLayoutPages, getPageLayout, pageLayoutDropPreview, applyPageLayout, applyFrameOps, getBgImages, getImageTransform, setImageTransform, getPageNumbers, getDefaultPageNumbers, setPageNumbers, importSpreads, renameImageIds, getInteriorPageCount, getPageRuleMax, type PageLayoutRequest} from './wasm-bridge.js';
import type { Overlays, PreflightIssue, MarginInsets, ImageTarget, PreflightRules } from './types.js';
import { isSinglePageKind } from './types.js';
import { getPrintShopSpec, printShopOptionsHtml, specRules } from './print-shop-specs.js';
import { OuterMarginDialog } from './outer-margin-dialog.js';
import { InnerGapDialog } from './inner-gap-dialog.js';
import { MarginEditDialog, type MarginEditSettings } from './margin-edit-dialog.js';
import type { InnerGaps } from './types.js';
import type { Sides } from './margin-mode-controller.js';
import { loadLocalFonts, localFontsSupported, tryLoadLocalFonts, loadBundledFonts, ensureDocumentFonts, DEFAULT_FONT_FAMILY } from './fonts.js';
import { UndoManager } from './undo.js';
import { trackFieldEdits, lastFieldEdit } from './ui-fields.js';
import { InlineEditor } from './inline-editor.js';
import { exportPdf } from './export.js';
import { DocsPanel } from './docs-panel.js';
import { saveProject, openProject, readProject, parseProject, writeProjectFile, serializeProject, filePermission, canWriteFiles } from './project-io.js';
import { readAutosave, writeAutosave, clearAutosave, requestPersistentStorage, recentFolders, rememberFolder, projectFolder, rememberProjectFolder, projectExtraFolders, rememberProjectExtraFolders, folderPermission, readPrefs, writePrefs, recentProjects, rememberProject, forgetProject, readLastOpened, writeLastOpened } from './persist.js';
import type { ExtraPhotoFolder, RecentProject } from './persist.js';
import { OrderDialog } from './pod/order-dialog.js';
import { backupProjectFile, canBackupProjects, connectDesktop, desktop, desktopImageId, droppedImageId, imageHandlesForIds, readProjectBackup, showDesktopDocument } from './desktop.js';
import { getOrderTarget } from './pod/registry.js';
import { PAGE_FORMAT_GROUPS } from './sidebar-project-settings.js';
import { ImageLoaderModal } from './image-loader-modal.js';
import { photoMeta, type PhotoMetaMap } from './photo-meta.js';
import { RandomizeDialog } from './randomize-dialog.js';
import { RandomizeLayoutDialog } from './randomize-layout-dialog.js';
import { showToast } from './toast.js';
import { AutoLayoutDialog } from './auto-layout-dialog.js';
import { readImageDrop, type ImageDropPayload, type ImageDropTarget } from './image-drop.js';
import type { AutoLayoutPlan, FrameField, LayoutPageSide } from './types.js';
import { LayoutBrowser, type LayoutDrag } from './sidebar-layouts.js';
import { LAYOUT_DRAG_MIME } from './layout-library.js';
import { ExportDialog } from './export-dialog.js';
import { ImportSpreadsDialog } from './import-spreads-dialog.js';
import { extraFolderOf, findInExtraFolders, type SourcePhotos } from './photo-folders.js';

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

const _wasmLoadingOverlay = document.getElementById('wasm-loading') as HTMLElement;
const _wasmLoadingBar = document.getElementById('wasm-loading-bar') as HTMLElement;
const _wasmLoadingPct = document.getElementById('wasm-loading-pct') as HTMLElement;

function _setWasmProgress(pct: number): void {
  _wasmLoadingBar.style.width = pct + '%';
  _wasmLoadingPct.textContent = Math.round(pct) + '%';
}

{
  const wasmUrl = new URL('./pkg/photobook_core_bg.wasm', import.meta.url);
  const res = await fetch(wasmUrl);
  // content-length is the compressed size; if content-encoding is set the
  // decompressed chunks will exceed it, making percentage nonsensical.
  const compressed = res.headers.has('content-encoding');
  const total = compressed ? 0 : parseInt(res.headers.get('content-length') ?? '0', 10);
  if (compressed) {
    _wasmLoadingBar.classList.add('wasm-loading-bar--indeterminate');
    _wasmLoadingPct.style.visibility = 'hidden';
  }
  let loaded = 0;

  const tracked = new ReadableStream<Uint8Array>({
    start(controller) {
      const reader = res.body!.getReader();
      function pump(): void {
        reader.read().then(({ done, value }) => {
          if (done) { controller.close(); return; }
          loaded += value.byteLength;
          if (total > 0) _setWasmProgress((loaded / total) * 100);
          controller.enqueue(value);
          pump();
        }).catch((err: unknown) => controller.error(err));
      }
      pump();
    }
  });

  await init(new Response(tracked, { headers: res.headers }));
}

_wasmLoadingOverlay.remove();
init_panic_hook();

// Global error boundary — surface uncaught errors/rejections as a toast instead
// of failing silently. A Rust panic poisons the WASM instance (every later call
// throws "unreachable"); detect that case and prompt a reload-with-recovery.
let wasmPoisoned = false;
function reportUncaught(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  const poisoned = /unreachable|recursive use of an object|null pointer passed to rust/i.test(msg);
  if (poisoned && !wasmPoisoned) {
    wasmPoisoned = true;
    showToast('The editor hit an internal error and must be reloaded. Save your project first if you can.', 'error');
  } else if (!poisoned) {
    showToast('Unexpected error: ' + msg, 'error');
  }
}
window.addEventListener('error', (e) => reportUncaught(e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => reportUncaught(e.reason));

const editor = new PhotobookEditor(297, 210, 3);

// Text is laid out from registered font files; Noto Sans is the bundled
// default and the fallback for every family without bytes. Load it before the
// first draw so text doesn't re-flow once it arrives.
if (!await loadBundledFonts(editor)) {
  showToast(`The default font ${DEFAULT_FONT_FAMILY} failed to load; text may look wrong and PDF export will fail.`, 'error');
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

const canvasEl = document.getElementById('main-canvas') as HTMLCanvasElement;
const renderer = new CanvasRenderer(canvasEl, () => redraw());

const overlays: Overlays = { marqueeRect: null, splitPreview: null, swapOverlay: null, imageDropPreview: null };



function fitCanvas(): void {
  const area = document.getElementById('canvas-center')!;
  renderer.resize(area.clientWidth, area.clientHeight);
  redraw();
}

/** The fullscreen preview's renderer (created on first open) and whether it is shown. */
let previewRenderer: CanvasRenderer | null = null;
let previewActive = false;

function redraw(): void {
  overlays.swapOverlay = swapSourceOverlay(editor);
  renderer.draw(editor, overlays);
  // Photos arriving (and other redraws) must reach the preview too.
  if (previewActive) renderPreview();
  footer.update(editor, renderer);
  scheduleAutosave();
  noteDocumentChange();
  // Fetch local fonts the text uses lazily; registering one re-lays out text.
  void ensureDocumentFonts(editor).then(changed => { if (changed) redraw(); });
}

function commit(): void {
  refreshBoxModel();
  redraw();
}

// ---------------------------------------------------------------------------
// Autosave. Debounced off redraw(): every edit ends in a redraw, and the
// no-change guards make navigation-only redraws free. Two targets:
//  - IndexedDB, always: crash/close recovery offered on the start screen.
//  - The open .photobook file, when the browser can write it again
//    (File System Access API) and "save automatically" is on.
// ---------------------------------------------------------------------------

let _lastAutosaveJson = '';
/** photoMeta.revision of the last autosave record. */
let _lastAutosaveMetaRev = -1;
let _autosaveTimer: number | undefined;
/** Project name: the last saved or opened file's name without extension. */
let lastSaveName = 'project';
/** True once the project has a name of its own (opened from or saved to a
 *  file): Save then saves straight away instead of asking for a name. */
let projectNamed = false;
/** The .photobook file Save writes to without a picker (null: none yet, or a
 *  browser that can only download). */
let projectFile: FileSystemFileHandle | null = null;
/** The document as last written to a file or read from one. null = unknown
 *  (a restored session), which counts as unsaved. */
let savedJson: string | null = null;
/** photoMeta.revision last written to the project file (or read from it).
 *  New photo details are written with the next autosave but don't count as
 *  unsaved changes: they describe the photo files, not the book. */
let savedMetaRev = -1;
/** Set when the file can't be written without a user gesture (permission
 *  lapsed after a reload) or the last write failed; Save resumes it. */
let fileAutosavePaused = false;
/** Autosave writes the project file only after the user saved it in this
 *  session (Save, Save As): opening or restoring a project and editing it
 *  (relinking photos included) leaves the file as it is until Save, so the
 *  changes can still be dropped. Until then they are kept in the browser's
 *  recovery copy (IndexedDB) only. */
let fileAutosaveArmed = false;
/** The open project as it was read from its file, for Revert to Last
 *  Opened (also kept in IndexedDB, see persist.ts `LastOpened`). Null for a
 *  new book, or a restored session whose file has no record here. */
let lastOpened: { json: string; photos?: PhotoMetaMap; opened: number } | null = null;
/** Desktop app: copy the project file to "<file>.bak" before the first write
 *  of this session (set on Open and Restore, cleared once done or on Save As
 *  to another file), so the project as it was opened stays on disk. */
let backupBeforeWrite = false;
/** File writes run one after another (createWritable swap files). */
let _fileWrites: Promise<unknown> = Promise.resolve();

const saveStatusEl = document.getElementById('save-status')!;
const docNameEl = document.getElementById('doc-name')!;
const saveStateBtn = document.getElementById('save-state-btn')!;
const saveStateIconEl = document.getElementById('save-state-icon')!;
const savePopoverText = document.getElementById('save-popover-text')!;
const startScreenEl = document.getElementById('start-screen')!;
// The browser build points to the desktop app's downloads; the app itself doesn't.
document.getElementById('start-desktop')!.hidden = desktop !== null;

/** Editor revision the save icon last checked, and whether it shows changes. */
let _statusRevision = -1;
let _statusDirty = false;

/** Show an edit in the save icon right away, not only when the autosave
 *  debounce ends. Free while the revision is unchanged (hover, navigation
 *  redraws); serialises the document once per clean → changed transition,
 *  and not at all while changes are already shown (flushAutosave settles
 *  the state after writing). */
function noteDocumentChange(): void {
  const rev = editor.revision();
  if (rev === _statusRevision) return;
  _statusRevision = rev;
  if (_statusDirty) return;
  const json = editor.save_state();
  if (json !== savedJson) updateSaveStatus(json);
}

function autosaveToFileEnabled(): boolean {
  return readPrefs().autosaveToFile !== false;
}

function scheduleAutosave(): void {
  clearTimeout(_autosaveTimer);
  _autosaveTimer = window.setTimeout(flushAutosave, 2000);
}

/** Write pending changes now (debounce end, tab hidden, page closing). */
function flushAutosave(): void {
  clearTimeout(_autosaveTimer);
  const json = editor.save_state();
  if (json !== _lastAutosaveJson || photoMeta.revision !== _lastAutosaveMetaRev) {
    _lastAutosaveJson = json;
    _lastAutosaveMetaRev = photoMeta.revision;
    void writeAutosave(json, projectNamed ? lastSaveName : '', projectFile, projectPhotoMeta());
  }
  if (projectFile && autosaveToFileEnabled() && fileAutosaveArmed && !fileAutosavePaused
      && (json !== savedJson || photoMeta.revision !== savedMetaRev)) {
    void autosaveFile(projectFile, json === savedJson);
  }
  updateSaveStatus(json);
  void refreshPhotoMeta();
}

/** The `photos` field for the project's used photos (photo-meta.ts). */
function projectPhotoMeta(): PhotoMetaMap | undefined {
  return photoMeta.forIds(getUsedImageIds(editor));
}

let _photoMetaRunning = false;
let _photoMetaAgain = false;

/** Read byte size, pixel size and capture time of every used photo that is
 *  available and not read yet this session, two at a time in the background;
 *  new details reach the project file with the next autosave. The pixel sizes
 *  also go to the editor for the low-DPI badges and preflight. */
async function refreshPhotoMeta(): Promise<void> {
  if (_photoMetaRunning) { _photoMetaAgain = true; return; }
  _photoMetaRunning = true;
  const rev = photoMeta.revision;
  let sized = 0;
  try {
    do {
      _photoMetaAgain = false;
      const available = new Set(sidebar.loadedImageIds());
      const ids = [...getUsedImageIds(editor)].filter(id => available.has(id) && !photoMeta.isChecked(id));
      let next = 0;
      const run = async (): Promise<void> => {
        while (next < ids.length) {
          const id = ids[next++];
          const meta = await sidebar.readPhotoMeta(id).catch(() => null);
          if (!meta) continue;
          photoMeta.record(id, meta);
          if (meta.width && meta.height) {
            editor.register_image_size(id, meta.width, meta.height);
            sized++;
          }
        }
      };
      await Promise.all([run(), run()]);
    } while (_photoMetaAgain); // photos that became available during the run
  } finally {
    _photoMetaRunning = false;
  }
  if (sized > 0) renderer.draw(editor, overlays); // low-DPI badges; not a document change
  if (photoMeta.revision !== rev) scheduleAutosave();
}

/** Give the editor the pixel sizes the project file remembers for its
 *  photos, so low-DPI badges and preflight work before the photos are read
 *  (or even linked). Reading a photo replaces its size (refreshPhotoMeta). */
function registerRememberedImageSizes(): void {
  for (const id of getUsedImageIds(editor)) {
    const m = photoMeta.get(id);
    if (m?.width && m.height) editor.register_image_size(id, m.width, m.height);
  }
}

/** Before preflight: the pixel size of every available used photo, so no
 *  low-DPI photo is missed because its size wasn't read yet. */
async function ensureUsedImageSizes(): Promise<void> {
  const available = new Set(sidebar.loadedImageIds());
  await registerImageSizes([...getUsedImageIds(editor)].filter(id => available.has(id)));
}

/** Autosave to the project file, if the permission is still granted (no
 *  prompt: autosave runs outside user gestures). Only new photo details
 *  (`metaOnly`) wait quietly for a write that has permission. */
async function autosaveFile(file: FileSystemFileHandle, metaOnly = false): Promise<void> {
  if (!(await filePermission(file, false))) {
    if (file === projectFile && !metaOnly) {
      fileAutosavePaused = true;
      updateSaveStatus();
      askWritePermissionOnNextGesture(file);
    }
    return;
  }
  await writeToFile(file, true);
}

/** Files we already asked write permission for on a gesture (ask once per
 *  file: a denial leaves autosave paused until Save, no nagging). */
const _writePermissionAsked = new WeakSet<FileSystemFileHandle>();

/** A file opened with the open picker is read-only, and a reload drops write
 *  access too. The permission prompt needs a user gesture, which autosave
 *  never runs in, so ask on the user's next click or key press and resume. */
function askWritePermissionOnNextGesture(file: FileSystemFileHandle): void {
  if (_writePermissionAsked.has(file)) return;
  _writePermissionAsked.add(file);
  const ask = (): void => {
    document.removeEventListener('pointerup', ask, true);
    document.removeEventListener('keyup', ask, true);
    if (file !== projectFile) return;
    void filePermission(file, true).then((granted) => {
      if (!granted || file !== projectFile) return;
      fileAutosavePaused = false;
      flushAutosave();
    });
  };
  document.addEventListener('pointerup', ask, true);
  document.addEventListener('keyup', ask, true);
}

/** Write the current document to `file` (queued behind earlier writes).
 *  Returns false when the write failed or a different project was opened. */
function writeToFile(file: FileSystemFileHandle, quiet: boolean): Promise<boolean> {
  const run = _fileWrites.then(async () => {
    if (file !== projectFile) return false;
    const json = editor.save_state();
    const metaRev = photoMeta.revision;
    if (quiet && json === savedJson && metaRev === savedMetaRev) return true; // an earlier queued write covered it
    if (backupBeforeWrite) {
      backupBeforeWrite = false;
      if (await backupProjectFile(file)) console.info(`[save] ${file.name} backed up to ${file.name}.bak`);
    }
    try {
      await writeProjectFile(file, serializeProject(json, projectPhotoMeta()));
      if (file === projectFile) {
        savedJson = json;
        savedMetaRev = metaRev;
        fileAutosavePaused = false;
        if (!quiet) fileAutosaveArmed = true; // saved by the user: autosave may follow
      }
      return true;
    } catch (e) {
      console.warn('Saving the project file failed:', e);
      if (file === projectFile) {
        fileAutosavePaused = true;
        showToast(`Could not save “${file.name}”. Press Save to try again.`, 'error');
      }
      return false;
    } finally {
      updateSaveStatus();
    }
  });
  _fileWrites = run;
  return run;
}

/** Toolbar document chip: the project's name and its save state (saved,
 *  saving, paused, unsaved or not yet saved) as an icon; the full sentence
 *  is in the icon's popover and tooltip and, for screen readers, in a live
 *  region. */
function updateSaveStatus(json = editor.save_state()): void {
  const dirty = json !== savedJson;
  _statusDirty = dirty;
  const fileName = projectFile?.name ?? '';
  const auto = projectFile !== null && autosaveToFileEnabled() && fileAutosaveArmed;
  let text = '';
  let detail = '';
  let icon = '';
  if (projectFile && !dirty) {
    text = 'Saved';
    detail = `All changes are saved to ${fileName}`;
    icon = 'ti-circle-check';
  } else if (dirty && auto && !fileAutosavePaused) {
    text = 'Saving…';
    detail = `Changes are saved to ${fileName} automatically`;
    icon = 'ti-loader-2 ti-spin';
  } else if (dirty && auto) {
    text = 'Autosave paused';
    detail = `Press Save (Ctrl+S) to save to ${fileName} and resume saving automatically`;
    icon = 'ti-alert-circle';
  } else if (dirty) {
    text = projectFile ? 'Unsaved changes' : 'Not saved to a file';
    detail = projectFile
      ? `Press Save (Ctrl+S) to save to ${fileName}${autosaveToFileEnabled() ? ' and save later changes automatically' : ''}`
      : 'Changes are kept in this browser for recovery. Press Save to save a project file.';
    icon = 'ti-circle-dot';
  } else {
    text = 'Not saved to a file yet';
    detail = 'Press Save (Ctrl+S) to save a project file.';
    icon = 'ti-circle-dashed';
  }
  const name = projectFile ? projectFile.name.replace(/\.(photobook|json)$/i, '')
    : projectNamed ? lastSaveName : '';
  docNameEl.textContent = name || 'Untitled';
  docNameEl.toggleAttribute('data-unnamed', !name);
  saveStateIconEl.className = `doc-state ti ${icon}`;
  saveStateIconEl.dataset.state = !dirty || (auto && !fileAutosavePaused) ? 'ok' : 'dirty';
  saveStatusEl.textContent = dirty || projectFile ? text : '';
  saveStateBtn.title = text;
  savePopoverText.textContent = `${text}. ${detail}`;
  showDesktopDocument(projectFile, dirty);
}

/** The current document now belongs to `file` (after Save As, Open, New,
 *  Restore). `json` is the document as in the file; null = unknown.
 *  `name` null = an unnamed project (Save asks for a name). `saved`: the
 *  user just saved it there (Save As), so autosave may write the file. */
function setProjectFile(file: FileSystemFileHandle | null, json: string | null, name: string | null, saved = false): void {
  projectFile = file;
  fileAutosaveArmed = saved;
  backupBeforeWrite = file !== null && !saved; // opened or restored: keep the file as it was
  if (file === null) lastOpened = null;
  refreshRevertButton();
  savedJson = json;
  savedMetaRev = json === null ? -1 : photoMeta.revision;
  lastSaveName = name ?? 'project';
  projectNamed = name !== null;
  fileAutosavePaused = false;
  // Store a new file handle with the recovery copy right away.
  if (file) _lastAutosaveJson = '';
  flushAutosave();
  if (file) void rememberProject(file).then(refreshRecentProjects);
  else refreshRecentProjects();
}

// Write pending changes when the tab is hidden or closed, and warn before
// closing with changes not saved to a file.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushAutosave();
});
window.addEventListener('pagehide', () => flushAutosave());
window.addEventListener('beforeunload', (e) => {
  flushAutosave();
  if (editor.save_state() !== savedJson) {
    e.preventDefault();
    e.returnValue = ''; // older Chromium needs this to show the dialog
  }
});
requestPersistentStorage();

// Coalesce high-frequency redraws (mousemove, resize) into one per animation
// frame so we never render more than once per repaint.
let _redrawScheduled = false;
function scheduleRedraw(): void {
  if (_redrawScheduled) return;
  _redrawScheduled = true;
  requestAnimationFrame(() => { _redrawScheduled = false; redraw(); });
}

let _resizeScheduled = false;
window.addEventListener('resize', () => {
  if (_resizeScheduled) return;
  _resizeScheduled = true;
  requestAnimationFrame(() => {
    _resizeScheduled = false;
    fitCanvas();
    if (previewActive) { resizePreviewCanvas(); renderPreview(); }
  });
});

/** The editable layout window in canvas px (one page on endpaper spreads). */
function spreadRect() {
  return renderer.layoutWindow(getSpreadInfo(editor)).layout;
}

// ---------------------------------------------------------------------------
// Image sidebar
// ---------------------------------------------------------------------------

const sidebar = new ImageSidebar(
  document.getElementById('image-grid')!,
  document.getElementById('folder-breadcrumb')!,
  // onPhotoSelect: cache proxies for all selected images and show photo panel.
  (ids) => {
    for (const id of ids) {
      const proxy = sidebar.getProxy(id);
      if (proxy) renderer.cacheImage(id, proxy);
    }
    if (ids.size > 0) {
      editor.select_face(NULL_ID);
      renderer.selectedTextIds.clear();
      redraw();
    }
    refreshBoxModel();
  },
  // onSmallProxyReady: a tile's small proxy was decoded: footer thumbnails
  // waiting for it and the canvas (stand-in) can draw it; also refresh the
  // photo panel if this image is currently selected.
  (id) => {
    footer.imageArrived(id);
    if (sidebar.getSelectedIds().has(id)) refreshBoxModel();
    scheduleRedraw();
  },
);

// The sidebar and the canvas cache share proxy bitmaps but evict on their
// own: a bitmap is closed (GPU memory released at once, not at GC) when the
// last of the two drops it. The canvas keeps the photos it draws even when
// browsing the sidebar churns its cache.
sidebar.onBitmapEvicted = (id, bitmap) => {
  if (renderer.imageCache.peek(id) !== bitmap) bitmap.close();
};
renderer.onImageEvicted = (id, img) => {
  if (img instanceof ImageBitmap && !sidebar.holdsProxy(id, img)) img.close();
};

// Photos load on demand in two sizes, a few at a time, the latest urgent
// request first. The canvas and the previews need a photo's proxy (800 px,
// `request`); footer thumbnails need only its small proxy (320 px,
// `requestSmall`), which the canvas also draws until the proxy arrives, so
// every request for a proxy asks for the small one too. Small proxies are
// cheap, and a HEIC's comes from its embedded thumbnail instead of a ~1 s
// decode (proxy-decode.ts). A photo that can't load (file missing) is retried
// only after a while, so a missing file doesn't loop, or as soon as new photos
// become available (`retryFailed`). While the canvas waits for proxies, a
// small indicator over it counts them.
const imageLoader = (() => {
  // Proxies decode in a worker; leave a core or two for the main thread.
  const LOAD_CONCURRENCY = Math.max(3, Math.min(6, (navigator.hardwareConcurrency || 4) - 2));
  const SMALL_CONCURRENCY = 3;
  const RETRY_MS = 10_000;
  /** A batch shorter than this shows no indicator. */
  const SHOW_AFTER_MS = 400;

  /** A load queue: at most `concurrency` loads at once, urgent ones first,
   *  failures not retried for RETRY_MS. */
  const loadQueue = (concurrency: number, load: (id: string) => Promise<ImageBitmap | null>,
    hooks: { added(): void; loaded(id: string, bitmap: ImageBitmap): void; settled(id: string, failed: boolean): void; idle(): void }) => {
    const queue: string[] = [];
    const queued = new Set<string>();
    const failedAt = new Map<string, number>();
    let active = 0;
    const pump = () => {
      while (active < concurrency && queue.length > 0) {
        const id = queue.shift()!;
        active++;
        let failed = false;
        load(id)
          .then(bitmap => {
            if (bitmap) hooks.loaded(id, bitmap);
            else failed = true;
          })
          .catch(() => { failed = true; })
          .finally(() => {
            if (failed) failedAt.set(id, performance.now());
            else failedAt.delete(id);
            active--;
            queued.delete(id);
            hooks.settled(id, failed);
            pump();
            if (active === 0 && queue.length === 0) hooks.idle();
          });
      }
    };
    return {
      request(id: string, urgent: boolean): void {
        const failed = failedAt.get(id);
        if (failed !== undefined && performance.now() - failed < RETRY_MS) return;
        if (queued.has(id)) {
          const i = queue.indexOf(id);
          if (urgent && i > 0) { queue.splice(i, 1); queue.unshift(id); }
          return;
        }
        hooks.added();
        queued.add(id);
        if (urgent) queue.unshift(id); else queue.push(id);
        pump();
      },
      /** The last load of `id` failed (it stays so while it is retried). */
      failed(id: string): boolean {
        return failedAt.has(id);
      },
      /** Forget failures; false when there were none. */
      clearFailures(): boolean {
        if (failedAt.size === 0) return false;
        failedAt.clear();
        return true;
      },
    };
  };

  // The current proxy batch: from the first request after idle until idle again.
  let batchStart = 0;
  let batchTotal = 0;
  let batchDone = 0;
  let batchFailed = 0;
  let progressTimer = 0;
  const progressEl = document.getElementById('photo-load-progress')!;
  const progressText = document.getElementById('photo-load-text')!;
  const progressBar = progressEl.querySelector<HTMLElement>('.photo-load-bar')!;
  const showProgress = () => {
    progressText.textContent = `Loading photos ${batchDone} / ${batchTotal}`;
    progressBar.style.width = `${Math.round((batchDone / Math.max(1, batchTotal)) * 100)}%`;
  };

  const proxies = loadQueue(LOAD_CONCURRENCY, id => sidebar.ensureProxy(id), {
    added() {
      if (batchTotal === 0) {
        batchStart = performance.now();
        progressTimer = window.setTimeout(() => { progressEl.hidden = false; showProgress(); }, SHOW_AFTER_MS);
      }
      batchTotal++;
      if (!progressEl.hidden) showProgress();
    },
    loaded(id, proxy) {
      renderer.cacheImage(id, proxy);
      scheduleRedraw();
    },
    settled(_id, failed) {
      batchDone++;
      if (failed) { batchFailed++; scheduleRedraw(); }
      if (!progressEl.hidden) showProgress();
    },
    idle() {
      clearTimeout(progressTimer);
      progressTimer = 0;
      progressEl.hidden = true;
      if (batchDone > batchFailed) {
        console.info(`[images] loaded ${batchDone - batchFailed} of ${batchTotal} photos in ${Math.round(performance.now() - batchStart)} ms (${LOAD_CONCURRENCY} at a time)`);
      }
      batchTotal = batchDone = batchFailed = 0;
    },
  });

  const small = loadQueue(SMALL_CONCURRENCY, id => sidebar.ensureSmallProxy(id), {
    added() {},
    loaded(id) {
      footer.imageArrived(id);
      scheduleRedraw();
    },
    settled(id, failed) {
      // Repaint the waiting thumbnails (and the canvas) with the "missing" placeholder.
      if (!failed) return;
      footer.imageArrived(id);
      scheduleRedraw();
    },
    idle() {},
  });

  return {
    /** The canvas or a preview draws photo `id` without its proxy. */
    request(id: string, urgent: boolean): void {
      if (!sidebar.getSmallProxy(id)) small.request(id, urgent);
      proxies.request(id, urgent);
    },
    /** A footer thumbnail draws photo `id` without an image. */
    requestSmall(id: string): void {
      small.request(id, false);
    },
    /** Footer thumbnails in view need these small proxies, most wanted
     *  first: load them before the other queued ones. */
    prioritiseSmall(ids: string[]): void {
      for (let i = ids.length - 1; i >= 0; i--) small.request(ids[i], true);
    },
    /** Photo `id` can't be loaded (its last attempt failed). */
    failed(id: string): boolean {
      return proxies.failed(id) || small.failed(id);
    },
    /** New photos are available: forget earlier failures and ask again for
     *  what the canvas and the footer thumbnails still lack. */
    retryFailed(): void {
      const smallFailed = small.clearFailures();
      if (!proxies.clearFailures() && !smallFailed) return;
      footer.retryWaiting();
      scheduleRedraw();
    },
  };
})();
renderer.onImageMissing = (id) => imageLoader.request(id, true);
renderer.standIn = (id) => sidebar.getSmallProxy(id);
renderer.unavailable = (id) => imageLoader.failed(id);
sidebar.onImagesAdded = () => { imageLoader.retryFailed(); void refreshPhotoMeta(); };

// ---------------------------------------------------------------------------
// Recent image folders — remember opened folder handles (IndexedDB) and offer
// one-click re-opening in the sidebar empty state and the missing-images banner.
// ---------------------------------------------------------------------------

{
  const sort = readPrefs().imageSort;
  if (sort) sidebar.setSort(sort.key, sort.desc);
}
sidebar.onSortChange = (key, desc) => writePrefs({ imageSort: { key, desc } });
{
  const group = readPrefs().imageGroup;
  if (group) sidebar.setGrouping(group.on, group.level);
}
sidebar.onGroupChange = (on, level) => writePrefs({ imageGroup: { on, level } });
// Quick-look preview of a browser photo over the canvas area.
const photoPreview = new PhotoPreview(document.getElementById('canvas-center')!, sidebar);
sidebar.onPreview = (id, bySpace) => { if (id) photoPreview.show(id, bySpace); else photoPreview.hide(); };

/** The image folder open in the sidebar, as far as the project is concerned
 *  (reset when a project is loaded). */
let currentFolder: FileSystemDirectoryHandle | null = null;
/** Set while a project load opens a folder by itself: that folder is linked to
 *  the project only if it turns out to hold the project's photos. */
let autoOpeningFolder = false;
/** The project's extra photo folders: where the photos of spreads imported
 *  from projects with other image folders lie (photo-folders.ts). */
let extraFolders: ExtraPhotoFolder[] = [];
/** A folder picked in the missing-photo dialog: it becomes the project's own
 *  folder only if it supplies the project's own photos (`adoptPickedFolder`). */
let modalFolder: FileSystemDirectoryHandle | null = null;

sidebar.onFolderOpened = (handle) => {
  void rememberFolder(handle).then(refreshReopenFolderButtons);
  if (handle === modalFolder) return;
  currentFolder = handle;
  if (!autoOpeningFolder) linkProjectFolder();
};

/** Remember the open image folder and the extra folders as the project
 *  file's, so opening the file later re-attaches its photos. */
function linkProjectFolder(): void {
  const file = projectFile;
  if (!file) return;
  const folder = currentFolder;
  const extra = extraFolders;
  void (async () => {
    if (folder) await rememberProjectFolder(file, folder);
    if (extra.length > 0) await rememberProjectExtraFolders(file, extra);
  })();
}

/** Photos found in a folder picked in the missing-photo dialog: it becomes
 *  the extra folder of the imported photos it holds, and the project's own
 *  folder if it holds any of the others. */
function adoptPickedFolder(folder: FileSystemDirectoryHandle, ids: string[]): void {
  let changed = false;
  for (const id of ids) {
    const extra = extraFolderOf(id, extraFolders);
    if (extra && extra.folder !== folder) { extra.folder = folder; changed = true; }
  }
  if (ids.some(id => !extraFolderOf(id, extraFolders))) {
    currentFolder = folder;
    linkProjectFolder();
  } else if (changed && projectFile) {
    void rememberProjectExtraFolders(projectFile, extraFolders);
  }
}

/** Desktop app: photos the missing-photo dialog found take the path they are
 *  at now as their id, so the project saves where they are (a change like
 *  any other: written by the next Save, not by autosave before the first
 *  Save, see `fileAutosaveArmed`). The old ids stay linked for this session.
 *  In the browser, files have no path and ids stay as they are. */
function renameRelinkedPhotos(found: ReadonlyMap<string, FileSystemFileHandle | File>): void {
  const renames = new Map<string, string>();
  const handles = new Map<string, FileSystemFileHandle>();
  for (const [id, source] of found) {
    if (source instanceof File) continue;
    const path = desktopImageId(source);
    if (!path || path === id) continue;
    renames.set(id, path);
    handles.set(path, source);
  }
  if (renames.size === 0) return;
  sidebar.registerFileHandles(handles);
  photoMeta.rename(renames);
  const changed = renameImageIds(editor, renames);
  console.info(`[images] ${renames.size} relinked photos renamed to their paths (${changed} places)`);
  footer.update(editor, renderer);
  redraw();
}

/** Open the missing-photo dialog for `ids`. */
function openImageLoader(ids: string[]): void {
  modalFolder = null;
  imageLoaderModal.open(ids);
}

function refreshReopenFolderButtons(): void {
  void recentFolders().then(([latest]) => {
    for (const id of ['btn-reopen-folder', 'btn-reopen-folder-banner']) {
      const btn = document.getElementById(id) as HTMLButtonElement;
      btn.hidden = !latest;
      if (latest) btn.textContent = `Reopen “${latest.name}”`;
    }
  });
}

/** Re-open the most recent folder. `ask` allows a permission prompt (needs a
 *  user gesture). Returns false when there is no stored folder or permission
 *  was not granted. */
async function tryReopenRecentFolder(ask: boolean): Promise<boolean> {
  const [latest] = await recentFolders();
  if (!latest || !(await folderPermission(latest, ask))) return false;
  await sidebar.openFolderHandle(latest);
  checkMissingImages();
  redraw();
  return true;
}

for (const id of ['btn-reopen-folder', 'btn-reopen-folder-banner']) {
  document.getElementById(id)!.addEventListener('click', () => { void tryReopenRecentFolder(true); });
}
refreshReopenFolderButtons();

// ---------------------------------------------------------------------------
// Image-loader modal
// ---------------------------------------------------------------------------

const imageLoaderModal = new ImageLoaderModal(
  (found) => {
    sidebar.linkImages(found);
    if (modalFolder) adoptPickedFolder(modalFolder, [...found.keys()]);
    renameRelinkedPhotos(found);
  },
  () => {
    checkMissingImages();
    redraw();
  },
  async (handle) => {
    modalFolder = handle;
    await sidebar.openFolderHandle(handle);
  },
  async (files) => {
    await sidebar.openFolderFallback(files);
  },
);

// ---------------------------------------------------------------------------
// Missing-images banner
// ---------------------------------------------------------------------------

const missingBanner     = document.getElementById('missing-images-banner')!;
const missingBannerText = document.getElementById('missing-images-text')!;

function showMissingImagesBanner(missingIds: string[]): void {
  const count = missingIds.length;
  missingBannerText.textContent = `${count} image${count === 1 ? '' : 's'} used in this project could not be found. Open the image folder to restore them.`;
  missingBanner.hidden = false;
}

function hideMissingImagesBanner(): void {
  missingBanner.hidden = true;
}

function checkMissingImages(): void {
  const usedIds = [...getUsedImageIds(editor)];
  const loadedIds = new Set(sidebar.loadedImageIds());
  const missing = usedIds.filter(id => !loadedIds.has(id));
  if (missing.length > 0) showMissingImagesBanner(missing);
  else hideMissingImagesBanner();
}

document.getElementById('btn-open-folder-banner')!.addEventListener('click', async () => {
  await sidebar.openFolder();
  checkMissingImages();
  redraw();
});

document.getElementById('btn-dismiss-banner')!.addEventListener('click', () => {
  hideMissingImagesBanner();
});

document.getElementById('btn-open-folder')!.addEventListener('click', async () => {
  await sidebar.openFolder();
  checkMissingImages();
  redraw();
});

// ---------------------------------------------------------------------------
// Layout browser — the left sidebar's "Layouts" view. Layouts are dragged
// onto a page of the canvas (see the canvas drag handlers below).
// ---------------------------------------------------------------------------

const layoutBrowserEl = document.getElementById('layout-browser')!;
const photosTab  = document.getElementById('tab-photos')!;
const layoutsTab = document.getElementById('tab-layouts')!;
const layoutBrowser = new LayoutBrowser(layoutBrowserEl, {
  thumbPage: () => {
    const { width_mm, height_mm } = getPageSizeMm(editor);
    const ok = width_mm > 0 && height_mm > 0;
    return { page_w_mm: ok ? width_mm : 210, page_h_mm: ok ? height_mm : 297, ...layoutSpacing() };
  },
  layoutPages: () => getLayoutPages(editor),
  readPage: (side) => getPageLayout(editor, side),
});

/** Left sidebar tabs: Photos (folder, sort, image grid) or Layouts. */
function showLayoutBrowser(open: boolean): void {
  document.getElementById('sidebar-left')!.classList.toggle('layouts-open', open);
  for (const [tab, active] of [[photosTab, !open], [layoutsTab, open]] as const) {
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  layoutBrowserEl.hidden = !open;
  if (open) layoutBrowser.render();
}
photosTab.addEventListener('click', () => showLayoutBrowser(false));
layoutsTab.addEventListener('click', () => showLayoutBrowser(true));

/** Spacing for a dropped layout: the spread's own once it holds photos,
 *  else the last-used auto-layout spacing. */
function layoutSpacing(): { gap_mm: number; margin_mm: number } {
  const s = getSpreadSpacing(editor, editor.get_current_spread_index());
  const prefs = readPrefs().autoLayout;
  const gap = s.gap_mm > 0 ? s.gap_mm : prefs?.gapMm ?? 3;
  const margin = s.has_images || s.margin_mm > 0 ? s.margin_mm : prefs?.marginMm ?? 10;
  return { gap_mm: gap, margin_mm: margin };
}

/** The request placing a dragged layout: its tiling and recipe, with the
 *  drag's seed (so randomized recipes land as previewed). */
function layoutDropRequest({ layout, seed }: LayoutDrag): PageLayoutRequest {
  return { cells: layout.cells, ops: layout.ops, seed, ...layoutSpacing() };
}

function applyDroppedLayout(drag: LayoutDrag, side: LayoutPageSide): void {
  const { layout } = drag;
  inlineEditor.stop();
  undoManager.snapshot();
  const res = applyPageLayout(editor, side, layoutDropRequest(drag));
  if (!res.ok) {
    showToast(res.error, 'error');
    redraw();
    return;
  }
  commit();
  if (res.dropped > 0) {
    showToast(`${res.dropped} photo${res.dropped === 1 ? '' : 's'} didn’t fit “${layout.name}” and ` +
      `${res.dropped === 1 ? 'was' : 'were'} removed from the page (Undo to restore).`, 'info', 5000);
  }
}

// ---------------------------------------------------------------------------
// Missing-font toast
// ---------------------------------------------------------------------------

const fontToast     = document.getElementById('font-toast')!;
const fontToastText = document.getElementById('font-toast-text')!;

document.getElementById('btn-dismiss-font-toast')!.addEventListener('click', () => {
  fontToast.hidden = true;
});

async function checkMissingFonts(): Promise<void> {
  fontToast.hidden = true;
  if (!localFontsSupported()) return;
  const textElements = getTextElements(editor);
  if (textElements.length === 0) return;
  const usedFamilies = [...new Set(textElements.map(el => el.font_family))]
    .filter(f => f !== DEFAULT_FONT_FAMILY);
  const availableFamilies = await loadLocalFonts();
  if (availableFamilies.length === 0) return; // permission denied or API unavailable
  const missing = usedFamilies.filter(f => !availableFamilies.includes(f));
  if (missing.length === 0) return;
  fontToastText.textContent = `Font${missing.length === 1 ? '' : 's'} not installed: ${missing.join(', ')}. They are shown and exported in ${DEFAULT_FONT_FAMILY}.`;
  fontToast.hidden = false;
}

// ---------------------------------------------------------------------------
// Right sidebar panels
// ---------------------------------------------------------------------------

const sidebarRightHeader = document.getElementById('sidebar-right-header')!;
const boxModelContainer  = document.getElementById('box-model-editor')!;
const panelFace          = document.getElementById('panel-face')!;
const panelText          = document.getElementById('panel-text')!;
const panelDivider       = document.getElementById('panel-divider')!;
const panelPhoto         = document.getElementById('panel-photo')!;
const panelFrameImage    = document.getElementById('panel-frame-image')!;
const panelProject       = document.getElementById('panel-project')!;

const randomizeDialog = new RandomizeDialog(
  document.getElementById('canvas-center')!,
  editor,
  (nodeIds, min, max, field) => {
    if (nodeIds.length === 0) return;
    undoManager.snapshot();
    applyFrameOps(editor, [{ op: 'randomize', field: field as FrameField, min, max }]);
    commit();
  },
);

function currentProjectSettings(): ProjectSettingsData {
  const pageSize = getPageSizeMm(editor);
  const exportSettings = getExportSettings(editor);
  return {
    page_width_mm:     pageSize.width_mm,
    page_height_mm:    pageSize.height_mm,
    bleed_mm:          editor.get_bleed_mm(),
    safe_zone_mm:      editor.get_safe_zone_mm(),
    spine_mm_per_page: editor.get_spine_mm_per_page(),
    spine_min_mm:      editor.get_spine_min_mm(),
    print_dpi:         editor.get_print_dpi(),
    endpapers:         editor.get_endpapers(),
    export_crop_marks:  exportSettings.crop_marks,
    export_split_cover: exportSettings.split_cover,
    export_body_pages:  exportSettings.body_pages,
    export_cover_pages: exportSettings.cover_pages,
    cover_wrap_mm:      exportSettings.cover_wrap_mm,
    print_spec_id:      editor.get_print_spec_id(),
    cewe_product:       editor.get_cewe_product(),
  };
}

/** The rules the project is held to: its preset's, with a CEWE preset's page
 *  limits from the chosen book (`specRules`). */
function projectRules(): PreflightRules {
  return specRules(getPrintShopSpec(editor.get_print_spec_id()), editor.get_cewe_product());
}

/** Install the project's page-count rules; this may append blank spreads to
 *  reach the minimum and multiple. */
function installPageRules(): void {
  const r = projectRules();
  editor.set_page_count_rules(r.min_interior_pages, r.max_interior_pages, r.page_count_multiple_of);
}

/** Bring a loaded project's stored page-count rules up to date with its
 *  preset (e.g. CEWE's 4-page step), without adding spreads. */
function refreshPageRules(): void {
  const r = projectRules();
  editor.update_page_count_rules(r.min_interior_pages, r.max_interior_pages, r.page_count_multiple_of);
}

/** "Adjust background" mode: canvas drags and wheel act on the background
 *  photo under the pointer (frames are dimmed and can't be selected). */
function setBgAdjust(active: boolean): void {
  if (active) setMarginEdit(false);
  setBgAdjustActive(active);
  renderer.bgAdjust = active;
  canvasEl.style.cursor = 'default';
  commit();
}

function currentSpreadSettings(): SpreadSettingsData {
  return {
    left_bg:  editor.get_spread_left_bg(),
    right_bg: editor.get_spread_right_bg(),
  };
}

function wireRightSidebar() {
  function editorCallback<T>(action: (data: T) => void): (data: T) => void {
    return (data) => { action(data); commit(); };
  }

  const boxEditor = new BoxModelEditor(
    panelFace,
    editorCallback((json: string) => {
      snapshotFieldEdit(`frame:${getAllSelected(editor).join(',')}`);
      editor.set_face_box_model(json);
    }),
    (direction) => {
      const ids = getAllSelected(editor);
      if (ids.length === 0) return;
      undoManager.snapshot();
      for (const id of ids) editor.move_face_z_order(id, direction);
      commit();
    },
    (field) => { randomizeDialog.show(field); },
    () => {
      // Randomize layering: shuffle the selection, then bring each to front in
      // turn so their relative stacking ends up random.
      if (getAllSelected(editor).length < 2) return;
      undoManager.snapshot();
      applyFrameOps(editor, [{ op: 'shuffle-layers' }]);
      commit();
    },
  );

  const dividerPanel = new DividerPanel(
    panelDivider,
    (gaps) => {
      snapshotFieldEdit(`divider:${editor.get_selected_segment()}`);
      for (const axis of ['h', 'v'] as const) {
        const g = gaps[axis];
        if (g?.a != null) setSelectedSegmentHalfGapAAxis(editor, axis, g.a);
        if (g?.b != null) setSelectedSegmentHalfGapBAxis(editor, axis, g.b);
      }
      redraw();
    },
    (v) => {
      const seg = editor.get_selected_segment();
      snapshotFieldEdit(`edge-gap:${seg}`);
      editor.set_boundary_chain_gap(seg, v);
      redraw();
    },
  );

  const spreadPanel = new SpreadSettingsPanel(
    panelProject,
    (data: SpreadSettingsData) => {
      snapshotFieldEdit(`spread:${editor.get_current_spread_index()}`);
      editor.set_spread_left_bg(data.left_bg);
      editor.set_spread_right_bg(data.right_bg);
      redraw();
    },
    {
      onDrop: (span, payload) => {
        void imageIdsFromDrop(payload).then(ids => {
          const id = ids[0];
          if (!id) return;
          undoManager.snapshot();
          editor.set_bg_image(span, id);
          const proxy = sidebar.getProxy(id);
          if (proxy) renderer.cacheImage(id, proxy);
          commit();
          void registerImageSizes([id]);
        });
      },
      onSpan: (from, to) => { undoManager.snapshot(); editor.set_bg_span(from, to); commit(); },
      onOpacity: (span, v) => {
        snapshotFieldEdit(`bg-opacity:${editor.get_current_spread_index()}:${span}`);
        editor.set_bg_opacity(span, v);
        redraw();
      },
      onFlip: (span, axis) => {
        const target: ImageTarget = { kind: 'bg', span };
        const t = getImageTransform(editor, target);
        if (!t) return;
        undoManager.snapshot();
        setImageTransform(editor, target, axis === 'h' ? { ...t, flip_h: !t.flip_h } : { ...t, flip_v: !t.flip_v });
        redraw();
      },
      onRemove: (span) => { undoManager.snapshot(); editor.remove_bg_image(span); commit(); },
      onAdjust: (active) => setBgAdjust(active),
    },
  );

  const psmContentEl = document.getElementById('psm-content')!;
  const projectPanel = new ProjectSettingsPanel(
    psmContentEl,
    (data: ProjectSettingsData) => {
      snapshotFieldEdit('project');
      editor.set_page_settings(
        data.page_width_mm, data.page_height_mm,
        data.bleed_mm, data.safe_zone_mm,
        data.spine_mm_per_page, data.spine_min_mm,
        data.print_dpi,
      );
      editor.set_export_settings(
        data.export_crop_marks, data.export_split_cover,
        data.export_body_pages, data.export_cover_pages,
        data.cover_wrap_mm,
      );
      editor.set_print_spec_id(data.print_spec_id);
      editor.set_cewe_product(data.cewe_product);
      installPageRules();
      refreshOrderButton();
      redraw();
    },
  );
  projectPanel.setBleedToggleHandler(editorCallback((show: boolean) => {
    renderer.showBleed = show;
    editor.set_bleed_visible(show);
    writePrefs({ showBleed: show });
  }));
  projectPanel.setSafeZoneToggleHandler(editorCallback((show: boolean) => {
    renderer.showSafeZone = show;
    writePrefs({ showSafeZone: show });
  }));
  projectPanel.setPageNumbersHandler((pn) => {
    snapshotFieldEdit('page-numbers');
    setPageNumbers(editor, pn);
    redraw();
  });
  projectPanel.setEndpapersToggleHandler((enabled: boolean) => {
    undoManager.snapshot();
    editor.set_endpapers(enabled);
    redraw();
  });

  const projectSettingsModal = document.getElementById('project-settings-modal') as HTMLDialogElement;
  document.getElementById('btn-project-settings')!.addEventListener('click', () => {
    projectPanel.show(currentProjectSettings());
    projectPanel.showPageNumbers(getPageNumbers(editor), getDefaultPageNumbers(editor));
    // View toggles aren't part of ProjectSettingsData — sync them with the
    // live renderer state (which includes restored preferences).
    projectPanel.setBleedVisible(renderer.showBleed);
    projectPanel.setSafeZoneVisible(renderer.showSafeZone);
    projectSettingsModal.showModal();
  });
  document.getElementById('btn-psm-close')!.addEventListener('click', () => { projectSettingsModal.close(); });
  projectSettingsModal.addEventListener('click', (e) => {
    if (e.target === projectSettingsModal) projectSettingsModal.close();
  });

  const photoPanel = new SidebarPhotoInfoPanel(panelPhoto, sidebar);
  const frameImagePanel = new FrameImagePanel(panelFrameImage, sidebar, () => showLayoutBrowser(false));

  const textEditor = new TextElementEditor(
    panelText,
    editorCallback((updatedEl) => {
      snapshotFieldEdit(`text:${[...renderer.selectedTextIds].join(',') || updatedEl.id}`);
      const textElements = getTextElements(editor);
      updateTextElement(editor, updatedEl);
      if (renderer.selectedTextIds.size > 1) {
        for (const id of renderer.selectedTextIds) {
          if (id === updatedEl.id) continue;
          const existing = textElements.find(t => t.id === id);
          if (!existing) continue;
          updateTextElement(editor, {
            ...existing,
            font_family:  updatedEl.font_family,
            font_size_pt: updatedEl.font_size_pt,
            bold:         updatedEl.bold,
            italic:       updatedEl.italic,
            color:        updatedEl.color,
            align:        updatedEl.align,
            line_height:  updatedEl.line_height,
          });
        }
      }
    }),
  );

  return { boxEditor, dividerPanel, spreadPanel, projectPanel, photoPanel, frameImagePanel, textEditor };
}

const { boxEditor, dividerPanel, spreadPanel, projectPanel, photoPanel, frameImagePanel, textEditor } = wireRightSidebar();

// ---------------------------------------------------------------------------
// Sidebar — shows all applicable panels for the current selection
// ---------------------------------------------------------------------------

function refreshBoxModel(): void {
  const hasFaces   = editor.get_selection_count() > 0;
  const hasTexts   = renderer.selectedTextIds.size > 0;
  const hasDivider = editor.get_selected_segment_count() > 0;

  if (_outerMarginActive && !_outerMarginSelectionMatches()) _deactivateOuterMarginTool();
  if (_innerGapActive && !_innerGapSelectionMatches()) _deactivateInnerGapTool();
  updateOuterMarginButton(hasFaces);
  if (renderer.marginEdit) _updateMarginEditNotice();
  updateInnerGapButton(editor.get_selection_count() >= 2);
  (document.getElementById('btn-clear-gaps') as HTMLButtonElement).disabled = !hasFaces || !selectionHasTransformations(editor);
  (document.getElementById('btn-randomize-layout') as HTMLButtonElement).disabled = !hasFaces;
  if (!hasFaces && _randomizeLayoutActive) _deactivateRandomizeLayoutTool();
  if (hasFaces || hasTexts || hasDivider) {
    sidebar.clearSelection();
    footerSpreadSelected = false;
  }
  const sidebarIds = sidebar.getSelectedIds();
  const hasPhotos  = sidebarIds.size > 0;
  if (hasPhotos) footerSpreadSelected = false;
  const showPhoto  = hasPhotos;
  const hasNothing = !hasFaces && !hasTexts && !hasDivider && !showPhoto;

  const showDivider = hasDivider && !hasFaces;
  panelFace.hidden    = !hasFaces;
  panelText.hidden    = !hasTexts;
  panelDivider.hidden = !showDivider;
  panelPhoto.hidden   = !showPhoto;
  panelProject.hidden = !hasNothing;

  const parts: string[] = [];
  if (hasFaces)     parts.push('Frame');
  if (hasTexts)     parts.push('Text');
  if (showDivider)  parts.push('Divider');
  if (showPhoto)  parts.push(sidebarIds.size === 1 ? 'Photo' : 'Photos');
  if (hasNothing) parts.push('Spread Settings');
  sidebarRightHeader.textContent = parts.join(' · ');

  let selectionIsRect = false;
  let singleFrameWithImage = false;
  if (hasFaces) {
    const selectionCount  = editor.get_selection_count();
    const boxModel        = getBoxModel(editor);
    const sel             = editor.get_selected();
    const zIndex          = (selectionCount === 1 && sel !== NULL_ID)
      ? editor.get_face_z_index(sel) : undefined;
    selectionIsRect = selectionCount > 1 && editor.selection_is_rectangular();
    if (selectionCount === 1 && sel !== NULL_ID) {
      const frame = getRenderList(editor, renderer.lastLayoutRect.w || 1, renderer.lastLayoutRect.h || 1).find(f => f.id === sel);
      singleFrameWithImage = !!(frame?.image_id);
    }
    boxEditor.update(boxModel, zIndex, selectionCount, `${editor.get_current_spread_index()}:${getAllSelected(editor).join(',')}`);
  }
  // Image metadata lives in its own panel pinned to the sidebar bottom; only
  // meaningful for exactly one selected frame that holds an image.
  const frameImageInfo = singleFrameWithImage
    ? getFrameImageInfo(editor, editor.get_selected(), renderer.lastLayoutRect.w || 1, renderer.lastLayoutRect.h || 1)
    : null;
  if (frameImageInfo) {
    frameImagePanel.show(frameImageInfo, (id, dims) => {
      editor.register_image_size(id, dims[0], dims[1]);
      commit(); // re-renders this panel with the size (and the effective DPI it enables)
    });
  } else {
    frameImagePanel.hide();
  }
  updateLayoutTransformButtons(selectionIsRect || singleFrameWithImage);
  updateDistributeButtons(selectionIsRect);

  if (hasTexts) {
    const textElements = getTextElements(editor);
    const firstId = renderer.selectedTextIds.values().next().value as number;
    const el = textElements.find(t => t.id === firstId);
    if (el) textEditor.show(el);
    else renderer.selectedTextIds.clear();
  }

  if (showDivider) {
    if (isSelectedSegmentBoundary(editor)) {
      const boundaryGap = getBoundaryChainGap(editor, editor.get_selected_segment());
      dividerPanel.showBoundary(boundaryGap);
    } else {
      const twinEdgeId = renderer.twinSegmentSelected ? getSelectedTwinEdgeId() : null;
      if (twinEdgeId !== null) {
        const c = getEdgePairHalfGaps(editor, twinEdgeId);
        const multiGaps = c.axis === 'h' ? { h: { a: c.a, b: c.b }, v: null } : { h: null, v: { a: c.a, b: c.b } };
        dividerPanel.show(multiGaps);
      } else {
        dividerPanel.show(getSelectedSegmentHalfGaps(editor));
      }
    }
  }
  if (showPhoto)  photoPanel.show(sidebarIds);
  if (hasNothing) {
    const kind = getSpreadInfo(editor).kind;
    const images = getBgImages(editor);
    // The adjust mode ends with the panel, or when there is nothing to adjust.
    if (isBgAdjustActive() && images.length === 0) { setBgAdjustActive(false); renderer.bgAdjust = false; }
    spreadPanel.show(currentSpreadSettings(), isSinglePageKind(kind), { kind, images, adjusting: isBgAdjustActive() });
  } else if (isBgAdjustActive()) {
    setBgAdjustActive(false);
    renderer.bgAdjust = false;
  }

  // Keep the green tick badges in sync with placed images.
  sidebar.updateUsedBadges(getUsedImageIds(editor));
}

// ---------------------------------------------------------------------------
// Footer
// ---------------------------------------------------------------------------

const footer = new Footer(
  document.getElementById('spread-thumbnails')!,
  document.getElementById('btn-prev-spread') as HTMLButtonElement,
  document.getElementById('btn-next-spread') as HTMLButtonElement,
  document.getElementById('btn-add-spread') as HTMLButtonElement,
  document.getElementById('btn-remove-spread') as HTMLButtonElement,
  document.getElementById('spread-count-label')!,
  document.getElementById('page-count-label')!,
  (idx) => {
    if (idx < 0 || idx >= editor.get_spread_count()) return;
    inlineEditor.stop();
    editor.set_current_spread(idx);
    commit();
    footerSpreadSelected = true;
  },
  (indices, gap) => {
    undoManager.snapshot();
    editor.move_spreads(Uint32Array.from(indices), gap);
    redraw();
  },
  (target, payload) => {
    void imageIdsFromDrop(payload).then(ids => {
      if (ids.length > 0) void autoLayoutDialog.open(ids, target);
    });
  },
);
footer.photo = (id) => sidebar.getSmallProxy(id) ?? renderer.imageCache.peek(id);
footer.onImageMissing = (id) => imageLoader.requestSmall(id);
footer.onImagesWanted = (ids) => imageLoader.prioritiseSmall(ids);

// ---------------------------------------------------------------------------
// Image drops (shared by canvas + footer) and auto-layout spreads
// ---------------------------------------------------------------------------

/** Resolve a drop to image ids. OS files are registered into the sidebar
 *  caches (no sidebar tile) and the canvas cache under `external/<name>`, in
 *  the desktop app under their absolute path (read from disk again later). */
async function imageIdsFromDrop(payload: ImageDropPayload): Promise<string[]> {
  if (payload.kind === 'ids') return payload.ids;
  const ids: string[] = [];
  for (const file of payload.files) {
    const path = droppedImageId(file);
    const id = path ?? `external/${file.name}`;
    if (path) sidebar.registerFileHandles(await imageHandlesForIds([path]));
    await sidebar.registerExternalFile(id, file);
    const proxy = sidebar.getProxy(id);
    if (proxy) renderer.cacheImage(id, proxy);
    ids.push(id);
  }
  return ids;
}

/** Register full-resolution pixel sizes (for DPI checks) one image at a time,
 *  so a large drop doesn't decode dozens of full-size photos at once. */
async function registerImageSizes(ids: string[]): Promise<void> {
  for (const id of ids) {
    const dims = await sidebar.ensureDimensions(id).catch(() => null);
    if (dims) editor.register_image_size(id, dims[0], dims[1]);
  }
  redraw();
}

const autoLayoutDialog = new AutoLayoutDialog({
  editor,
  ensureProxy: (id) => sidebar.ensureProxy(id),
  ensureExif: (id) => sidebar.ensureExif(id),
  onApply: (plan: AutoLayoutPlan, target: ImageDropTarget) => {
    inlineEditor.stop();
    undoManager.snapshot();
    const pagesBefore = getInteriorPageCount(editor);
    const res = target.kind === 'reflow'
      ? reflowAutoLayoutSpread(editor, plan, target.spread)
      : insertAutoLayoutSpreads(editor, plan, target.at);
    if (!res.ok) {
      showToast('Could not apply the planned layout.', 'error');
      return;
    }
    const ids = planImageIds(plan);
    for (const id of ids) {
      const proxy = sidebar.getProxy(id);
      if (proxy) renderer.cacheImage(id, proxy);
    }
    commit();
    const photos = `${ids.length} photo${ids.length === 1 ? '' : 's'}`;
    if (target.kind === 'reflow') {
      const extra = res.count - 1;
      showToast(`Re-laid out Spread ${target.spread} with ${photos}` +
        (extra > 0 ? ` and added ${extra} spread${extra === 1 ? '' : 's'}.` : '.'));
    } else {
      showToast(`Added ${res.count} spread${res.count === 1 ? '' : 's'} with ${photos}.`);
    }
    warnIfPastPageMax(pagesBefore);
    void registerImageSizes(ids);
  },
});

// ---------------------------------------------------------------------------
// Delete-spread confirmation dialog
// ---------------------------------------------------------------------------

let footerSpreadSelected = false;

/** The print shop's maximum page count is advisory: spreads may be added past
 *  it. Tell the user once, when an edit takes the book over it (the footer
 *  counts stay red meanwhile, and preflight reports it on export). */
function warnIfPastPageMax(pagesBefore: number): void {
  const max = getPageRuleMax(editor);
  const pages = getInteriorPageCount(editor);
  if (max > 0 && pages > max && pagesBefore <= max) {
    showToast(`The book now has ${pages} pages, more than the print shop’s maximum of ${max}.`);
  }
}

function addPageChecked(): boolean {
  const before = getInteriorPageCount(editor);
  editor.add_page();
  warnIfPastPageMax(before);
  return true;
}

let deleteSpreadDialogOpen = false;

/** Content spreads the footer has selected (the current spread at least):
 *  what Delete, the remove button and spread copy/cut act on. Covers are left out. */
function selectedContentSpreads(): number[] {
  const spreads = getSpreadsInfo(editor);
  return footer.selectedIndices().filter(i => spreads[i]?.kind === 'content');
}

/** Ask before deleting the selected spreads, then delete them. */
async function confirmDeleteSpread(): Promise<void> {
  if (deleteSpreadDialogOpen) return;
  const indices = selectedContentSpreads();
  if (indices.length === 0) return;
  deleteSpreadDialogOpen = true;
  const question = indices.length === 1 ? 'Delete this spread?' : `Delete ${indices.length} spreads?`;
  const choice = await confirmDialog(question, [
    { id: 'cancel', label: 'Cancel' },
    { id: 'delete', label: 'Delete', className: 'btn-danger' },
  ]);
  deleteSpreadDialogOpen = false;
  if (choice !== 'delete') return;
  undoManager.snapshot();
  if (!editor.remove_pages(Uint32Array.from(indices))) {
    showToast('Minimum page count reached for the selected print shop preset.', 'error');
  }
  footerSpreadSelected = false;
  commit();
}

// Preflight dialog — shown before export when the document violates the
// selected print-shop spec (or the default low-DPI rule).
interface PreflightDialogOptions {
  /** Label of the proceed button ("Export anyway" / "Order anyway"). */
  continueLabel: string;
  /** When false, error-severity issues hide the proceed button entirely —
   *  a paid print order of a rejectable file isn't recoverable. */
  allowContinueOnError: boolean;
}

function showPreflightDialog(
  issues: PreflightIssue[],
  opts: PreflightDialogOptions = { continueLabel: 'Export anyway', allowContinueOnError: true },
): Promise<boolean> {
  const errors  = issues.filter(i => i.severity === 'error').length;
  const blocked = errors > 0 && !opts.allowContinueOnError;
  const summary = blocked
    ? `Preflight found ${issues.length} issue${issues.length === 1 ? '' : 's'} — ${errors} must be fixed before ordering:`
    : errors > 0
      ? `Preflight found ${issues.length} issue${issues.length === 1 ? '' : 's'} — ${errors} would likely be rejected by the print shop:`
      : `Preflight found ${issues.length} warning${issues.length === 1 ? '' : 's'}:`;
  const list = document.createElement('ul');
  list.replaceChildren(...issues.map(i => {
    const li = document.createElement('li');
    li.className = i.severity === 'error' ? 'pf-error' : 'pf-warning';
    li.textContent = i.message;
    return li;
  }));
  const buttons: Array<ConfirmButton<'cancel' | 'continue'>> = [{ id: 'cancel', label: 'Cancel' }];
  if (!blocked) buttons.push({ id: 'continue', label: opts.continueLabel });
  return confirmDialog(summary, buttons, { className: 'preflight-dialog', content: list })
    .then(choice => choice === 'continue');
}

function showFontAccessWarning(code: 'not_supported' | 'denied'): void {
  void confirmDialog(code === 'not_supported'
    ? 'Your browser does not support the Local Font Access API. This feature is currently available in Chrome and Edge.'
    : 'Permission to access local fonts was denied. You can allow access in your browser\'s site settings.',
    [{ id: 'ok', label: 'OK' }]);
}

/** Why the selected spreads can't be deleted, or null when deletion is allowed. */
function spreadDeleteBlockReason(): string | null {
  const indices = selectedContentSpreads();
  if (indices.length === 0) {
    return 'Cover pages cannot be deleted.';
  }
  const several = indices.length > 1;
  if (!editor.can_remove_pages(Uint32Array.from(indices))) {
    // Determine whether the print-shop spec or the structural minimum is binding.
    const spec = getPrintShopSpec(editor.get_print_spec_id());
    const specMinPages = projectRules().min_interior_pages;
    const structuralMin = editor.get_endpapers() ? 2 : 1;
    if (specMinPages > 0 && specMinPages > structuralMin * 2) {
      return `${several ? 'These spreads' : 'This spread'} cannot be deleted — "${spec!.name}" requires at least ${specMinPages} interior pages.`;
    }
    return `${several ? 'These spreads' : 'This spread'} cannot be deleted — the book must have at least ${structuralMin} content spread${structuralMin === 1 ? '' : 's'}.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------------

const undoManager = new UndoManager(
  editor,
  document.getElementById('btn-undo') as HTMLButtonElement,
  document.getElementById('btn-redo') as HTMLButtonElement,
  commit,
);

trackFieldEdits();

/** Undo snapshot for an edit from a panel field. A run of edits to the same
 *  continuous field (spin clicks, typing, dragging a colour picker) of the
 *  same `scope` (panel + what it edits) is one undo step; one-off choices
 *  (checkboxes, selects, buttons) are a step each. */
function snapshotFieldEdit(scope: string): void {
  const field = lastFieldEdit();
  if (field) undoManager.snapshotMerged(`field:${scope}:${field}`);
  else undoManager.snapshot();
}

// Layout clipboard is deliberately app-local: image IDs refer to resources in
// the currently open project and are not portable browser clipboard data.
let layoutClipboard: string | null = null;

/** Spreads copied or cut in the footer: the document as it was then, read by
 *  `import_spreads` like another project's, and the picked spreads' ids. So a
 *  paste brings them back as they were copied, with fresh ids, even after
 *  they were cut or changed. App-local for the same reason as above. */
let spreadClipboard: { documentJson: string; spreadIds: number[] } | null = null;

/** Ctrl/Cmd+C or +X with the footer focused: copy (or cut) the selected spreads. */
function copySpreads(cut: boolean): void {
  const indices = selectedContentSpreads();
  if (indices.length === 0) {
    showToast('Cover pages cannot be copied.', 'info');
    return;
  }
  const n = indices.length;
  const noun = `${n} spread${n === 1 ? '' : 's'}`;
  if (cut && !editor.can_cut_pages(Uint32Array.from(indices))) {
    const structuralMin = editor.get_endpapers() ? 2 : 1;
    const specMin = projectRules().min_interior_pages;
    showToast(specMin > structuralMin * 2
      ? `Cannot cut ${noun} — the print shop preset requires at least ${specMin} interior pages.`
      : `Cannot cut ${noun} — the book must keep at least ${structuralMin} content spread${structuralMin === 1 ? '' : 's'}.`, 'error', 5000);
    return;
  }
  const spreads = getSpreadsInfo(editor);
  spreadClipboard = { documentJson: editor.save_state(), spreadIds: indices.map(i => spreads[i].id) };
  if (cut) {
    inlineEditor.stop();
    undoManager.snapshot();
    editor.cut_pages(Uint32Array.from(indices));
    commit();
  }
  showToast(`${cut ? 'Cut' : 'Copied'} ${noun}.`);
}

/** Ctrl/Cmd+V with the footer focused: insert the copied spreads after the
 *  current one (inside the endpapers when they are on), selected. */
function pasteSpreads(): void {
  if (!spreadClipboard) return;
  inlineEditor.stop();
  undoManager.snapshot();
  const pagesBefore = getInteriorPageCount(editor);
  const res = importSpreads(editor, spreadClipboard.documentJson, {
    spread_ids: spreadClipboard.spreadIds,
    insert_at: footer.currentIdx + 1,
    colours: true, backgrounds: true, text: true, image_ids: {},
  });
  if (!res.ok) {
    showToast('Could not paste the spreads.', 'error');
    return;
  }
  footer.selectAfterUpdate(res.first, res.count);
  footerSpreadSelected = true;
  commit();
  showToast(`Pasted ${res.count} spread${res.count === 1 ? '' : 's'}.`);
  warnIfPastPageMax(pagesBefore);
  for (const w of res.warnings) showToast(w, 'info', 8000);
}


// ---------------------------------------------------------------------------
// Inline text editor
// ---------------------------------------------------------------------------

const inlineEditor = new InlineEditor(
  document.getElementById('canvas-center')!,
  editor,
  renderer,
  {
    snapshot:       () => undoManager.snapshot(),
    redraw,
    refreshBoxModel,
    showTextEditor: (el) => textEditor.show(el),
  },
);

// ---------------------------------------------------------------------------
// Canvas mouse events — interaction state machine
// ---------------------------------------------------------------------------

let currentMode: InteractionMode = idleMode;
let modeState: ModeState = {};

function setMode(mode: InteractionMode, state: ModeState): void {
  if (currentMode === cutToolMode && mode !== cutToolMode) {
    updateCutToolButton(false);
  }
  if (currentMode === textPlaceMode && mode !== textPlaceMode) {
    updateTextToolButton(false);
  }
  currentMode = mode;
  modeState = state;
  // Modifier hint in the canvas corner: only divider dragging has hidden
  // modifier behaviour worth advertising.
  document.getElementById('canvas-hint')!.hidden = mode !== dividerDragMode;
}

/** Highlight a key in the canvas hint while it is physically held. */
function setModifierHeld(key: 'shift' | 'mod', held: boolean): void {
  document.querySelector<HTMLElement>(`#canvas-hint kbd[data-key="${key}"]`)?.classList.toggle('held', held);
}

function toSpread(e: MouseEvent) {
  const sr = spreadRect();
  const rect = canvasEl.getBoundingClientRect();
  const relX = (e.clientX - rect.left) - sr.x;
  const relY = (e.clientY - rect.top)  - sr.y;
  return { sr, relX, relY, canvasX: sr.x + relX, canvasY: sr.y + relY };
}

const interactionCtx = (): Omit<InteractionContext, 'modeState'> => ({
  editor, renderer, overlays, canvasEl, spreadRect, toSpread,
  // Coalesce interaction-driven redraws (per-mousemove during a drag) into one
  // paint per animation frame.
  snapshot: () => undoManager.snapshot(), refreshBoxModel, redraw: scheduleRedraw,
  commit: () => { refreshBoxModel(); scheduleRedraw(); },
  setMode,

  onTextSelected: (id: number) => {
    renderer.selectedTextIds = new Set([id]);
    commit();
  },
  onTextChanged: () => {
    const firstId = renderer.selectedTextIds.values().next().value as number | undefined;
    if (firstId !== undefined) {
      const textElements = getTextElements(editor);
      const el = textElements.find(t => t.id === firstId);
      if (el) textEditor.show(el);
    }
  },
});

// ---------------------------------------------------------------------------
// DPI warning tooltip
// ---------------------------------------------------------------------------

const dpiTooltip = document.createElement('div');
dpiTooltip.id = 'dpi-tooltip';
dpiTooltip.hidden = true;
document.body.appendChild(dpiTooltip);

canvasEl.addEventListener('mousemove', (e) => {
  currentMode.onMouseMove(e, { ...interactionCtx(), modeState });

  const rect = canvasEl.getBoundingClientRect();
  const badge = renderer.dpiBadgeAt(e.clientX - rect.left, e.clientY - rect.top);
  if (badge) {
    dpiTooltip.textContent = `Low resolution: ~${badge.effectiveDpi} DPI (target: ${badge.printDpi} DPI)`;
    dpiTooltip.hidden = false;
    dpiTooltip.style.left = (e.clientX + 12) + 'px';
    dpiTooltip.style.top  = (e.clientY - 10) + 'px';
  } else {
    dpiTooltip.hidden = true;
  }
});

canvasEl.addEventListener('mousedown', (e) => {
  currentMode.onMouseDown(e, { ...interactionCtx(), modeState });
});

canvasEl.addEventListener('mouseup', (e) => {
  currentMode.onMouseUp(e, { ...interactionCtx(), modeState });
});

canvasEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';

  const layoutRect = renderer.lastLayoutRect;
  if (!layoutRect.w) return;
  const canvasRect = canvasEl.getBoundingClientRect();
  const relX = (e.clientX - canvasRect.left) - layoutRect.x;
  const relY = (e.clientY - canvasRect.top)  - layoutRect.y;

  if (e.dataTransfer!.types.includes(LAYOUT_DRAG_MIME)) {
    const drag = layoutBrowser.dragging;
    const inside = relX >= 0 && relX <= layoutRect.w && relY >= 0 && relY <= layoutRect.h;
    const preview = drag && inside
      ? pageLayoutDropPreview(editor, relX, layoutRect.w, layoutRect.h, layoutDropRequest(drag))
      : null;
    const next = preview?.ok ? preview : null;
    e.dataTransfer!.dropEffect = next ? 'copy' : 'none';
    if (next?.side !== overlays.layoutDropPreview?.side) {
      overlays.layoutDropPreview = next;
      redraw();
    }
    return;
  }
  if (showDropPreview(overlays, dropTargetAt(editor, renderer, relX, relY, layoutRect.w, layoutRect.h))) redraw();
});

canvasEl.addEventListener('dragleave', () => {
  if (overlays.imageDropPreview !== null || overlays.layoutDropPreview) {
    overlays.imageDropPreview = null;
    overlays.layoutDropPreview = null;
    redraw();
  }
});

canvasEl.addEventListener('drop', async (e) => {
  e.preventDefault();

  if (e.dataTransfer?.types.includes(LAYOUT_DRAG_MIME)) {
    const target = overlays.layoutDropPreview;
    const drag = layoutBrowser.dragging;
    overlays.layoutDropPreview = null;
    layoutBrowser.dragging = null;
    if (drag && target) applyDroppedLayout(drag, target.side);
    else redraw();
    return;
  }

  const dropPreview = overlays.imageDropPreview;
  overlays.imageDropPreview = null;

  const layoutRect = renderer.lastLayoutRect;
  const canvasRect = canvasEl.getBoundingClientRect();
  const relX = (e.clientX - canvasRect.left) - layoutRect.x;
  const relY = (e.clientY - canvasRect.top)  - layoutRect.y;
  const hitId = editor.hit_test(relX, relY, layoutRect.w, layoutRect.h);
  if (hitId === NULL_ID) return;

  // Image IDs from either a sidebar drag or an OS file drop.
  const payload = readImageDrop(e.dataTransfer);
  if (!payload) return;
  const imageIds = await imageIdsFromDrop(payload);
  if (imageIds.length === 0) return;

  undoManager.snapshot();

  if (imageIds.length === 1) {
    const id = imageIds[0];
    const zone = dropPreview?.zone ?? 'center';

    const proxy = sidebar.getProxy(id);
    if (proxy) renderer.cacheImage(id, proxy);

    // Edge drop: split the frame and place the photo in the new half there.
    const newId = zone === 'center' ? NULL_ID : editor.insert_frame_at_edge(hitId, zone);
    if (newId !== NULL_ID) {
      editor.assign_image(newId, id);
      editor.select_face(newId);
    } else {
      // Center drop or empty frame: replace.
      editor.assign_image(hitId, id);
      editor.select_face(hitId);
    }

    commit();
    void registerImageSizes([id]);
  } else {
    // Multiple images — split the target frame, then assign one image per leaf.
    // First cut direction follows the frame's aspect ratio.
    const frames = getRenderList(editor, layoutRect.w, layoutRect.h);
    const target = frames.find(f => f.id === hitId);
    const preferVertical = target ? target.rect.w >= target.rect.h : true;

    const leafIds = splitFaceForMultiDrop(editor, hitId, imageIds.length, preferVertical);

    for (let i = 0; i < leafIds.length && i < imageIds.length; i++) {
      const imgId  = imageIds[i];
      const faceId = leafIds[i];
      const proxy  = sidebar.getProxy(imgId);
      if (proxy) renderer.cacheImage(imgId, proxy);
      editor.assign_image(faceId, imgId);
    }

    if (leafIds.length > 0) editor.select_face(leafIds[0]);
    commit();
    void registerImageSizes(imageIds.slice(0, leafIds.length));
  }
});

canvasEl.addEventListener('dblclick', (e) => {
  const rect = canvasEl.getBoundingClientRect();
  const textHit = renderer.hitTestText(e.clientX - rect.left, e.clientY - rect.top);
  if (textHit && textHit.part === 'body') {
    renderer.selectedTextIds = new Set([textHit.id]);
    editor.select_face(NULL_ID);
    refreshBoxModel();
    inlineEditor.start(textHit.id);
  }
});

canvasEl.addEventListener('mouseleave', (e) => {
  currentMode.onMouseLeave(e, { ...interactionCtx(), modeState });
  // Keep cutToolMode active when leaving the canvas so the tool stays selected
  if (currentMode !== cutToolMode) setMode(idleMode, {});
  dpiTooltip.hidden = true;
});

// ---------------------------------------------------------------------------
// Canvas tool button state helpers
// ---------------------------------------------------------------------------

function updateCutToolButton(active: boolean): void {
  document.getElementById('btn-cut-tool')!.classList.toggle('active', active);
}

function updateTextToolButton(active: boolean): void {
  document.getElementById('btn-add-text')!.classList.toggle('active', active);
}

let _swapToolActive = false;

function updateSwapToolButton(active: boolean): void {
  _swapToolActive = active;
  setSwapToolActive(active);
  document.getElementById('btn-swap-tool')!.classList.toggle('active', active);
}

let _newFrameToolActive = false;

function updateNewFrameToolButton(active: boolean): void {
  _newFrameToolActive = active;
  setNewFrameToolActive(active);
  if (!active) overlays.imageDropPreview = null;
  document.getElementById('btn-new-frame')!.classList.toggle('active', active);
}

/** Turns off the canvas tools that take over clicks on frames (cut, swap,
 *  new frame, margin edit), before another one is switched on. */
function deactivateCanvasTools(): void {
  if (_swapToolActive) updateSwapToolButton(false);
  if (_newFrameToolActive) updateNewFrameToolButton(false);
  setMarginEdit(false);
  if (currentMode === cutToolMode) {
    overlays.splitPreview = null;
    setMode(idleMode, {});
    updateCutToolButton(false);
  }
  canvasEl.style.cursor = 'default';
}

const _layoutTransformBtnIds = ['btn-flip-h', 'btn-flip-v', 'btn-rotate-cw', 'btn-rotate-ccw'] as const;

function updateLayoutTransformButtons(enabled: boolean): void {
  for (const id of _layoutTransformBtnIds) {
    (document.getElementById(id) as HTMLButtonElement).disabled = !enabled;
  }
}

const _distributeBtnIds = ['btn-distribute-v', 'btn-distribute-h'] as const;

function updateDistributeButtons(enabled: boolean): void {
  for (const id of _distributeBtnIds) {
    (document.getElementById(id) as HTMLButtonElement).disabled = !enabled;
  }
}

// ---------------------------------------------------------------------------
// Layout tool shared utilities
// ---------------------------------------------------------------------------

function _selectionSetMatches(activeIds: number[]): boolean {
  const cur = getAllSelected(editor);
  if (cur.length !== activeIds.length) return false;
  const set = new Set(activeIds);
  return cur.every(id => set.has(id));
}

function _deactivateAllLayoutDialogTools(): void {
  setMarginEdit(false);
  _deactivateOuterMarginTool();
  _deactivateInnerGapTool();
  _deactivateRandomizeLayoutTool();
}

// ---------------------------------------------------------------------------
// Outer margin tool
// ---------------------------------------------------------------------------

let _outerMarginActive = false;
let _outerMarginDefaults: Sides = { top: 0, right: 0, bottom: 0, left: 0 };
let _outerMarginDefaultsSet = false;
// Whether the dialog's values count from the trim edge (remembered for the session).
let _outerMarginFromTrim = false;
let _outerMarginActiveSelIds: number[] = [];
let _outerMarginOriginalOffsets = '{}';
let _outerMarginOriginalMargins: MarginInsets = { top: 0, right: 0, bottom: 0, left: 0 };

const _outerMarginDialog = new OuterMarginDialog(
  document.getElementById('outer-margin-dialog') as HTMLElement,
  (margins, fromTrim) => {
    _outerMarginFromTrim = fromTrim;
    setSelectionOuterMarginsAndAdjust(editor, { ...margins, from_trim: fromTrim }, _outerMarginOriginalOffsets, _outerMarginOriginalMargins);
    if (margins.top    !== null) _outerMarginDefaults.top    = margins.top;
    if (margins.right  !== null) _outerMarginDefaults.right  = margins.right;
    if (margins.bottom !== null) _outerMarginDefaults.bottom = margins.bottom;
    if (margins.left   !== null) _outerMarginDefaults.left   = margins.left;
    commit();
  },
);

function _outerMarginSelectionMatches(): boolean {
  return _selectionSetMatches(_outerMarginActiveSelIds);
}

function _deactivateOuterMarginTool(): void {
  _outerMarginActive = false;
  _outerMarginActiveSelIds = [];
  _outerMarginOriginalOffsets = '{}';
  _outerMarginOriginalMargins = { top: 0, right: 0, bottom: 0, left: 0 };
  _outerMarginDialog.hide();
  document.getElementById('btn-outer-margin')!.classList.remove('active');
}

function updateOuterMarginButton(enabled: boolean): void {
  const btn = document.getElementById('btn-outer-margin') as HTMLButtonElement;
  btn.disabled = !enabled;
  if (!enabled && _outerMarginActive) _deactivateOuterMarginTool();
}

document.getElementById('btn-outer-margin')!.addEventListener('click', () => {
  if (_outerMarginActive) {
    _deactivateOuterMarginTool();
    return;
  }
  if (editor.get_selection_count() === 0) return;
  if (!_outerMarginDefaultsSet) {
    const v = editor.get_bleed_mm() + editor.get_safe_zone_mm();
    _outerMarginDefaults = { top: v, right: v, bottom: v, left: v };
    _outerMarginDefaultsSet = true;
  }
  _deactivateAllLayoutDialogTools();
  _outerMarginActive = true;
  _outerMarginActiveSelIds = getAllSelected(editor);
  undoManager.snapshot();
  _outerMarginOriginalOffsets = getInnerEdgeOffsets(editor);
  _outerMarginOriginalMargins = getSelectionOuterMargins(editor);
  setSelectionOuterMarginsAndAdjust(editor, { ..._outerMarginDefaults, from_trim: _outerMarginFromTrim }, _outerMarginOriginalOffsets, _outerMarginOriginalMargins);
  commit();
  _outerMarginDialog.show(_outerMarginDefaults, _outerMarginFromTrim, editor.get_bleed_mm());
  document.getElementById('btn-outer-margin')!.classList.add('active');
});

// ---------------------------------------------------------------------------
// Margin edit tool — a box around the selected frames; dragging its handles
// moves the selection's outer margins (marginDragMode in interaction.ts).
// Stays on while the selection changes, like the swap tool. Its dialog holds
// the automatic background border toggle, remembered for the session.
// ---------------------------------------------------------------------------

const _marginEditSettings: MarginEditSettings = { autoBorder: true };
setMarginAutoBorder(_marginEditSettings.autoBorder);

const _marginEditDialog = new MarginEditDialog(
  document.getElementById('margin-edit-dialog') as HTMLElement,
  (settings) => {
    Object.assign(_marginEditSettings, settings);
    setMarginAutoBorder(settings.autoBorder);
    // The switch acts on the current selection at once: on adds background
    // borders from its margins, off removes them. One undo step, if any.
    if (editor.get_selection_count() === 0) return;
    const pending = settings.autoBorder
      ? editor.auto_background_borders_pending()
      : getBoxModel(editor).border?.background !== false;
    if (!pending) return;
    undoManager.snapshot();
    if (settings.autoBorder) editor.apply_auto_background_borders();
    else editor.clear_selection_background_borders();
    commit();
  },
);

/** The margin edit dialog's notice: why no box is shown, if none is. */
function _updateMarginEditNotice(): void {
  const n = editor.get_selection_count();
  _marginEditDialog.setNotice(
    n === 0 ? 'Select frames to edit their outer margins.'
      : editor.selection_is_rectangle() ? null
      : 'Margins can be dragged only for frames that together form a rectangle.');
}

function setMarginEdit(active: boolean): void {
  if (renderer.marginEdit === active) return;
  renderer.marginEdit = active;
  document.getElementById('btn-margin-edit')!.classList.toggle('active', active);
  if (active) { _marginEditDialog.show(_marginEditSettings); _updateMarginEditNotice(); } else _marginEditDialog.hide();
  redraw();
}

document.getElementById('btn-margin-edit')!.addEventListener('click', () => {
  if (renderer.marginEdit) { setMarginEdit(false); return; }
  _deactivateAllLayoutDialogTools();
  deactivateCanvasTools();
  setMarginEdit(true);
});

// ---------------------------------------------------------------------------
// Inner gap tool
// ---------------------------------------------------------------------------

let _innerGapActive = false;
let _innerGapDefaults: InnerGaps = { h: 5, v: 5 };
let _innerGapActiveSelIds: number[] = [];

const _innerGapDialog = new InnerGapDialog(
  document.getElementById('inner-gap-dialog') as HTMLElement,
  (gaps) => {
    setSelectionInnerGaps(editor, gaps);
    if (gaps.h !== null) _innerGapDefaults.h = gaps.h;
    if (gaps.v !== null) _innerGapDefaults.v = gaps.v;
    commit();
  },
);

function _innerGapSelectionMatches(): boolean {
  return _selectionSetMatches(_innerGapActiveSelIds);
}

function _deactivateInnerGapTool(): void {
  _innerGapActive = false;
  _innerGapActiveSelIds = [];
  _innerGapDialog.hide();
  document.getElementById('btn-inner-gap')!.classList.remove('active');
}

function updateInnerGapButton(enabled: boolean): void {
  const btn = document.getElementById('btn-inner-gap') as HTMLButtonElement;
  btn.disabled = !enabled;
  if (!enabled && _innerGapActive) _deactivateInnerGapTool();
}

document.getElementById('btn-inner-gap')!.addEventListener('click', () => {
  if (_innerGapActive) {
    _deactivateInnerGapTool();
    return;
  }
  if (editor.get_selection_count() < 2) return;
  _deactivateAllLayoutDialogTools();
  _innerGapActive = true;
  _innerGapActiveSelIds = getAllSelected(editor);
  undoManager.snapshot();
  setSelectionInnerGaps(editor, _innerGapDefaults);
  commit();
  _innerGapDialog.show(_innerGapDefaults);
  document.getElementById('btn-inner-gap')!.classList.add('active');
});

// ---------------------------------------------------------------------------
// Clear gaps tool
// ---------------------------------------------------------------------------

document.getElementById('btn-clear-gaps')!.addEventListener('click', () => {
  if (editor.get_selection_count() === 0) return;
  _deactivateAllLayoutDialogTools();
  undoManager.snapshot();
  const _clearOriginalOffsets = getInnerEdgeOffsets(editor);
  const _clearOriginalMargins = getSelectionOuterMargins(editor);
  clearSelectionGaps(editor);
  for (const id of getAllSelected(editor)) {
    editor.set_face_frame_rotation(id, 0);
  }
  // Shift inner edge offsets to preserve relative layout after outer half-gaps were zeroed.
  setSelectionOuterMarginsAndAdjust(
    editor,
    { top: 0, right: 0, bottom: 0, left: 0 },
    _clearOriginalOffsets,
    _clearOriginalMargins,
  );
  commit();
});

// ---------------------------------------------------------------------------
// Randomize layout tool
// ---------------------------------------------------------------------------

let _randomizeLayoutActive = false;

function _applyRandomizeLayout(values: { gapMin: number; gapMax: number; rotMin: number; rotMax: number }): void {
  undoManager.snapshot();
  // Random inner gaps, rotations and stacking on the selection — the same
  // operation collage layouts run (layout_ops.rs).
  applyFrameOps(editor, [{
    op: 'randomize-layout', gap_min: values.gapMin, gap_max: values.gapMax, rot_min: values.rotMin, rot_max: values.rotMax,
  }]);
  commit();
}

function _deactivateRandomizeLayoutTool(): void {
  _randomizeLayoutActive = false;
  _randomizeLayoutDialog.hide();
  document.getElementById('btn-randomize-layout')!.classList.remove('active');
}

const _randomizeLayoutDialog = new RandomizeLayoutDialog(
  document.getElementById('randomize-layout-dialog') as HTMLElement,
  (values) => _applyRandomizeLayout(values),
);

document.getElementById('btn-randomize-layout')!.addEventListener('click', () => {
  if (_randomizeLayoutActive) {
    _deactivateRandomizeLayoutTool();
    return;
  }
  _deactivateAllLayoutDialogTools();
  _randomizeLayoutActive = true;
  document.getElementById('btn-randomize-layout')!.classList.add('active');
  _applyRandomizeLayout(_randomizeLayoutDialog.getValues());
  _randomizeLayoutDialog.show();
});

// ---------------------------------------------------------------------------
// Keyboard events
// ---------------------------------------------------------------------------

/** Canvas toolbar hotkeys: the typed key in lower case, `shift+` for the
 *  Shift variant. A hotkey presses its button, so it does exactly what the
 *  click does, and nothing while the button is disabled. Keep the buttons'
 *  titles and web/docs/shortcuts.md in step. */
const TOOL_HOTKEYS: Record<string, string> = {
  'k':       'btn-cut-tool',
  's':       'btn-swap-tool',
  'n':       'btn-new-frame',
  'shift+h': 'btn-flip-h',
  'shift+v': 'btn-flip-v',
  'r':       'btn-rotate-cw',
  'shift+r': 'btn-rotate-ccw',
  'd':       'btn-distribute-h',
  'shift+d': 'btn-distribute-v',
  'e':       'btn-clear-gaps',
  'o':       'btn-outer-margin',
  'm':       'btn-margin-edit',
  'g':       'btn-inner-gap',
  'x':       'btn-randomize-layout',
};

/** Swap command, Ctrl/Cmd+Shift+<key>: the first press marks the selected
 *  frames (a rectangular selection), the second, with another rectangular
 *  selection (on any spread), swaps the two regions: frames, photos and
 *  styling, each fitted into the other's outline. Two single frames swap
 *  only their photos. Pressed again on the marked frames, it unmarks them. */
const SWAP_COMMAND_KEY = 'x';
const SWAP_COMMAND_LABEL = 'Ctrl/Cmd+Shift+X';

function swapCommand(): void {
  const faceIds = getAllSelected(editor);
  if (faceIds.length === 0) {
    showToast(`Select frames, then press ${SWAP_COMMAND_LABEL} to swap them with another selection.`, 'info');
    return;
  }
  const here = { spreadId: editor.get_current_spread_id(), faceIds };
  const mark = getSwapMark();
  if (!mark) {
    const copy = copySelectedLayout(editor);
    if (!copy.ok) { showToast(copy.error ?? 'The selected frames cannot be swapped.', 'error', 5000); return; }
    setSwapMark(here);
    showToast(`Marked. Select other frames, on any spread, and press ${SWAP_COMMAND_LABEL} again to swap them.`, 'info');
    redraw();
    return;
  }
  const sameFrames = mark.spreadId === here.spreadId && mark.faceIds.length === faceIds.length
    && mark.faceIds.every(id => faceIds.includes(id));
  if (sameFrames) { setSwapMark(null); redraw(); return; }
  if (mark.faceIds.length === 1 && faceIds.length === 1) {
    setSwapMark(null);
    undoManager.snapshot();
    if (editor.move_photo(mark.spreadId, mark.faceIds[0], faceIds[0], 'center') === NULL_ID) {
      showToast('The marked frame no longer exists.', 'error');
    }
    commit();
    return;
  }
  const marked = Uint32Array.from(mark.faceIds);
  const error = editor.get_swap_regions_error(mark.spreadId, marked);
  if (error) { showToast(`Cannot swap: ${error}`, 'error', 5000); return; }
  setSwapMark(null);
  undoManager.snapshot();
  editor.swap_regions(mark.spreadId, marked);
  renderer.selectedTextIds.clear();
  commit();
}

/** The toolbar button `e` presses, if any: only without Ctrl/Cmd/Alt, not on
 *  auto-repeat, outside form fields and modal dialogs, and not mid-drag. */
function toolHotkeyButton(e: KeyboardEvent): HTMLButtonElement | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return null;
  if (currentMode !== idleMode && currentMode !== cutToolMode && currentMode !== textPlaceMode) return null;
  if ((e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable]')) return null;
  if (!startScreenEl.hidden || document.querySelector('dialog[open]')) return null;
  const id = TOOL_HOTKEYS[(e.shiftKey ? 'shift+' : '') + e.key.toLowerCase()];
  return id ? document.getElementById(id) as HTMLButtonElement : null;
}

document.addEventListener('keydown', (e) => {
  // Save / Save As work everywhere (and keep the browser's "Save page" away).
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (!startScreenEl.hidden || document.querySelector('dialog[open]')) return;
    if (e.shiftKey) saveAs(); else void saveInPlace();
    return;
  }
  if ((e.target as HTMLElement).tagName === 'INPUT'
    || (e.target as HTMLElement).tagName === 'TEXTAREA') return;

  if (previewActive) {
    if (e.key === 'Escape') { closePreview(); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      const idx = editor.get_current_spread_index();
      if (idx > 0) { editor.set_current_spread(idx - 1); renderPreview(); }
      e.preventDefault();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      const idx = editor.get_current_spread_index();
      if (idx < editor.get_spread_count() - 1) { editor.set_current_spread(idx + 1); renderPreview(); }
      e.preventDefault();
    }
    return;
  }

  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
    undoManager.undo(); commit(); e.preventDefault(); return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.shiftKey && e.key === 'z'))) {
    undoManager.redo(); commit(); e.preventDefault(); return;
  }
  // With the footer focused, copy / cut / paste act on whole spreads.
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && footerSpreadSelected) {
    const key = e.key.toLowerCase();
    if (key === 'c' || key === 'x') { copySpreads(key === 'x'); e.preventDefault(); return; }
    if (key === 'v' && spreadClipboard) { pasteSpreads(); e.preventDefault(); return; }
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === SWAP_COMMAND_KEY) {
    swapCommand(); e.preventDefault(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !e.shiftKey) {
    const result = copySelectedLayout(editor);
    if (result.ok && result.clipboard) {
      layoutClipboard = result.clipboard;
      showToast(`Copied ${editor.get_selection_count()} frame${editor.get_selection_count() === 1 ? '' : 's'}.`);
    } else {
      showToast(result.error ?? 'The selected frames cannot be copied.', 'error', 5000);
    }
    e.preventDefault(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && !e.shiftKey) {
    if (!layoutClipboard) {
      showToast('Copy a rectangular frame selection first.', 'info');
      e.preventDefault(); return;
    }
    const error = getLayoutPasteError(editor, layoutClipboard);
    if (error) {
      showToast(`Cannot paste layout: ${error}`, 'error', 5000);
      e.preventDefault(); return;
    }
    undoManager.snapshot();
    if (pasteLayout(editor, layoutClipboard)) {
      renderer.selectedTextIds.clear();
      commit();
    } else {
      showToast('Cannot paste layout: the selected target is incompatible.', 'error');
    }
    e.preventDefault(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
    editor.select_all();
    renderer.selectedTextIds = new Set(getTextElements(editor).map(t => t.id));
    commit(); e.preventDefault(); return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { setZoom(renderer.zoom * 1.25); e.preventDefault(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '-') { setZoom(renderer.zoom / 1.25); e.preventDefault(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') { renderer.panX = 0; renderer.panY = 0; setZoom(1.0); e.preventDefault(); return; }

  if (currentMode.onKeyDown) {
    currentMode.onKeyDown(e, { ...interactionCtx(), modeState });
    if (e.defaultPrevented) return;
  }

  const toolBtn = toolHotkeyButton(e);
  if (toolBtn) {
    if (!toolBtn.disabled) toolBtn.click();
    e.preventDefault();
    return;
  }

  let handled = true;

  switch (e.key) {
    case 'N': {
      undoManager.snapshot();
      addPageChecked();
      redraw();
      break;
    }
    case 't':
    case 'T': {
      canvasEl.style.cursor = 'crosshair';
      setMode(textPlaceMode, {});
      updateTextToolButton(true);
      break;
    }
    case 'Escape': {
      if (isBgAdjustActive()) { setBgAdjust(false); break; }
      if (renderer.marginEdit) { setMarginEdit(false); break; }
      // A frame marked for swapping is unmarked first.
      if (getSwapMark()) { setSwapMark(null); redraw(); break; }
      if (_swapToolActive) { updateSwapToolButton(false); canvasEl.style.cursor = 'default'; redraw(); }
      if (_newFrameToolActive) { updateNewFrameToolButton(false); canvasEl.style.cursor = 'default'; redraw(); }
      if (currentMode === cutToolMode) {
        overlays.splitPreview = null;
        canvasEl.style.cursor = 'default';
        setMode(idleMode, {});
        updateCutToolButton(false);
        redraw();
      } else if (currentMode === textPlaceMode) {
        canvasEl.style.cursor = 'default';
        setMode(idleMode, {});
      } else if (renderer.selectedTextIds.size > 0) {
        renderer.selectedTextIds.clear();
        commit();
      } else if (editor.get_selected_segment_count() > 0) {
        editor.select_segment(NULL_ID);
        commit();
      } else {
        editor.select_face(NULL_ID);
        commit();
      }
      break;
    }
    case 'Delete':
    case 'Backspace': {
      if (footerSpreadSelected && editor.can_remove_pages(Uint32Array.from(selectedContentSpreads()))) {
        void confirmDeleteSpread();
        break;
      }
      if (renderer.selectedTextIds.size > 0) {
        undoManager.snapshot();
        for (const id of renderer.selectedTextIds) deleteTextElement(editor, id);
        renderer.selectedTextIds.clear();
        commit();
      } else if (editor.get_selected_segment_count() > 0) {
        undoManager.snapshot();
        editor.delete_selected_segment();
        commit();
      } else {
        // Filled frames are emptied first; a second press deletes them.
        undoManager.snapshot();
        if (!editor.clear_selected_images()) editor.delete_selected();
        commit();
      }
      break;
    }
    case 'ArrowLeft':
    case 'ArrowUp': {
      const idx = editor.get_current_spread_index();
      if (idx > 0) {
        inlineEditor.stop();
        editor.set_current_spread(idx - 1);
        commit();
      }
      break;
    }
    case 'ArrowRight':
    case 'ArrowDown': {
      const idx = editor.get_current_spread_index();
      if (idx < editor.get_spread_count() - 1) {
        inlineEditor.stop();
        editor.set_current_spread(idx + 1);
        commit();
      }
      break;
    }
    default: handled = false;
  }

  if (handled) e.preventDefault();
});

// ---------------------------------------------------------------------------
// Toolbar
// ---------------------------------------------------------------------------

/** The project-name dialog, only for browsers that can't write files (e.g.
 *  Firefox): there the name is all a "Save As" chooses, for the download. */
const saveNameDialog = (() => {
  const dlg    = document.getElementById('save-name-dialog') as HTMLDialogElement;
  const input  = document.getElementById('save-name-input')  as HTMLInputElement;
  const btnOk  = document.getElementById('btn-save-name-ok')     as HTMLButtonElement;
  const btnCan = document.getElementById('btn-save-name-cancel') as HTMLButtonElement;

  const doSave = async () => {
    const name = input.value.trim() || 'project';
    dlg.close();
    await saveUnderNewFile(name);
  };

  btnOk.addEventListener('click', () => { void doSave(); });
  btnCan.addEventListener('click', () => dlg.close());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); void doSave(); }
  });

  return {
    open(): void {
      input.value = lastSaveName;
      dlg.showModal();
      input.select();
    },
  };
})();

/** Save under a new file named after `name`: the system save dialog (the
 *  user can rename there), or a download where the browser can't write files. */
async function saveUnderNewFile(name: string): Promise<void> {
  const json = editor.save_state();
  const res = await saveProject(json, name, projectPhotoMeta());
  if (!res.ok) return;
  setProjectFile(res.handle, json, res.name, true);
  linkProjectFolder();
  if (!res.handle) showToast(`Downloaded ${res.name}.photobook.`, 'info', 2500);
}

/** Save As (project name, Ctrl+Shift+S, File menu): straight to the system
 *  save dialog; browsers without one ask for the name first. */
function saveAs(): void {
  if (canWriteFiles()) void saveUnderNewFile(lastSaveName);
  else saveNameDialog.open();
}

// The save-state popover: the full status and the autosave preference
// (only where the browser can write a chosen file again).
(() => {
  const popover = document.getElementById('save-popover')!;
  const auto = document.getElementById('save-autosave') as HTMLInputElement;
  document.getElementById('save-autosave-row')!.hidden = !canWriteFiles();
  popover.addEventListener('toggle', (e) => {
    if ((e as Event & { newState?: string }).newState !== 'open') return;
    auto.checked = autosaveToFileEnabled();
    const r = saveStateBtn.getBoundingClientRect();
    popover.style.top = `${r.bottom + 6}px`;
    popover.style.left = `${Math.max(8, Math.min(r.left - 8, innerWidth - popover.offsetWidth - 8))}px`;
  });
  auto.addEventListener('change', () => {
    writePrefs({ autosaveToFile: auto.checked });
    flushAutosave(); // writes pending changes now when switched on; updates the status
  });
})();

/** Save (Ctrl+S): write the open project file in place, asking for write
 *  permission again if a reload dropped it. Without a writable file, a named
 *  project saves straight away under its name (a download where the browser
 *  can't write files, e.g. Firefox; else the save picker); an unnamed one
 *  asks for a name first (Save As). */
async function saveInPlace(): Promise<void> {
  const file = projectFile;
  if (file && await filePermission(file, true)) {
    if (await writeToFile(file, false)) showToast(`Saved to ${file.name}.`, 'info', 1500);
    return;
  }
  if (!projectNamed) { saveAs(); return; }
  await saveUnderNewFile(lastSaveName);
}

document.getElementById('btn-save-project')!.addEventListener('click', () => { void saveInPlace(); });
document.getElementById('doc-name-btn')!.addEventListener('click', saveAs);

/** Before another project replaces the open one: when it has changes that
 *  autosave won't write to its file (not saved yet this session, no file,
 *  autosave off or paused), ask whether to save them. False = keep the open
 *  project (Cancel, Escape, or the save didn't happen). */
async function keepOrDropUnsavedChanges(): Promise<boolean> {
  if (!startScreenEl.hidden) return true; // nothing is being edited yet
  const json = editor.save_state();
  if (json === savedJson) return true;
  if (projectFile && autosaveToFileEnabled() && fileAutosaveArmed && !fileAutosavePaused) {
    return writeToFile(projectFile, true);
  }
  const name = projectFile?.name.replace(/\.(photobook|json)$/i, '') ?? (projectNamed ? lastSaveName : 'this project');
  const choice = await confirmDialog(`Save the changes to “${name}” before opening another project?`, [
    { id: 'save', label: 'Save', className: 'btn-confirm' },
    { id: 'discard', label: "Don't Save" },
    { id: 'cancel', label: 'Cancel' },
  ]);
  if (choice === 'discard') return true;
  if (choice !== 'save') return false;
  await saveInPlace();
  return editor.save_state() === savedJson;
}

/** The version Revert to Last Opened goes back to: the document read when
 *  the project was opened (this session, or the session restored), else, in
 *  the desktop app, the project file's ".bak" copy. */
async function lastOpenedVersion(): Promise<{ json: string; photos?: PhotoMetaMap; when: string } | null> {
  if (lastOpened) return { json: lastOpened.json, photos: lastOpened.photos, when: new Date(lastOpened.opened).toLocaleString() };
  if (!projectFile) return null;
  const text = await readProjectBackup(projectFile);
  if (text === null) return null;
  const read = parseProject(text, projectFile, projectFile.name);
  if (!read.ok) return null;
  const saved = Date.parse(read.file.saved);
  return {
    json: read.documentJson,
    photos: read.file.photos,
    when: Number.isFinite(saved) ? new Date(saved).toLocaleString() : `${projectFile.name}.bak`,
  };
}

/** The save popover's Revert button: shown while there may be a version to go back to. */
function refreshRevertButton(): void {
  document.getElementById('save-revert')!.hidden = !(lastOpened || (projectFile && canBackupProjects()));
}

/** Revert to Last Opened: the project as it was opened, as one undo step.
 *  Like any edit it reaches the file with the next Save (or autosave once
 *  armed); until then the file keeps the later version. */
async function revertToLastOpened(): Promise<void> {
  const version = await lastOpenedVersion();
  const name = projectFile?.name.replace(/\.(photobook|json)$/i, '') ?? lastSaveName;
  if (!version) {
    showToast(`There is no opened version of “${name}” to go back to.`, 'info');
    return;
  }
  if (version.json === editor.save_state()) {
    showToast(`“${name}” is unchanged since it was opened.`, 'info', 2500);
    return;
  }
  const choice = await confirmDialog(
    `Revert “${name}” to the version opened ${version.when}? The changes since then are removed from the book. You can undo this.`,
    [{ id: 'revert', label: 'Revert', className: 'btn-danger' }, { id: 'cancel', label: 'Cancel' }],
  );
  if (choice !== 'revert') return;
  inlineEditor.stop();
  if (!undoManager.replaceState(version.json)) {
    showToast('Could not read the opened version.', 'error');
    return;
  }
  photoMeta.merge(version.photos, id => id); // details of photos the later version no longer used
  refreshPageRules();
  registerRememberedImageSizes();
  void checkMissingFonts();
  checkMissingImages();
  refreshOrderButton();
  footer.update(editor, renderer);
  redraw();
  showToast(`Reverted to the version opened ${version.when}. Save to keep it in the file.`, 'info', 3500);
}

document.getElementById('save-revert')!.addEventListener('click', () => {
  document.getElementById('save-popover')!.hidePopover();
  void revertToLastOpened();
});

/** Run the open-project picker + load flow. Returns true when a project was
 *  loaded, false on cancel or error (errors surface an alert). Shared by the
 *  toolbar Open button and the start screen. */
async function runOpenProject(file?: FileSystemFileHandle): Promise<boolean> {
  flushAutosave(); // the current project's last edits reach its file first
  const result = await openProject(editor, file, keepOrDropUnsavedChanges);
  if (!result.ok) {
    if (result.reason === 'cancelled') return false;
    if (result.reason === 'version_too_new') {
      alert('This file was saved by a newer version of Photobook and cannot be opened.');
    } else if (result.reason === 'wrong_format') {
      alert('Not a valid Photobook file.');
    } else {
      alert('Could not open the project file.');
    }
    return false;
  }
  refreshPageRules(); // before the baseline: not an unsaved change
  photoMeta.reset(result.file.photos);
  const openedJson = editor.save_state();
  setProjectFile(result.handle, openedJson, result.name);
  lastOpened = { json: openedJson, photos: result.file.photos, opened: Date.now() };
  if (result.handle) void writeLastOpened({ ...lastOpened, file: result.handle });
  refreshRevertButton();
  await afterProjectLoaded(result.handle);
  return true;
}

document.getElementById('btn-open-project')!.addEventListener('click', () => { void runOpenProject(); });

// ---------------------------------------------------------------------------
// Recent projects — the start screen's Open card and the toolbar's Open menu.
// Stored file handles, so only where the browser hands them out (Chromium,
// desktop app); elsewhere the lists stay empty and hidden.
// ---------------------------------------------------------------------------

/** Open a remembered project file. Call from a click: a reload drops the
 *  permission on stored handles and asking again needs the user gesture. */
async function openRecentProject(file: FileSystemFileHandle): Promise<boolean> {
  const name = file.name.replace(/\.photobook$/i, '');
  if (!(await filePermission(file, true))) {
    showToast(`Permission to open “${name}” was not granted.`, 'error');
    return false;
  }
  try {
    await file.getFile();
  } catch {
    showToast(`“${name}” can no longer be found. It was removed from the recent projects.`, 'error');
    await forgetProject(file);
    refreshRecentProjects();
    return false;
  }
  return runOpenProject(file);
}

/** Fill `list` with one row per recent project: the name opens it, × forgets it. */
function fillRecentList(
  list: HTMLElement,
  entries: RecentProject[],
  onOpen: (file: FileSystemFileHandle) => void,
): void {
  list.replaceChildren(...entries.map(({ file, used }) => {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'recent-open';
    const path = (file as { desktopPath?: string }).desktopPath;
    open.title = path ?? file.name;
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = file.name.replace(/\.photobook$/i, '');
    const date = document.createElement('span');
    date.className = 'recent-date';
    date.textContent = new Date(used).toLocaleDateString();
    open.append(name, date);
    open.addEventListener('click', () => onOpen(file));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'recent-remove';
    remove.title = 'Remove from recent projects';
    remove.setAttribute('aria-label', `Remove ${name.textContent} from recent projects`);
    remove.innerHTML = '<i class="ti ti-x" aria-hidden="true"></i>';
    remove.addEventListener('click', () => { void forgetProject(file).then(refreshRecentProjects); });
    li.append(open, remove);
    return li;
  }));
}

/** Set by the start screen: re-fills its list (it also needs to enter the editor). */
let refreshStartRecent: ((entries: RecentProject[]) => void) | null = null;

const openRecentBtn = document.getElementById('btn-open-recent') as HTMLButtonElement;
const openRecentPopover = document.getElementById('open-recent-popover')!;
const openRecentList = document.getElementById('open-recent-list')!;

/** Re-read the recent projects and refill both lists. The toolbar menu leaves
 *  out the project that is open. */
function refreshRecentProjects(): void {
  void (async () => {
    const entries = await recentProjects();
    refreshStartRecent?.(entries);
    const current = projectFile;
    const others: RecentProject[] = [];
    for (const e of entries) {
      if (!current || !(await e.file.isSameEntry(current).catch(() => false))) others.push(e);
    }
    fillRecentList(openRecentList, others, (file) => {
      openRecentPopover.hidePopover();
      void openRecentProject(file);
    });
    openRecentBtn.hidden = others.length === 0;
    if (others.length === 0 && openRecentPopover.matches(':popover-open')) openRecentPopover.hidePopover();
  })();
}

openRecentPopover.addEventListener('toggle', (e) => {
  if ((e as Event & { newState?: string }).newState !== 'open') return;
  const r = openRecentBtn.getBoundingClientRect();
  openRecentPopover.style.top = `${r.bottom + 6}px`;
  openRecentPopover.style.left = `${Math.max(8, Math.min(r.right - openRecentPopover.offsetWidth, innerWidth - openRecentPopover.offsetWidth - 8))}px`;
});

/** Shared post-load flow for opened projects and restored autosave sessions.
 *  Re-attaches an image folder (permission prompt allowed — call from a user
 *  gesture) and feeds it to the missing-image modal, so a project whose images
 *  are still in place re-links itself. The folder is the one last used with
 *  the project `file`, or else the most recently opened one. */
async function afterProjectLoaded(file: FileSystemFileHandle | null): Promise<void> {
  sidebar.clearLoadedImages(); // discard images from any previous project session
  layoutClipboard = null;      // copied image IDs belong to the previous project
  spreadClipboard = null;
  undoManager.reset();
  refreshBoxModel();
  checkMissingFonts();
  refreshOrderButton();
  registerRememberedImageSizes();
  redraw();

  const t0 = performance.now();
  const since = () => `${Math.round(performance.now() - t0)} ms`;
  // Desktop app: photos named by absolute path load from where they are, and
  // a project package's photos from beside its project file.
  sidebar.registerFileHandles(await imageHandlesForIds([...getUsedImageIds(editor)], file));

  currentFolder = null;
  extraFolders = file ? await projectExtraFolders(file) : [];
  const ownFolder = file ? await projectFolder(file) : null;
  let folder: FileSystemDirectoryHandle | null = ownFolder ?? (await recentFolders())[0] ?? null;
  if (folder && !(await folderPermission(folder, true))) folder = null;
  if (folder) {
    autoOpeningFolder = true;
    try {
      await sidebar.openFolderHandle(folder);
    } finally {
      autoOpeningFolder = false;
    }
    console.info(`[images] project folder “${folder.name}” listed after ${since()}`);
  }

  // Photos of imported spreads, from their own folders.
  const usedIds = [...getUsedImageIds(editor)];
  const extra: ExtraPhotoFolder[] = [];
  for (const e of extraFolders) if (await folderPermission(e.folder, true)) extra.push(e);
  if (extra.length > 0) {
    const loaded = new Set(sidebar.loadedImageIds());
    sidebar.linkImages(await findInExtraFolders(usedIds.filter(id => !loaded.has(id)), extra));
  }

  // Show the image-loader modal for any images not already in the sidebar.
  const loadedIds = new Set(sidebar.loadedImageIds());
  const missing = usedIds.filter(id => !loadedIds.has(id));
  if (missing.length > 0) {
    openImageLoader(missing);
    // A re-attached folder resolves what it can immediately; the modal closes
    // itself when nothing remains missing. onClose runs checkMissingImages().
    if (folder) {
      await imageLoaderModal.scanHandle(folder);
      console.info(`[images] project photos matched after ${since()}`);
    }
  } else {
    checkMissingImages();
  }

  // A fallback folder becomes the project's own once it held its photos.
  if (folder && folder !== ownFolder) {
    const loaded = new Set(sidebar.loadedImageIds(false));
    if (usedIds.some(id => loaded.has(id) && !extraFolderOf(id, extraFolders))) linkProjectFolder();
  }
  void refreshPhotoMeta(); // pixel sizes of the photos found (low-DPI badges)
}

// ---------------------------------------------------------------------------
// Import spreads from another project file
// ---------------------------------------------------------------------------

const importSpreadsDialog = new ImportSpreadsDialog({
  editor,
  renderer,
  photoFolders: () => ({ folder: currentFolder, extra: extraFolders }),
  decodePhoto: (blob, maxSide) => sidebar.decodeBlob(blob, maxSide),
  onImport: (source, request, photos) => {
    inlineEditor.stop();
    undoManager.snapshot();
    const pagesBefore = getInteriorPageCount(editor);
    const res = importSpreads(editor, source.documentJson, request);
    if (!res.ok) {
      showToast(`Could not import spreads from “${source.name}”.`, 'error');
      return false;
    }
    warnIfPastPageMax(pagesBefore);
    // Extra folders the imported photos refer to stay with the project.
    const added = photos.extra.filter(e =>
      !extraFolders.some(k => k.prefix === e.prefix) && res.image_ids.some(id => id.startsWith(`${e.prefix}/`)));
    if (added.length > 0) {
      extraFolders = [...extraFolders, ...added];
      linkProjectFolder();
    }
    // The source file's photo details, under the ids the photos have here.
    const imported = new Set(res.image_ids);
    photoMeta.merge(source.photos, (id) => {
      const to = photos.renames[id] ?? id;
      return imported.has(to) ? to : null;
    });
    registerRememberedImageSizes();
    commit();
    showToast(`Imported ${res.count} spread${res.count === 1 ? '' : 's'} from “${source.name}”.`);
    for (const w of res.warnings) showToast(w, 'info', 8000);
    void linkImportedPhotos(res.image_ids, photos);
    return true;
  },
});

/** Make imported photos available: desktop paths from disk, browser photos
 *  found in the source project's folder linked to the sidebar; the rest go to
 *  the missing-photo dialog. */
async function linkImportedPhotos(ids: string[], photos: SourcePhotos): Promise<void> {
  sidebar.registerFileHandles(await imageHandlesForIds(ids));
  const loaded = new Set(sidebar.loadedImageIds());
  sidebar.linkImages(new Map([...photos.files].filter(([id]) => ids.includes(id) && !loaded.has(id))));
  const available = new Set(sidebar.loadedImageIds());
  const missing = ids.filter(id => !available.has(id));
  if (missing.length > 0) openImageLoader(missing);
  else checkMissingImages();
  redraw();
  void registerImageSizes(ids.filter(id => available.has(id)));
}

async function runImportSpreads(): Promise<void> {
  const read = await readProject();
  if (!read.ok) {
    if (read.reason === 'cancelled') return;
    showToast(read.reason === 'version_too_new'
      ? 'This file was saved by a newer version of Photobook and cannot be imported.'
      : read.reason === 'wrong_format' || read.reason === 'invalid_json'
        ? 'Not a valid Photobook file.'
        : 'Could not read the project file.', 'error');
    return;
  }
  // The source project's photo folders, if this browser remembers them.
  let folder = read.handle ? await projectFolder(read.handle) : null;
  if (folder && !(await folderPermission(folder, true))) folder = null;
  const extra: ExtraPhotoFolder[] = [];
  for (const e of read.handle ? await projectExtraFolders(read.handle) : []) {
    if (await folderPermission(e.folder, true)) extra.push(e);
  }
  const folders = { folder, extra };
  if (!importSpreadsDialog.open({ documentJson: read.documentJson, name: read.name, folders, photos: read.file.photos })) {
    showToast(`Could not read the spreads of “${read.name}”.`, 'error');
  }
}

document.getElementById('btn-import-spreads')!.addEventListener('click', () => { void runImportSpreads(); });

document.getElementById('btn-add-spread')!.addEventListener('click', () => {
  undoManager.snapshot();
  if (!addPageChecked()) return;
  redraw();
});

document.getElementById('btn-remove-spread')!.addEventListener('click', () => {
  const reason = spreadDeleteBlockReason();
  if (reason === null) {
    void confirmDeleteSpread();
  } else {
    void confirmDialog(reason, [{ id: 'ok', label: 'OK' }]);
  }
});

document.getElementById('btn-add-text')!.addEventListener('click', () => {
  const spreadInfo = getSpreadInfo(editor);
  let x_mm = spreadInfo.layout_x_mm + spreadInfo.layout_w_mm / 2;
  let y_mm = spreadInfo.height_mm / 2;
  const existing = getTextElements(editor);
  const OFFSET_MM = 5;
  while (existing.some(t => Math.abs(t.x_mm - x_mm) < 1 && Math.abs(t.y_mm - y_mm) < 1)) {
    x_mm += OFFSET_MM;
    y_mm += OFFSET_MM;
  }
  undoManager.snapshot();
  const newId = addTextElement(editor, x_mm, y_mm);
  renderer.selectedTextIds = new Set([newId]);
  editor.select_face(0xFFFFFFFF);
  commit();
});

document.getElementById('btn-cut-tool')!.addEventListener('click', () => {
  if (currentMode === cutToolMode) {
    overlays.splitPreview = null;
    canvasEl.style.cursor = 'default';
    setMode(idleMode, {});
    updateCutToolButton(false);
  } else {
    deactivateCanvasTools();
    setMode(cutToolMode, { numCuts: 1, nodeId: NULL_ID, axis: null, ratio: null });
    canvasEl.style.cursor = 'crosshair';
    updateCutToolButton(true);
  }
  redraw();
});

document.getElementById('btn-swap-tool')!.addEventListener('click', () => {
  if (_swapToolActive) {
    updateSwapToolButton(false);
  } else {
    deactivateCanvasTools();
    updateSwapToolButton(true);
  }
  redraw();
});

document.getElementById('btn-new-frame')!.addEventListener('click', () => {
  if (_newFrameToolActive) {
    updateNewFrameToolButton(false);
    canvasEl.style.cursor = 'default';
  } else {
    deactivateCanvasTools();
    updateNewFrameToolButton(true);
  }
  redraw();
});

function applyLayoutTransform(action: 'flip-h' | 'flip-v' | 'rotate-cw' | 'rotate-ccw'): void {
  const sel = editor.get_selected();
  if (editor.get_selection_count() === 1 && sel !== NULL_ID) {
    const t = getFrameTransform(editor, sel);
    if (t) {
      undoManager.snapshot();
      if (action === 'flip-h') {
        editor.set_image_transform(sel, t.pan_x, t.pan_y, t.scale, t.rotation_deg, !t.flip_h, t.flip_v);
      } else if (action === 'flip-v') {
        editor.set_image_transform(sel, t.pan_x, t.pan_y, t.scale, t.rotation_deg, t.flip_h, !t.flip_v);
      } else if (action === 'rotate-cw') {
        editor.set_image_transform(sel, t.pan_x, t.pan_y, t.scale, t.rotation_deg - 90, t.flip_h, t.flip_v);
      } else {
        editor.set_image_transform(sel, t.pan_x, t.pan_y, t.scale, t.rotation_deg + 90, t.flip_h, t.flip_v);
      }
      commit();
      return;
    }
  }
  undoManager.snapshot();
  if (action === 'flip-h')     editor.flip_selection_h();
  else if (action === 'flip-v')     editor.flip_selection_v();
  else if (action === 'rotate-cw')  editor.rotate_selection_cw();
  else                              editor.rotate_selection_ccw();
  commit();
}

document.getElementById('btn-flip-h')!.addEventListener('click',     () => applyLayoutTransform('flip-h'));
document.getElementById('btn-flip-v')!.addEventListener('click',     () => applyLayoutTransform('flip-v'));
document.getElementById('btn-rotate-cw')!.addEventListener('click',  () => applyLayoutTransform('rotate-cw'));
document.getElementById('btn-rotate-ccw')!.addEventListener('click', () => applyLayoutTransform('rotate-ccw'));

document.getElementById('btn-distribute-v')!.addEventListener('click', () => {
  if (!editor.selection_is_rectangular()) return;
  undoManager.snapshot();
  editor.distribute_selection_v();
  commit();
});

document.getElementById('btn-distribute-h')!.addEventListener('click', () => {
  if (!editor.selection_is_rectangular()) return;
  undoManager.snapshot();
  editor.distribute_selection_h();
  commit();
});

/** PDF export: preflight, then generate + download (toolbar progress bar). */
async function runPdfExport(): Promise<void> {
  await ensureUsedImageSizes();
  const issues = getPreflightReport(editor, projectRules());
  if (issues.length > 0 && !(await showPreflightDialog(issues))) return;
  // Export and ordering share the worker — one at a time.
  const orderBtn = document.getElementById('btn-order-book') as HTMLButtonElement;
  orderBtn.disabled = true;
  try {
    await exportPdf(editor, (usedIds) => sidebar.filesForExport(usedIds));
  } finally {
    refreshOrderButton();
  }
}

// The toolbar's Export… button: choose a print-ready PDF or a CEWE project.
const exportDialog = new ExportDialog({
  editor,
  getFiles: (usedIds) => sidebar.filesForExport(usedIds),
  ensureDimensions: (id) => sidebar.ensureDimensions(id),
  getProjectName: () => lastSaveName,
  exportPdf: () => void runPdfExport(),
});
document.getElementById('btn-export')!.addEventListener('click', () => exportDialog.open());

// ---------------------------------------------------------------------------
// Print-on-demand ordering (web/pod/)
// ---------------------------------------------------------------------------

const orderDialog = new OrderDialog({
  editor,
  getFiles: (usedIds) => sidebar.filesForExport(usedIds),
  getProjectName: () => lastSaveName,
  // The export worker is shared — while an order is generating, block PDF export.
  onBusyChange: (busy) => exportDialog.setPdfAvailable(!busy),
});

/** Apply a print-shop preset to the editor (size, export options, endpapers,
 *  page-count rules). Used by the landing page; mirrors selecting the preset
 *  in Project Settings but also applies the spec's endpaper setting. Pass ''
 *  to clear the preset. */
function applyShopPreset(specId: string): void {
  const spec = getPrintShopSpec(specId);
  editor.set_cewe_product('');
  if (!spec) { editor.set_print_spec_id(''); editor.set_page_count_rules(0, 0, 0); return; }
  const d = { ...currentProjectSettings(), ...spec.settings };
  editor.set_page_settings(d.page_width_mm, d.page_height_mm, d.bleed_mm, d.safe_zone_mm,
    d.spine_mm_per_page, d.spine_min_mm, d.print_dpi);
  editor.set_export_settings(d.export_crop_marks, d.export_split_cover,
    d.export_body_pages, d.export_cover_pages, d.cover_wrap_mm);
  if (typeof spec.settings.endpapers === 'boolean') editor.set_endpapers(spec.settings.endpapers);
  editor.set_print_spec_id(specId);
  installPageRules();
}

/** Keep the Order Book tooltip in sync with the selected preset. The button
 *  stays clickable even without a preset — clicking then explains how to set
 *  one (rather than silently doing nothing). */
function refreshOrderButton(): void {
  const btn = document.getElementById('btn-order-book') as HTMLButtonElement;
  const target = getOrderTarget(getPrintShopSpec(editor.get_print_spec_id()));
  btn.disabled = false;
  btn.title = target
    ? `Order a printed book (${target.provider.name})`
    : 'Order a printed book — choose a print shop in Project Settings first';
}

document.getElementById('btn-order-book')!.addEventListener('click', async () => {
  const spec = getPrintShopSpec(editor.get_print_spec_id());
  if (!spec || !getOrderTarget(spec)) {
    showToast('Choose a print shop under Project Settings → Print shop preset to order a printed book.', 'info');
    return;
  }
  await ensureUsedImageSizes();
  const issues = getPreflightReport(editor, projectRules());
  // Errors block ordering outright — a paid order of a rejectable file
  // isn't recoverable the way a downloaded PDF is.
  if (issues.length > 0 && !(await showPreflightDialog(issues, {
    continueLabel: 'Order anyway', allowContinueOnError: false,
  }))) return;
  orderDialog.open(spec);
});


const docsPanel = new DocsPanel();
document.getElementById('btn-docs')!.addEventListener('click', () => docsPanel.open());

// ---------------------------------------------------------------------------
// Zoom
// ---------------------------------------------------------------------------

function setZoom(z: number): void {
  inlineEditor.stop();
  renderer.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  document.getElementById('zoom-label')!.textContent = Math.round(renderer.zoom * 100) + '%';
  redraw();
}

function zoomToward(z: number, mouseX: number, mouseY: number): void {
  const oldZoom = renderer.zoom;
  renderer.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  const ratio = renderer.zoom / oldZoom;
  const { cx, cy } = renderer.naturalCenter();
  renderer.panX = mouseX - cx - (mouseX - cx - renderer.panX) * ratio;
  renderer.panY = mouseY - cy - (mouseY - cy - renderer.panY) * ratio;
  document.getElementById('zoom-label')!.textContent = Math.round(renderer.zoom * 100) + '%';
  redraw();
}

document.getElementById('btn-zoom-in')!.addEventListener('click',  () => setZoom(renderer.zoom * 1.25));
document.getElementById('btn-zoom-out')!.addEventListener('click', () => setZoom(renderer.zoom / 1.25));
document.getElementById('btn-zoom-fit')!.addEventListener('click', () => {
  renderer.panX = 0;
  renderer.panY = 0;
  setZoom(1.0);
});

// ---------------------------------------------------------------------------
// Fullscreen preview
// ---------------------------------------------------------------------------

// Lazily initialised — canvas must be visible before calling getContext('2d').
// Safari throws when getContext is called on a canvas inside a hidden element,
// which would abort module execution before fitCanvas() is reached.
// (`previewRenderer` and `previewActive` are declared next to redraw(), which
// may run before this point.)

function openPreview(): void {
  previewActive = true;
  document.getElementById('preview-overlay')!.removeAttribute('hidden');
  if (!previewRenderer) {
    const canvasEl = document.getElementById('preview-canvas') as HTMLCanvasElement;
    previewRenderer = new CanvasRenderer(canvasEl);
    previewRenderer.showBleed = false;
    previewRenderer.showSafeZone = false;
    previewRenderer.showRulers = false;
    previewRenderer.previewMode = true;
    // The preview's page loads first (latest request ahead of pages flicked past).
    previewRenderer.onImageMissing = (id) => imageLoader.request(id, true);
    previewRenderer.standIn = (id) => sidebar.getSmallProxy(id);
    previewRenderer.unavailable = (id) => imageLoader.failed(id);
  }
  previewRenderer.imageCache = renderer.imageCache;
  resizePreviewCanvas();
  renderPreview();
}

function closePreview(): void {
  previewActive = false;
  document.getElementById('preview-overlay')!.setAttribute('hidden', '');
  redraw();
}

function resizePreviewCanvas(): void {
  const area = document.getElementById('preview-canvas-area')!;
  previewRenderer!.resize(area.clientWidth, area.clientHeight);
}

function renderPreview(): void {
  const idx = editor.get_current_spread_index();
  const total = editor.get_spread_count();
  previewRenderer!.draw(editor);
  document.getElementById('preview-counter')!.textContent = `${idx + 1} / ${total}`;
  (document.getElementById('preview-prev') as HTMLButtonElement).disabled = idx === 0;
  (document.getElementById('preview-next') as HTMLButtonElement).disabled = idx === total - 1;
}

document.getElementById('btn-preview')!.addEventListener('click', openPreview);
document.getElementById('preview-close')!.addEventListener('click', closePreview);
document.getElementById('preview-prev')!.addEventListener('click', () => {
  const idx = editor.get_current_spread_index();
  if (idx > 0) { editor.set_current_spread(idx - 1); renderPreview(); }
});
document.getElementById('preview-next')!.addEventListener('click', () => {
  const idx = editor.get_current_spread_index();
  if (idx < editor.get_spread_count() - 1) { editor.set_current_spread(idx + 1); renderPreview(); }
});

// ---------------------------------------------------------------------------
// Viewport pan — middle mouse drag or Space + left drag
// ---------------------------------------------------------------------------

let isPanning = false;
let spaceDown = false;
let panStartX = 0;
let panStartY = 0;
let panStartOffsetX = 0;
let panStartOffsetY = 0;

/** The pointer over the canvas (client px), or null when it is elsewhere. */
let canvasPointer: { x: number; y: number } | null = null;
/** A photo preview opened by Space over the canvas (closes on key-up). */
let canvasSpacePreview = false;
canvasEl.addEventListener('mousemove', (e) => { canvasPointer = { x: e.clientX, y: e.clientY }; });
canvasEl.addEventListener('mouseleave', () => { canvasPointer = null; });

/** The photo under the pointer on the canvas: a frame's, else the background's. */
function canvasPhotoAtPointer(): string | null {
  if (!canvasPointer) return null;
  const rect = canvasEl.getBoundingClientRect();
  const x = canvasPointer.x - rect.left, y = canvasPointer.y - rect.top;
  const lr = renderer.lastLayoutRect;
  const hitId = editor.hit_test(x - lr.x, y - lr.y, lr.w, lr.h);
  const frameImage = hitId !== NULL_ID ? renderer.getFrameById(hitId)?.image_id : undefined;
  return frameImage || renderer.backgroundAt(x, y)?.image_id || null;
}

function closeCanvasSpacePreview(): void {
  if (!canvasSpacePreview) return;
  canvasSpacePreview = false;
  photoPreview.hide();
}
// Leaving the window ends the preview (a key-up may never arrive).
window.addEventListener('blur', () => { canvasPointer = null; closeCanvasSpacePreview(); });

canvasEl.addEventListener('mousedown', (e) => {
  if (e.button === 1 || (e.button === 0 && spaceDown)) {
    closeCanvasSpacePreview(); // Space + drag pans: the canvas must be visible
    isPanning = true;
    panStartX = e.clientX;
    panStartY = e.clientY;
    panStartOffsetX = renderer.panX;
    panStartOffsetY = renderer.panY;
    canvasEl.style.cursor = 'grabbing';
    e.preventDefault();
    return;
  }
}, true); // capture phase so it fires before interaction mode handlers

document.addEventListener('mousemove', (e) => {
  if (!isPanning) return;
  renderer.panX = panStartOffsetX + (e.clientX - panStartX);
  renderer.panY = panStartOffsetY + (e.clientY - panStartY);
  redraw();
});

document.addEventListener('mouseup', (e) => {
  if (!isPanning) return;
  if (e.button === 1 || e.button === 0) {
    isPanning = false;
    canvasEl.style.cursor = spaceDown ? 'grab' : '';
  }
});

document.addEventListener('keydown', (e) => {
  if (e.code === 'Space'
      && !(e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) {
    // Every keydown, auto-repeats included: an unhandled repeat scrolls the
    // focused scroll container (the image browser).
    e.preventDefault();
    if (!e.repeat) {
      spaceDown = true;
      if (!isPanning) canvasEl.style.cursor = 'grab';
      // Space over a photo on the canvas previews it until key-up.
      const blocked = isPanning || previewActive || !startScreenEl.hidden
        || document.querySelector('dialog[open]') !== null;
      const id = blocked ? null : canvasPhotoAtPointer();
      if (id) { canvasSpacePreview = true; photoPreview.show(id, true); }
    }
  }
  if (e.code === 'AltLeft' || e.code === 'AltRight') {
    // Alt only means "swap" in idle mode (in the margin edit tool it means
    // symmetric), so advertise the swap tool only there.
    if (currentMode === idleMode) document.getElementById('btn-swap-tool')!.classList.add('active');
  }
  if (e.key === 'Shift') setModifierHeld('shift', true);
  if (e.key === 'Control' || e.key === 'Meta') setModifierHeld('mod', true);
}, true);

document.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    spaceDown = false;
    if (!isPanning) canvasEl.style.cursor = '';
    closeCanvasSpacePreview();
  }
  if (e.code === 'AltLeft' || e.code === 'AltRight') {
    document.getElementById('btn-swap-tool')!.classList.toggle('active', _swapToolActive);
  }
  if (e.key === 'Shift') setModifierHeld('shift', false);
  if (e.key === 'Control' || e.key === 'Meta') setModifierHeld('mod', false);
});

canvasEl.addEventListener('wheel', (e) => {
  if (currentMode.onWheel) {
    currentMode.onWheel(e, { ...interactionCtx(), modeState });
    if (e.defaultPrevented) return;
  }

  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const rect = canvasEl.getBoundingClientRect();
    zoomToward(renderer.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX - rect.left, e.clientY - rect.top);
    return;
  }

  // Zoom (Shift: rotate) the photo under the pointer: the background photo
  // in "Adjust background" mode, otherwise the frame's.
  const layoutRect = renderer.lastLayoutRect;
  const rect = canvasEl.getBoundingClientRect();
  let target: ImageTarget;
  if (isBgAdjustActive()) {
    const bg = renderer.backgroundAt(e.clientX - rect.left, e.clientY - rect.top);
    if (!bg) return;
    target = { kind: 'bg', span: bg.span };
  } else {
    const relX = (e.clientX - rect.left) - layoutRect.x;
    const relY = (e.clientY - rect.top)  - layoutRect.y;
    const hitId = editor.hit_test(relX, relY, layoutRect.w, layoutRect.h);
    if (hitId === NULL_ID) return;
    target = { kind: 'face', id: hitId };
  }

  e.preventDefault();

  const t = getImageTransform(editor, target);
  if (!t) return;

  // A burst of wheel ticks on one photo is one undo step (zoom and rotate
  // separately).
  const targetKey = target.kind === 'bg' ? `bg:${target.span}` : `face:${target.id}`;
  undoManager.snapshotMerged(`wheel-${e.shiftKey ? 'rotate' : 'zoom'}:${targetKey}`);
  if (e.shiftKey) {
    const delta = e.deltaY > 0 ? 0.5 : -0.5;
    setImageTransform(editor, target, { ...t, rotation_deg: t.rotation_deg + delta });
  } else {
    const factor = e.deltaY < 0 ? 1.01 : 1 / 1.01;
    setImageTransform(editor, target, { ...t, scale: Math.max(1.0, t.scale * factor) });
  }
  redraw();
}, { passive: false });

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// Restore persisted view preferences (the project-settings checkboxes are
// synced when the modal opens).
{
  const prefs = readPrefs();
  if (prefs.showBleed === false) {
    renderer.showBleed = false;
    editor.set_bleed_visible(false);
  }
  if (prefs.showSafeZone === false) renderer.showSafeZone = false;
}

// Baseline the autosave against the pristine boot document so the previous
// session's autosave isn't overwritten with an empty book while the restore
// prompt below is still open — only actual changes trigger a write.
_lastAutosaveJson = editor.save_state();
_lastAutosaveMetaRev = photoMeta.revision;
savedJson = _lastAutosaveJson;
savedMetaRev = photoMeta.revision;

fitCanvas();
refreshBoxModel();
refreshOrderButton();

// ---------------------------------------------------------------------------
// Start screen — shown on boot instead of dropping straight into the canvas.
// Offers New / Open / Restore; choosing one reveals the editor.
// ---------------------------------------------------------------------------
{
  const startScreen = document.getElementById('start-screen')!;
  const shopSel     = document.getElementById('start-shop') as HTMLSelectElement;
  const formatSel   = document.getElementById('start-format') as HTMLSelectElement;
  const formatField = document.getElementById('start-format-field') as HTMLElement;

  // Print-shop presets first ("None" = pick a size yourself).
  shopSel.innerHTML = '<option value="">None — choose page size</option>'
    + printShopOptionsHtml();

  // Page-format options (reused from Project Settings); default to the editor's
  // current size (A4 landscape, 297×210).
  formatSel.innerHTML = PAGE_FORMAT_GROUPS.map(g =>
    `<optgroup label="${g.label}">${
      g.formats.map(f => `<option value="${f.value}" ${f.w === 297 && f.h === 210 ? 'selected' : ''}>${f.label}</option>`).join('')
    }</optgroup>`,
  ).join('');

  // A print shop dictates the page size, so hide the format picker when one is chosen.
  shopSel.addEventListener('change', () => { formatField.hidden = shopSel.value !== ''; });

  const enterEditor = () => {
    startScreen.hidden = true;
    fitCanvas();
    redraw();
  };

  // New book: either apply a shop preset, or the chosen page size for a custom book.
  document.getElementById('start-new')!.addEventListener('click', () => {
    if (shopSel.value) {
      applyShopPreset(shopSel.value);
    } else {
      const fmt = PAGE_FORMAT_GROUPS.flatMap(g => g.formats).find(f => f.value === formatSel.value);
      if (fmt) {
        const s = currentProjectSettings();
        editor.set_page_settings(fmt.w, fmt.h, s.bleed_mm, s.safe_zone_mm,
          s.spine_mm_per_page, s.spine_min_mm, s.print_dpi);
      }
      editor.set_print_spec_id('');
      editor.set_cewe_product('');
      editor.set_page_count_rules(0, 0, 0);
    }
    photoMeta.reset();
    _lastAutosaveJson = editor.save_state(); // re-baseline so the blank book isn't autosaved as a "change"
    _lastAutosaveMetaRev = photoMeta.revision;
    setProjectFile(null, _lastAutosaveJson, null);
    extraFolders = [];
    refreshBoxModel();
    refreshOrderButton();
    footer.update(editor, renderer);
    enterEditor();
  });

  // Open project: reuse the shared flow; only enter on success.
  document.getElementById('start-load')!.addEventListener('click', async () => {
    if (await runOpenProject()) enterEditor();
  });

  // Recent projects under the Open card.
  const startRecent = document.getElementById('start-recent')!;
  refreshStartRecent = (entries) => {
    fillRecentList(startRecent, entries, (file) => {
      void openRecentProject(file).then((ok) => { if (ok) enterEditor(); });
    });
    startRecent.hidden = entries.length === 0;
  };
  refreshRecentProjects();

  // Restore card — only when a prior autosave exists.
  void readAutosave().then((saved) => {
    if (!saved || saved.json === editor.save_state()) return; // nothing, or identical to a fresh document
    const card = document.getElementById('start-restore-card')!;
    const info = document.getElementById('start-restore-info')!;
    info.textContent = `“${saved.name || 'project'}” — autosaved ${new Date(saved.saved).toLocaleString()}`;
    card.hidden = false;
    document.getElementById('start-restore')!.addEventListener('click', () => {
      if (!editor.load_state(saved.json)) {
        showToast('Could not restore the previous session.', 'error');
        return;
      }
      refreshPageRules();
      photoMeta.reset(saved.photos);
      // Keep saving to the file the session was using; whether the file
      // matches the restored state is unknown, so it starts as unsaved.
      setProjectFile(saved.file ?? null, null, saved.name || null);
      // The version this file had when it was opened, if this browser has it.
      const file = saved.file ?? null;
      if (file) {
        void readLastOpened().then(async (rec) => {
          if (rec && projectFile === file && await rec.file.isSameEntry(file).catch(() => false)) {
            lastOpened = { json: rec.json, photos: rec.photos, opened: rec.opened };
          }
          refreshRevertButton();
        });
      }
      void afterProjectLoaded(saved.file ?? null);
      enterEditor();
    });
    document.getElementById('start-restore-discard')!.addEventListener('click', () => {
      void clearAutosave();
      card.hidden = true;
    });
  });

  startScreen.hidden = false;

  // Desktop app: the native menu and project files opened from Finder or
  // Explorer (does nothing in the browser).
  const openAndEnter = async (file?: FileSystemFileHandle): Promise<void> => {
    if (await runOpenProject(file)) enterEditor();
  };
  const inEditor = (): boolean => startScreen.hidden && !document.querySelector('dialog[open]');
  connectDesktop({
    open: () => { void openAndEnter(); },
    openFile: (file) => { void openAndEnter(file); },
    save: () => { if (inEditor()) void saveInPlace(); },
    saveAs: () => { if (inEditor()) saveAs(); },
    openFolder: () => { if (startScreen.hidden) void sidebar.openFolder(); },
    exportBook: () => { if (inEditor()) exportDialog.open(); },
    undo: () => { if (inEditor()) { undoManager.undo(); commit(); } },
    redo: () => { if (inEditor()) { undoManager.redo(); commit(); } },
    docs: () => { void docsPanel.open(); },
    revert: () => { if (inEditor()) void revertToLastOpened(); },
  });
}

textEditor.setLoadFontsHandler(async () => {
  const result = await tryLoadLocalFonts();
  if (result.error !== null) {
    showFontAccessWarning(result.error);
    return;
  }
  if (result.families.length > 0) {
    textEditor.setFontFamilies(result.families);
    projectPanel.setFontFamilies(result.families);
  }
});
