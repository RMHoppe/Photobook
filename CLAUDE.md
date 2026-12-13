# Photobook Editor

Browser-based editor for designing print-ready photo books. Runs entirely client-side — no server. Users open local image folders, design multi-page layouts, and export print-ready PDFs.

## Stack

- **Rust** (core engine, grid layout, PDF export) compiled to **WebAssembly** via `wasm-pack`
- **TypeScript** (frontend, interaction logic, UI) — no framework, vanilla DOM
- **Python 3** dev server (no bundler)
- **printpdf** (patched fork at `crates/printpdf-patched/` for WASM compatibility)

## Build & Dev

```bash
./build.sh          # compile WASM + TypeScript, then starts dev server at http://localhost:8080
npm run check       # type-check only (tsc --noEmit), no emit
```

Desktop app (after building the web app): `cd desktop && npm install`, then `npm run start` (loads the current `web/` build), `npm run dist:mac` (dmg + zip, arm64 and x64) or `npm run dist:win` (NSIS, x64; cross-builds from macOS without wine). Output goes to `desktop/dist/`.

Incremental:
- TS change: `npx tsc`
- Rust change: `wasm-pack build crates/photobook-core --target web --out-dir "$(pwd)/web/pkg" --release`

> **`--out-dir` must be an absolute path.** `wasm-pack` changes into the crate directory before running, so a relative path like `web/pkg` resolves to `crates/photobook-core/web/pkg` instead of the project-root `web/pkg/` that the app imports from. Always use `"$(pwd)/web/pkg"` or the `./build.sh` script.

Release builds run `wasm-opt -Oz` (configured in `crates/photobook-core/Cargo.toml`; wasm-pack uses `binaryen` from PATH or downloads it). It strips the debug name section and trims the binary from ~3.4 MB to ~2.2 MB, at ~10 s extra build time. CI mirrors the same flags in `deploy.yml`.

The workspace builds with `opt-level = "z"`, except the pixel crates the PDF export spends its time in (`image`, `jpeg-decoder`, `png`, `miniz_oxide`, `moxcms`), which `Cargo.toml` raises to `opt-level = 3`. That makes export about 3× faster for ~20 KB of WASM. Measure export speed natively with the ignored `bench_export` test (`EXPORT_BENCH_DIR=<folder of JPEGs>`, optional `EXPORT_BENCH_N`), which prints the time per photo by phase.

## Directory Layout

