// inline-editor.ts — Overlay textarea for in-place text editing on the canvas.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import type { CanvasRenderer } from './canvas.js';
import type { TextElement, ResolvedTextElement } from './types.js';
import { getSpreadInfo, getTextElements, updateTextElement } from './wasm-bridge.js';

export interface InlineEditorCallbacks {
  snapshot: () => void;
  redraw: () => void;
  refreshBoxModel: () => void;
  spreadRect: () => { x: number; y: number; w: number; h: number };
  /** Called on each keystroke so the sidebar panel stays in sync. */
  showTextEditor: (el: TextElement) => void;
}

/** Extra textarea width so the caret has room past the last glyph. */
const CARET_PAD_PX = 4;

export class InlineEditor {
  private textarea: HTMLTextAreaElement;

  // Edit-session anchor: the element's x and box width when editing started,
  // so centre/right-aligned text stays anchored while its width changes.
  private _xMm  = 0;
  private _wMm  = 0;
  private _dirty = false;

  private editor: PhotobookEditor;
  private renderer: CanvasRenderer;
  private cb: InlineEditorCallbacks;

  constructor(
    areaEl: HTMLElement,
    editor: PhotobookEditor,
    renderer: CanvasRenderer,
    callbacks: InlineEditorCallbacks,
  ) {
    this.editor   = editor;
    this.renderer = renderer;
    this.cb       = callbacks;

    // Textarea overlay — appended to canvas-area so it scrolls/clips correctly.
    this.textarea = document.createElement('textarea');
    this.textarea.id = 'inline-text-editor';
    // Wrapping follows the element (see _place): off for auto-width text,
    // soft at the box width for fixed-width text. Never hard (no newlines added).
    this.textarea.setAttribute('wrap', 'off');
    areaEl.appendChild(this.textarea);

    this._wireEvents();
  }

  get isActive(): boolean { return this.renderer.editingTextId !== null; }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  start(textId: number): void {
    const el = getTextElements(this.editor).find(t => t.id === textId);
    if (!el) return;

    this._xMm = el.x_mm;
    this._wMm = el.layout.w_mm;

    // Same font as the canvas draws: the layout's resolved family (Noto Sans
    // when the element's own family has no registered bytes).
    this.textarea.value                = el.content ?? '';
    this.textarea.style.fontFamily     = `"${el.layout.font_family}", sans-serif`;
    this.textarea.style.fontWeight     = el.bold      ? 'bold'      : 'normal';
    this.textarea.style.fontStyle      = el.italic    ? 'italic'    : 'normal';
    this.textarea.style.textDecoration = el.underline ? 'underline' : 'none';
    this.textarea.style.color          = el.color  || '#000';
    this.textarea.style.textAlign      = el.align  || 'left';
    this.textarea.style.display = 'block';
    this._place(el);

    this.renderer.editingTextId = textId;
    this._dirty = false;
    this.cb.redraw();

    this.textarea.focus();
    const len = this.textarea.value.length;
    this.textarea.setSelectionRange(len, len);
  }

