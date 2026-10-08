# Auto-Layout

Drop a batch of photos into the footer and the editor lays them out for you: sorted by when they were taken, grouped into events, arranged in frames that match each photo's shape, and cropped so faces stay in the picture.

## Table of Contents

- [Adding photos as new spreads](#adding-photos-as-new-spreads)
- [Re-laying out a spread](#re-laying-out-a-spread)
- [Settings](#settings)
- [How photos are ordered and grouped](#how-photos-are-ordered-and-grouped)
- [Face-aware cropping](#face-aware-cropping)
- [Tips](#tips)

## Adding photos as new spreads

1. Select photos in the left sidebar (Shift/Cmd-click for several), or pick image files in your file manager.
2. Drag them onto the **footer**, between two spread thumbnails or after the last one. A blue bar shows where the new spreads will go.
3. The **Add photos as new spreads** dialog opens with a live preview. Adjust the settings, click **Shuffle** to see other arrangements, then click **Create spreads**.

New spreads go inside the content range: after the cover, before the back cover, and inside the endpaper spreads when endpapers are on. They take their page backgrounds from the neighbouring spread.

## Re-laying out a spread

Drag photos onto the **middle** of a spread thumbnail instead of a gap. The thumbnail shows **Re-lay out**. Dropping there lays out the spread's current photos together with the new ones:

- The spread keeps its page backgrounds, text elements and name. Only its frames are rebuilt.
- If the photos don't fit on two pages with your *photos per page* setting, the rest go into new spreads placed right after it.
- Spacing starts from the spread's own margin and gap.

The cover and endpaper spreads can't be re-laid out. Dropping on the outer quarter of a thumbnail inserts new spreads at that gap instead.

Either way, the whole change is **one undo step**: press **Cmd/Ctrl+Z** to restore the book as it was.

## Settings

| Setting | Description |
|---------|-------------|
| **Photos per page — Min / Max** | How many photos a page may hold (1–9). The planner picks the best count for each page within this range. |
| **New page per event** | Starts each event on a new page, so a page never mixes two occasions. |
| **Fewer ↔ More** | How readily a pause in shooting counts as a new event (see below). |
| **Gap** | Space between frames, in mm. |
| **Page margin** | Space between the photos and the page edge (trim), in mm. **0** makes photos run off the page edge (full bleed). |
| **Keep faces in frame** | Detects faces and lays out and crops photos to keep them visible. |
| **Skip photos already in the book** | Shown when some dropped photos are already placed somewhere. Leaves them out. Photos already on a spread you re-lay out are always kept. |

The dialog remembers your settings for next time. Gap and margin are prefilled from the neighbouring spread when it has photos.

The summary line shows how many pages and spreads the photos need. If the result would go over the selected print shop's maximum page count, **Create** is disabled. Allow more photos per page or drop fewer photos.

## How photos are ordered and grouped

Photos are sorted by **capture time** from the camera's EXIF data. If a photo has none, its file date is used. Photos with no time at all go last, in file-name order.

**Events** are found automatically from pauses in your shooting. A pause starts a new event when it is much longer than the gaps between the photos around it. A 40-minute break in a burst of shots taken seconds apart counts as a new event, while snapshots taken every couple of hours stay together until a much longer break, such as the next day. Pauses under 15 minutes never start an event.

Move the slider towards **More** to split at smaller pauses, or towards **Fewer** to keep more photos together.

## Face-aware cropping

With **Keep faces in frame** on, the editor looks for faces in each photo while you look at the preview. The status line below the checkbox shows progress and how many faces were found. **Create** waits until detection is done. Uncheck the box to skip it.

Faces are used in two ways:

1. **Layout** — arrangements that would cut faces off score worse, so the planner prefers frames that fit the people in them.
2. **Cropping** — inside each frame, the photo is shifted so faces stay within the page, away from the trimmed-off bleed.

If a face still can't fit, the summary shows how many photos crop a face, and the crop centres on the largest faces. You can adjust any photo afterwards: drag inside a frame to pan it ([Adjusting Images](image-adjustments.md#panning-an-image)).

Detection runs entirely in your browser, and your photos are never uploaded. It finds front-facing faces. Very small faces (narrower than about 3% of the photo), profiles and heavily tilted heads may be missed. Results are remembered until you reload the page.

## Tips

- **Shuffle** tries other arrangements of similar quality. Photo order and events stay the same; how many photos land on each page may shift slightly. Click it again for more variety.
- For a calmer book, use a low **Max** (1–3). For collage-style pages, raise it.
- Everything the auto-layout creates is ordinary frames. Split, resize, swap and restyle them like any other layout ([Frames & Layout](layout.md)).
