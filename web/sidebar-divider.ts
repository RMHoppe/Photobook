// sidebar-divider.ts — DividerPanel (shown in sidebar when a divider is selected).

import type { BoundaryGap, MultiDividerGaps } from './types.js';
import { SidesEditor, type KeyValues } from './margin-mode-controller.js';
import { numField } from './ui-fields.js';
import { debounce } from './utils.js';
import { EDIT_DEBOUNCE_MS } from './constants.js';

/** A divider's gap is two half-gaps, one per side of the line: above/below a
 *  horizontal divider, left/right of a vertical one. */
type GapKey = 'top' | 'bottom' | 'left' | 'right';

function dividerGapEditor(): SidesEditor<GapKey> {
  return new SidesEditor<GapKey>('dg', [
    { id: 'all', button: 'All', title: 'Both sides of every selected divider',
      fields: [{ name: 'all', label: 'Each side', keys: ['top', 'bottom', 'left', 'right'] }] },
    { id: 'h', button: 'H', title: 'Horizontal dividers: the gaps above and below',
      fields: [
        { name: 'top',    label: 'Top',    keys: ['top'] },
        { name: 'bottom', label: 'Bottom', keys: ['bottom'] },
      ] },
    { id: 'v', button: 'V', title: 'Vertical dividers: the gaps left and right',
      fields: [
        { name: 'left',  label: 'Left',  keys: ['left'] },
        { name: 'right', label: 'Right', keys: ['right'] },
      ] },
  ], (name, label) => numField(name, label, { min: -50, max: 50 }));
}

export class DividerPanel {
  private containerEl: HTMLElement;
  /** Gaps to write per axis; null = leave unchanged. */
  private onChange: (gaps: MultiDividerGaps) => void;
  private onChangeBoundary: (v: number) => void;
  private _gaps: SidesEditor<GapKey> | null = null;
  private _builtBoundary = false;

  constructor(
    containerEl: HTMLElement,
    onChange: (gaps: MultiDividerGaps) => void,
    onChangeBoundary: (v: number) => void,
  ) {
    this.containerEl = containerEl;
    this.onChange = onChange;
    this.onChangeBoundary = onChangeBoundary;
  }

  show(data: MultiDividerGaps): void {
    if (this._builtBoundary) this._teardown();
    if (!this._gaps) this._build();
    const values: KeyValues<GapKey> = {};
    if (data.h) { values.top = data.h.a; values.bottom = data.h.b; }
    if (data.v) { values.left = data.v.a; values.right = data.v.b; }
    this._gaps!.show(values);
  }

  showBoundary(data: BoundaryGap): void {
    if (this._gaps) this._teardown();
    if (!this._builtBoundary) this._buildBoundary();
    const label = this.containerEl.querySelector('[data-label="boundary"]');
    if (label) label.textContent = _boundaryLabel(data.side);
    const input = this.containerEl.querySelector('#boundary-gap') as HTMLInputElement;
    if (input) { input.value = data.gap.toFixed(2); input.placeholder = ''; }
  }

  private _teardown(): void {
    this.containerEl.innerHTML = '';
    this._gaps = null;
    this._builtBoundary = false;
  }

  private _build(): void {
    const gaps = dividerGapEditor();
    this._gaps = gaps;
    this.containerEl.dataset.panel = 'divider';
    this.containerEl.innerHTML = gaps.sectionHtml('Gap (mm)');
    const emit = debounce(() => {
      const g = gaps.read();
      this.onChange({
        h: { a: g.top,  b: g.bottom },
        v: { a: g.left, b: g.right },
      });
    }, EDIT_DEBOUNCE_MS);
    gaps.bind(this.containerEl, () => emit());
  }

  private _buildBoundary(): void {
    this._builtBoundary = true;
    this.containerEl.dataset.panel = 'divider-boundary';
    this.containerEl.innerHTML = `
      <div class="bm-section">
        <h4>Edge Gap (mm)</h4>
        <div class="bm-grid">
          <div class="bm-field">
            <label data-label="boundary">Edge</label>
            <num-input><input id="boundary-gap" type="number" min="0" max="50" step="0.5" value="0" /></num-input>
          </div>
        </div>
      </div>`;

    const input = this.containerEl.querySelector('#boundary-gap') as HTMLInputElement;
    input.addEventListener('change', () => {
      const v = parseFloat(input.value);
      if (!isNaN(v)) this.onChangeBoundary(v);
    });
  }
}

function _boundaryLabel(side: BoundaryGap['side']): string {
  return { top: 'Top (mm)', bottom: 'Bottom (mm)', left: 'Left (mm)', right: 'Right (mm)' }[side];
}
