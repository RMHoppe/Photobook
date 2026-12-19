// sidebar-left.ts — Image browser using the File System Access API.
//
// Loading strategy:
//   1. Folder scan stores FileSystemFileHandle refs only — no file bytes read upfront.
//      On browsers without showDirectoryPicker (e.g. Firefox), falls back to
//      <input webkitdirectory> and stores File objects in _files instead.
//   2. IntersectionObserver (rooted at the grid's scroll container) queues tiles
//      that are on screen or within the pre-load margin; tiles that scroll back
//      out before their turn are dropped from the queue again.
//   3. A semaphore caps concurrent tile decodes (DECODE_CONCURRENCY); the next
//      slot goes to the queued tile nearest the viewport, on-screen ones top-down.
//   4. While a tile waits, its JPEG's embedded EXIF preview (a few KB) is painted
//      straight away; the small proxy (longest side 320 px, a HEIC's from its
//      embedded thumbnail) replaces it when decoded.
//   5. Each photo has two cached sizes: small proxies (tiles, footer
//      thumbnails, the canvas's stand-in) and proxies (800 px), decoded only
//      for what the canvas and the previews show (`ensureProxy`).
//      Both decode in a worker that reads the File itself — no file bytes
//      touch the main thread.
//   6. ArrayBuffers are read lazily: only when an image is exported or assigned.
//      Project photos the image-loader modal finds are linked (linkImages():
//      handle or File, nothing read); their tiles load like folder tiles.
//
// Linked photos:
//   - A level shows only what its folder holds. A linked photo inside the open
//     folder tree shows at its own level, under the project's id; the ones
//     outside it are listed in a pseudo-folder at the top level ("Other
//     project photos"), which is the whole view when no folder is open.
//
// Navigation:
//   - openFolder() picks a root directory and shows its immediate contents.
//   - Subfolder tiles navigate into that directory (shallow scan on demand).
//   - A breadcrumb bar shows the current path; clicking any segment navigates up.
//   - Handles accumulate across all visited directories — images remain available
//     for export even after navigating away from the level where they were found.
//   - The <input> fallback path builds the full file index upfront from webkitRelativePath,
//     then filters per level — navigation UX is identical to the handle path.
//
// Similar-photo stacks ("Group similar" in the sort bar):
//   - Every photo at the level is signed (similarity.ts: EXIF preview, else
//     proxy) and grouped in Rust; each series collapses behind its best photo,
//     which carries a count badge. Clicking the badge expands the variations
//     right after it as a block of whole rows on a tinted panel (the lead
//     marked "Best"), keeping the lead where it was on screen; hidden
//     variations are skipped by shift-range selection and dropped from the
//     selection on collapse. Signing progress is a percentage plus a bar.
//   - A collapsed stack's tick shows when any of its photos is in the book.
//
// Selection model:
//   - Click: select single image (clears previous selection).
//   - Ctrl/Cmd+Click: toggle image into/out of the selection.
//   - Shift+Click: extend selection range from last-clicked item.
//   - Drag: initiates a canvas drop using the dragged image; does not alter
//     the sidebar selection.

import { readExif, readExifThumbnail, type ExifInfo } from './exif.js';
import { takenOf, type PhotoMeta } from './photo-meta.js';
import { ensureSignature, cachedSignature, groupSimilar, similarityAvailable, SIMILARITY_LEVELS } from './similarity.js';
import type { ImageSource, SimilarityLevel } from './types.js';
import { IMAGE_DRAG_MIME } from './image-drop.js';
import { decodeProxy, decodeSmallProxy, headerDisplayDims } from './proxy-decode.js';
import { PROXY_MAX_PX, SMALL_PROXY_MAX_PX, THUMB_MAX_PX, DECODE_CONCURRENCY, imageName, isImageName, PROXY_CACHE_BUDGET_BYTES, SMALL_PROXY_CACHE_BUDGET_BYTES, BUFFER_CACHE_BUDGET_BYTES } from './constants.js';
import { LruCache, rasterBytes } from './lru.js';
import { downscaleBitmap, workerClient } from './worker-client.js';
import type { DecodeReply, DecodeRequest } from './decode-worker.js';
import { desktopImageId, desktopPathOf, exportUrl, isAbsoluteImageId } from './desktop.js';
import { pickFolder } from './utils.js';

/** Image browser order: file name (natural: IMG_2 before IMG_10), capture
 *  time (EXIF, else file time, as auto-layout reads it) or file size. */
export type ImageSortKey = 'name' | 'date' | 'size';

/** How long the pointer rests on a tile's magnifier before the preview opens. */
const PREVIEW_HOVER_DELAY_MS = 150;

/** Concurrent file reads while gathering sort keys (EXIF heads, sizes). */
const SORT_READ_CONCURRENCY = 8;
/** Concurrent photo signatures for "Group similar" (file heads; one worker signs). */
const SIGN_CONCURRENCY = 4;

/** The top-level pseudo-folder of linked photos outside the open folder. */
const LINKED_FOLDER_NAME = 'Other project photos';

const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

export class ImageSidebar {
  private gridEl: HTMLElement;
  private breadcrumbEl: HTMLElement;
  /** Called whenever the sidebar selection changes. */
  private onPhotoSelect: (ids: ReadonlySet<string>) => void;
  private onSmallProxyReady: (id: string) => void;

  /** The levels from the open folder down to the one shown. `linked` marks
   *  the pseudo-folder of linked photos outside the folder tree (the whole
   *  breadcrumb when no folder is open). */
  private _breadcrumb: Array<{ name: string; handle: FileSystemDirectoryHandle | null; linked?: true }> = [];
  private get _rootHandle(): FileSystemDirectoryHandle | null {
    return this._breadcrumb[0]?.handle ?? null;
  }
  /** Shows each level once: a level being listed is dropped when another starts. */
  private _levelSeq = 0;
  /** Linked photos inside the open folder tree: the id the folder scan gives
   *  the file → the project id it is linked under. Their tiles appear at their
   *  own level, under the project id. */
  private _linkedAt = new Map<string, string>();
  /** Linked photos outside the open folder tree, shown in the pseudo-folder. */
  private _linkedOutside: string[] = [];
  /** Bumped when the links or the open folder change; the placement above is
   *  current while `_placedVersion` matches it. */
  private _linkVersion = 0;
  private _placedVersion = -1;
  private _handles      = new Map<string, FileSystemFileHandle>();
  /** Desktop app: photos the book uses, by absolute-path id, wherever they
   *  are (registered on project load and on drops, plus the photos of every
   *  folder opened before the current one; kept across folders). */
  private _pathHandles  = new Map<string, FileSystemFileHandle>();
  /** Photos the image-loader dialog found for a project, by project id: a
   *  file handle or a File, read only when needed (kept across folders; their
   *  tiles: `_linkedAt`, `_linkedOutside`). */
  private _linked = new Map<string, FileSystemFileHandle | File>();
  /** Called when photos become available (a folder level listed, photos
   *  linked or registered), so loads that failed before can be retried. */
  onImagesAdded: (() => void) | null = null;
  /** Full file index for the <input webkitdirectory> fallback, keyed by stripped relative path. */
  private _fallbackFiles = new Map<string, { name: string; file: File }>();
  /** Called when a proxy bitmap is evicted from the LRU cache. Wire this up
   *  in main.ts to also evict from the canvas cache and call bitmap.close(). */
  onBitmapEvicted: ((id: string, bitmap: ImageBitmap) => void) | null = null;

  /** Called whenever a root folder is opened via a directory handle —
   *  main.ts uses it to remember recent folders for one-click re-linking. */
  onFolderOpened: ((handle: FileSystemDirectoryHandle) => void) | null = null;

  /** Show the quick-look preview of a photo (`null` = close it). Fired after
   *  the pointer rests on a tile's magnifier, or while Space is held over a tile
   *  (`bySpace`: the preview stays while the key is held, so it may be zoomed). */
  onPreview: ((id: string | null, bySpace?: boolean) => void) | null = null;
  private _previewTimer: ReturnType<typeof setTimeout> | null = null;
  /** The image tile under the pointer, for the Space shortcut. */
  private _hoverId: string | null = null;
  /** The open preview was started by Space (it closes on key-up, not hover-out). */
  private _spacePreview = false;

