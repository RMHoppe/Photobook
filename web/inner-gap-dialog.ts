// inner-gap-dialog.ts — Floating dialog for setting inner gaps of the current
// frame selection. Opened by the inner-gap toolbar button.

import { numField } from './ui-fields.js';
import { SidesEditor } from './margin-mode-controller.js';
import { debounce } from './utils.js';
import { EDIT_DEBOUNCE_MS } from './constants.js';
import type { InnerGaps } from './types.js';

export class InnerGapDialog {
  private readonly _el: HTMLElement;
  private readonly _onChange: (gaps: InnerGaps) => void;
  private readonly _gaps = new SidesEditor<'h' | 'v'>('ig', [
    { id: 'all', button: '<i class="ti ti-square"></i>', title: 'All equal',
      fields: [{ name: 'all', label: 'All', keys: ['h', 'v'] }] },
    { id: 'xy', button: '<i class="ti ti-border-style"></i>', title: 'Between columns and between rows separately',
      fields: [
        { name: 'h', label: '↔ Columns', keys: ['h'] },
        { name: 'v', label: '↕ Rows', keys: ['v'] },
      ] },
  ], (name, label) => numField(name, label, { min: 0 }));
  private _built = false;

  constructor(el: HTMLElement, onChange: (gaps: InnerGaps) => void) {
    this._el = el;
    this._onChange = onChange;
  }

  show(initial: InnerGaps): void {
    if (!this._built) this._build();
    this._gaps.show({ h: initial.h, v: initial.v }, { reset: true });
    this._el.hidden = false;
  }

  hide(): void {
    this._el.hidden = true;
  }

  get isVisible(): boolean { return !this._el.hidden; }

  private _build(): void {
    this._built = true;
    this._el.innerHTML = `
      <div class="tool-dialog-header">
        <span class="tool-dialog-title">Inner Gaps (mm)</span>
        ${this._gaps.modeBarHtml()}
      </div>
      ${this._gaps.panesHtml()}
    `;
    this._gaps.bind(this._el, () => this._emitDebounced());
  }

  private _emitDebounced = debounce(() => {
    this._onChange(this._gaps.read());
  }, EDIT_DEBOUNCE_MS);
}