  stop(): void {
    if (this.renderer.editingTextId === null) return;
    this.textarea.style.display = 'none';
    this.renderer.editingTextId = null;
    this.cb.redraw();
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  /** Size and position the textarea over the element's laid-out box, so its
   *  lines sit where the canvas draws them (same font, line height and box). */
  private _place(el: ResolvedTextElement): void {
    const sr = this.cb.spreadRect();
    const spreadInfo = getSpreadInfo(this.editor);
    // spreadRect() returns a half-wide, origin-shifted rect for endpaper spreads,
    // but text x_mm values are in full-spread coordinates. Recover the full spread
    // scale and canvas origin so the overlay lands exactly on the canvas text.
    const mmToPx = spreadInfo.endpaper_side
      ? (sr.w * 2) / spreadInfo.width_mm
      : sr.w / spreadInfo.width_mm;
    const fullOriginX = spreadInfo.endpaper_side === 'left' ? sr.x - sr.w : sr.x;

    const areaEl     = this.textarea.parentElement!;
    const areaRect   = areaEl.getBoundingClientRect();
    const canvasRect = areaEl.querySelector('canvas')!.getBoundingClientRect();
    const ox = (canvasRect.left - areaRect.left) + fullOriginX + el.x_mm * mmToPx;
    const oy = (canvasRect.top  - areaRect.top)  + sr.y + el.y_mm * mmToPx;

    const { layout } = el;
    const fontPx = layout.font_size_mm * mmToPx;
    const lineH  = layout.h_mm / Math.max(layout.lines.length, 1) * mmToPx;
    const boxW   = layout.w_mm * mmToPx;
    const boxH   = layout.h_mm * mmToPx;
    // A fixed-width box wraps at exactly its width, as the layout does.
    // Auto width: the caret pad goes where the alignment leaves free space,
    // so the text itself stays exactly on the laid-out box.
    const fixed = el.width_mm > 0;
    this.textarea.setAttribute('wrap', fixed ? 'soft' : 'off');
    const w = fixed ? boxW : Math.max(boxW + CARET_PAD_PX, fontPx);
    const shift = el.align === 'center' ? (boxW - w) / 2
                : el.align === 'right'  ? boxW - w
                : 0;

    this.textarea.style.left       = `${ox + shift}px`;
    this.textarea.style.top        = `${oy}px`;
    this.textarea.style.width      = `${w}px`;
    this.textarea.style.height     = `${Math.max(boxH, lineH)}px`;
    this.textarea.style.fontSize   = `${fontPx}px`;
    this.textarea.style.lineHeight = `${lineH}px`;
    // Rotate about the box centre, as the canvas does.
    this.textarea.style.transformOrigin = `${boxW / 2 - shift}px ${boxH / 2}px`;
    this.textarea.style.transform  = el.rotation_deg !== 0
      ? `rotate(-${el.rotation_deg}deg)` : '';
  }

  private _wireEvents(): void {
    this.textarea.addEventListener('input', () => {
      const id = this.renderer.editingTextId;
      if (id === null) return;

      // Take one snapshot before the first change so the full edit is undoable.
      if (!this._dirty) {
        this._dirty = true;
        this.cb.snapshot();
      }

      const el = getTextElements(this.editor).find(t => t.id === id);
      if (!el) return;

      // Re-lay out with the new content, then shift x so the alignment anchor
      // (left edge, centre or right edge) stays where it was at edit start.
      updateTextElement(this.editor, { ...el, content: this.textarea.value });
      const relaid = getTextElements(this.editor).find(t => t.id === id);
      if (!relaid) return;
      const dw = this._wMm - relaid.layout.w_mm;
      const x_mm = el.align === 'center' ? this._xMm + dw / 2
                 : el.align === 'right'  ? this._xMm + dw
                 : this._xMm;
      const updated = { ...relaid, x_mm };
      updateTextElement(this.editor, updated);
      this._place(updated);
      this.cb.showTextEditor(updated);
      this.cb.redraw();
    });

    this.textarea.addEventListener('blur', () => {
      const wasEditing = this.renderer.editingTextId !== null;
      this.stop();
      if (wasEditing) this.cb.refreshBoxModel();
    });

    this.textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.textarea.blur();
        e.preventDefault();
      }
      // Prevent canvas keyboard shortcuts from firing while typing.
      e.stopPropagation();
    });

    // Close the editor when the user clicks anywhere outside it.
    // Use capture phase so this fires before the canvas mousedown handler.
    document.addEventListener('mousedown', (e) => {
      if (this.renderer.editingTextId === null) return;
      if (this.textarea.contains(e.target as Node)) return;
      this.stop();
      // Defer blur() so the synchronous blur event doesn't cascade during this mousedown.
      setTimeout(() => { this.textarea.blur(); }, 0);
    }, true);
  }
}