```
crates/
  photobook-core/src/
    lib.rs                      # wasm-bindgen exports, PhotobookEditor struct
    page.rs                     # Document/Spread/TextElement data model
    layout.rs                   # Shared value types: box model, Rect, resolved-output structs
    grid_layout.rs              # Coincident-Edge Grid: faces own four edges; dividers are twin pairs
    grid_resolver.rs            # GridLayout → canvas-space RenderFrame
    pdf.rs                      # PDF export pipeline
    cewe_export.rs              # CEWE project export (.mcf XML) + its WASM export (pure; piecewise geometry map onto a CEWE product)
    auto_layout.rs              # Auto-layout planner: events → pages → aspect/face-aware slicing layouts (pure)
    interaction.rs              # Hit-testing helpers shared with Rust tests
    utils.rs                    # Shared utilities
    font_registry.rs            # FontRegistry: font bytes keyed family:bold:italic, Noto Sans fallback; glyph advances + GPOS pair kerning
    text_layout.rs              # layout_text: TextElement → lines, x offsets, baselines, box, underlines (pure; canvas + PDF share it)
    page_numbers.rs             # PageNumbering setting + derived page numbers: numbering rule, page_number_elements (both renderers)
    editor_box_model.rs         # WASM exports: margins, border, radius, z-order
    editor_image_ops.rs         # WASM exports: image place/pan/scale/rotate/swap
    editor_layout.rs            # WASM exports: split, delete, divider drag
    editor_layout_transform.rs  # WASM exports: flip, rotate selection
    editor_pinwheel.rs          # WASM exports: pinwheel split at X-junction
    editor_selection.rs         # WASM exports: frame/text/divider selection queries
    editor_spread_settings.rs   # WASM exports: spread margin, background colour, background photos
    editor_preflight.rs         # WASM exports: pre-export checks (DPI, page count, safe zone)
    editor_text_ops.rs          # WASM exports: add/move/resize/rotate text
    editor_auto_layout.rs       # WASM exports: plan auto-layout, insert planned spreads, re-flow a spread, spread spacing
    editor_page_layouts.rs      # WASM exports: apply/read a page layout (library template) on one page, drop preview
    layout_ops.rs               # Frame operations (LayoutOp): the frame tools as data, run by layout recipes and the randomize tools; seeded Rng
    tiling.rs                   # Tilings as editor steps (TilingStep): cut tool incl. multi-cut/quadrant, pinwheel drag; run_steps + decompose (cells → steps)
    face_detect.rs              # WASM export: FaceDetector (rustface/SeetaFace) → normalised face boxes
    saliency.rs                 # WASM export: detect_subject_rgba — spectral-residual + colour-contrast saliency → subject box
    similarity.rs               # WASM exports: photo fingerprint + quality, group_similar_photos (near-duplicate series, best first)
    editor_tests.rs             # Integration tests
    wasm_test_runner.rs         # WASM-side test runner
  printpdf-patched/             # Patched printpdf fork (WASM-compatible)

web/
  index.html                    # Entry point + import map
  main.ts                       # App bootstrap, UI wiring
  types.ts                      # All TS interfaces (source of truth for WASM JSON shapes)
  constants.ts                  # Shared numeric constants
  wasm-bridge.ts                # Typed JSON-parse wrappers around every WASM call
  canvas.ts                     # CanvasRenderer — draws frames, text, handles, overlays
  canvas-draw-rulers.ts         # Ruler tick rendering
  interaction.ts                # Interaction mode state machine (idle/cut/text-place/…)
  inline-editor.ts              # Textarea overlay for in-place text editing
  sidebar-right.ts              # Right panel coordinator — routes to per-mode panels
  sidebar-box-model.ts          # Margins, border, radius, z-order, transforms, randomize
  sidebar-text-editor.ts        # Font, size, style, colour, alignment, position
  sidebar-spread-settings.ts    # Spread margins, per-page background colours, background photos (drop, span, opacity, adjust)
  sidebar-divider.ts            # Divider gap editor
  sidebar-left.ts               # Image browser (File System Access API + fallback)
  sidebar-layouts.ts            # Layout browser (left sidebar "Layouts"): filter by style + photo count, drag onto a page, save/delete/import/export
  layout-library.ts             # Layout library: built-ins + device-local custom layouts (localStorage), thumbnails via page_layout_preview
  layout-presets.ts             # Preset authoring API (cut/pinwheel steps + frame-op helpers) and the built-in presets (grid/editorial/framed/collage)
  layout-thumb.ts               # SVG drawing of realised layout frames (browser thumbnails + contact sheet)
  sidebar-photo-info.ts         # Sidebar image metadata panel (name, dimensions, file size)
  photo-preview.ts              # Quick-look of a browser photo over the canvas area (tile magnifier hover / Space): proxy first, then a screen-sized decode
  sidebar-frame-image.ts        # Bottom-of-right-sidebar panel for the selected frame's image (EXIF, effective DPI, placement)
  sidebar-project-settings.ts   # Project settings modal (page size, DPI, bleed, spine)
  footer.ts                     # Thumbnail strip, spread add/remove/reorder, navigation
  export.ts                     # PDF production (generatePdfs) + export-to-download flow (started from the Export dialog)
  export-dialog.ts              # Toolbar "Export…" modal: Print-ready PDF (→ export.ts flow) or CEWE project (product pick, photo sizes, MCF from Rust, ZIP download)
  cewe-catalog.ts               # Snapshot of CEWE's photobook catalogue (page/cover/spine geometry, page limits) + formats
  zip.ts                        # Stored (uncompressed) ZIP writer over Blob parts, streamed CRC-32
  print-shop-specs.ts           # Print-shop spec presets (settings + preflight rules + order refs)
  pod/provider.ts               # Print-on-demand OrderProvider contract + domain types
  pod/registry.ts               # Provider-id → implementation binding; spec → order target
  pod/peecho-catalog.ts         # Static snapshot of Peecho photobook offerings (sizes, page limits, pricing)
  pod/peecho-provider.ts        # Real Peecho provider: catalog products + local quotes; ordering gated (no CORS)
  pod/mock-provider.ts          # Fully simulated provider (tests/demos)
  pod/mock-checkout.html        # Fake hosted checkout page (writes status to localStorage)
  pod/page-count.ts             # PDF page-count estimate for quoting
  pod/order-dialog.ts           # Order Book dialog: quote, progress, checkout handoff, history
  export-worker.ts              # PDF generation in a separate worker thread
  pdf-prep-worker.ts            # PDF photo preparation (decode, crop, resample, JPEG encode) nested in the export worker; own WASM instance
  decode-worker.ts              # Image decoding off the main thread
  proxy-decode.ts               # Proxy decode (longest side ≤ PROXY_MAX_PX, never upscaled) + header size reader; shared by worker and fallback
  face-worker.ts                # Photo analysis worker: saliency subject box + faces (own WASM instance; lazily fetches web/models/)
  face-detect.ts                # Main-thread photo analysis front end (faces + subject) + per-image session cache
  similar-worker.ts             # Photo signatures (fingerprint + quality) for near-duplicate grouping (own WASM instance)
  similarity.ts                 # Main-thread front end: signatures from EXIF preview or proxy (session cache), groupSimilar
  project-io.ts                 # Save/load project JSON (images stored as path refs)
  persist.ts                    # IndexedDB autosave + recent folder handles; localStorage view prefs
  undo.ts                       # UndoManager — JSON snapshots via Rust serialisation
  image-loader-modal.ts         # Missing-image re-link dialog
  docs-panel.ts                 # In-app documentation modal (fetches web/docs/*.md)
  fonts.ts                      # Bundled Noto Sans + local fonts: FontFace registration and font bytes into the Rust registry
  lru.ts                        # Generic LRU cache used for image proxies and buffers
  margin-mode-controller.ts     # SidesEditor: the one All/Paired/Each (or All/H/V) editor for border widths, radii, outer margins, inner gaps, divider gaps
  randomize-dialog.ts           # Per-field min/max randomize dialog
  auto-layout-dialog.ts         # Footer photo drop → settings, live plan preview, insert spreads / re-flow a spread
  image-drop.ts                 # Reads image drags (sidebar tiles / OS files) from a DataTransfer
  fonts/                        # Bundled Noto Sans (4 styles, subset, OFL; see fonts/README.md), default text font
  models/                       # SeetaFace face model (~1.2 MB, BSD-2; see models/README.md)
  toast.ts                      # Toast notification display
  ui-fields.ts                  # Reusable numeric field + toggle components
  mobile.ts                     # In-browser WASM test runner (loaded by index.html below 1024 px instead of main.ts)
  exif.ts                       # Minimal EXIF reader (capture time + GPS) from JPEG APP1 / PNG eXIf
  desktop.ts                    # Desktop app integration (inert in the browser): native-dialog pickers, path-backed file/folder handles, absolute-path image ids, menu + OS file opening
  pkg/                          # Generated WASM bindings (do not edit)
  test-pkg/                     # WASM build with the wasm-test feature, for the in-browser test runner (do not edit)
  docs/                         # In-app user documentation (Markdown, served by DocsPanel)

desktop/                        # Electron wrapper (own package.json; npm run start / dist:mac / dist:win → desktop/dist/)
  main.cjs                      # Main process: app:// scheme, file serving by path, IPC, dialogs, downloads, menu, single instance, window state
  preload.cjs                   # contextBridge API window.photobookDesktop (mirrored by DesktopApi in web/desktop.ts)
  electron-builder.yml          # Packaging: files copied from web/, file association, mac dmg+zip (ad-hoc signed), win NSIS
  build/icon.svg, icon.png      # App icon (npm run icon regenerates the PNG; electron-builder makes .icns/.ico)

tools/
  layout-sheet.mjs              # Contact sheet of the built-in layout presets (node; needs web/pkg + npx tsc)
```