  private _proxies  = new LruCache<ImageBitmap>(
    PROXY_CACHE_BUDGET_BYTES,
    rasterBytes,
    (id, bitmap) => this.onBitmapEvicted?.(id, bitmap),
  );  // longest side ≤ PROXY_MAX_PX, for canvas rendering
  /** Longest side ≤ SMALL_PROXY_MAX_PX: tiles, footer thumbnails, the canvas
   *  until the proxy arrives. Only read when drawn, so eviction just drops them. */
  private _smallProxies = new LruCache<ImageBitmap>(SMALL_PROXY_CACHE_BUDGET_BYTES, rasterBytes);
  /** Small-proxy decodes in flight, so tiles and the footer share one. */
  private _smallLoads = new Map<string, Promise<ImageBitmap | null>>();
  private _buffers  = new LruCache<ArrayBuffer>(BUFFER_CACHE_BUDGET_BYTES, b => b.byteLength);  // lazy, for PDF export
  private _dims     = new Map<string, [number, number]>();  // natural dims, lazy
  private _exif     = new Map<string, ExifInfo>();          // timestamp + GPS, lazy
  private _sizes    = new Map<string, number>();            // file sizes in bytes
  private _mtimes   = new Map<string, number>();            // mtime of OS-dropped files (no handle to ask)
  /** IDs loaded directly from raw buffers (no FileSystemFileHandle). */
  private _loadedIds = new Set<string>();

  /** Ordered list of IDs at the current nav level — used for shift-range selection. */
  private _ids: string[] = [];
  /** Currently selected image IDs. */
  private _selectedIds: Set<string> = new Set();
  /** Index of the last item clicked (for shift-range). */
  private _lastClickedIdx: number | null = null;

  // Decode scheduler
  private _active = 0;
  /** Tiles waiting for a decode slot; pruned when they leave the pre-load range. */
  private _queued = new Map<string, HTMLElement>();
  private _inFlight = new Set<string>();
  /** IDs whose EXIF-preview paint has been attempted at the current nav level. */
  private _previewed = new Set<string>();

  // Off-thread proxy decode. Restarted after a crash; after three it stays off
  // and every decode runs on the main thread.
  private _decodeClient = workerClient<DecodeRequest, DecodeReply>(
    new URL('./decode-worker.js', import.meta.url), 'proxy decode', 3);

  // IntersectionObserver — fires when a grid item enters or leaves the pre-load range
  private _observer: IntersectionObserver;
  private _scrollEl: HTMLElement | null;

  private _emptyStateEl: HTMLElement | null;
  private _sortBarEl: HTMLElement | null;

  // Tile order. `_sortSeq` invalidates a sort still gathering its keys when
  // the level, the tile set or the order changes meanwhile.
  private _sortKey: ImageSortKey = 'name';
  private _sortDesc = false;
  private _sortSeq = 0;
  /** Called when the user changes the order (main.ts persists it). */
  onSortChange: ((key: ImageSortKey, desc: boolean) => void) | null = null;

  // Similar-photo stacks. `_groupSeq` cancels a regroup still signing photos.
  private _groupOn = false;
  private _groupLevel: SimilarityLevel = 'similar';
  private _groupSeq = 0;
  /** Stack lead → its photos, lead first. */
  private _stacks = new Map<string, string[]>();
  /** Photo → the lead of its stack (leads map to themselves). */
  private _leadOf = new Map<string, string>();
  /** Leads whose variations are shown. */
  private _expanded = new Set<string>();
  /** Variations hidden in a collapsed stack. */
  private _hiddenIds = new Set<string>();
  private _usedIds: ReadonlySet<string> = new Set();
  /** Called when the user changes grouping (main.ts persists it). */
  onGroupChange: ((on: boolean, level: SimilarityLevel) => void) | null = null;

  /** Photo being revealed (`revealImage`): every re-layout of the level (sort,
   *  grouping) scrolls it back into view, until the user scrolls or clicks. */
  private _revealId: string | null = null;

