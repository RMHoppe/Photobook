# Exporting to CEWE

## Table of Contents

- [What the export does](#what-the-export-does)
- [Starting an export](#starting-an-export)
- [Opening the project in CEWE](#opening-the-project-in-cewe)
- [Designing for a CEWE book](#designing-for-a-cewe-book)
- [What carries over](#what-carries-over)

## What the export does

Exporting a **CEWE project** turns the book into a project for the CEWE Fotowelt software (CEWE FOTOBUCH and its partner brands), so you can review and order it there. Nothing is uploaded: the browser downloads a ZIP containing

- `<name>.mcf` — the CEWE project, and
- `<name>_mcf-Dateien/` — your original photos.

## Starting an export

1. Click **Export…** in the toolbar and choose **CEWE project**.
2. Choose the **Format** (page size) and the **Book** (cover, paper and binding). When a CEWE preset is selected in Project Settings, its format and the book chosen there are preselected; otherwise the format closest to your page size is.
3. Click **Export ZIP**.

If your pages are not exactly the size of the CEWE book, the layouts are stretched to the CEWE page, margins and gaps included, and each photo is re-cropped to its new frame with the same focus and zoom. Text keeps its position, and its size is scaled with the page. Designing at the CEWE size from the start (see below) avoids this.

## Opening the project in CEWE

Unzip the download. In CEWE Fotowelt, choose **Open** and pick the `.mcf` file. Keep the `_mcf-Dateien` folder next to it, because CEWE reads the photos from there. CEWE then checks the project against the product, so review every page there before ordering.

## Designing for a CEWE book

In **Project Settings → Print shop preset**, choose one of the **CEWE** formats (for example *Fotobuch Groß Panorama*). This sets the exact page size, bleed and safe zone, and turns on **endpapers**: a CEWE book starts with a right-hand page opposite the inside cover and ends with a left-hand page. Without endpapers, the export leaves CEWE's first and last pages blank.

With a CEWE preset, also choose the **Book** (cover, paper and binding) below it: its page limits apply while you design. CEWE books have at least 26 pages and grow in steps of 4. **+ Spread** and **− Spread** still add and remove one spread at a time: while the count is off the steps, the spread and page counts in the footer turn red and the export warns. The book's maximum (for example 134 pages for the photo-paper books, 202 for most hardcovers) is a warning, not a stop: past it the spread and page counts in the footer turn red and the export warns. CEWE counts the pages between the inside covers, so 26 CEWE pages are 14 spreads with endpapers. A book that doesn't fit the steps (made before you chose the preset) gets blank pages before the last spread in the export.

## What carries over

| In Photobook | In CEWE |
| --- | --- |
| Frames and photos, including pan and zoom | Photo frames with the same crop |
| Frame rotation, opacity | Rotation, transparency |
| Borders (inner, centred, outer) | Border. CEWE has one width, so a frame with an uneven border round its photo gets an area of the border colour under it instead (a plain photo of that colour, since CEWE always puts text boxes above photos): the border is exact, but in CEWE it is a separate area. |
| Page-background borders | An area under the frame showing the page colour and background photo, exact. On a rotated frame only the page colour. |
| Rounded corners | Round corners |
| Drop shadows | Shadows, always black |
| Text: font, size, colour, bold/italic/underline, alignment, line height | Text box. CEWE uses the font if it is installed. |
| Page background colours | The page's background, as a plain photo of that colour (`fill_<colour>.jpg` in the photo folder). Under an opaque background photo the colour is left out, since it doesn't show. Under a translucent one the colour is the background and the photo becomes an ordinary photo area over it. |
| Background photos | Background photos |
| Wraparound cover, or front and back cover pages | Cover. CEWE sets the spine width. |

A photo that is rotated or mirrored inside its frame, or stretched to it, can't be set up that way in CEWE. It goes into the ZIP as a new photo of exactly what the frame shows (named like the original with `_edit`), so it prints as in the editor; in CEWE you can no longer move or zoom it within the frame.

Not carried over: page numbers (turn them on in CEWE) and the colour of shadows. The export dialog lists anything that applies to your book.