## Key Architecture Decisions

**WASM boundary pattern** — every Rust method returning JSON has a typed wrapper in `wasm-bridge.ts`. Callers never call `JSON.parse()` directly; field renames in Rust become TS compile errors. `types.ts` is the single source of truth for all WASM-crossing JSON shapes.

**Coincident-Edge Grid** (`grid_layout.rs`) — the layout model. `GridLayout` holds `GridFace` and `Edge` maps; every face privately owns four edges and edges are never shared. An `Edge` is only `orientation + scalar offset + Facing` (extent derived from its face). Topology is not stored: adjacency is recovered from geometry by matching coincident edges — an interior divider is a *twin pair* (two coincident edges, opposite `Facing`, found by `twin()`), and T-junction neighbours / chains are found the same way. Not guillotine-restricted (pinwheels allowed). `GridResolver` converts to canvas-space `RenderFrame` for drawing.

**Interaction modes** — each mode (idle, cut, text-place, image-pan, divider-drag, …) is a separate object implementing `onMouseDown/Move/Up/Leave`. `interaction.ts` holds the state machine; no global event spaghetti.

**Incremental rendering** — `PhotobookEditor` keeps a `revision: u64` bumped by every mutation; revision-tagged caches (low-DPI report) compare against it instead of carrying their own dirty flag. The canvas delta protocol uses `structure_dirty`/`leaf_dirty` as payload selectors: `get_resolved_spread_delta()` returns only changed frames. Thumbnail dirtiness is keyed by spread *id* (`ThumbsDirty`), so inserts/removes/reorders can't desynchronise it; the footer drains dirty indices and repaints them throttled (~150 ms), so divider drags don't re-render thumbnails per frame. The spread-summary list is fetched only on rebuilds and throttled repaints, never on steady-state redraws.

