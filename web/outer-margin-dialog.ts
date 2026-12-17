// outer-margin-dialog.ts — Floating dialog for setting outer margins of the
// current frame selection. Opened by the outer-margin toolbar button.

import { numField } from './ui-fields.js';
import { SidesEditor, sidesModes, sidesValues, type Sides, type SideKey } from './margin-mode-controller.js';
import { debounce } from './utils.js';
import { EDIT_DEBOUNCE_MS } from './constants.js';

/** `fromTrim`: the values count from the trim edge, so sides on the page
 *  edge also reach over the bleed (otherwise they count from the bleed edge).
 *  Then values down to −bleed are allowed, −bleed being full bleed. */
export type OuterMarginChange = (margins: Sides, fromTrim: boolean) => void;

export class OuterMarginDialog {
  private readonly _el: HTMLElement;
  private readonly _onChange: OuterMarginChange;
  private readonly _sides = new SidesEditor<SideKey>('om', sidesModes(), (name, label) => numField(name, label, { min: 0 }));
  private _built = false;
  private _bleedMm = 0;

  constructor(el: HTMLElement, onChange: OuterMarginChange) {
    this._el = el;
    this._onChange = onChange;
  }

  show(initial: Sides, fromTrim: boolean, bleedMm: number): void {
    if (!this._built) this._build();
    this._bleedMm = bleedMm;
    this._sides.show(sidesValues(initial), { reset: true });
    this._trimInput().checked = fromTrim;
    this._applyMin();
    this._el.hidden = false;
  }

  hide(): void {
    this._el.hidden = true;
  }

  get isVisible(): boolean { return !this._el.hidden; }

  private _trimInput(): HTMLInputElement {
    return this._el.querySelector<HTMLInputElement>('[data-field="om-from-trim"]')!;
  }

  private _build(): void {
    this._built = true;
    this._el.innerHTML = `
      <div class="tool-dialog-header"><span class="tool-dialog-title">Outer Margins (mm)</span></div>
      ${this._sides.sectionHtml('')}
      <label class="me-row om-trim-row" title="Measure sides on the page edge from the trim instead of the bleed edge, so the margin you see on the printed page is the value you enter">
        <span>From trim edge</span>
        <span class="bm-switch"><input type="checkbox" data-field="om-from-trim" /><span class="bm-switch-track"></span></span>
      </label>
    `;
    this._sides.bind(this._el, () => this._emitDebounced());
    this._trimInput().addEventListener('change', () => { this._applyMin(); this._emit(); });
  }

  /** Lowest margin: −bleed from the trim edge (full bleed), else 0. */
  private _min(): number {
    return this._trimInput().checked ? -this._bleedMm : 0;
  }

  private _applyMin(): void {
    const min = String(this._min());
    for (const inp of this._el.querySelectorAll<HTMLInputElement>('input[data-field^="om-"]:not([type="checkbox"])')) {
      inp.setAttribute('min', min);
    }
  }

  /** Values below the minimum (typed, or left over from switching back to
   *  the bleed edge) are raised to it, in the fields too. */
  private _emit(): void {
    const min = this._min();
    const margins = this._sides.read();
    let clamped = false;
    for (const k of Object.keys(margins) as SideKey[]) {
      const v = margins[k];
      if (v !== null && v < min) { margins[k] = min; clamped = true; }
    }
    if (clamped) this._sides.show(sidesValues(margins));
    this._onChange(margins, this._trimInput().checked);
  }

  private _emitDebounced = debounce(() => this._emit(), EDIT_DEBOUNCE_MS);
}
