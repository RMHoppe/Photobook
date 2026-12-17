# Frame Styling

Select one or more frames to show the styling controls in the right sidebar. These properties affect appearance — they do not change the layout grid.

## Table of Contents

- [Margins](#margins)
- [Borders](#borders)
- [Corner radius](#corner-radius)
- [Shadow](#shadow)
- [Opacity](#opacity)
- [Layer order (z-order)](#layer-order-z-order)
- [Transforms](#transforms)
- [Distributing frames](#distributing-frames)
- [Outer margins tool](#outer-margins-tool)
- [Margin edit tool](#margin-edit-tool)
- [Inner gaps tool](#inner-gaps-tool)
- [Clearing all gaps](#clearing-all-gaps)
- [Randomizing values](#randomizing-values)

## Margins

Margins add inset spacing between the frame boundary and its content (the image). Values are in millimetres.

The four sides (top, right, bottom, left) can be controlled independently or linked:

| Link mode | Behaviour |
|-----------|-----------|
| **All** | One value applies to all four sides |
| **Paired** | Opposite sides linked: *Vertical* sets top and bottom, *Horizontal* left and right |
| **Each** | Each side set independently |

Switching the mode only changes how the values are shown; it never changes the frame. A field reads *Mixed* when the sides it covers differ (or the selected frames do), and typing a value there sets them all. Border widths, corner radii, outer margins, inner gaps and divider gaps all work this way.

Negative margins are supported — useful for intentionally bleeding an image beyond the frame edge.

## Borders

Each side can have a border of its own width (mm) and colour. Toggle each side on or off with the switch next to its width control.

**Border position** controls where the border sits relative to the frame edge:

| Position | Effect |
|----------|--------|
| Inside | Border draws within the content area |
| Centred | Border straddles the edge |
| Outside | Border draws outside the frame |

**Fill** chooses what the border shows: its **Colour**, or the **Page background** (the paper, page colour and background photo under it), as if the border cut a gap into the frames below. The margin edit tool sets page-background borders automatically; you can change or remove them here like any border. The CEWE export rebuilds a page-background border from the page colour and background photo under it (a rotated frame shows the page colour only).

## Corner radius

Round the corners of a frame with per-corner radius values (mm). The four corners can be linked or set individually, the same way as margins.

The border follows the rounded corners, also when its sides have different widths. A border outside the photo rounds its outer edge more, and one inside rounds its inner edge less; a corner with radius 0 stays square.

## Shadow

Switch on **Shadow** to give a frame a drop shadow. It follows the frame's outline, including rounded corners, rotation, and a border that sits outside the photo.

| Field | Effect |
|-------|--------|
| Distance (mm) | How far the shadow falls from the frame |
| Light angle (°) | Where the light comes from, counter-clockwise from 3 o'clock. The default 135° lights the frame from the top left, so the shadow falls toward the bottom right |
| Blur (mm) | How soft the shadow's edge is; 0 gives a hard edge |
| Opacity (0–1) | How dark the shadow is; 0 means no shadow |
| Color | The shadow's colour |

The light angle belongs to the page, so a rotated frame still casts its shadow in the same direction as its neighbours. A frame's shadow falls on the frames below it in the layer order. In the exported PDF, empty frames cast no shadow, and blurred shadows are embedded as a soft image at moderate resolution, which is invisible once blurred.

## Opacity

**Opacity** (0–1, in the Transform section) fades the whole frame: photo, border, and shadow. At 1 the frame is fully opaque. The photo and the border are faded separately, so where a border overlaps the photo, the photo shows through it.

## Layer order (z-order)

When frames overlap, layer order determines which one appears on top. Use the controls in the sidebar to adjust:

| Button | Action |
|--------|--------|
| Bring to Front | Move frame above all others |
| Send to Back | Move frame below all others |
| Move Up | Move frame one step up |
| Move Down | Move frame one step down |

The current layer number is shown (e.g., "Layer 3").

## Transforms

The flip and rotate buttons in the canvas toolbar become active in two situations:

**Single frame with an image selected** — the operations act on the *image within the frame*:

| Button | Action |
|--------|--------|
| Flip Horizontal | Mirror the image left–right |
| Flip Vertical | Mirror the image top–bottom |
| Rotate CW | Rotate the image 90° clockwise inside the frame |
| Rotate CCW | Rotate the image 90° counter-clockwise inside the frame |

**Two or more frames selected in a rectangular arrangement** — the operations rearrange the *frames themselves*:

| Button | Action |
|--------|--------|
| Flip Horizontal | Mirror the arrangement left–right |
| Flip Vertical | Mirror the arrangement top–bottom |
| Rotate CW | Rotate the arrangement 90° clockwise |
| Rotate CCW | Rotate the arrangement 90° counter-clockwise |

## Distributing frames

Select two or more frames that form a rectangular arrangement. The **Distribute** buttons in the canvas toolbar become active:

| Button | Action |
|--------|--------|
| Distribute Vertically | Space the frames evenly along the vertical axis |
| Distribute Horizontally | Space the frames evenly along the horizontal axis |

The outermost frames in the selection stay in place; the frames between them are redistributed to equal spacing.

## Outer margins tool

Select one or more frames and click the **Outer Margins** button (border-outer icon) in the canvas toolbar. A floating dialog appears next to the canvas.

Enter a value in mm to apply a uniform inset margin to all selected frames at once. The three mode buttons control which sides are linked:

| Mode | Behaviour |
|------|-----------|
| All | One value for all four sides |
| Paired | Top + bottom and left + right set separately |
| Each | All four sides set independently |

Margins on sides at the page edge normally count from the bleed edge, so 0 takes the photo to the edge of the bleed (full bleed). Switch on **From trim edge** to count them from the trimmed page edge instead: a 5 mm margin then leaves 5 mm of paper on the printed page, whatever the bleed. Sides facing other frames are not affected. With the switch on, margins can go below zero down to minus the bleed: 0 stops the photo exactly at the trim, and −bleed (for example −3 with 3 mm bleed) takes it to the edge of the bleed (full bleed), which is safer for printing.

The dialog stays open while you continue working. Click the button again or deselect all frames to close it.

## Margin edit tool

Click the **Margin edit** button (box-margin icon) in the canvas toolbar to drag outer margins directly on the canvas. While the tool is on, the selected frames get a box with eight handles, as long as together they form a rectangle (one frame, a row, a column or a block; not an L-shape or frames apart from each other — the dialog says so):

- the solid box surrounds the frames as they are drawn;
- the dashed box shows their grid cells, where the margin is 0.

Drag a side handle to move that side's outer margin, or a corner handle to move two sides at once. The margins being changed are shown next to the box while you drag. Dragging a side inwards makes the margin larger; dragging it out past the dashed box gives a negative margin, so the frames reach over their neighbours.

While dragging:

| Key | Effect |
|-----|--------|
| Shift | Keep the box's proportions (a side handle scales the other direction about the centre) |
| Alt | Symmetric: the opposite side moves the other way, about the centre |
| Ctrl / Cmd | No snapping |

A margin snaps to 0 near the dashed box. Values are rounded to 0.1 mm. Only the outer sides move: the gaps and dividers inside a selection of several frames stay where they are, and a side stops before a frame along it gets smaller than 2 mm.

The tool's dialog (top right) has one setting, **Background border**, remembered while the app is open. When it is on, a frame that you drag out past the dashed box gets a border showing the page background, so the grid's gaps stay visible around it where it reaches over other frames: every side that faces another frame gets a border as wide as the gap there. So the gap stays open wherever the frame now reaches over a frame below: past the end of a shorter neighbour (as in a pinwheel) and between selected frames. The frame is brought to the front so the border lies over its neighbours. Dragging back to margins of 0 or more removes the border again. Switching **Background border** off removes the selected frames' background borders at once, and switching it on adds them from their current margins (one undo step each). Sides on the edge of the page get none, and frames that already have a coloured border are left alone. The border is an ordinary border with **Fill: Page background**, so you can change or remove it in the frame panel.

The tool stays on while you select other frames. Click the button again or press **Esc** to turn it off. Each drag is one undo step.

## Inner gaps tool

Select two or more frames and click the **Inner Gaps** button (border-inner icon). A floating dialog lets you set the gap between all shared edges within the selection, in mm:

| Mode | Behaviour |
|------|-----------|
| All | Same gap everywhere |
| Paired | The gaps between columns (↔) and between rows (↕) set separately |

The dialog stays open while you work. Click the button again or reduce the selection to fewer than two frames to close it.

## Clearing all gaps

Select one or more frames and click the **Clear all transformations** button (eraser icon) to reset those frames in one step: outer margins and inner gaps go to zero, rotation to 0°, and page-background borders are removed. Coloured borders are styling and stay.

## Randomizing values

Every numeric field in the sidebar has a **dice icon** (⚄). Click it to open a randomize dialog where you set a minimum and maximum range. The value is then randomised within that range.

Randomize works on:

- Rotation
- Margins (per side)
- Border widths (per side)
- Corner radius (per corner)
- Shadow distance, blur, and opacity
- Frame opacity

This is useful for creating organic, varied layouts quickly across a multi-frame selection.