**Box-model wire protocol** — the stored `Border`/`Shadow`/`BoxModel` (`layout.rs`) hold only concrete per-side/per-corner values. The editor-panel DTO (`BorderJson`/`ShadowJson`/`BoxModelJson` in `editor_box_model.rs`, mirrored in `types.ts`) uses one uniform sentinel on every field: reading, `null` = the multi-selection disagrees ("mixed"); writing, `null` = leave unchanged. No mixed/legacy state ever reaches the document. `BoxModel` also carries a drop `shadow` (distance/blur mm, `angle` = light direction in degrees CCW from 3 o'clock, page-fixed, default 135° = shadow toward bottom-right; colour; opacity, where **0 = no shadow**, no enabled flag) and frame `opacity` (default 1); both default via serde so old projects load unchanged. A frame's geometry has one source: `BoxModel::shapes(rect, scale)` returns `FrameShapes` — the photo `clip`, the border as a `Ring` (outer and inner `RRect`, filled even-odd; per corner a sharp corner stays sharp, a rounded one grows by the outward reach outside and shrinks by the inward reach inside, using the wider adjacent side, so an even ring equals the old centre-line stroke and uneven borders keep their corners) and the `outline` that casts the shadow. `RRect::new` fits the radii once (the CSS/`roundRect` rule). `ResolvedFrame` carries `clip`/`border`/`outline` in canvas px plus `shadow_dx/dy` (and `page_layout_preview` frames the same shapes in mm plus `shadow_offset`), so canvas (`roundRect` + `fill('evenodd')`), PDF (`rounded_rect_ops` + `f*`, shadow mask from `outline`) and the SVG thumbnails (per-corner arc paths) only draw. The canvas draws it with `ctx.shadow*` on an off-canvas fill; the PDF has no blur, so `pdf.rs` paints a blurred greyscale mask (~100 dpi, three box blurs) as the SMask of a solid-colour image (cached per spread), or a vector fill when blur ≈ 0, with opacity as ExtGState `ca`/`CA`. Two small patches in `printpdf-patched`: SMask streams become indirect objects with their own size, and `set_fill_and_stroke_alpha`.

**No bundler** — `tsc` emits `.js` alongside `.ts` in `web/`; the Python HTTP server serves them directly. `moduleResolution: bundler` lets `.js` imports resolve `.ts` sources at compile time.

**Worker threads** — image decoding (`decode-worker.ts`), PDF generation (`export-worker.ts`, which starts its own `pdf-prep-worker.ts` pool) and face detection (`face-worker.ts`) run in separate Web Workers to keep the main thread responsive. All fall back gracefully if workers are unavailable (face detection then just disables itself; photos are centred).

**LRU image caches** — `lru.ts` backs two caches: 800 px proxy thumbnails (sidebar) and full-resolution buffers (export). A 192 MB canvas image cache (`CANVAS_IMAGE_BUDGET_BYTES`) with automatic eviction prevents memory exhaustion on large books. The sidebar and canvas caches share proxy bitmaps but evict independently; a bitmap is closed once neither holds it. A photo the canvas or a footer thumbnail draws without a cached proxy is requested from `imageLoader` (main.ts: three at a time, the open spread first, failures retried after 10 s) and the canvas and waiting thumbnails repaint when it arrives. `ensureDimensions` reads a JPEG's size from its header and EXIF orientation; only other formats are decoded in full.

**Page numbers** (`page_numbers.rs`) — a document setting, `PhotobookDocument::page_numbers: Option<PageNumbering>` (None = off; `TextStyle` + position outer/center/inner, vertical bottom/top, `margin_mm` from the trim edge, `format` with `{n}`, `start`). The numbers are derived, never stored on spreads: printed interior pages are counted in reading order from `start`; covers and endpaper halves (`endpaper_side`) are neither numbered nor counted, so reordering/inserting renumbers by itself. One function, `page_number_elements(doc, spread_idx, fonts)`, builds positioned `TextElement`s (id 0) from their `layout_text` boxes; the canvas gets them via `get_page_number_elements` and draws them with the normal text path as non-interactive items (not in `text_elements`, not hit-tested), pdf.rs appends them to the job's texts for `draw_text_elements` (single-page jobs take only their own page's number). Their face is included in `get_missing_font_faces`, and preflight warns (`page-numbers-safe-zone`) when a laid-out number box reaches into the safe zone. Edited in Project Settings → Page numbers (undoable snapshot like other settings).

