# Frames & Layout

The canvas is divided into **frames** — the rectangular cells that hold images or sit empty. You create frames by splitting the canvas with dividers, and you reshape them by dragging those dividers.

## Table of Contents

- [What is a frame?](#what-is-a-frame)
- [Splitting frames with the Cut tool](#splitting-frames-with-the-cut-tool)
- [Selecting frames](#selecting-frames)
- [Copying and pasting layouts](#copying-and-pasting-layouts)
- [Deleting frames](#deleting-frames)
- [Working with dividers](#working-with-dividers)
- [Dropping images to split](#dropping-images-to-split)
- [Adding an empty frame](#adding-an-empty-frame)
- [Page layouts](#page-layouts)

## What is a frame?

A fresh spread starts as a single frame that covers both pages. Every split you make turns one frame into two (or more). Frames are the areas you fill with images — see [Working with Images](images.md) for how to place them.

## Splitting frames with the Cut tool

Press **K** (or click the **Cut** button in the toolbar) to activate the Cut tool. The cursor changes to a crosshair.

1. Move over a frame — a preview line appears showing where the split will land.
2. Click to apply the split.
3. Press **K** again or **Escape** to exit the tool.

**Multi-split:** Scroll the mouse wheel while the Cut tool is active to change the number of cuts (1–12), or press a number key **1–9** to set it directly. The frame is divided into equal-width or equal-height strips.

**Offsetting several cuts:** With more than one cut (or the quadrant split), press and hold instead of clicking, then drag: all cuts move together, so the strips between them stay equal and the two outer strips grow and shrink. Hold **Shift** while dragging to crowd the cuts toward the drag direction instead, so the strips get steadily smaller on that side. The split is made when you release the button; a click without dragging gives equal strips. Within a few pixels of where you pressed, the cuts stay equal (hold **Ctrl/Cmd** to turn that off).

**Snapping:** The preview line snaps to midpoints and existing dividers automatically. Hold **Ctrl/Cmd** to disable snapping and position freely.

**Split orientation:** The split direction (horizontal or vertical) is chosen automatically based on the frame's aspect ratio — wider frames split vertically, taller ones horizontally. Near the centre of a frame the tool offers a four-way quadrant split instead.

## Selecting frames

| Interaction | Result |
|-------------|--------|
| Click a frame | Select it (deselects others) |
| Ctrl/Cmd + Click | Toggle frame in/out of multi-selection |
| Shift + Drag on empty canvas | Marquee — select all frames inside the rectangle |

The right sidebar shows properties for the selected frame(s).

## Copying and pasting layouts

Select one or more frames and press **Ctrl/Cmd+C** to copy the complete layout,
including its images, crops, styling, gaps, and relative divider positions.

Select a target frame or frame region and press **Ctrl/Cmd+V**. The copied
layout replaces everything inside the target outline while the outline itself
stays fixed. This lets a multi-frame layout replace one frame, or one copied
frame collapse a multi-frame target region.

Both the copied selection and the target selection must form one complete
rectangle, without holes or protruding frames. Incompatible selections are
left unchanged.

## Removing photos and deleting frames

Select one or more frames and press **Delete** or **Backspace**:

- If any selected frame holds a photo, the photos are taken out and the frames stay, empty, with their margins, borders and other styling.
- If the selected frames are empty, the frames are removed and adjacent frames expand to fill the gap.

So a filled frame is deleted with two presses: the first empties it, the second removes it.

## Working with dividers

A **divider** is the boundary line between two frames. You can drag it to resize both frames at once.

### Selecting a divider

Click on any divider line to select it. The right sidebar shows the **Gap** on each side of the divider in millimetres: the space between the line and the frame on that side, so the visible gap between the two frames is the sum of both. **All** sets every side of every selected divider to one value; **H** shows the gaps above and below the horizontal dividers, **V** the gaps left and right of the vertical ones. A field reads *Mixed* when the dividers it covers differ; typing a value there sets them all.

Ctrl/Cmd + Click adds a divider to an existing selection.

### Dragging a divider

Click and drag a divider to reposition it. Both adjacent frames resize in real time. Hold **Shift** to also scale the neighbouring parallel dividers proportionally, so the whole row or column stretches with the drag instead of just the two adjacent frames. Hold **Ctrl/Cmd** to disable snapping. A hint in the bottom-left corner of the canvas lists these modifiers while you drag.

### X-junction handles

Where two dividers cross, a small handle appears at each arm. Drag a handle to move only that half of the divider, decoupling it from the other side.

### Pinwheel splits

At a four-way crossing you can drag the junction point itself to grow a new central frame from the corner, creating a five-frame "pinwheel" arrangement.

## Dropping images to split

You can also create new frames by dragging an image from the sidebar and dropping it on the *edge* of an existing frame:

- Drop on the **top or bottom edge** → the frame splits horizontally and the image fills the new half.
- Drop on the **left or right edge** → the frame splits vertically.
- Drop in the **centre** → replaces the existing image without splitting.

Drag **multiple images** at once and drop them onto a frame to automatically split it into a grid — one cell per image.

The **Swap** tool uses the same zones for photos already on the page: drag a photo onto the centre of another frame to swap the two, or onto its edge to split that frame and move the photo into the new half (see [Swapping two images](image-adjustments.md#swapping-two-images)).

## Adding an empty frame

Press **N** (or click the **New frame** button in the toolbar) to activate the New frame tool. Move the pointer over a frame: the half nearest the pointer is highlighted. Click to split the frame there; the highlighted half becomes a new, empty frame and the photo stays in the other half. The tool stays active until you click the button again or press **Escape**.

## Page layouts

Click the **Layouts** tab at the top of the left sidebar to open the layout browser. It holds about 70 ready-made page layouts with 1 to 9 photos, plus the ones you save. Click the **Photos** tab to return to your photos.

Two dropdowns at the top filter the list:

- **Style** — show one family of layouts:
  - **Grid** — photos fill the page, separated by the gap.
  - **Editorial** — wide, deliberately uneven white space: a print pushed into a corner, a photo on a low horizon, a diagonal pair. Leaves room to breathe or for a caption.
  - **Framed** — every photo sits in an even white mat with a fine keyline, like a classic album.
  - **Collage** — tilted, overlapping instant prints (deep bottom border) and snapshots. The prints are scattered differently each time you drop the layout, so drop it again for a new arrangement. A collage is made with the same tools you have: bordered frames, scattered by **Randomize Layout**. Select its frames and use that tool to reshuffle them in place. Collages look best on a coloured page background (**Spread settings → Page backgrounds**).
  - **My layouts** — only the layouts you saved.
- **Photos per page** — show only layouts with that many photos (**9 or more** includes larger layouts).

### Applying a layout

Drag a layout onto a page of the canvas. The page under the pointer is highlighted with the new frames. When you drop:

- The page's frames are replaced by the layout's frames.
- The page's photos move into the new frames in reading order (left to right, top to bottom). If the layout has fewer frames than the page has photos, the extra photos are removed from the page and a message tells you how many. Press **Cmd/Ctrl+Z** to get them back.
- The gap and margin come from the spread. On an empty spread, the auto-layout's last gap and margin are used.
- A photo spanning the fold is split at the fold first, so only the page you dropped on changes.
- Grid layouts keep the page's frame styling (border, corners), with upright frames. Editorial, framed and collage layouts start from plain frames and bring their own look.
- Editorial and framed white space comes on top of the spread's margin and gap.

On single-page covers and endpapers the layout fills the whole page. Layouts can't be dropped on the wraparound cover.

### Saving and managing layouts

Arrange a page the way you like, then click **Left page** or **Right page** under **Save as layout** and give it a name. It appears under **My layouts**. The layout keeps the frame arrangement, each frame's extra white space, tilt, border and stacking order. Photos are not saved. Every frame must sit entirely on that page. A saved collage keeps the arrangement it had and is not scattered again.

- **Delete** — hover a saved layout and click the trash icon.
- **Export / Import** — the arrows next to **My layouts** save your layouts to a `.json` file and load them back, for example on another computer. Duplicates are skipped on import.

Saved layouts are stored in this browser, not in the project file. They are available in every book and in [Auto-Layout](auto-layout.md#layouts).

> See [Working with Images](images.md) and [Adjusting Images](image-adjustments.md) for more on placing and repositioning images.
