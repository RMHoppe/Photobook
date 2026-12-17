// sidebar-box-model.ts — BoxModelEditor panel (shown when a frame is selected).
//
// Multi-selection sentinel: every DTO field uses `null` uniformly — reading,
// null = the selection disagrees ("mixed"); writing, null = leave unchanged.

import type { BoxModel } from './types.js';
import { debounce } from './utils.js';
import { EDIT_DEBOUNCE_MS } from './constants.js';
import { numField, numFieldWithDice, colorField, selectField, bindInputs, setNumField, readNumField } from './ui-fields.js';
import { SidesEditor, sidesModes, sidesValues, type Sides, type SideKey } from './margin-mode-controller.js';

// Defaults applied when a toggleable section is first enabled, so the effect is
// immediately visible instead of a no-op zero.
const BORDER_DEFAULT_MM = 3;
const RADIUS_DEFAULT_MM = 10;
/** A subtle drop shadow, for switching the Shadow section on. */
const SHADOW_DEFAULT = { distance: 1, blur: 2, opacity: 0.35 };

export class BoxModelEditor {
  private containerEl: HTMLElement;
  private onChange: (json: string) => void;
  private onZOrder: (direction: 'up' | 'down') => void;
  private onDiceClick: (field: string) => void;
  private _multiSel = false;
  private onLayerRandomize: () => void;
  private _built = false;
  private readonly _bw = new SidesEditor<SideKey>('bw', sidesModes(), (name, label) => numFieldWithDice(name, label));
  private readonly _radius = new SidesEditor<SideKey>('radius', sidesModes({
    v: 'TL + BR', h: 'TR + BL',
    top: 'Top-left', right: 'Top-right', bottom: 'Bot-right', left: 'Bot-left', corners: true,
  }), (name, label) => numFieldWithDice(name, label));
  /** Widths a toggleable section had when it was switched off, restored when
   *  it is switched back on (instead of the default). */
  private _switchedOff: Partial<Record<string, Sides>> = {};
  /** Shadow opacity when the Shadow section was switched off. */
  private _shadowOffOpacity: number | null = null;
  private _selectionKey: string | undefined;
  private readonly _groups = [
    { group: 'border', sides: this._bw,     def: BORDER_DEFAULT_MM },
    { group: 'radius', sides: this._radius, def: RADIUS_DEFAULT_MM },
  ];

  constructor(
    containerEl: HTMLElement,
    onChange: (json: string) => void,
    onZOrder: (direction: 'up' | 'down') => void,
    onDiceClick: (field: string) => void,
    onLayerRandomize: () => void,
  ) {
    this.containerEl = containerEl;
    this.onChange = onChange;
    this.onZOrder = onZOrder;
    this.onDiceClick = onDiceClick;
    this.onLayerRandomize = onLayerRandomize;
  }

  clear(): void {
    this.containerEl.innerHTML = '<p class="no-selection">Select a frame to edit</p>';
    this._built = false;
  }

