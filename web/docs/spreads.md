# Spreads & Pages

## Table of Contents

- [What is a spread?](#what-is-a-spread)
- [Adding spreads](#adding-spreads)
- [Adding spreads from photos](#adding-spreads-from-photos)
- [Importing spreads from another project](#importing-spreads-from-another-project)
- [Navigating spreads](#navigating-spreads)
- [Reordering spreads](#reordering-spreads)
- [Copying, cutting and pasting spreads](#copying-cutting-and-pasting-spreads)
- [Deleting spreads](#deleting-spreads)
- [Spread settings](#spread-settings)
- [Background photos](#background-photos)
- [Endpapers](#endpapers)

## What is a spread?

A **spread** is a pair of facing pages (left + right) shown together on the canvas. A book is made of multiple spreads in sequence. The first and last spreads may be single cover/endpaper pages if endpapers are enabled.

## Adding spreads

Click **+ Spread** in the footer, or press **Shift+N**. A new blank spread is inserted after the current one and becomes the active spread.

## Adding spreads from photos

Drag photos from the sidebar (or your file manager) into the footer, between two thumbnails, to create new spreads with the photos laid out automatically. Drop onto the middle of a thumbnail to re-lay out that spread with the extra photos. See [Auto-Layout](auto-layout.md).

## Importing spreads from another project

Click **Import…** in the toolbar and choose another project file. Its spreads are shown; click the ones you want (or **Select all**), choose where they go — after the current spread, at the start or at the end of the book — and whether their page colours, background photos and text come along. Click **Import**. The spreads are added as one step, so **Undo** removes them all again.

- **Covers** can't be imported, only content spreads. A spread that was an endpaper spread in the other book arrives as a normal two-page spread with an empty frame on its former blank page.
- **Different page size** — the dialog warns when the other book's pages are a different size. Frames are stretched to the new pages; margins, gaps and borders keep their size in millimetres; text keeps its place on the page and is scaled with it.
- **Photos** — if this browser knows the other project's image folder (it was opened or saved with a folder here), its photos are linked from there. Otherwise, or when photos are missing, the missing-photo dialog asks you to locate them. In the desktop app, photos stay linked by their location on disk.
- **Photos from another folder** — when the other project's photos lie outside this project's image folder, the project remembers their folder too (in this browser), and opening the project links them from there again. If that folder has moved, choose it in the missing-photo dialog: it is remembered for those photos and doesn't replace the project's own image folder.

## Navigating spreads

| Method | Action |
|--------|--------|
| **← / →** buttons in footer | Previous / next spread |
| **← → ↑ ↓** arrow keys | Previous / next spread |
| Click a thumbnail | Jump to that spread |

## Reordering spreads

Drag a spread thumbnail in the footer to a new position to reorder it. Cover spreads — the first spread, and also the last one when *Cover as front & back pages* is enabled — stay fixed.

To move several spreads at once, select them first: **Ctrl**-click (**Cmd**-click on a Mac) adds or removes a spread, and **Shift**-click selects every spread between the last clicked one and this one. The selected spreads are outlined. Dragging any of them moves all of them together, in their book order, to the drop position. Selected covers stay where they are. **Delete** (or the **− Spread** button) deletes all selected spreads at once.

## Copying, cutting and pasting spreads

Click a spread thumbnail in the footer (select several with **Ctrl**/**Cmd** or **Shift**, see above), then:

- **Ctrl+C** (**Cmd+C**) copies the selected spreads.
- **Ctrl+X** (**Cmd+X**) cuts them: they are removed from the book until you paste them.
- **Ctrl+V** (**Cmd+V**) pastes the copied spreads after the current spread, with their layouts, photos, text, colours and background photos. The pasted spreads are selected, so you can drag them somewhere else straight away.

A paste brings back the spreads as they were when you copied them. Covers cannot be copied, and pasted spreads always go inside the endpapers. A paste may take the book past the print shop preset's maximum page count; the footer's counts then turn red. Unlike **Delete**, a cut removes only the selected spreads, without rounding the page count to the preset's multiple, so cut and paste leaves the page count as it was. Opening another project empties the spread clipboard. Every cut and paste can be undone.

## Deleting spreads

Click the **− Spread** button in the footer, or select a spread in the footer and press **Delete**. A confirmation dialog appears. Cover spreads cannot be deleted, and at least one content spread must remain (two if endpapers are enabled). A print-shop preset may require more — see [Exporting to PDF](export-pdf.md#export-options). Some presets also want the page count in steps (CEWE: 4 pages). **+ Spread** and deleting still work one spread at a time; while the count is off the steps, the spread and page counts in the footer turn red (hover them to see how many spreads to add or delete) and the export's checks warn.

## Spread settings

Click on empty canvas (deselecting all frames and text) to show **Spread Settings** in the right sidebar:

| Setting | Description |
|---------|-------------|
| **Margins** | Top, right, bottom, left insets (mm) applied to all frames on this spread. Can be linked or set per-side. |
| **Left page background** | Background colour for the left page |
| **Right page background** | Background colour for the right page |
| **Background photo** | A photo behind the frames of a page or the whole spread (see below) |

## Background photos

A background photo sits behind all frames, on top of the background colour, and fills the page or spread up to the bleed edge.

- **Adding** — drag a photo from the sidebar (or your file manager) onto a slot under **Background photo** in Spread Settings. Each page has its own slot; the larger zone shown when no background exists covers the whole spread.
- **Left, right or whole spread** — each page holds at most one background photo. Choosing *Whole spread* replaces any per-page photos, and a per-page photo replaces a whole-spread one. Single pages (covers in front & back mode, endpapers) only offer the whole page.
- **Opacity** — fades the photo towards the background colour. With a white page colour a low opacity gives a washed-out look that keeps text readable.
- **Flip and remove** — the buttons next to each slot mirror the photo or take it off the page.
- **Adjust background** — click the button, then drag on the canvas to pan the photo and use the scroll wheel to zoom, exactly as with a framed photo. Frames turn translucent while this mode is on. Press **Esc** or click the button again to finish.

Background photos count towards the low-resolution check before export. On an endpaper spread only the printed page shows its background; when *Cover as front & back pages* is switched on, a photo spanning the whole wraparound cover is dropped, and per-page cover photos move to the front and back pages.

## Endpapers

Enable **Endpapers** in Project Settings (gear icon) to designate the first and last spreads as cover / endpaper pages. These spreads are independent of the content spreads and are styled separately. At least two content spreads (plus the cover) are required when endpapers are on; one is added automatically if needed.
