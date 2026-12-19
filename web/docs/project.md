# Project Settings & Saving

## Table of Contents

- [Saving a project](#saving-a-project)
- [Loading a project](#loading-a-project)
- [Session restore (autosave)](#session-restore-autosave)
- [Re-linking missing images](#re-linking-missing-images)
- [Project package (project + photos)](#project-package-project-photos)
- [Project Settings](#project-settings)
- [Page numbers](#page-numbers)

## Saving a project

Click **Save** in the toolbar or press **Cmd/Ctrl+S**. The first time, your system's save dialog opens, where you choose a name and a place for the `<name>.photobook` file. After that, **Save** writes to the same file without asking. To save under a new file, click the project's name next to the app title or press **Cmd/Ctrl+Shift+S** (**Save As…**). The new file then becomes the project file.

The icon after the project's name shows whether your changes are saved. It is a check for *Saved*, a spinner for *Saving…* and a dotted circle for *Unsaved changes*. Click the icon for details. The same popup holds **Save changes to the project file automatically**, which is on by default. With it on, every change is written to the project file a couple of seconds after you make it, once you have saved the project yourself. A project you open, or one restored after a reload, is not written to until you press **Save** (Ctrl+S): until then you can still close it, or open another project, and leave its file as it was. The editor asks before it drops unsaved changes. After that first **Save**, autosave carries on by itself. In the browser, if the permission to write the file lapses later (after a reload), the browser asks for it the next time you click or press a key. If you decline, the icon turns into a warning sign (*Autosave paused*), and one click on **Save** resumes it.

**Revert to last opened…** in the same popup (in the desktop app also under **File**) takes the book back to how it was when you opened the project, even after it has been saved since. It is one step you can undo, and it reaches the file with your next **Save**. The opened version is kept in this browser, and it survives a reload when you restore the session. The [desktop app](desktop.md) also keeps it on disk: before it first writes a project you opened, it copies the file to `<name>.photobook.bak` next to it. To open that copy yourself, rename it to end in `.photobook`.

Saving to a chosen file and saving automatically need Chrome or Edge. Other browsers, such as Firefox and Safari, can't write to a file you opened. There, **Save** downloads a copy to your Downloads folder under the project's name without asking. Only an unnamed project, or **Save As…**, asks for a name first. Your changes between saves are kept only in the [session autosave](#session-restore-autosave). The [desktop app](desktop.md) saves, autosaves and reopens projects and their photos without any of these limits or prompts.

If you close the tab with changes that are not in a project file, the browser asks you to confirm.

The project file stores the complete layout, text, and styling. Images are stored as references to your local files — the actual image data is not bundled into the project file.

> **Tip:** Keep your image folder intact alongside the project file so images are easy to re-link later.

## Loading a project

Click **Open** in the toolbar and select a `.photobook` file. The layout is restored immediately, and **Save** then writes to that file.

The editor remembers which image folder you used with each project file. Loading the project re-attaches that folder (the browser may ask you to confirm folder access), so the photos come back without a file picker. For a project it has not seen with a folder yet, it tries the most recently opened folder. This works in browsers with folder access (Chrome, Edge); in Firefox and Safari you select the folder again.

If images cannot be found at their original paths, a banner appears asking you to locate the folder. See [Re-linking missing images](#re-linking-missing-images) below.

## Session restore (autosave)

While you work, the editor automatically keeps a snapshot of the current document in the browser's local storage (a couple of seconds after each change, and when you switch tabs or close the window). If the tab is closed or crashes before you save, the next visit offers to **Restore your last session**. Restoring also tries to re-attach the project's image folder (or else the last folder you used) — the browser may ask you to confirm folder access — so in most cases the book comes back complete without any file pickers. A restored session stays linked to the project file it came from and saves to it once you press **Save**.

The autosave lives only in this browser on this computer; it is not a substitute for saving your project to a `.photobook` file.

## Re-linking missing images

When a project is opened and one or more images are not found, a dialog lists the missing files and offers an **Open image folder** button. Select the folder that contains the images — the editor searches it (including subfolders) and matches files by name. A checkmark appears next to each image as it is found.

You can continue with some images still missing — those frames will appear empty. Dismiss the dialog with **Continue**. While the editor is still searching a folder (a large folder on a cloud drive can take a while), **Continue** stops the search.

In the [desktop app](desktop.md), photos found this way are remembered at their new location: the next **Save** writes it to the project file, so the photos aren't missing next time. Until you save, the project file still names the old locations.

The photo sidebar always shows what the folder you are browsing contains. Found photos that live elsewhere (another folder, or the folder of spreads you imported) are listed in **Other project photos** at the top of the opened folder; with no folder open, the sidebar shows them directly.

The editor also remembers your most recently opened image folders. A **Reopen** button appears in the photo sidebar's empty state and in the missing-images banner, re-opening the last folder with one click (after the browser's permission confirmation).

## Project package (project + photos)

To archive a book, or to take it to another computer, export it as a **project package**: one folder that holds the project file and every photo the book uses.

1. Click **Export…** in the toolbar and choose **Project package**.
2. Under **Save as**, choose **A new folder** or **A ZIP file (download)**, then click **Export package…**.
3. For a folder, choose where it goes. A new folder named after the project is created there, with a number added when that name is taken.

The package contains `<name>.photobook` and a `photos` folder. Only photos placed in frames or as page backgrounds are included. JPEG photos are copied unchanged. Photos in other formats, such as HEIC, PNG or WebP, are converted to high-quality JPEGs that keep their capture date and location. The package's project refers to the photos in its `photos` folder, so it works wherever you move the folder. Your open project is not changed, and the editor stays on it.

To work with the package, open its `.photobook` file. In the browser where you exported it, the editor finds the photos by itself. In another browser, or on another computer, choose the package folder when the editor asks for the photos. The [desktop app](desktop.md) finds them next to the project file. Saving into a new folder needs Chrome, Edge or the desktop app. Other browsers download the package as a ZIP, which you unzip before opening the project.

## Project Settings

Click the **Project Settings** button (gear icon) in the toolbar to open the settings dialog.

### Page size

Choose from common presets or enter a custom size in millimetres:

| Group | Examples |
|-------|---------|
| Square | 200×200 mm, 250×250 mm, 300×300 mm |
| Portrait | A5, A4, A3, Letter |
| Landscape | A5, A4, A3, Letter |
| Custom | Any width and height from 1–600 mm |

### Print settings

| Setting | Description |
|---------|-------------|
| **Print DPI** | Target resolution for the exported PDF (default 300). A DPI badge on the canvas warns when a placed image is below this threshold at its current size. |
| **Bleed** | Extra area beyond the page edge for full-bleed prints (mm). Toggle its display with **Show Bleed**. |
| **Safe zone** | Inset area to keep text away from the trim edge (mm). Toggle its display with **Show Safe Zone**. |

### Binding / spine

| Setting | Description |
|---------|-------------|
| **Spine width per page** | Added to the inner margin to account for binding thickness |
| **Spine minimum** | Minimum inner margin before pages would overlap |

### Endpapers

Toggle **Endpapers** on or off. When enabled, the first and last spreads become cover / endpaper pages and are styled differently from content spreads. Endpapers need at least two content spreads in addition to the cover; a spread is added automatically if the book is too short.

## Page numbers

Turn on **Number the interior pages** in the **Page numbers** section of Project Settings. The editor then numbers every printed interior page and draws the numbers on the canvas and in the exported PDF. You cannot select or move a number on the canvas; change it in Project Settings.

| Setting | Description |
|---------|-------------|
| **Font**, **Size**, **Style**, colour | How the numbers look, as for text elements. Installed fonts appear in the list after **Load System Fonts** in the text panel. |
| **Position** | **Outer edge** (left on a left page, right on a right page), **Centre**, or **Inner edge** (next to the fold) |
| **Vertical** | Bottom or top of the page |
| **Margin** | Distance of the number from the trim edge in mm: from the top or bottom edge, and from the side edge unless centred |
| **First number** | Number of the first numbered page (default 1) |
| **Format** | Text of each number; `{n}` stands for the page number, for example `– {n} –` or `Page {n}` |

The numbering follows the book. Covers are never numbered. With endpapers on, the non-printable endpaper pages are skipped and not counted, so the first printed interior page carries the first number. Adding, removing, or reordering spreads renumbers the pages automatically.

Export checks warn when the numbers reach into the safe zone. Increase the margin until the warning goes away.

