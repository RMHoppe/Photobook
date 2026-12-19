// undo.ts — Undo/redo button-state wrapper.
//
// The actual history stack lives in Rust (see PhotobookEditor::snapshot_undo,
// undo, redo). Snapshots are cheap struct clones, not JSON strings, and
// restores diff-mark dirty bits so incremental rendering survives undo.

import type { PhotobookEditor } from './pkg/photobook_core.js';

export class UndoManager {
  private btnUndo: HTMLButtonElement;
  private btnRedo: HTMLButtonElement;
  private editor: PhotobookEditor;
  private afterChange: () => void;

  constructor(
    editor: PhotobookEditor,
    btnUndo: HTMLButtonElement,
    btnRedo: HTMLButtonElement,
    afterChange: () => void = () => {},
  ) {
    this.editor      = editor;
    this.btnUndo     = btnUndo;
    this.btnRedo     = btnRedo;
    this.afterChange = afterChange;
    this._updateButtons();

    btnUndo.addEventListener('click', () => this.undo());
    btnRedo.addEventListener('click', () => this.redo());
  }

  /** Key and time of the last `snapshotMerged` call, while its step is still
   *  open for merging; any other snapshot, undo, redo or reset closes it. */
  private _mergeKey: string | null = null;
  private _mergeAt = 0;

  snapshot(): void {
    this._mergeKey = null;
    this.editor.snapshot_undo();
    this._updateButtons();
  }

  /** Snapshot for one tick of a continuous gesture (wheel zoom, …): ticks with
   *  the same `key` less than `windowMs` apart share one undo step, so a burst
   *  of changes undoes at once. The window restarts with every tick. */
  snapshotMerged(key: string, windowMs = 1000): void {
    const now = performance.now();
    const merge = key === this._mergeKey && now - this._mergeAt < windowMs;
    if (!merge) this.snapshot();
    this._mergeKey = key;
    this._mergeAt = now;
  }

  undo(): boolean {
    this._mergeKey = null;
    const ok = this.editor.undo();
    if (ok) { this._updateButtons(); this.afterChange(); }
    return ok;
  }

  redo(): boolean {
    this._mergeKey = null;
    const ok = this.editor.redo();
    if (ok) { this._updateButtons(); this.afterChange(); }
    return ok;
  }

  /** Replace the document with `json` as one undo step (Revert to Last
   *  Opened). False when it doesn't load; nothing changes then. */
  replaceState(json: string): boolean {
    this._mergeKey = null;
    const ok = this.editor.replace_state(json);
    this._updateButtons();
    if (ok) this.afterChange();
    return ok;
  }

  /** Clear both stacks (called after loading a project file). */
  reset(): void {
    this._mergeKey = null;
    this.editor.reset_undo();
    this._updateButtons();
  }

  private _updateButtons(): void {
    this.btnUndo.disabled = !this.editor.can_undo();
    this.btnRedo.disabled = !this.editor.can_redo();
  }
}
