# Adjusting Images

After placing an image in a frame you can reposition, scale, and rotate it without changing the layout. These adjustments affect only how the image sits within its frame — the frame itself and the surrounding layout are unchanged.

## Table of Contents

- [Panning an image](#panning-an-image)
- [Scaling an image](#scaling-an-image)
- [Rotating an image](#rotating-an-image)
- [Swapping two images](#swapping-two-images)

## Panning an image

**Drag** inside a frame to pan the image within it. The image is always kept large enough to fully cover the frame — panning is constrained so no background shows through.

## Scaling an image

**Scroll** the mouse wheel over a frame to zoom the image in or out. The minimum scale is 1.0 (image exactly covers the frame); there is no maximum.

## Rotating an image

Hold **Shift** and **scroll** the mouse wheel over a frame to rotate the image within it. Each scroll step rotates by 0.5°.

## Swapping two images

There are two ways to swap images between frames:

**Toolbar button:** Click the **Swap** button (arrows icon) in the canvas toolbar, or press **S**, to activate swap mode. The button stays highlighted while the tool is active. Then drag from one frame to another. Click the button again or press **Escape** to deactivate.

**Alt key:** Hold **Alt** and drag from one frame to another without activating the toolbar button.

The target works like dropping a photo from the image browser:

- Release in the **centre** of the target frame → the two photos swap (each keeps its pan, zoom and rotation).
- Release near an **edge** of the target frame → the target splits in half, the photo moves into the new half on that side, and the frame it came from is left empty.

The source frame and the target zone are highlighted while dragging; release outside any frame to cancel.

### Swapping selections (also across spreads)

Select a frame, or several frames that together form a rectangle, and press **Ctrl/Cmd+Shift+X** to mark them; they stay highlighted. Then select another frame or rectangle of frames — on this or any other spread — and press **Ctrl/Cmd+Shift+X** again: the two swap.

- Two **single frames** swap only their photos; each frame keeps its size and styling.
- Otherwise the two **regions** trade places: each region's frames, photos and styling are fitted into the other's outline, as when [pasting a layout](layout.md#copying-and-pasting-layouts). A region of three frames swapped with a single frame leaves three frames where the single one was, and vice versa.

The two selections must not share a frame. Pressing the shortcut again on the marked frames, or **Escape**, removes the mark.
