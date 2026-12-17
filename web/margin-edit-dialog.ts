// margin-edit-dialog.ts — Floating dialog of the margin edit tool (box around
// the selection, handles move its outer margins). Opened by the margin edit
// toolbar button; holds the automatic background border toggle.

export interface MarginEditSettings {
  /** A side dragged to a negative margin gets an outer background border as
   *  wide as the gap (`apply_auto_background_borders`). */
  autoBorder: boolean;
}

export class MarginEditDialog {
  private readonly _el: HTMLElement;
  private readonly _onChange: (settings: MarginEditSettings) => void;
  private _built = false;

  constructor(el: HTMLElement, onChange: (settings: MarginEditSettings) => void) {
    this._el = el;
    this._onChange = onChange;
  }

  show(settings: MarginEditSettings): void {
    if (!this._built) this._build();
    this._input().checked = settings.autoBorder;
    this._el.hidden = false;
  }

  hide(): void {
    this._el.hidden = true;
  }

  /** A line saying why no box is shown, or null to hide it. */
  setNotice(text: string | null): void {
    if (!this._built) this._build();
    const el = this._el.querySelector<HTMLElement>('.me-notice')!;
    el.textContent = text ?? '';
    el.hidden = text === null;
  }

  private _input(): HTMLInputElement {
    return this._el.querySelector<HTMLInputElement>('[data-field="me-auto-border"]')!;
  }

  private _build(): void {
    this._built = true;
    this._el.innerHTML = `
      <div class="tool-dialog-header">
        <span class="tool-dialog-title">Margin edit</span>
      </div>
      <label class="me-row" title="A side dragged out past its grid cell (negative margin) gets a border showing the page, as wide as the gap there">
        <span>Background border</span>
        <span class="bm-switch"><input type="checkbox" data-field="me-auto-border" /><span class="bm-switch-track"></span></span>
      </label>
      <p class="me-notice" hidden></p>
      <p class="me-hint"><kbd>Shift</kbd> keep proportions · <kbd>Alt</kbd> symmetric · <kbd>Ctrl/Cmd</kbd> no snapping</p>
    `;
    this._input().addEventListener('change', () => this._onChange({ autoBorder: this._input().checked }));
  }
}
