# Working with Images

## Table of Contents

- [Opening a folder](#opening-a-folder)
- [Browsing subfolders](#browsing-subfolders)
- [Sorting images](#sorting-images)
- [Previewing a photo](#previewing-a-photo)
- [Grouping similar photos](#grouping-similar-photos)
- [Selecting images](#selecting-images)
- [Placing images](#placing-images)
- [Replacing an image](#replacing-an-image)
- [Dropping on an edge to split](#dropping-on-an-edge-to-split)
- [Dropping multiple images](#dropping-multiple-images)
- [Used image badges](#used-image-badges)
- [Image details for a placed frame](#image-details-for-a-placed-frame)
- [Supported formats](#supported-formats)

## Opening a folder

The left sidebar has two tabs, **Photos** and **Layouts**. On the **Photos** tab, click **Open folder** and select a folder from your drive. All images in that folder appear as thumbnails. The button then shows the folder's name; click it again to open a different folder. The folder is opened read-only — Photobook never modifies your original files.

## Browsing subfolders

Folders inside your selected directory appear as tiles at the top of the image browser. Click a folder tile to navigate into it. A breadcrumb trail at the top of the sidebar shows your current path; click any segment to jump back to that level.

## Sorting images

The **Sort by** menu above the thumbnails orders the images by **Name**, **Date taken** or **File size**. The arrow button next to it reverses the order. Names sort the way you read them, so IMG_2 comes before IMG_10. Date taken is the capture time stored in the photo; photos without one use the file's modification time. Photos whose date or size cannot be read go last. Folder tiles always stay at the top in name order. The editor remembers your choice for the next visit.

## Previewing a photo

To see a photo larger without placing it, move the pointer over its thumbnail and rest it on the magnifier that appears in the bottom-left corner. The photo fills the canvas area, with its file name, pixel size and capture date below it. It appears at once and becomes sharp a moment later. Move the pointer off the magnifier to close the preview. You can also hold **Space** while the pointer is over any thumbnail. The preview then follows the pointer from photo to photo and closes when you release the key. On a collapsed stack, the preview shows the stack's leading photo.

The same works on the canvas. Hold **Space** while the pointer is over a frame's photo, or over a background photo, to see the whole photo uncropped. Release the key to close it. Pressing the mouse button while Space is held closes the preview and pans the canvas as usual.

While a preview is open with **Space**, turn the scroll wheel to zoom in toward the pointer (up to 8×) and back out. The photo sharpens a moment after each zoom. Zooming starts again at the fitted size for each new photo.

## Grouping similar photos

Tick **Group similar** below the sort menu to stack photos that are near-identical, such as the shots of a burst, copies of the same picture, or several attempts at the same framing. Each stack shows its best photo, the sharpest and best exposed one, with a number in the bottom-right corner that counts the photos in the stack. Click the number to open the stack: its photos appear together on a tinted panel, starting on a new row with the best one first (marked **Best**). Click the number again to close it. While the photos are being compared, a percentage next to the menu and a thin bar under it show the progress.

The menu next to the checkbox sets how alike photos must be.

| Level | Stacks |
|-------|--------|
| **Identical** | Only copies of the same shot, such as a photo and its re-saved or lightly edited version. |
| **Very similar** | Bursts and repeated shots of one framing, even when the camera moved slightly or someone walked through the picture. |
| **Same scene** | The same scene shot again from about the same spot, with a different crop or pose. |

Only photos taken within about ten minutes of each other are compared. The first time you turn grouping on in a folder, the editor reads the small preview stored in each photo, which takes about a second per hundred photos. Hidden photos of a collapsed stack are skipped by Shift-click range selection. A collapsed stack shows the used badge when any of its photos is in the book. The editor remembers the setting for the next visit.

## Selecting images

Images in the sidebar can be selected independently of placing them on the canvas. This selection is used to show metadata in the right sidebar.

| Interaction | Result |
|-------------|--------|
| Click | Select that image (deselects others) |
| Ctrl/Cmd + Click | Toggle image in/out of multi-selection |
| Shift + Click | Extend selection to this image |

When a single image is selected, the right sidebar shows its name, pixel dimensions, and file size. Capture date, location, and print resolution are shown once the image is placed in a frame — see [Image details for a placed frame](#image-details-for-a-placed-frame).

To drag images onto the canvas, simply click and drag — you do not need to select them first.

## Placing images

Drag a thumbnail from the sidebar and drop it onto a frame on the canvas. The image is scaled to fill the frame while preserving its aspect ratio (cover fit).

## Replacing an image

Drag a new image from the sidebar onto an existing frame. The old image is replaced immediately. The frame dimensions do not change.

## Dropping on an edge to split

Drop an image near the **edge** of a frame instead of the centre to split the frame and place the image in the new half simultaneously:

| Drop zone | Result |
|-----------|--------|
| Centre | Replace existing image |
| Top or bottom edge | Split horizontally, image fills new half |
| Left or right edge | Split vertically, image fills new half |

Edge drop zones are highlighted as you drag over them.

## Dropping multiple images

Select multiple images in the sidebar and drag them all onto a frame at once. The frame is automatically split into a grid — one cell per image — and each image is placed in its own cell.

To lay out a larger batch across new pages instead, drop the photos into the footer — see [Auto-Layout](auto-layout.md).

## Used image badges

Images that have already been placed somewhere in the book show a green checkmark badge in the sidebar. This helps you track which photos are still unused.

## Image details for a placed frame

Select a single frame that contains an image and a details panel appears at the bottom of the right sidebar:

| Row | Meaning |
|-----|---------|
| **Name** | File name of the placed image |
| **Pixels** | Natural pixel size of the image |
| **Taken** / **Modified** | Capture time from the photo's EXIF data; when the file carries no EXIF date, the file's modification time is shown instead |
| **Location** | GPS position from EXIF, if present — click to open it in OpenStreetMap |
| **Print res.** | Effective resolution at the frame's print size; highlighted when it falls below the project's Print DPI |
| **Placement** | Current image scale and rotation inside the frame, when not at defaults |

## Supported formats

| Format | Canvas | PDF export |
|--------|--------|------------|
| JPEG | Yes | Yes |
| PNG | Yes | Yes; transparency rendered on white |
| HEIC / HEIF (iPhone photos) | Yes | Yes |
| Canon RAW (CR2, CR3) | Yes, as the camera's JPEG inside the file | Yes, as the camera's JPEG inside the file |
| WebP, GIF, AVIF | Yes (if the browser can decode them) | **No** — the frame is left empty in the exported PDF |

Canon RAW photos (`.CR2`, `.CR3`) are listed and placed like JPEGs. Every RAW file contains a full-size JPEG that the camera made when it took the photo, and the app uses that JPEG: it looks as it does on the camera's screen, with the camera's colours and picture style. The RAW data itself is not developed, so edits you made in a RAW editor such as Lightroom are not shown; export a JPEG from that program to use an edited version. The capture date, location and camera details come from the RAW file, and photos taken in Adobe RGB keep their colours. The PDF, a CEWE project and a project package use the same JPEG (named `.jpg`). Some older cameras store a smaller JPEG (around 1.5 megapixels); the resolution check then warns when such a photo is placed too large.

HEIC photos are read directly; you don't need to convert them first. Where the computer can decode HEVC video in hardware (most computers from the last several years, in Chrome, Edge and the desktop app), a HEIC photo shows about as quickly as a JPEG. Otherwise the app decodes it itself: the first one takes a moment while the decoder loads, and each photo takes a fraction of a second longer than a JPEG. In the PDF and in a CEWE project it goes in as a high-quality JPEG with its colour profile, and your original files stay as they are.

> Convert WebP, GIF, or AVIF photos to JPEG or PNG before placing them in a book you intend to print.