  /** `selectionKey` identifies the selection; a new one resets the side
   *  modes to what the values show. */
  update(bm: BoxModel, zIndex?: number, selectionCount = 1, selectionKey?: string): void {
    // A new selection shows each group in the mode its values call for.
    const reset = selectionKey !== this._selectionKey;
    this._selectionKey = selectionKey;

    if (!this._built || this.containerEl.dataset.panel !== 'boxmodel') this._build();

    // Dice buttons only appear on field focus (when multiSel); hide all when dropping to single selection.
    this._multiSel = selectionCount > 1;
    if (!this._multiSel) {
      this.containerEl.querySelectorAll<HTMLButtonElement>('[data-dice]').forEach(btn => {
        btn.hidden = true;
      });
    }

    // Border widths (per-side, null = mixed)
    const border = bm.border ?? {};
    const bw: Sides = {
      top:    border.width_top    ?? null,
      right:  border.width_right  ?? null,
      bottom: border.width_bottom ?? null,
      left:   border.width_left   ?? null,
    };
    this._bw.show(sidesValues(bw), { reset });
    const rad: Sides = {
      top:    border.radius_tl ?? null,
      right:  border.radius_tr ?? null,
      bottom: border.radius_br ?? null,
      left:   border.radius_bl ?? null,
    };
    this._radius.show(sidesValues(rad), { reset });
    this._set('border-color',    border.color    ?? null);
    this._set('border-position', border.position ?? null);
    const bgBorder = border.background ?? null;
    this._set('border-fill', bgBorder === null ? null : bgBorder ? 'background' : 'color');
    // A background border shows the page; its colour is unused.
    const colorEl = this.containerEl.querySelector<HTMLInputElement>('[data-field="border-color"]');
    if (colorEl) colorEl.disabled = bgBorder === true;

    // Shadow (opacity 0 = none) and frame opacity
    const sh = bm.shadow ?? {};
    this._setOffset('shadow-distance', sh.distance);
    this._setOffset('shadow-angle',    sh.angle);
    this._setOffset('shadow-blur',     sh.blur);
    this._setOffset('shadow-opacity',  sh.opacity);
    this._set('shadow-color',          sh.color ?? null);
    this._setOffset('opacity',         bm.opacity);

    // Node transform (undefined/null → show Mixed placeholder)
    this._setOffset('node-rotation', bm.face_rotation_deg);

    // Z-order label
    const orderRow     = this.containerEl.querySelector<HTMLElement>('.bm-order-row');
    const orderSection = orderRow?.closest<HTMLElement>('.bm-section') ?? null;
    // Show Layer controls for a single frame OR a multi-selection (the order
    // buttons apply to every selected frame).
    if (orderSection) orderSection.hidden = zIndex === undefined && selectionCount <= 1;
    if (orderRow) {
      const orderLabel = orderRow.querySelector<HTMLElement>('.bm-z-label');
      if (orderLabel) orderLabel.textContent = zIndex === undefined ? '—' : String(zIndex + 1);
    }
    const layerRand = this.containerEl.querySelector<HTMLElement>('.bm-layer-randomize');
    if (layerRand) layerRand.hidden = !this._multiSel;

    this._applyEnableVisibility();
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Set a single field. `null`/`undefined` means the multi-selection disagrees
   * ("mixed") — render the field blank/dimmed and tag it so _emit sends null.
   */
  private _set(name: string, value: unknown): void {
    const el = this.containerEl.querySelector<HTMLInputElement | HTMLSelectElement>(
      `[data-field="${name}"]`,
    );
    if (!el) return;

    // Reset mixed state from previous update.
    delete (el as HTMLElement & { dataset: DOMStringMap }).dataset.mixed;
    const mixed = value === null || value === undefined;

    if (el instanceof HTMLInputElement && el.type === 'number') {
      if (mixed) {
        el.value = '';
        el.placeholder = 'Mixed';
        el.dataset.mixed = '1';
      } else {
        el.value = typeof value === 'number' ? value.toFixed(2) : String(value);
        el.placeholder = '';
      }
    } else if (el instanceof HTMLInputElement && el.type === 'color') {
      if (mixed) {
        el.value = '#808080';
        el.dataset.mixed = '1';
      } else {
        el.value = value ? String(value) : '#ffffff';
      }
    } else if (el instanceof HTMLSelectElement) {
      if (mixed) {
        el.value = '';
        el.dataset.mixed = '1';
      } else {
        el.value = String(value);
      }
    } else {
      (el as HTMLInputElement).value = String(value ?? '');
    }
  }

  private _setOffset(name: string, value: number | null | undefined): void {
    setNumField(this.containerEl, name, value);
  }

  // -------------------------------------------------------------------------
  // Section enable toggles
  // -------------------------------------------------------------------------

  private _onEnableToggle(group: string, enabled: boolean): void {
    if (group === 'shadow') { this._onShadowToggle(enabled); return; }
    const g = this._groups.find(g => g.group === group);
    if (!g) return;
    const sides = ['top', 'right', 'bottom', 'left'] as const;
    const cur = g.sides.read();
    if (enabled) {
      const allZero = sides.every(k => cur[k] !== null && (cur[k] as number) <= 0);
      if (allZero) {
        const prev = this._switchedOff[group];
        if (prev) {
          g.sides.show(sidesValues(prev), { reset: true });
        } else {
          g.sides.show({ top: g.def, right: g.def, bottom: g.def, left: g.def }, { mode: 'all' });
        }
      }
      delete this._switchedOff[group];
    } else {
      // Remember concrete, non-zero widths (a mixed selection can't be restored).
      const known = sides.every(k => cur[k] !== null) && sides.some(k => (cur[k] as number) > 0);
      if (known) this._switchedOff[group] = { ...cur };
      g.sides.show({ top: 0, right: 0, bottom: 0, left: 0 }, { mode: 'all' });
    }
    this._applyEnableVisibility();
    this._emit();
  }

  /** The shadow is on while its opacity is above 0; switching it on brings
   *  back the opacity it had, or a subtle default shadow. */
  private _onShadowToggle(enabled: boolean): void {
    const opacity = this._gOffset('shadow-opacity');
    if (enabled) {
      if (opacity !== null && opacity <= 0) {
        this._setOffset('shadow-opacity', this._shadowOffOpacity ?? SHADOW_DEFAULT.opacity);
        if (this._gOffset('shadow-distance') === 0 && this._gOffset('shadow-blur') === 0) {
          this._setOffset('shadow-distance', SHADOW_DEFAULT.distance);
          this._setOffset('shadow-blur', SHADOW_DEFAULT.blur);
        }
      }
      this._shadowOffOpacity = null;
    } else {
      if (opacity !== null && opacity > 0) this._shadowOffOpacity = opacity;
      this._setOffset('shadow-opacity', 0);
    }
    this._applyEnableVisibility();
    this._emit();
  }

  /** Derive each toggleable section's enabled state from its current values and
   *  reflect it in the checkbox + body visibility. */
  private _applyEnableVisibility(): void {
    for (const { group, sides } of this._groups) {
      const cur = sides.read();
      const on = (['top', 'right', 'bottom', 'left'] as const)
        .some(k => cur[k] === null || (cur[k] as number) > 0);
      this._setSectionEnabled(group, on);
    }
    const shadowOpacity = this._gOffset('shadow-opacity');
    this._setSectionEnabled('shadow', shadowOpacity === null || shadowOpacity > 0);
  }

  private _setSectionEnabled(group: string, enabled: boolean): void {
    const section = this.containerEl.querySelector<HTMLElement>(`[data-section="${group}"]`);
    if (!section) return;
    const cb = section.querySelector<HTMLInputElement>(`[data-enable="${group}"]`);
    if (cb) cb.checked = enabled;
    const body = section.querySelector<HTMLElement>('.bm-enable-body');
    if (body) body.hidden = !enabled;
  }

  private _build(): void {
    this._built = true;
    this.containerEl.dataset.panel = 'boxmodel';
    this.containerEl.innerHTML = `
      <div class="bm-section" data-section="border">
        <div class="bm-section-header">
          <h4>Border</h4>
          <label class="bm-switch"><input type="checkbox" data-enable="border" /><span class="bm-switch-track"></span></label>
        </div>
        <div class="bm-enable-body">
          ${this._bw.sectionHtml('Width (mm)')}
          <div class="bm-grid" style="margin-top:4px">
            ${selectField('border-fill', 'Fill', [
              ['color',      'Colour'],
              ['background', 'Page background'],
            ])}
            ${colorField('border-color', 'Color')}
            ${selectField('border-position', 'Position', [
              ['inner',    'Inner'],
              ['centered', 'Centered'],
              ['outer',    'Outer'],
            ])}
          </div>
        </div>
      </div>
      <div class="bm-section" data-section="radius">
        <div class="bm-section-header">
          <h4>Corner radius</h4>
          <label class="bm-switch"><input type="checkbox" data-enable="radius" /><span class="bm-switch-track"></span></label>
        </div>
        <div class="bm-enable-body">
          ${this._radius.sectionHtml('Radius (mm)')}
        </div>
      </div>
      <div class="bm-section" data-section="shadow">
        <div class="bm-section-header">
          <h4>Shadow</h4>
          <label class="bm-switch"><input type="checkbox" data-enable="shadow" /><span class="bm-switch-track"></span></label>
        </div>
        <div class="bm-enable-body">
          <div class="bm-grid">
            ${numFieldWithDice('shadow-distance', 'Distance (mm)', { max: 50 })}
            ${numField('shadow-angle', 'Light angle (°)', { min: null, max: 360, step: 5 })}
            ${numFieldWithDice('shadow-blur', 'Blur (mm)', { max: 50 })}
            ${numFieldWithDice('shadow-opacity', 'Opacity (0–1)', { max: 1, step: 0.05 })}
            ${colorField('shadow-color', 'Color')}
          </div>
        </div>
      </div>
      <div class="bm-section">
        <h4>Transform</h4>
        <div class="bm-grid">
          ${numFieldWithDice('node-rotation', 'Rotation (°)', { min: null, max: undefined })}
          ${numFieldWithDice('opacity', 'Opacity (0–1)', { max: 1, step: 0.05 })}
        </div>
      </div>
      <div class="bm-section">
        <h4>Layer</h4>
        <div class="bm-order-row">
          <div class="bm-order-btns">
            <button class="bm-order-btn" data-zorder="back"  title="Send to back"><i class="ti ti-chevrons-down"></i></button>
            <button class="bm-order-btn" data-zorder="down"  title="Move down (render below)"><i class="ti ti-arrow-down"></i></button>
            <button class="bm-order-btn" data-zorder="up"    title="Move up (render above)"><i class="ti ti-arrow-up"></i></button>
            <button class="bm-order-btn" data-zorder="front" title="Bring to front"><i class="ti ti-chevrons-up"></i></button>
          </div>
          <span class="bm-z-label">—</span>
          <button class="bm-order-btn bm-layer-randomize" data-layer-randomize title="Randomize layering of selected frames" hidden><i class="ti ti-dice-5"></i></button>
        </div>
      </div>
    `;

    bindInputs(this.containerEl, () => this._emit());

    this.containerEl.querySelectorAll<HTMLButtonElement>('[data-zorder]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.onZOrder(btn.dataset.zorder as 'up' | 'down');
      });
    });

    this.containerEl.querySelector<HTMLButtonElement>('[data-layer-randomize]')
      ?.addEventListener('click', () => this.onLayerRandomize());

    this.containerEl.querySelectorAll<HTMLInputElement>('[data-enable]').forEach(cb => {
      cb.addEventListener('change', () => this._onEnableToggle(cb.dataset.enable!, cb.checked));
    });

    this.containerEl.querySelectorAll<HTMLButtonElement>('[data-dice]').forEach(btn => {
      btn.addEventListener('click', () => {
        const field = btn.dataset.dice === 'node-rotation' ? 'rotation' : btn.dataset.dice!;
        this.onDiceClick(field);
      });
    });

    this.containerEl.addEventListener('focusin', (e) => {
      const input = e.target;
      if (!(input instanceof HTMLInputElement) || input.type !== 'number') return;
      const btn = input.parentElement?.querySelector<HTMLButtonElement>('.bm-dice-btn');
      if (btn && this._multiSel) btn.hidden = false;
    });

    this.containerEl.addEventListener('focusout', (e) => {
      const input = e.target;
      if (!(input instanceof HTMLInputElement) || input.type !== 'number') return;
      const btn = input.parentElement?.querySelector<HTMLButtonElement>('.bm-dice-btn');
      if (btn) setTimeout(() => { btn.hidden = true; }, 150);
    });

    // Edits reach _emit through bindInputs above.
    this._bw.bind(this.containerEl);
    this._radius.bind(this.containerEl);
  }

  // ---------------------------------------------------------------------------
  // Field value readers (used by _emit)
  // ---------------------------------------------------------------------------

  private _gColor(name: string): string | null {
    const el = this.containerEl.querySelector<HTMLInputElement>(`[data-field="${name}"]`);
    if (!el || el.dataset.mixed) return null;
    return el.value || '#ffffff';
  }

  private _gSel(name: string): string | null {
    const el = this.containerEl.querySelector<HTMLSelectElement>(`[data-field="${name}"]`);
    if (!el || el.dataset.mixed) return null;
    return el.value || null;
  }

  private _gOffset(name: string): number | null {
    return readNumField(this.containerEl, name);
  }

  private _emit = debounce(() => {
    const bw  = this._bw.read();
    const rad = this._radius.read();
    const bm = {
      border: {
        width_top:    bw.top,
        width_right:  bw.right,
        width_bottom: bw.bottom,
        width_left:   bw.left,
        radius_tl: rad.top,
        radius_tr: rad.right,
        radius_br: rad.bottom,
        radius_bl: rad.left,
        color:    this._gColor('border-color'),
        position: this._gSel('border-position'),
        background: (f => f === null ? null : f === 'background')(this._gSel('border-fill')),
      },
      face_rotation_deg: this._gOffset('node-rotation'),
      shadow: {
        distance: this._gOffset('shadow-distance'),
        angle:    this._gOffset('shadow-angle'),
        blur:     this._gOffset('shadow-blur'),
        color:    this._gColor('shadow-color'),
        opacity:  this._gOffset('shadow-opacity'),
      },
      opacity: this._gOffset('opacity'),
    };
    this.onChange(JSON.stringify(bm));
  }, EDIT_DEBOUNCE_MS);
}