**PDF export** — produces **PDF/X-4** with an embedded sRGB output intent (compact CC0 profile in `crates/photobook-core/assets/`); embeds and subsets every font (printpdf `font_subsetting`, ~+0.5 MB WASM; no base-14 fonts) and draws text from the shared `text_layout` lines; uses the patched `printpdf` crate; handles image rotation, margin, border, corner radius. Photos reach the export worker as `File`/`Blob` handles; before each page the worker asks `pdf_export_pending_images` and reads only that page's photos, and Rust frees each photo after its last page (`last_use`), so memory does not grow with the book. Decoded photos are turned upright by their EXIF orientation (`apply_orientation`), as the browser shows them. Each photo is decoded at the coarsest JPEG scale (1/2, 1/4, 1/8) that still covers its printed size at `print_dpi` (`print_need`, from the header size and the frame's cover/zoom/rotation maths). Export is job-based (`PageJob` in `pdf.rs`): a job is a full spread or one half of a spread, enabling cover/body split files, interior-as-single-pages mode (endpaper blanks skipped), cover wrap allowance, and an opt-in crop-marks toggle (all stored on the document, edited in Project Settings → Export). Print-shop presets (`web/print-shop-specs.ts`) prefill these settings and install page-count rules enforced by `add_page`/`remove_page`. Photo preparation runs in parallel: `plan_tasks` lists a page's placements as `PrepTask`s (`pdf_export_tasks`), and the export worker hands them to up to four nested `pdf-prep-worker.ts` workers (hardware threads − 1), a few pages ahead. Each calls `pdf_prepare_task`, which returns the finished JPEG with a small JSON header, and the export worker stages it with `pdf_stage_prepared(page, task, bytes)` before that page is assembled. Non-JPEG sources and failed tasks come back empty and are prepared on the export worker as before, so the output is the same either way (`prepared_photos_match_the_local_path`). Six workers were no faster than four on a Mac with four performance cores and used ~400 MB more. Performance metrics are logged to the browser console.