  constructor(
    gridEl: HTMLElement,
    breadcrumbEl: HTMLElement,
    onPhotoSelect: (ids: ReadonlySet<string>) => void,
    onSmallProxyReady?: (id: string) => void,
  ) {
    this.gridEl        = gridEl;
    this.breadcrumbEl  = breadcrumbEl;
    this.onPhotoSelect = onPhotoSelect;
    this.onSmallProxyReady = onSmallProxyReady ?? (() => {});
    this._emptyStateEl = document.getElementById('sidebar-empty-state');
    this._sortBarEl    = document.getElementById('image-sort-bar');
    this._sortBarEl?.querySelector<HTMLSelectElement>('#image-sort-key')
      ?.addEventListener('change', (e) => {
        this.setSort((e.target as HTMLSelectElement).value as ImageSortKey, this._sortDesc);
        this.onSortChange?.(this._sortKey, this._sortDesc);
      });
    this._sortBarEl?.querySelector<HTMLButtonElement>('#image-sort-dir')
      ?.addEventListener('click', () => {
        this.setSort(this._sortKey, !this._sortDesc);
        this.onSortChange?.(this._sortKey, this._sortDesc);
      });

    const groupToggle = this._sortBarEl?.querySelector<HTMLInputElement>('#image-group-toggle');
    const groupLevel = this._sortBarEl?.querySelector<HTMLSelectElement>('#image-group-level');
    if (groupLevel) {
      groupLevel.innerHTML = SIMILARITY_LEVELS
        .map(l => `<option value="${l.value}" title="${l.hint}">${l.label}</option>`).join('');
      groupLevel.value = this._groupLevel;
      groupLevel.addEventListener('change', () => {
        this.setGrouping(this._groupOn, groupLevel.value as SimilarityLevel);
        this.onGroupChange?.(this._groupOn, this._groupLevel);
      });
    }
    groupToggle?.addEventListener('change', () => {
      this.setGrouping(groupToggle.checked, this._groupLevel);
      this.onGroupChange?.(this._groupOn, this._groupLevel);
    });

    this._scrollEl = gridEl.parentElement;
    this._observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const id = el.dataset.id;
        if (!id) continue;
        if (!entry.isIntersecting) { this._queued.delete(id); continue; }
        if (this._tileImage(id)) { this._observer.unobserve(el); continue; }
        this._scheduleLoad(id, el);
      }
      this._pump();
    }, {
      // rootMargin only expands the root, so the grid's own scroll container
      // must be the root for the pre-load margin to take effect.
      root: this._scrollEl,
      rootMargin: '300px 0px', // pre-load 300 px before item scrolls into view
    });

    // The user taking over ends a reveal's scrolling.
    for (const type of ['wheel', 'pointerdown', 'keydown'] as const) {
      this._scrollEl?.addEventListener(type, () => { this._revealId = null; }, { passive: true });
    }

    // Space held over a tile previews it (moving on previews the next one).
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || e.repeat) return;
      if ((e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable]')) return;
      if (!this._hoverId || !this.gridEl.isConnected) return;
      this._spacePreview = true;
      this._clearPreviewTimer();
      this.onPreview?.(this._hoverId, true);
      e.preventDefault();
    });
    document.addEventListener('keyup', (e) => {
      if (e.code !== 'Space' || !this._spacePreview) return;
      this._spacePreview = false;
      this.onPreview?.(null);
    });
    // A magnifier replaced under the pointer (navigation, re-sort) fires no
    // mouseleave: close on the next pointer move over anything else.
    this.gridEl.addEventListener('mouseover', (e) => {
      if (this._spacePreview || (e.target as HTMLElement).closest('.image-preview-btn')) return;
      this._clearPreviewTimer();
      this.onPreview?.(null);
    });
    // Leaving the window ends any preview (a key-up may never arrive).
    window.addEventListener('blur', () => {
      this._spacePreview = false;
      this._hoverId = null;
      this._clearPreviewTimer();
      this.onPreview?.(null);
    });
  }

  private _clearPreviewTimer(): void {
    if (this._previewTimer !== null) { clearTimeout(this._previewTimer); this._previewTimer = null; }
  }

  async openFolder(): Promise<void> {
    const picked = await pickFolder();
    if (!picked) return;
    if (picked.kind === 'handle') await this.openFolderHandle(picked.handle);
    else await this.openFolderFallback(picked.files);
  }

  /** Load a directory handle already acquired via showDirectoryPicker. */
  async openFolderHandle(dirHandle: FileSystemDirectoryHandle): Promise<void> {
    this._showBrowser();
    // Desktop app: the previous folder's photos are named by absolute path, so
    // they stay available by path (and keep their caches): photos placed from
    // it must not turn missing when another folder is opened.
    for (const [id, handle] of this._handles) {
      if (isAbsoluteImageId(id)) { this._pathHandles.set(id, handle); continue; }
      this._dropCached(id);
    }
    for (const id of this._fallbackFiles.keys()) this._dropCached(id);
    this._handles.clear();
    this._fallbackFiles.clear();
    // _buffers kept intentionally: buffer-loaded entries stay for export.
    this._breadcrumb = [{ name: dirHandle.name, handle: dirHandle }];
    this._linkVersion++;
    this.onFolderOpened?.(dirHandle);
    await this._loadCurrentDir();
  }

  /**
   * Fallback for browsers without showDirectoryPicker (e.g. Firefox).
   * Loads images from a FileList obtained via <input webkitdirectory>.
   * Builds a full file index from webkitRelativePath, then navigates the same
   * way as the handle-based path by filtering per level on demand.
   */
  async openFolderFallback(files: FileList): Promise<void> {
    this._showBrowser();
    for (const id of [...this._handles.keys(), ...this._fallbackFiles.keys()]) this._dropCached(id);
    this._handles.clear();
    this._fallbackFiles.clear();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!isImageName(file.name)) continue;
      const relPath   = file.webkitRelativePath;
      const prefixLen = relPath.indexOf('/') + 1;
      const id = relPath.slice(prefixLen); // strip "rootFolder/" prefix
      this._fallbackFiles.set(id, { name: file.name, file });
    }

    const rootName = files[0]?.webkitRelativePath.split('/')[0] || 'Folder';
    this._breadcrumb = [{ name: rootName, handle: null }];
    this._linkVersion++;
    await this._loadCurrentDir();
  }

  /** Forget what was read of a photo of the folder being replaced (a relative
   *  id may name another file in the next folder). */
  private _dropCached(id: string): void {
    this._proxies.delete(id);
    this._smallProxies.delete(id);
    this._dims.delete(id);
    this._exif.delete(id);
    this._sizes.delete(id);
  }

  // -------------------------------------------------------------------------
  // Navigation
  // -------------------------------------------------------------------------

  private async _navigateInto(name: string, handle: FileSystemDirectoryHandle | null, linked = false): Promise<void> {
    this._revealId = null;
    this._breadcrumb.push(linked ? { name, handle, linked } : { name, handle });
    await this._loadCurrentDir();
  }

  private async _navigateTo(index: number): Promise<void> {
    this._revealId = null;
    this._breadcrumb = this._breadcrumb.slice(0, index + 1);
    await this._loadCurrentDir();
  }

  /** A folder is open (not only linked photos). */
  private get _hasFolder(): boolean {
    return this._breadcrumb.length > 0 && !this._breadcrumb[0].linked;
  }

  /** List the level at the end of the breadcrumb: only what that folder
   *  holds, plus the pseudo-folder of outside photos at the top level. */
  private async _loadCurrentDir(): Promise<void> {
    const seq = ++this._levelSeq;
    const level = this._breadcrumb.at(-1);

    // Drop queued decodes from the previous directory.
    this._cancelPendingDecodes();

    this._observer.disconnect();
    for (const el of this.gridEl.querySelectorAll<HTMLElement>('.folder-thumb, .image-thumb')) el.remove();
    this._ids = [];
    this._lastClickedIdx = null;

    this._renderBreadcrumb();
    this._renderFolderButton();
    this._sortSeq++; // a sort of the previous level must not reorder this one
    while (this._placedVersion !== this._linkVersion) {
      await this._placeLinked();
      if (seq !== this._levelSeq) return;
    }
    // The pseudo-folder emptied (its photos turned up in the folder): go up.
    if (level?.linked && this._hasFolder && this._linkedOutside.length === 0) {
      this._breadcrumb = this._breadcrumb.slice(0, 1);
      return this._loadCurrentDir();
    }
    if (!level) {
      this._showEmptyState();
    } else if (level.linked) {
      for (const id of this._linkedOutside) this._appendTile(id, imageName(id));
    } else {
      if (this._breadcrumb.length === 1 && this._linkedOutside.length > 0) {
        this.gridEl.appendChild(this._makeLinkedFolderItem());
      }
      if (level.handle) {
        if (!(await this._scanCurrentLevel(level.handle, seq))) return;
      } else {
        this._scanFallbackLevel();
      }
    }
    // A selection survives a re-listing of the same level (photos linked).
    this._selectedIds = new Set([...this._selectedIds].filter(id => this._ids.includes(id)));
    this._syncSelectedClass();
    void this._applySort();
    this.onImagesAdded?.();
  }

  /** Sort the linked photos into those the open folder tree holds (by the id
   *  its scan gives the file) and the rest, for the pseudo-folder. */
  private async _placeLinked(): Promise<void> {
    const version = this._linkVersion;
    const root = this._rootHandle;
    const hasFolder = this._hasFolder;
    const fallbackIdOf = new Map([...this._fallbackFiles].map(([id, { file }]) => [file, id]));
    const entries = [...this._linked];
    const treeIds = await Promise.all(entries.map(async ([, source]): Promise<string | null> => {
      if (!hasFolder) return null;
      if (source instanceof File) return root ? null : (fallbackIdOf.get(source) ?? null);
      if (!root) return null;
      const parts = await root.resolve(source).catch(() => null);
      return parts ? (desktopImageId(source) ?? parts.join('/')) : null;
    }));
    if (version !== this._linkVersion) return; // the caller's level is stale too
    this._linkedAt.clear();
    this._linkedOutside = [];
    entries.forEach(([id], i) => {
      const treeId = treeIds[i];
      if (treeId !== null) this._linkedAt.set(treeId, id);
      else this._linkedOutside.push(id);
    });
    this._placedVersion = version;
  }

  /** The top-level tile that opens the linked photos outside the folder tree. */
  private _makeLinkedFolderItem(): HTMLElement {
    const n = this._linkedOutside.length;
    const item = this._makeFolderItem(`${LINKED_FOLDER_NAME} (${n})`, () => {
      void this._navigateInto(LINKED_FOLDER_NAME, null, true);
    });
    item.classList.add('linked-folder');
    item.title = `${n} photo${n === 1 ? '' : 's'} this project uses from outside “${this._breadcrumb[0].name}”`;
    return item;
  }

  /** The image grid with no folder open and nothing linked. */
  private _showEmptyState(): void {
    this._emptyStateEl?.classList.remove('hidden');
    if (this._sortBarEl) this._sortBarEl.hidden = true;
  }

  /** The Photos tab's folder button names the open folder; it reopens the
   *  picker, so it doubles as "change folder". */
  private _renderFolderButton(): void {
    const btn = document.getElementById('btn-open-folder');
    const label = btn?.querySelector('.folder-name');
    const root = this._hasFolder ? this._breadcrumb[0].name : undefined;
    if (!btn || !label) return;
    label.textContent = root ?? 'Open folder';
    btn.title = root ? `${root} — click to open a different folder` : 'Open a folder of photos';
  }

  private _renderBreadcrumb(): void {
    if (this._breadcrumb.length <= 1) {
      this.breadcrumbEl.hidden = true;
      return;
    }

    this.breadcrumbEl.hidden = false;
    this.breadcrumbEl.innerHTML = '';

    for (let i = 0; i < this._breadcrumb.length; i++) {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'bc-sep';
        sep.textContent = '/';
        this.breadcrumbEl.appendChild(sep);
      }

      const { name } = this._breadcrumb[i];
      if (i === this._breadcrumb.length - 1) {
        const span = document.createElement('span');
        span.className = 'bc-current';
        span.textContent = name;
        this.breadcrumbEl.appendChild(span);
      } else {
        const btn = document.createElement('button');
        btn.className = 'bc-link';
        btn.textContent = name;
        btn.addEventListener('click', () => { void this._navigateTo(i); });
        this.breadcrumbEl.appendChild(btn);
      }
    }
  }

  /** List a folder level (`seq`: the listing it belongs to); false when a
   *  newer listing started meanwhile and nothing was added. */
  private async _scanCurrentLevel(dirHandle: FileSystemDirectoryHandle, seq: number): Promise<boolean> {
    type DirEntries = AsyncIterable<[string, FileSystemHandle]>;

    const subDirs: Array<{ name: string; handle: FileSystemDirectoryHandle }> = [];
    const pendingFiles: Array<{ name: string; fileHandle: FileSystemFileHandle }> = [];
    const imageFiles: Array<{ name: string; id: string; fileHandle: FileSystemFileHandle }> = [];

    for await (const [name, handle] of (dirHandle as unknown as DirEntries)) {
      if (handle.kind === 'directory') {
        subDirs.push({ name, handle: handle as FileSystemDirectoryHandle });
      } else if (handle.kind === 'file') {
        if (!isImageName(name)) continue;
        pendingFiles.push({ name, fileHandle: handle as FileSystemFileHandle });
      }
    }

    // Resolve all relative paths in parallel — avoids one sequential IPC per file.
    const rootHandle = this._rootHandle;
    const resolvedParts = rootHandle
      ? await Promise.all(pendingFiles.map(f => rootHandle.resolve(f.fileHandle)))
      : pendingFiles.map(() => null);
    for (let i = 0; i < pendingFiles.length; i++) {
      const { name, fileHandle } = pendingFiles[i];
      const parts = resolvedParts[i];
      // The desktop app names photos by absolute path, the browser by the
      // path below the opened folder.
      const id = desktopImageId(fileHandle) ?? (parts ? parts.join('/') : name);
      imageFiles.push({ name, id, fileHandle });
    }

    if (seq !== this._levelSeq) return false;
    subDirs.sort((a, b) => a.name.localeCompare(b.name));
    imageFiles.sort((a, b) => a.name.localeCompare(b.name));

    for (const { name, handle } of subDirs) {
      this.gridEl.appendChild(this._makeFolderItem(name, () => { void this._navigateInto(name, handle); }));
    }

    for (const { name, id, fileHandle } of imageFiles) {
      this._handles.set(id, fileHandle);
      this._appendTile(this._linkedAt.get(id) ?? id, name);
    }
    return true;
  }

  /** Add an image tile to the level: painted at once if its thumbnail is
   *  cached (re-visiting a level), else decoded when it scrolls near view. */
  private _appendTile(id: string, name: string): void {
    this._ids.push(id);
    const item = this._makeItem(id, name);
    this.gridEl.appendChild(item);
    const tileImage = this._tileImage(id);
    if (tileImage) this._paintThumbnail(item.querySelector('canvas'), tileImage);
    else this._observer.observe(item);
  }

  // -------------------------------------------------------------------------
  // Fallback (input) navigation
  // -------------------------------------------------------------------------

  private _scanFallbackLevel(): void {
    // Path segments below the root are the breadcrumb entries after index 0.
    const pathSegs = this._breadcrumb.slice(1).map(e => e.name);

    const subfolderNames = new Set<string>();
    const imageEntries: Array<{ id: string; name: string; file: File }> = [];

    for (const [id, { name, file }] of this._fallbackFiles) {
      const parts = id.split('/');
      if (parts.length <= pathSegs.length) continue;
      if (!pathSegs.every((seg, i) => parts[i] === seg)) continue;

      if (parts.length === pathSegs.length + 1) {
        imageEntries.push({ id, name, file });
      } else {
        subfolderNames.add(parts[pathSegs.length]);
      }
    }

    [...subfolderNames].sort((a, b) => a.localeCompare(b)).forEach(folderName => {
      this.gridEl.appendChild(this._makeFolderItem(folderName, () => { void this._navigateInto(folderName, null); }));
    });

    imageEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const { id, name } of imageEntries) this._appendTile(this._linkedAt.get(id) ?? id, name);
  }

  // -------------------------------------------------------------------------
  // Sorting
  // -------------------------------------------------------------------------

  /** Set the tile order (also used to restore the saved preference). */
  setSort(key: ImageSortKey, desc: boolean): void {
    this._sortKey = key;
    this._sortDesc = desc;
    const select = this._sortBarEl?.querySelector<HTMLSelectElement>('#image-sort-key');
    if (select) select.value = key;
    const dir = this._sortBarEl?.querySelector<HTMLButtonElement>('#image-sort-dir');
    if (dir) {
      dir.title = `${desc ? 'Descending' : 'Ascending'} — click to reverse`;
      dir.innerHTML = `<i class="ti ti-sort-${desc ? 'descending' : 'ascending'}" aria-hidden="true"></i>`;
    }
    void this._applySort();
  }

  private _showBrowser(): void {
    this._emptyStateEl?.classList.add('hidden');
    if (this._sortBarEl) this._sortBarEl.hidden = false;
  }

  /** Reorder the image tiles (folders stay first, by name) and `_ids`, which
   *  shift-range selection walks, to the current sort. Undated photos and
   *  unreadable sizes go last in either direction; ties fall back to name. */
  private async _applySort(): Promise<void> {
    const seq = ++this._sortSeq;
    const ids = [...this._ids];
    let value: (id: string) => number | null = () => null;
    if (this._sortKey !== 'name') {
      const values = new Map<string, number | null>();
      const read = this._sortKey === 'date'
        ? async (id: string) => (await this.ensureExif(id)).timestamp?.getTime() ?? null
        : async (id: string) => this._sizes.get(id) ?? (await this._getFile(id))?.size ?? null;
      let next = 0;
      await Promise.all(Array.from({ length: SORT_READ_CONCURRENCY }, async () => {
        while (next < ids.length && seq === this._sortSeq) {
          const id = ids[next++];
          values.set(id, await read(id).catch(() => null));
        }
      }));
      if (seq !== this._sortSeq) return;
      value = id => values.get(id) ?? null;
    }
    const dir = this._sortDesc ? -1 : 1;
    ids.sort((a, b) => {
      const va = value(a), vb = value(b);
      if (va !== vb) {
        if (va === null) return 1;
        if (vb === null) return -1;
        return (va - vb) * dir;
      }
      return naturalCompare(imageName(a), imageName(b)) * (this._sortKey === 'name' ? dir : 1);
    });

    const lastClicked = this._lastClickedIdx !== null ? this._ids[this._lastClickedIdx] : null;
    const tiles = new Map<string, HTMLElement>();
    for (const el of this.gridEl.querySelectorAll<HTMLElement>('.image-thumb')) tiles.set(el.dataset.id!, el);
    for (const id of ids) {
      const el = tiles.get(id);
      if (el) this.gridEl.appendChild(el); // moves it; folder tiles stay ahead
    }
    this._ids = ids;
    this._lastClickedIdx = lastClicked !== null && ids.includes(lastClicked) ? ids.indexOf(lastClicked) : null;
    this._layoutStacks();
    if (this._groupOn) void this._regroup();
  }

  // -------------------------------------------------------------------------
  // Similar-photo stacks
  // -------------------------------------------------------------------------

  /** Turn grouping on/off or change its level (also restores the saved preference). */
  setGrouping(on: boolean, level: SimilarityLevel): void {
    const changed = on !== this._groupOn || level !== this._groupLevel;
    this._groupOn = on;
    this._groupLevel = level;
    const toggle = this._sortBarEl?.querySelector<HTMLInputElement>('#image-group-toggle');
    if (toggle) toggle.checked = on;
    const select = this._sortBarEl?.querySelector<HTMLSelectElement>('#image-group-level');
    if (select) { select.value = level; select.disabled = !on; }
    if (!changed) return;
    if (on) {
      void this._regroup();
    } else {
      this._groupSeq++;
      this._setGroupStatus('');
      this._stacks.clear();
      this._leadOf.clear();
      this._expanded.clear();
      void this._applySort(); // back to the plain order
    }
  }

  /** Grouping status next to the level select. While photos are being signed
   *  (`done`/`total`) it shows a short percentage and a bar along the sort
   *  bar's bottom edge, so long counts never widen the narrow sidebar. */
  private _setGroupStatus(text: string, done?: number, total?: number): void {
    const el = this._sortBarEl?.querySelector<HTMLElement>('#image-group-status');
    const bar = this._sortBarEl?.querySelector<HTMLElement>('#image-group-progress');
    const busy = done !== undefined && total !== undefined && total > 0;
    if (el) {
      el.textContent = busy ? `${Math.floor((100 * done) / total)} %` : text;
      el.title = busy ? `Comparing photos: ${done} of ${total}` : '';
    }
    if (bar) {
      bar.hidden = !busy;
      const fill = bar.firstElementChild as HTMLElement | null;
      if (fill && busy) fill.style.width = `${(100 * done) / total}%`;
    }
  }

  /** The file behind `id`, or its bytes for a buffer-loaded image. */
  private async _fileOrBlob(id: string): Promise<Blob | null> {
    const file = await this._getFile(id);
    if (file) return file;
    if (!this._loadedIds.has(id)) return null;
    const buf = await this.getBuffer(id);
    return buf ? new Blob([buf]) : null;
  }

  /** Sign every photo at this level not yet signed, group, and lay out the stacks. */
  private async _regroup(): Promise<void> {
    const seq = ++this._groupSeq;
    const ids = [...this._ids];
    const todo = ids.filter(id => cachedSignature(id) === undefined);
    if (todo.length > 0 && similarityAvailable()) {
      let next = 0, done = 0;
      this._setGroupStatus('', 0, todo.length);
      await Promise.all(Array.from({ length: SIGN_CONCURRENCY }, async () => {
        while (next < todo.length && seq === this._groupSeq) {
          const id = todo[next++];
          await ensureSignature(id, { file: () => this._fileOrBlob(id), proxy: () => this.ensureProxy(id) })
            .catch(() => null);
          done++;
          if (seq === this._groupSeq && (done % 8 === 0 || done === todo.length)) {
            this._setGroupStatus('', done, todo.length);
          }
        }
      }));
    }
    if (seq !== this._groupSeq) return;
    const items = await Promise.all(ids.map(async id => ({
      id, t: (await this.ensureExif(id).catch(() => null))?.timestamp?.getTime() ?? null,
    })));
    if (seq !== this._groupSeq) return;
    this._setGroupStatus(similarityAvailable() ? '' : 'unavailable');

    this._stacks.clear();
    this._leadOf.clear();
    for (const { ids: members } of groupSimilar(this._groupLevel, items)) {
      this._stacks.set(members[0], members);
      for (const m of members) this._leadOf.set(m, members[0]);
    }
    for (const lead of [...this._expanded]) if (!this._stacks.has(lead)) this._expanded.delete(lead);
    this._layoutStacks();
  }

  /** Order the tiles so each stack sits together where its first photo is in
   *  the current sort, lead first, and show/hide variations and badges. */
  private _layoutStacks(): void {
    const tiles = new Map<string, HTMLElement>();
    for (const el of this.gridEl.querySelectorAll<HTMLElement>('.image-thumb')) tiles.set(el.dataset.id!, el);

    const revealLead = this._revealId !== null ? this._leadOf.get(this._revealId) : undefined;
    if (revealLead !== undefined && revealLead !== this._revealId) this._expanded.add(revealLead);

    const order: string[] = [];
    const placed = new Set<string>();
    for (const id of this._ids) {
      if (placed.has(id)) continue;
      const lead = this._leadOf.get(id);
      for (const m of lead !== undefined ? this._stacks.get(lead)! : [id]) {
        if (!placed.has(m) && tiles.has(m)) { order.push(m); placed.add(m); }
      }
    }

    this._hiddenIds.clear();
    let deselected = false;
    for (const id of order) {
      const el = tiles.get(id)!;
      const lead = this._leadOf.get(id);
      const stack = lead !== undefined ? this._stacks.get(lead)!.filter(m => tiles.has(m)) : [];
      const inStack = stack.length > 1;
      const open = inStack && this._expanded.has(lead!);
      const isLead = inStack && id === lead;
      const hidden = inStack && !isLead && !open;
      el.hidden = hidden;
      el.classList.toggle('stack-open', open);
      el.classList.toggle('stack-first', open && isLead);
      el.classList.toggle('stack-last', open && id === stack[stack.length - 1]);
      if (hidden) {
        this._hiddenIds.add(id);
        if (this._selectedIds.delete(id)) deselected = true;
      }

      let badge = el.querySelector<HTMLButtonElement>('.image-stack-badge');
      if (isLead) {
        if (!badge) {
          badge = document.createElement('button');
          badge.type = 'button';
          badge.className = 'image-stack-badge';
          badge.addEventListener('click', (e) => {
            e.stopPropagation();
            const l = el.dataset.id!;
            if (!this._expanded.delete(l)) this._expanded.add(l);
            // Keep the stack's lead where it is on screen: opening may move it
            // to the start of a row, and the variations push the rest down.
            const scroll = this._scrollEl;
            const before = el.getBoundingClientRect().top;
            this._layoutStacks();
            if (scroll) scroll.scrollTop += el.getBoundingClientRect().top - before;
          });
          // A press on the badge must not start a tile drag.
          badge.draggable = false;
          badge.addEventListener('mousedown', (e) => e.stopPropagation());
          el.appendChild(badge);
        }
        badge.textContent = String(stack.length);
        badge.classList.toggle('open', open);
        badge.title = open
          ? `Hide the ${stack.length - 1} similar photo${stack.length === 2 ? '' : 's'}`
          : `${stack.length - 1} similar photo${stack.length === 2 ? '' : 's'} — click to show`;
      } else {
        badge?.remove();
      }
    }
    // Move only what is out of order (folder tiles stay ahead): expanding or
    // collapsing keeps the order, so it moves nothing and the scroll holds.
    const current = [...tiles.values()];
    if (current.length !== order.length || current.some((el, i) => el.dataset.id !== order[i])) {
      for (const id of order) this.gridEl.appendChild(tiles.get(id)!);
    }

    const lastClicked = this._lastClickedIdx !== null ? this._ids[this._lastClickedIdx] : null;
    this._ids = order;
    this._lastClickedIdx = lastClicked !== null && order.includes(lastClicked) ? order.indexOf(lastClicked) : null;
    this._paintUsedBadges();
    if (deselected) {
      this._syncSelectedClass();
      this.onPhotoSelect(this._selectedIds);
    }
    if (this._revealId !== null) {
      tiles.get(this._revealId)?.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
  }

  // -------------------------------------------------------------------------
  // Reveal
  // -------------------------------------------------------------------------

  /**
   * Show the level that holds photo `id` (its folder, or the pseudo-folder of
   * photos outside the folder tree), open its similar-photo stack and scroll
   * its tile into view with a brief highlight. The selection is left alone.
   * False when the browser lists the photo nowhere.
   */
  async revealImage(id: string): Promise<boolean> {
    const path = await this._levelOf(id);
    if (!path) return false;
    const level = path.at(-1);
    const current = this._breadcrumb.at(-1);
    const sameLevel = path.length === this._breadcrumb.length && level !== undefined && current !== undefined
      && !!level.linked === !!current.linked && level.name === current.name
      && path.every((e, i) => e.name === this._breadcrumb[i].name);
    this._revealId = id;
    if (!sameLevel) {
      this._breadcrumb = path;
      await this._loadCurrentDir();
    }
    if (this._revealId !== id) return true; // the user moved on meanwhile
    const tile = this.gridEl.querySelector<HTMLElement>(`.image-thumb[data-id="${CSS.escape(id)}"]`);
    if (!tile) { this._revealId = null; return false; }
    this._layoutStacks(); // opens its stack and scrolls to it
    tile.classList.remove('revealed');
    void tile.offsetWidth; // restart the highlight animation
    tile.classList.add('revealed');
    tile.addEventListener('animationend', () => tile.classList.remove('revealed'), { once: true });
    return true;
  }

  /** The breadcrumb of the level listing photo `id`, or null. */
  private async _levelOf(id: string): Promise<ImageSidebar['_breadcrumb'] | null> {
    while (this._placedVersion !== this._linkVersion) await this._placeLinked();
    const linkedLevel = { name: LINKED_FOLDER_NAME, handle: null, linked: true as const };
    if (this._linkedOutside.includes(id)) {
      return this._hasFolder ? [this._breadcrumb[0], linkedLevel] : [linkedLevel];
    }
    if (!this._hasFolder) return null;
    const root = this._breadcrumb[0];
    // The id the folder scan gives the file (a linked photo's differs).
    let treeId = id;
    for (const [t, projectId] of this._linkedAt) if (projectId === id) { treeId = t; break; }

    let dirs: string[] | null = null;
    let unlisted = false;
    if (!root.handle) {
      if (this._fallbackFiles.has(treeId)) dirs = treeId.split('/').slice(0, -1);
    } else {
      const linked = this._linked.get(id);
      const handle = this._handles.get(treeId) ?? this._pathHandles.get(id)
        ?? (linked && !(linked instanceof File) ? linked : undefined);
      const parts = handle ? await root.handle.resolve(handle).catch(() => null) : null;
      if (parts) dirs = parts.slice(0, -1);
      else if (!isAbsoluteImageId(treeId)) { dirs = treeId.split('/').slice(0, -1); unlisted = true; }
    }
    if (!dirs) return null;

    const path: ImageSidebar['_breadcrumb'] = [root];
    let dir = root.handle;
    for (const name of dirs) {
      if (dir) {
        const next: FileSystemDirectoryHandle | null = await dir.getDirectoryHandle(name).catch(() => null);
        if (!next) return null;
        dir = next;
      }
      path.push({ name, handle: dir });
    }
    // A level not listed yet: only if that folder holds the photo.
    if (unlisted && dir && typeof dir.getFileHandle === 'function'
        && !(await dir.getFileHandle(imageName(treeId)).catch(() => null))) return null;
    return path;
  }

  /** Desktop app: the absolute path of photo `id`'s file, else null. */
  filePathOf(id: string): string | null {
    const linked = this._linked.get(id);
    return desktopPathOf(id, this._handles.get(id) ?? this._pathHandles.get(id) ?? linked ?? null);
  }

  // -------------------------------------------------------------------------
  // Grid item DOM
  // -------------------------------------------------------------------------

  private _makeFolderItem(name: string, onClick: () => void): HTMLElement {
    const div = document.createElement('div');
    div.className = 'folder-thumb';
    div.title = name;
    const label = document.createElement('span');
    label.className = 'folder-thumb-label';
    label.textContent = name;
    div.appendChild(label);
    div.addEventListener('click', onClick);
    return div;
  }

  private _makeItem(id: string, name: string): HTMLElement {
    const div = document.createElement('div');
    div.className = 'image-thumb';
    div.dataset.id = id;
    div.title = name;

    // Placeholder canvas — grey fill until proxy is decoded.
    const canvas = document.createElement('canvas');
    canvas.width  = THUMB_MAX_PX;
    canvas.height = THUMB_MAX_PX;
    const pCtx = canvas.getContext('2d')!;
    pCtx.fillStyle = '#3a3a3a';
    pCtx.fillRect(0, 0, THUMB_MAX_PX, THUMB_MAX_PX);
    div.appendChild(canvas);

    // Used-badge (hidden until updateUsedBadges marks it).
    const badge = document.createElement('div');
    badge.className = 'image-used-badge';
    badge.innerHTML = '<i class="ti ti-check" aria-hidden="true"></i>';
    badge.hidden = true;
    div.appendChild(badge);

    // Magnifier (bottom left, on tile hover): resting on it previews the photo.
    const zoom = document.createElement('button');
    zoom.type = 'button';
    zoom.className = 'image-preview-btn';
    zoom.title = 'Preview (or hold Space over a photo)';
    zoom.setAttribute('aria-label', 'Preview photo');
    zoom.innerHTML = '<i class="ti ti-zoom-in" aria-hidden="true"></i>';
    zoom.draggable = false;
    // A press on the magnifier must neither start a tile drag nor select.
    zoom.addEventListener('mousedown', (e) => e.stopPropagation());
    zoom.addEventListener('click', (e) => e.stopPropagation());
    zoom.addEventListener('mouseenter', () => {
      this._clearPreviewTimer();
      this._previewTimer = setTimeout(() => {
        this._previewTimer = null;
        this.onPreview?.(id);
      }, PREVIEW_HOVER_DELAY_MS);
    });
    zoom.addEventListener('mouseleave', () => {
      this._clearPreviewTimer();
      if (!this._spacePreview) this.onPreview?.(null);
    });
    div.appendChild(zoom);

    div.addEventListener('mouseenter', () => {
      this._hoverId = id;
      if (this._spacePreview) this.onPreview?.(id, true);
    });
    div.addEventListener('mouseleave', () => {
      if (this._hoverId === id) this._hoverId = null;
      if (this._spacePreview) this.onPreview?.(null);
    });

    div.addEventListener('click', (e) => this._handleClick(e, id));
    div.draggable = true;
    div.addEventListener('dragstart', (e: DragEvent) => {
      // If the dragged item is already part of a multi-selection, carry all
      // selected IDs. Otherwise drag only this one.
      const dragIds = (this._selectedIds.has(id) && this._selectedIds.size > 1)
        ? [...this._selectedIds]
        : [id];
      e.dataTransfer!.setData('text/plain', JSON.stringify(dragIds));
      e.dataTransfer!.setData(IMAGE_DRAG_MIME, JSON.stringify(dragIds));
      e.dataTransfer!.effectAllowed = 'copy';
      this._clearPreviewTimer();
      this.onPreview?.(null);
      // Refresh proxy cache for all dragged images.
      this.onPhotoSelect(this._selectedIds);
    });

    return div;
  }

  /**
   * Cover-fit `src` into the square tile. `orientation` (EXIF 1–8) and `aspect`
   * are only needed for raw EXIF previews: decoded proxies are already upright.
   */
  private _paintThumbnail(
    canvas: HTMLCanvasElement | null,
    src: ImageBitmap,
    orientation = 1,
    aspect: number | null = null,
  ): void {
    if (!canvas) return;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(0, 0, THUMB_MAX_PX, THUMB_MAX_PX);
    // Camera previews are often a fixed 4:3 with the picture letterboxed
    // inside — crop to the main image's aspect (ignoring implausible values).
    let sw = src.width, sh = src.height;
    const srcAspect = sw / sh;
    if (aspect && Math.max(srcAspect / aspect, aspect / srcAspect) < 1.4) {
      if (srcAspect > aspect) sw = sh * aspect; else sh = sw / aspect;
    }
    // The tile is square, so the cover scale is the same whether or not the
    // orientation swaps the axes.
    const scale = Math.max(THUMB_MAX_PX / sw, THUMB_MAX_PX / sh);
    const w = sw * scale, h = sh * scale;
    ctx.save();
    ctx.translate(THUMB_MAX_PX / 2, THUMB_MAX_PX / 2);
    applyExifOrientation(ctx, orientation);
    ctx.drawImage(src, (src.width - sw) / 2, (src.height - sh) / 2, sw, sh, -w / 2, -h / 2, w, h);
    ctx.restore();
  }

  private _handleClick(e: MouseEvent, id: string): void {
    const idx = this._ids.indexOf(id);
    if (idx === -1) return;

    if (e.ctrlKey || e.metaKey) {
      // Toggle this item.
      if (this._selectedIds.has(id)) {
        this._selectedIds.delete(id);
      } else {
        this._selectedIds.add(id);
      }
      this._lastClickedIdx = idx;
    } else if (e.shiftKey && this._lastClickedIdx !== null) {
      // Extend selection range from last click to here.
      const lo = Math.min(this._lastClickedIdx, idx);
      const hi = Math.max(this._lastClickedIdx, idx);
      for (let i = lo; i <= hi; i++) {
        if (!this._hiddenIds.has(this._ids[i])) this._selectedIds.add(this._ids[i]);
      }
      // Don't update _lastClickedIdx on shift-click.
    } else {
      // Plain click — select only this item.
      this._selectedIds = new Set([id]);
      this._lastClickedIdx = idx;
    }

    this._syncSelectedClass();
    this.onPhotoSelect(this._selectedIds);
  }

  private _syncSelectedClass(): void {
    for (const el of this.gridEl.querySelectorAll<HTMLElement>('.image-thumb')) {
      el.classList.toggle('selected', this._selectedIds.has(el.dataset.id!));
    }
  }

  // -------------------------------------------------------------------------
  // Used-image badge
  // -------------------------------------------------------------------------

  /** Update the green tick badges to reflect which images are currently placed on any spread. */
  updateUsedBadges(usedIds: ReadonlySet<string>): void {
    this._usedIds = usedIds;
    this._paintUsedBadges();
  }

  /** A collapsed stack's lead shows the tick when any photo of the stack is used. */
  private _paintUsedBadges(): void {
    for (const el of this.gridEl.querySelectorAll<HTMLElement>('.image-thumb')) {
      const badge = el.querySelector<HTMLElement>('.image-used-badge');
      if (!badge) continue;
      const id = el.dataset.id!;
      const stack = this._stacks.get(id);
      const collapsed = stack !== undefined && !this._expanded.has(id);
      badge.hidden = !(collapsed ? stack.some(m => this._usedIds.has(m)) : this._usedIds.has(id));
    }
  }

  // -------------------------------------------------------------------------
  // Decode pipeline with semaphore
  // -------------------------------------------------------------------------

  /** Queue a tile for a full proxy decode (call _pump() after) and paint its EXIF preview meanwhile. */
  private _scheduleLoad(id: string, item: HTMLElement): void {
    if (this._inFlight.has(id)) return;
    this._queued.set(id, item);
    void this._loadPreview(id, item);
  }

  /** Start queued decodes while slots are free. */
  private _pump(): void {
    while (this._active < DECODE_CONCURRENCY && this._queued.size > 0) {
      const [id, item] = this._nextQueued();
      this._queued.delete(id);
      this._inFlight.add(id);
      this._active++;
      this._loadTile(id)
        .catch(err => console.warn(`[sidebar] tile decode failed for ${id}:`, err))
        .finally(() => {
          this._active--;
          this._inFlight.delete(id);
          this._observer.unobserve(item);
          this._pump();
        });
    }
  }

  /** The queued tile to decode next: on-screen tiles top-down, then pre-load ones by distance. */
  private _nextQueued(): [string, HTMLElement] {
    const vp = this._scrollEl?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight, height: innerHeight };
    let best: [string, HTMLElement] | null = null;
    let bestKey = Infinity;
    for (const entry of this._queued) {
      const r = entry[1].getBoundingClientRect();
      const key = r.bottom > vp.top && r.top < vp.bottom
        ? r.top - vp.top
        : vp.height + Math.max(vp.top - r.bottom, r.top - vp.bottom);
      if (key < bestKey) { bestKey = key; best = entry; }
    }
    return best!;
  }

  /**
   * Drop queued decodes from a prior directory scan. In-flight ones run to
   * completion — they settle their callers' promises and cache a usable proxy.
   */
  private _cancelPendingDecodes(): void {
    this._queued.clear();
    this._previewed.clear();
  }

  /** Paint the tile from the JPEG's embedded EXIF preview while the full decode waits. */
  private async _loadPreview(id: string, item: HTMLElement): Promise<void> {
    if (this._previewed.has(id)) return;
    this._previewed.add(id);
    const file = await this._getFile(id);
    const thumb = file ? await readExifThumbnail(file) : null;
    if (!thumb || this._tileImage(id)) return;
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(thumb.blob);
    } catch {
      return;
    }
    if (!this._tileImage(id)) {
      this._paintThumbnail(item.querySelector('canvas'), bitmap, thumb.orientation, thumb.aspect);
    }
    bitmap.close();
  }

  private async _getFile(id: string): Promise<File | null> {
    const handle = this._handles.get(id) ?? this._pathHandles.get(id);
    if (handle) return handle.getFile();
    const linked = this._linked.get(id);
    if (linked) return linked instanceof File ? linked : linked.getFile();
    return this._fallbackFiles.get(id)?.file ?? null;
  }

  /** Decode a tile's small proxy (painted by ensureSmallProxy) and report it. */
  private async _loadTile(id: string): Promise<void> {
    if (await this.ensureSmallProxy(id)) this.onSmallProxyReady(id);
  }

  /** The image a tile shows: the small proxy, else the proxy. */
  private _tileImage(id: string): ImageBitmap | null {
    return this._smallProxies.peek(id) ?? this._proxies.peek(id) ?? null;
  }

  /** Paint `id`'s tile, if it is in the grid. */
  private _paintTile(id: string, bitmap: ImageBitmap): void {
    const item = this.gridEl.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    if (item) this._paintThumbnail(item.querySelector('canvas'), bitmap);
  }

  // -------------------------------------------------------------------------
  // Off-thread proxy decode
  // -------------------------------------------------------------------------

  /**
   * Decode + downsize to a proxy ImageBitmap (`small`: a small proxy, see
   * proxy-decode.ts). A File/Blob is passed to the worker as a handle (read
   * there); an ArrayBuffer is transferred, so pass a buffer the caller no
   * longer needs (a fresh read or copy).
   */
  private async _decodeProxy(src: Blob | ArrayBuffer, maxSide: number, small = false): Promise<ImageBitmap> {
    const reply = this._decodeClient.call({ src, maxSide, small }, src instanceof ArrayBuffer ? [src] : []);
    if (!reply) return this._decodeMainThread(src, maxSide, small);
    const m = await reply;
    if (!m.ok) throw new Error(m.message);
    return m.bitmap;
  }

  /** Same decode as the worker, on the main thread (no worker, or it failed).
   *  Wraps an ArrayBuffer in a Blob, so the buffer is not detached. */
  private _decodeMainThread(src: Blob | ArrayBuffer, maxSide: number, small = false): Promise<ImageBitmap> {
    const blob = src instanceof Blob ? src : new Blob([src]);
    return small ? decodeSmallProxy(blob, maxSide) : decodeProxy(blob, maxSide);
  }

  /** Decode `id` at `maxSide` from its file or buffer; null when it has neither. */
  private async _decodeId(id: string, maxSide: number, small: boolean): Promise<ImageBitmap | null> {
    const file = await this._getFile(id);
    const buf  = file ? null : this._buffers.get(id);
    if (!file && !buf) return null;
    if (file) this._sizes.set(id, file.size);
    try {
      // A buffer is transferred to the worker, so never hand it the cached one.
      return await this._decodeProxy(file ?? buf!.slice(0), maxSide, small);
    } catch {
      return this._decodeMainThread(file ?? buf!, maxSide, small);
    }
  }

  // -------------------------------------------------------------------------
  // Public accessors
  // -------------------------------------------------------------------------

  /** Whether the proxy cache still holds this bitmap for `id` (no LRU touch). */
  holdsProxy(id: string, bitmap: unknown): boolean {
    return this._proxies.peek(id) === bitmap;
  }

  /** Returns the proxy ImageBitmap (longest side ≤ PROXY_MAX_PX), or null if not yet decoded. */
  getProxy(id: string): ImageBitmap | null {
    return this._proxies.get(id) ?? null;
  }

  /** Returns the small proxy (longest side ≤ SMALL_PROXY_MAX_PX), or null if not yet decoded. */
  getSmallProxy(id: string): ImageBitmap | null {
    return this._smallProxies.get(id) ?? null;
  }

  /**
   * Returns the proxy for `id`, decoding it now if it was never decoded or
   * has been evicted. Paints the sidebar tile if it is still blank.
   */
  async ensureProxy(id: string): Promise<ImageBitmap | null> {
    const cached = this._proxies.get(id);
    if (cached) return cached;
    const proxy = await this._decodeId(id, PROXY_MAX_PX, false);
    if (!proxy) return null;
    this._proxies.set(id, proxy);
    if (!this._smallProxies.has(id)) this._paintTile(id, proxy);
    return proxy;
  }

  /**
   * Returns the small proxy for `id`, decoding it now if needed (from the
   * proxy when that is cached; concurrent calls share one decode). Paints
   * the sidebar tile. Does not fire onSmallProxyReady.
   */
  ensureSmallProxy(id: string): Promise<ImageBitmap | null> {
    const cached = this._smallProxies.get(id);
    if (cached) return Promise.resolve(cached);
    let load = this._smallLoads.get(id);
    if (!load) {
      load = (async () => {
        const proxy = this._proxies.peek(id);
        const small = proxy
          ? await downscaleBitmap(proxy, SMALL_PROXY_MAX_PX)
          : await this._decodeId(id, SMALL_PROXY_MAX_PX, true);
        if (!small) return null;
        this._smallProxies.set(id, small);
        this._paintTile(id, small);
        return small;
      })().finally(() => this._smallLoads.delete(id));
      this._smallLoads.set(id, load);
    }
    return load;
  }

  /**
   * A fresh decode of `id` with its longest side ≤ `maxSide` (never upscaled),
   * not cached here: the caller owns and closes it. Used by the photo preview.
   */
  async decodeAtSize(id: string, maxSide: number): Promise<ImageBitmap | null> {
    const blob = await this._fileOrBlob(id);
    return blob ? this.decodeBlob(blob, maxSide) : null;
  }

  /** Decode a photo that isn't in the browser (another project's, for the
   *  import dialog) with its longest side ≤ `maxSide`, in the decode worker.
   *  Not cached: the caller owns and closes it. */
  async decodeBlob(blob: Blob, maxSide: number): Promise<ImageBitmap> {
    try {
      return await this._decodeProxy(blob, maxSide);
    } catch {
      return this._decodeMainThread(blob, maxSide);
    }
  }

  /** Byte size, displayed pixel size and EXIF capture time of the file `id`
   *  is linked to (read now if needed), or null when it isn't available. */
  async readPhotoMeta(id: string): Promise<PhotoMeta | null> {
    const file = await this._getFile(id).catch(() => null);
    const bytes = file?.size ?? this._buffers.get(id)?.byteLength;
    if (bytes === undefined) return null;
    this._sizes.set(id, bytes);
    const dims = await this.ensureDimensions(id).catch(() => null);
    const taken = takenOf(await this.ensureExif(id));
    return { bytes, ...(dims ? { width: dims[0], height: dims[1] } : {}), ...(taken ? { taken } : {}) };
  }

  /** Returns the known file size in bytes, or null if not yet loaded. */
  getFileSize(id: string): number | null {
    return this._sizes.get(id) ?? null;
  }

  /** Returns the current sidebar selection. */
  getSelectedIds(): ReadonlySet<string> {
    return this._selectedIds;
  }

  /** Clears the sidebar selection without firing onPhotoSelect. */
  clearSelection(): void {
    this._selectedIds = new Set();
    this._lastClickedIdx = null;
    this._syncSelectedClass();
  }

  /**
   * Returns the raw file bytes for `id`, reading from disk on first call.
   * May return null if the handle is no longer valid.
   */
  async getBuffer(id: string): Promise<ArrayBuffer | null> {
    if (this._buffers.has(id)) return this._buffers.get(id)!;
    const file = await this._getFile(id);
    if (!file) return null;
    const buf = await file.arrayBuffer();
    this._buffers.set(id, buf);
    return buf;
  }

  /**
   * Returns the natural pixel dimensions of the image as displayed (EXIF
   * orientation applied, as the browser draws it). A JPEG's or HEIC's come
   * from its header; other formats are decoded once at full resolution and
   * the bitmap freed at once. Cached after first call. Falls back to _buffers for
   * buffer-loaded images.
   */
  async ensureDimensions(id: string): Promise<[number, number] | null> {
    if (this._dims.has(id)) return this._dims.get(id)!;
    const file = await this._getFile(id);
    const blob = file ?? (this._buffers.has(id) ? new Blob([this._buffers.get(id)!]) : null);
    if (!blob) return null;
    const dims = await headerDisplayDims(blob) ?? await (async (): Promise<[number, number]> => {
      const bm = await decodeProxy(blob, Infinity);
      const d: [number, number] = [bm.width, bm.height];
      bm.close();
      return d;
    })();
    this._dims.set(id, dims);
    return dims;
  }

  /**
   * Returns capture timestamp + GPS location from the file's EXIF data,
   * parsing the file head once. Falls back to the file's modification time
   * when the image carries no EXIF date. Cached after first call.
   */
  async ensureExif(id: string): Promise<ExifInfo> {
    const cached = this._exif.get(id);
    if (cached) return cached;
    const file = await this._getFile(id);
    const buf  = file ? null : this._buffers.get(id);
    const info = file ? await readExif(file)
               : buf  ? await readExif(new Blob([buf]))
               : { timestamp: null, location: null };
    const mtime = file?.lastModified ?? this._mtimes.get(id) ?? 0;
    if (!info.timestamp && mtime > 0) {
      info.timestamp = new Date(mtime);
      info.timestampIsFileTime = true;
    }
    this._exif.set(id, info);
    return info;
  }

  /** Returns the IDs of all images available for use (folder + buffer-loaded,
   *  and in the desktop app the photos registered by path unless `byPath` is false). */
  loadedImageIds(byPath = true): string[] {
    return [...new Set([
      ...this._handles.keys(), ...this._fallbackFiles.keys(), ...this._loadedIds,
      ...(byPath ? this._pathHandles.keys() : []),
    ])];
  }

  /** Desktop app: make photos available by their absolute-path ids (the
   *  project's photos on load, dropped files), read from disk when needed. */
  registerFileHandles(handles: ReadonlyMap<string, FileSystemFileHandle>): void {
    for (const [id, handle] of handles) this._pathHandles.set(id, handle);
    if (handles.size > 0) this.onImagesAdded?.();
  }

  /**
   * Makes project photos the image-loader dialog found available, without
   * reading them; the canvas, thumbnails and export read the file when they
   * need it. A photo inside the open folder tree gets its tile at its own
   * level; the others are listed in the "Other project photos" pseudo-folder
   * (the whole view when no folder is open).
   */
  linkImages(found: ReadonlyMap<string, FileSystemFileHandle | File>): void {
    if (found.size === 0) return;
    this._showBrowser();
    for (const [id, source] of found) {
      this._linked.set(id, source);
      if (source instanceof File) this._sizes.set(id, source.size);
      this._loadedIds.add(id);
    }
    this._linkVersion++;
    if (this._breadcrumb.length === 0) this._breadcrumb = [{ name: LINKED_FOLDER_NAME, handle: null, linked: true }];
    void this._loadCurrentDir();
    this.onImagesAdded?.();
  }

  /**
   * Registers an image File dragged from the OS directly onto the canvas.
   * Populates all three caches (buffer, proxy, dims) so the image is
   * immediately renderable and exportable, without adding a sidebar tile.
   */
  async registerExternalFile(id: string, file: File): Promise<void> {
    const buf = await file.arrayBuffer();
    this._buffers.set(id, buf);
    this._sizes.set(id, buf.byteLength);
    if (file.lastModified > 0) this._mtimes.set(id, file.lastModified);
    this._loadedIds.add(id);

    const proxy = await this._decodeProxy(buf.slice(0), PROXY_MAX_PX);
    this._proxies.set(id, proxy);

    const dims = await headerDisplayDims(new Blob([buf]));
    if (dims) {
      this._dims.set(id, dims);
    } else {
      const bm = await createImageBitmap(new Blob([buf]));
      this._dims.set(id, [bm.width, bm.height]);
      bm.close();
    }
  }

  /**
   * Removes all linked and buffer-loaded images (image-loader dialog, drops).
   * Called before loading a new project so stale images from the previous
   * session don't remain in the sidebar.
   */
  clearLoadedImages(): void {
    const hadLinks = this._linked.size > 0;
    for (const id of this._loadedIds) {
      if (this._handles.has(id)) continue; // keep if folder also has it
      this._proxies.delete(id);
      this._smallProxies.delete(id);
      this._buffers.delete(id);
      this._dims.delete(id);
      this._sizes.delete(id);
      this._mtimes.delete(id);
      this._selectedIds.delete(id);
      const idx = this._ids.indexOf(id);
      if (idx !== -1) this._ids.splice(idx, 1);
      this.gridEl.querySelector(`[data-id="${CSS.escape(id)}"]`)?.remove();
    }
    this._loadedIds.clear();
    this._linked.clear();
    this._pathHandles.clear();
    this._lastClickedIdx = null;
    this._sortSeq++; // a sort in flight still lists the removed tiles
    if (!hadLinks) return;
    // Re-list without them: tiles under project ids, the pseudo-folder.
    this._linkVersion++;
    this._breadcrumb = this._hasFolder ? this._breadcrumb.filter(level => !level.linked) : [];
    void this._loadCurrentDir();
  }

  /**
   * The file (or, for a buffer-loaded image, its bytes as a Blob) of each
   * used image that has one, for PDF export. Nothing is read here: the export
   * worker reads each photo when its page comes up.
   */
  async filesForExport(usedIds: ReadonlySet<string>): Promise<{ id: string; source: ImageSource }[]> {
    const ids = this.loadedImageIds().filter(id => usedIds.has(id));
    const files = await Promise.all(ids.map(async (id): Promise<{ id: string; source: ImageSource } | null> => {
      // Desktop app: a URL the export reads the photo from when needed.
      const linked = this._linked.get(id);
      const handle = this._handles.get(id) ?? this._pathHandles.get(id)
        ?? (linked instanceof File ? undefined : linked);
      const url = handle ? exportUrl(handle) : null;
      if (url) return { id, source: url };
      const blob = await this._fileOrBlob(id).catch(() => null);
      return blob ? { id, source: blob } : null;
    }));
    return files.filter((f): f is { id: string; source: ImageSource } => f !== null);
  }
}

/** Map a raw (unrotated) image onto its display orientation, around the origin. */
function applyExifOrientation(ctx: CanvasRenderingContext2D, orientation: number): void {
  switch (orientation) {
    case 2: ctx.scale(-1, 1); break;                          // mirror horizontal
    case 3: ctx.rotate(Math.PI); break;                       // rotate 180°
    case 4: ctx.scale(1, -1); break;                          // mirror vertical
    case 5: ctx.rotate(Math.PI / 2);  ctx.scale(1, -1); break; // transpose
    case 6: ctx.rotate(Math.PI / 2); break;                   // rotate 90° CW
    case 7: ctx.rotate(-Math.PI / 2); ctx.scale(1, -1); break; // transverse
    case 8: ctx.rotate(-Math.PI / 2); break;                  // rotate 90° CCW
  }
}
