# Text Elements

## Table of Contents

- [Adding text](#adding-text)
- [Editing text](#editing-text)
- [Moving and resizing text](#moving-and-resizing-text)
- [Text boxes and wrapping](#text-boxes-and-wrapping)
- [Rotating text](#rotating-text)
- [Text properties](#text-properties)
- [Fonts](#fonts)
- [Selecting multiple text elements](#selecting-multiple-text-elements)
- [Deleting text](#deleting-text)

## Adding text

Press **T** (or click **+ Text** in the toolbar) to enter text placement mode — the cursor changes to a crosshair. Click anywhere on the canvas to place a new text element at that position. The element is created and immediately shown in the sidebar for styling.

Press **Escape** to exit placement mode without creating a text element.

## Editing text

**Double-click** a text element to enter inline editing mode. A cursor appears and you can type, paste, or delete text. The element supports multiple lines. Click outside the element or press **Escape** to finish editing.

## Moving and resizing text

| Interaction | Result |
|-------------|--------|
| Click and drag the text body | Move the element to a new position |
| Drag a corner handle | Scale the font size proportionally |
| Drag a side handle | Set the box width; the text wraps inside it |

Corner handles appear when the element is selected. Drag any corner outward to make the text larger, inward to make it smaller. Dragging can shrink text down to 1 pt; the sidebar field accepts 4–300 pt. A text box with a fixed width scales with the font, so its lines break at the same words.

## Text boxes and wrapping

New text has an automatic width: the box is as wide as its longest line, and lines only break where you press Enter.

Drag the bar in the middle of the left or right edge of a selected element to give it a fixed width. The opposite edge stays where it is, and the text wraps onto new lines below. A rotated element is resized along its own direction. You can also type a width in the **Width** field of the sidebar; **Auto** returns to the automatic width.

In a fixed-width box, lines break at spaces, and a word longer than the box breaks between letters. Alignment works within the box, so centred text is centred on the box and right-aligned text lines up with its right edge. While you edit the text in place, it wraps the same way.

**Line height** sets the distance between lines as a multiple of the font size (default 1.2).

## Rotating text

A circular rotation handle appears above the selected text element. Drag it to rotate the element to any angle. The rotation value is also editable directly in the sidebar.

## Text properties

With a text element selected, the right sidebar shows:

| Property | Description |
|----------|-------------|
| Font family | Noto Sans (built in, the default) or an installed font (click **Load System Fonts** to list them) |
| Font size | Size in points (4–300 pt) |
| Bold | Toggle bold weight |
| Italic | Toggle italic style |
| Underline | Toggle underline decoration |
| Colour | Text colour picker |
| Alignment | Left, centre, or right (within the box when it has a fixed width) |
| Width | Box width in mm; empty (**Auto**) for the automatic width |
| Line height | Distance between lines as a multiple of the font size |
| X / Y | Position in millimetres on the spread |
| Rotation | Rotation in degrees |

## Fonts

New text uses **Noto Sans**, which ships with the editor in regular, bold, italic, and bold italic. It covers Latin, Greek, and Cyrillic scripts plus common punctuation, currency, and maths symbols.

The canvas and the exported PDF lay out text with the same font metrics, so line breaks, alignment, and underlines match. The PDF embeds every font it uses (only the characters needed).

Fonts installed on your computer become available after **Load System Fonts**. The editor reads the font file and embeds it in the PDF as well.

If a text element names a font that is not available, for example Helvetica, Times New Roman, or Courier in a project made with an older version, the editor shows and exports it in Noto Sans. The font name stays in the project, so the original font is used again once it is loaded on a computer that has it.

Characters missing from the font (for example arrows or Chinese text in Noto Sans) print as empty boxes. Export checks warn about this.

## Selecting multiple text elements

Ctrl/Cmd + Click to add text elements to a selection. When multiple text elements are selected, editing a property in the sidebar applies it to all of them. Fields that differ across the selection show a "mixed" placeholder.

## Deleting text

Select a text element and press **Delete** or **Backspace** (when not in inline edit mode).
