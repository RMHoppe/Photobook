// outer-margin-dialog.ts — Floating dialog for setting outer margins of the
// current frame selection. Opened by the outer-margin toolbar button.

import { numField } from './ui-fields.js';
import { SidesEditor, sidesModes, sidesValues, type Sides, type SideKey } from './margin-mode-controller.js';
import { debounce } from './utils.js';
import { EDIT_DEBOUNCE_MS } from './constants.js';

export class OuterMarginDialog {
  private readonly _el: HTMLElement;
  private readonly _onChange: (margins: Sides) => void;
  private readonly _sides = new SidesEditor<SideKey>('om', sidesModes(), (name, label) => numField(name, label, { min: 0 }));
  private _built = false;

  constructor(el: HTMLElement, onChange: (margins: Sides) => void) {
    this._el = el;
    this._onChange = onChange;
  }

  show(initial: Sides): void {
    if (!this._built) this._build();
    this._sides.show(sidesValues(initial), { reset: true });
    this._el.hidden = false;
  }

  hide(): void {
    this._el.hidden = true;
  }

  get isVisible(): boolean { return !this._el.hidden; }

  private _build(): void {
    this._built = true;
    this._el.innerHTML = `
      <div class="tool-dialog-header"><span class="tool-dialog-title">Outer Margins (mm)</span></div>
      ${this._sides.sectionHtml('')}
    `;
    this._sides.bind(this._el, () => this._emitDebounced());
  }

  private _emitDebounced = debounce(() => {
    this._onChange(this._sides.read());
  }, EDIT_DEBOUNCE_MS);
}