**Text layout + font registry** (`text_layout.rs`, `font_registry.rs`) — Rust lays out text once and both renderers draw the result. The frontend registers font bytes in `PhotobookEditor.fonts` (bundled Noto Sans at startup, local fonts lazily when a document names them; `fonts.ts`), and the export worker receives the same set. `layout_text` measures with the registered face (advances + GPOS `kern` pairs, no GSUB), and uses CSS half-leading baselines. Text-box fields on `TextElement`: `width_mm` (0 = auto width, i.e. point text; > 0 = greedy wrapping at that width, explicit `\n` always breaks, alignment relative to the box) and `line_height` (multiple of the font size, default `DEFAULT_LINE_HEIGHT` 1.2). The look (`font_family`, size, colour, bold/italic/underline) is `TextStyle`, flattened into `TextElement` (stored JSON stays flat) and shared with page numbers. Canvas side handles set `width_mm` through `resize_text_width` (Rust keeps the opposite edge's top corner fixed, rotation included); corner handles scale the font (and a fixed width with it). The inline editor's textarea wraps at the box width when one is set. `get_text_elements` carries each element's `layout`; canvas.ts draws it with `fillText` (left/alphabetic) and hit-tests/snaps on its box, and the PDF writes the same glyph ids + kerning with `TJ`. A family without bytes resolves to Noto Sans for display and export while the stored name is kept (old Helvetica/Times/Courier projects). The bundled subset keeps only `kern`, so the browser applies no substitutions Rust doesn't know about.

**Cover as front & back pages** — `export_cover_pages` is a *structural* mode (Peecho-style: the shop generates the spine). Toggling it converts the document via `PhotobookDocument::set_cover_pages_mode`: the wraparound `Cover` spread becomes standalone single-page `CoverFront` (first spread) and `CoverBack` (always last spread) — edited like normal pages, no spine — and back again. Conversion carries background colours and text elements but resets the cover frame layout (undoable). `load_state` normalizes old projects saved with the flag; `build_jobs` keeps a legacy split path for unconverted documents. Single-page spreads maintain `left_bg == right_bg` so both renderers fill the whole page without special-casing.

**Project persistence** — layout, text, and styling are serialised to JSON; images are stored as file-path references only (no base64). Missing images are flagged on load and can be re-linked via the folder picker in `image-loader-modal.ts`. Undo/redo uses JSON snapshots managed inside the Rust `PhotobookEditor`.

**Auto-layout** (`auto_layout.rs`, pure; `editor_auto_layout.rs` applies it) — photos dropped in the footer are sorted by capture time, clustered into events by adaptive gap detection (PhotoTOC-style: a pause splits when it stands out from the neighbouring gaps' log-mean; fixed sensitivity `EVENT_SENSITIVITY` in the dialog, tuned with the ignored `eval_event_clustering` synthetic-year test), grouped into sections at *hard* breaks only (≥3 h between two events that each fill more than a page; other event boundaries are soft — a page may cross them at `MIX_PENALTY`, so snapshots don't leave sparse pages), partitioned into pages by a banded DP, and laid out per page as the best-scoring candidate: generated slicing trees (cells sized from photo aspect ratios) compete with library page templates (`PageTemplate`, tried under photo↔cell permutations; emitted as `PlanNode::Free`). Face boxes and the saliency subject box penalise cut-off content and steer the pan (faces outweigh the subject). The library-preference bias only picks *within* a page — `PageSolution.cost` stays unbiased so the partition DP's page count is unaffected. Plans are in page-trim mm; `build_spread_layout` turns them into grid splits + `half_gap`s. Insert adds spreads at a gap; re-flow replaces one spread's frames (keeps id/backgrounds/text) and overflows into new spreads after it — both one undo step, page-limit checked (`replace_spreads` credits the re-flowed spread). Faces and subject boxes come from `face-worker.ts` (rustface, model fetched lazily; saliency in `saliency.rs` works even if the face model fails; session cache in `face-detect.ts`).

**Similar photos** (`similarity.rs`, pure; `similarity.ts`, `similar-worker.ts`) — a photo's *signature* is a fingerprint (16×16 Oklab thumbnail + DCT pHash + aspect) and a quality score (Laplacian variance at ≤ 384 px, clipping), computed in a worker from the JPEG's EXIF preview (the worker crops its letterbox and applies the orientation, so it matches the proxy's) or else the proxy; cached per id for the session. The distance is the mean Oklab ΔE of the thumbnails at the best shift (±3 cells, found by descent from no shift; skipped when the unshifted distance is > 2.5× the limit), over the best-matching 70 % of the overlap, floored by half the plain mean, after evening out lightness, which tolerates burst pans, exposure changes and passers-by (global hashes failed on real bursts). `group_similar` walks photos in capture order; a photo joins an open group (≤ 10 min and ≤ 30 photos since its last photo, or 12 photos when undated) within the level's threshold of a member and 1.3× of its first photo, so pans can't chain. Levels: identical 0.015 (+ pHash ≤ 10 bits) / similar 0.055 / series 0.085, tuned with the ignored `eval_similarity` test on a real library (contact sheets per folder; env `SIMILARITY_TIMES`, `SIMILARITY_OUT`, `SIMILARITY_LEVEL`). The best photo (quality, then faces) leads each group. Used by the image browser's "Group similar" stacks (`sidebar-left.ts`: count badge on the lead, click expands the variations after it) and the auto-layout dialog's "One photo per series" (a series already represented by a fixed or skipped-used photo drops entirely).

**Page layouts** (`editor_page_layouts.rs`, `layout-library.ts`) — a layout is a list of cells in page *content-box fractions* (`template_cell_rect`: equal fractions → equal cells after gaps); this one format serves the browser, drag-to-page and auto-layout templates, and is what is stored. *Steps* (`TilingStep`, `tiling.rs`: cut-tool cuts — `parts` equal pieces = multi-cut, `grid` = quadrant mode, or one `at` ratio — and pinwheel drags, frames numbered in creation order) are only an authoring/scripting API: presets are written with them and turned into cells once (`builtinLayouts()`), requests may pass `steps` instead of `cells`, and `tiling_to_steps` / `tiling_from_steps` convert (`run_steps` turns steps into cells, `decompose` reads any cut/pinwheel-drawable tiling back as steps). On placement, pinwheel centres are found in the cells (`tiling::pinwheel_centers`) and registered on the spread, so deleting one dissolves it like a drawn pinwheel. Saved and imported custom layouts store steps too, and placement sends steps when present. `PageRegion` maps a page of a spread (left/right/whole) to layout space; applying replaces that page's faces via `GridLayout::replace_faces` (splitting fold-straddling frames first) and moves photos across in reading order. A layout may carry a *recipe* — `LayoutOp`s (`layout_ops.rs`) run on the new frames: the editor's frame tools as data (frame-panel fields `margin-*`/`bw-*`/`radius-*`/`rotation`/`opacity`/`shadow-distance`/`shadow-blur`/`shadow-opacity` set or offset, border colour/position (`border-style`), shadow colour/angle (`shadow-style`), the Randomize dialog, Randomize Layout, layer shuffle, z-order), with lengths in mm or % of the content box. So every layout is plain CEG state (half-gaps, box model, z) — no layout-only fields — and the editor's tools call the same executor (`apply_frame_ops`). Random ops draw from a seeded `Rng` (per drag), so the drop preview matches the drop. `spread_spacing` recovers gap/margin as the *mode* of the page's margins/gaps (styled frames are outliers); save-as-layout reads a page back as steps + recipe (`page_recipe`: deltas from the plain tiling). Built-ins are authored in `layout-presets.ts` (styles grid / editorial / framed / collage — collage = bordered prints with a subtle drop shadow + Randomize Layout); review them with `node tools/layout-sheet.mjs` (HTML contact sheet realised by the WASM `page_layout_preview`, several seeds each). Auto-layout only uses plain tilings (`isPlainLayout`: no ops). Custom layouts live in localStorage (`photobook-layouts`), never in the project file.

**Background photos** — `Spread.bg_images` (`BackgroundImage { span: Left|Right|Spread, image: ImageContent, opacity }`, serde default) holds at most one photo per page; a `Spread` background replaces the per-page ones and vice versa, and single-page spreads always use `Spread`. It is fitted to its page(s) plus bleed on every side (`bg_rect_mm`; for Left/Right also the fold bleed) and drawn clipped at the fold in spread views (`bg_clip_mm`), while a single-page export job prints only its own page's colour and photo across its whole media incl. the gutter bleed. It pans/zooms with the same `ImageContent` maths as frames. Resolved backgrounds (canvas px) travel only in the full delta payload, so every background edit marks structure dirty. Background image ids are collected in `get_used_image_ids`, which export, missing-image checks, used badges and the auto-layout dialog read. Endpaper blank pages are neither exported nor preflighted; cover-pages conversion maps Right↔front and Left↔back and drops a wraparound `Spread` photo (like the frames). Re-flow keeps the spread's backgrounds; new and overflow spreads copy colours only. On the canvas, "Adjust background" in Spread Settings routes drags and wheel to the background via `imagePanMode` with an `ImageTarget`.

**Session persistence** (`persist.ts`) — best-effort, never blocking: the document JSON is autosaved to IndexedDB (debounced 2 s off `redraw()`, flushed on tab hide/`pagehide`, skipped while unchanged; baselined at boot so an untouched session never clobbers the stored one; `navigator.storage.persist()` requested at boot) and offered for restore on next visit. The record also holds the project's `FileSystemFileHandle`, so a restored session keeps its file. **Project file autosave** (`main.ts`, File System Access API, Chromium): Save As/Open keep the file handle (`projectFile`); Save/Cmd+S writes it in place (re-requesting `readwrite` permission inside the gesture), and with the `autosaveToFile` pref (default on, toggled in the save dialog) the same debounce writes it too, queued one write at a time. Autosave never prompts, so a lapsed permission pauses it until the next Save. `savedJson` (document as last written/read; null after restore) drives the toolbar status and the `beforeunload` warning. Recently opened image-folder `FileSystemDirectoryHandle`s are stored in IndexedDB (handles only survive in structured-clone storage) for one-click re-linking, plus each project file's own image folder (`project-folders`: file handle → folder, matched with `isSameEntry`; linked when a folder is opened or Save As runs with a project file set). Open and restore both call `afterProjectLoaded(file)`, which re-attaches the project's folder, else the most recent one, and feeds it to the image-loader modal's recursive scan; a fallback folder is linked to the project only if it resolved some of its photos. View toggles (bleed/safe zone) persist in localStorage. POD order records (`PodOrderRecord`) are device-local IndexedDB too — orders belong to a person/device, never to the project file.

**CEWE export** (`cewe_export.rs`, `export-dialog.ts`) — writes a classic CEWE project: `<name>.mcf` (XML, units 0.1 mm) plus `<name>_mcf-Dateien/` with the original photos and `folderid.xml`, downloaded as one stored ZIP (CEWE Fotowelt 8 opens `*.mcf`; cewe2pdf reads the same layout). Record order: `fullcover` (all cover areas, bundle = back + spine + front), `spine`, `fullcover`, `emptypage` (inside cover | page 1, holds page 1's areas), `normalpage` 1..N (areas of a pair on its even page), `emptypage` (back inside cover). With endpapers our content spreads are exactly CEWE's bundles (padding to `min + k·step` pages goes before the last spread); without, spread j → pages 2j+2/2j+3 and page 1 stays blank. Geometry: frames are resolved like the PDF (`resolve_frames_mm` with our bleed, endpaper spreads over their printable page), then each axis is mapped piecewise trim→trim (cover: back/spine/front separately, spine width from the product's spine parameters by a formula fitted to covers CEWE saved at 26–102 pages, see `spine_matches_cewe_saved_covers`) and edges at our trim snap to the product's bleed/wrap; photos are re-fitted with the PDF's cover/pan/zoom maths into `cutout` (left/top in 0.1 mm, scale = 0.1 mm per px of the oriented photo, so the TS side registers every used photo's size first). Box model → `decoration` (border width = widest side, corners `convex`, shadow angle = 270° − ours, opacity → `alpha`); text → `textarea` with Qt rich text; page colours → an empty text area with `backgroundcolor`; background photos → `imagebackgroundarea`. Unsupported bits (in-frame rotation/flip, page numbers, shadow colour) come back as `warnings`. The product list is a snapshot of CEWE's local catalogue (`cewe-catalog.ts`); the CEWE print-shop presets (one per format) set the exact page size, bleed and endpapers. Check exports with the ignored `export_cewe_project` test (env `CEWE_PROJECT`, `CEWE_PHOTOS`, `CEWE_OUT`, optional `CEWE_ENRICH`, `CEWE_ENDPAPERS`, `CEWE_REF_PDF` for our own PDF of the same document) and render the result with cewe2pdf.

**Print-on-demand ordering** (`web/pod/`) — hosted-checkout-first: the end customer pays the print shop directly on the shop's checkout page (Peecho model); the app never handles payment and never stores the PDF anywhere — bytes go browser → provider. `OrderProvider` (provider.ts) is the adapter contract (capabilities incl. `ordersEnabled`, product catalog, async quote, `createOrder(files, onProgress, signal)`, status lookup); specs reference real shop ids (`PrintShopSpec.order`) and `registry.ts` binds each id to an implementation. `peecho` → `PeechoProvider` (real catalogue + sizes + page limits + local quotes from `peecho-catalog.ts`, a snapshot of `/offering/list`) with `ordersEnabled: false` — Peecho's REST API has no CORS, so order submission needs a backend proxy (verified 2026-06-13). While `ordersEnabled` is false the dialog shows the real product/price and an **Export PDF for upload** path (generate + download, then point to peecho.com) instead of the fake order/checkout. `mock` → `MockProvider` (full simulated upload→checkout→paid via localStorage, for tests). The Order Book flow reuses `generatePdfs()` (the download-less half of export.ts) and blocks on preflight *errors* (unlike export's "Export anyway"). Export and ordering share the worker, so their buttons disable each other.

**Desktop app** (`desktop/`, `web/desktop.ts`) — an Electron wrapper (macOS, Windows) around the unchanged web app, plain CommonJS without a build step (`npm run check` type-checks it). The main process serves `web/` (from the repository in `npm run start`, from the app archive when packaged) over the privileged `app://photobook/` scheme, since module workers and WASM fetches break on `file://`; HTML responses carry a CSP with hashes of the inline scripts. Photos and project files are served by absolute path at `app://photobook/@file/<encoded path>` (image extensions and `.photobook`; a `.json` project only once picked in a dialog), streamed from disk. The renderer is sandboxed (contextIsolation, no nodeIntegration); `preload.cjs` exposes `window.photobookDesktop` (dialogs, folder listing, stat, atomic project write, `webUtils.getPathForFile`, menu commands, OS-opened files), and every IPC handler checks the sender's origin and the path's type. `desktop.ts` feature-detects that API. In the app it replaces `showOpenFilePicker`/`showSaveFilePicker`/`showDirectoryPicker` with native-dialog versions returning `DesktopFileHandle`/`DesktopDirectoryHandle` (read through the `@file` route, written by IPC, permission always granted, plain data so IndexedDB keeps them; `persist.ts` revives them in `idbGet`). We chose this over Chromium's own File System Access API in Electron because stored handles there need a user gesture to regain permission after a restart (no silent autosave, no prompt-free opening from Finder) and never reveal a path. Image ids are absolute paths with `/` separators: the sidebar names folder photos by path (`desktopImageId`), drops use `webUtils` paths (`droppedImageId`), and `afterProjectLoaded` registers the project's existing absolute-path photos with the sidebar (`registerFileHandles`, kept across folder changes), so a project reopens complete with no folder open. Browser-made projects (relative ids) re-link through the per-project folder as in the browser; in the browser, desktop-made projects re-link through the image-loader modal, which matches the longest tail of an absolute id's path (`/` or `\`) below the chosen folder before falling back to the file name. The PDF export gets `@file` URLs instead of Blobs (`ImageSource` in types.ts), so its workers still read each photo only when its page comes up. Downloads (PDF, CEWE ZIP) get a native save dialog from `will-download`; `will-prevent-unload` asks before closing with unsaved changes. In the browser every export of `desktop.ts` is a no-op.

## Image Crate Version

Pinned to `image = "0.24"` in `crates/photobook-core/Cargo.toml` for `printpdf` compatibility. Do not upgrade without testing PDF export.

## CI/CD

GitHub Actions (`.github/workflows/deploy.yml`) builds WASM + TS and deploys to GitHub Pages on push to `main`. The workflow pins `wasm-bindgen` version by reading it from `Cargo.lock` and downloading the matching CLI binary directly from GitHub Releases.
