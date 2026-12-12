// margin-mode-controller.ts — SidesEditor: the one editor for every "values
// per side, shown coarse or fine" field group: frame border widths and corner
// radii, outer margins, inner gaps and divider gaps.
//
// A group is a set of keys (e.g. top/right/bottom/left) and a list of modes
// (e.g. All / Paired / Each). Each mode is a pane of fields; a field covers
// one or more keys. The editor keeps the per-key values it shows, so:
//   - a field shows the covered keys' common value, or "Mixed" when they differ
//     (or a multi-selection disagrees);
//   - switching mode only changes how the values are shown: it never writes,
//     and switching back and forth never loses per-key values;
//   - reading gives a value only for keys a field covers and the user did not
//     leave "Mixed": null means "leave unchanged" (the WASM write sentinel).

/** Per-key values. null = mixed (reading) / leave unchanged (writing);
 *  an absent key does not apply to the current selection. */
export type KeyValues<K extends string> = Partial<Record<K, number | null>>;

export type Sides = { top: number | null; right: number | null; bottom: number | null; left: number | null };
export type SideKey = keyof Sides;

export interface SidesField<K extends string> {
  /** Field name suffix: the input is `[data-field="<ns>-<name>"]`. */
  name: string;
  label: string;
  keys: readonly K[];
}

export interface SidesMode<K extends string> {
  id: string;
  /** Button content (an icon or short text) and its tooltip. */
  button: string;
  title: string;
  fields: SidesField<K>[];
}

/** HTML for one numeric field, given its full field name and label. */
export type FieldHtml = (name: string, label: string) => string;

export class SidesEditor<K extends string> {
  private _mode: string;
  /** Mode the user picked; refreshes keep it while it applies. */
  private _chosen: string | null = null;
  /** The per-key values the fields were last filled from. */
  private _shown: KeyValues<K> = {};
  private _root: HTMLElement | null = null;
  private _onInput: ((values: KeyValues<K>) => void) | undefined;

  constructor(
    readonly ns: string,
    private readonly modes: SidesMode<K>[],
    private readonly fieldHtml: FieldHtml,
  ) {
    this._mode = modes[0].id;
  }

  get mode(): string { return this._mode; }

  // ---------------------------------------------------------------------------
  // HTML
  // ---------------------------------------------------------------------------

  modeBarHtml(): string {
    const btns = this.modes.map(m =>
      `<button type="button" class="margin-mode-btn" data-${this.ns}-mode="${m.id}" title="${m.title}">${m.button}</button>`,
    ).join('');
    return `<div class="margin-mode-bar">${btns}</div>`;
  }

  panesHtml(): string {
    return this.modes.map(m => `
      <div class="margin-pane" data-${this.ns}-pane="${m.id}">
        <div class="bm-grid">${m.fields.map(f => this.fieldHtml(`${this.ns}-${f.name}`, f.label)).join('')}</div>
      </div>`).join('');
  }

  /** A section: optional title with the mode bar beside it, then the panes. */
  sectionHtml(title: string): string {
    return `
      <div class="bm-section">
        <div class="bm-section-header">
          ${title ? `<h4>${title}</h4>` : ''}
          ${this.modeBarHtml()}
        </div>
        ${this.panesHtml()}
      </div>`;
  }

  // ---------------------------------------------------------------------------
  // Behaviour
  // ---------------------------------------------------------------------------

  /** Wire the mode buttons and fields inside `root` (after its HTML is set).
   *  `onInput` runs on every edit with the values to write. */
  bind(root: HTMLElement, onInput?: (values: KeyValues<K>) => void): void {
    this._root = root;
    this._onInput = onInput;
    root.querySelectorAll<HTMLButtonElement>(`[data-${this.ns}-mode]`).forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute(`data-${this.ns}-mode`)!;
        this._chosen = id;
        this._switchTo(id);
      });
    });
    for (const m of this.modes) {
      for (const f of m.fields) {
        const el = this._input(f.name);
        if (!el) continue;
        const handler = (): void => {
          delete el.dataset.mixed;
          this._onInput?.(this.read());
        };
        el.addEventListener('input', handler);
        el.addEventListener('change', handler);
      }
    }
    this._apply();
  }

  /** Show values from the document. The mode is `opts.mode` if given, else the
   *  one the user picked (unless `reset`, e.g. a new selection), else the
   *  coarsest mode that shows every value without hiding a difference. */
  show(values: KeyValues<K>, opts: { reset?: boolean; mode?: string } = {}): void {
    this._shown = { ...values };
    if (opts.reset) this._chosen = null;
    const available = this.modes.filter(m => this._applies(m));
    const pick =
      available.find(m => m.id === opts.mode) ??
      available.find(m => m.id === this._chosen) ??
      available.find(m => this._covers(m) && m.fields.every(f => this._common(f) !== undefined)) ??
      available.find(m => this._covers(m)) ??
      available[0] ?? this.modes[0];
    this._mode = pick.id;
    this._apply();
    this._render();
  }

  /** Values to write: each field's value for the keys it covers; null for keys
   *  no field covers in this mode and for fields left "Mixed". */
  read(): Record<K, number | null> {
    const out = {} as Record<K, number | null>;
    for (const m of this.modes) for (const f of m.fields) for (const k of f.keys) out[k] = null;
    for (const f of this._current().fields) {
      const v = this._readField(f.name);
      // Keys that don't apply to the selection are never written.
      for (const k of f.keys) if (k in this._shown) out[k] = v;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private _switchTo(id: string): void {
    // Values typed but not yet reported back by a refresh win over the shown ones.
    const typed = this.read();
    for (const k of Object.keys(typed) as K[]) {
      if (typed[k] !== null && k in this._shown) this._shown[k] = typed[k];
    }
    this._mode = id;
    this._apply();
    this._render();
  }

  private _current(): SidesMode<K> {
    return this.modes.find(m => m.id === this._mode) ?? this.modes[0];
  }

  /** A mode applies when at least one of its keys does. */
  private _applies(m: SidesMode<K>): boolean {
    return m.fields.some(f => f.keys.some(k => k in this._shown));
  }

  /** A mode covers the selection when its fields reach every applicable key. */
  private _covers(m: SidesMode<K>): boolean {
    const keys = new Set(m.fields.flatMap(f => f.keys));
    return (Object.keys(this._shown) as K[]).every(k => keys.has(k));
  }

  /** The covered keys' common value (null = all mixed), or undefined when they differ. */
  private _common(f: SidesField<K>): number | null | undefined {
    const vals = f.keys.filter(k => k in this._shown).map(k => this._shown[k] ?? null);
    if (vals.length === 0) return null;
    const first = vals[0];
    for (const v of vals) {
      if (v === null || first === null ? v !== first : Math.abs(v - first) > 1e-4) return undefined;
    }
    return first;
  }

  private _render(): void {
    for (const f of this._current().fields) {
      const el = this._input(f.name);
      if (!el) continue;
      const v = this._common(f);
      delete el.dataset.mixed;
      if (v === null || v === undefined) {
        el.value = '';
        el.placeholder = 'Mixed';
        el.dataset.mixed = '1';
      } else {
        el.value = v.toFixed(2);
        el.placeholder = '';
      }
    }
  }

  private _apply(): void {
    const root = this._root;
    if (!root) return;
    root.querySelectorAll<HTMLElement>(`[data-${this.ns}-pane]`).forEach(pane => {
      pane.classList.toggle('active', pane.getAttribute(`data-${this.ns}-pane`) === this._mode);
    });
    root.querySelectorAll<HTMLButtonElement>(`[data-${this.ns}-mode]`).forEach(btn => {
      const id = btn.getAttribute(`data-${this.ns}-mode`);
      btn.classList.toggle('active', id === this._mode);
      const mode = this.modes.find(m => m.id === id);
      // Only offer modes that apply (e.g. no "V" without vertical dividers).
      btn.hidden = !!mode && Object.keys(this._shown).length > 0 && !this._applies(mode);
    });
  }

  private _input(name: string): HTMLInputElement | null {
    return this._root?.querySelector<HTMLInputElement>(`[data-field="${this.ns}-${name}"]`) ?? null;
  }

  private _readField(name: string): number | null {
    const el = this._input(name);
    if (!el || el.dataset.mixed) return null;
    const v = parseFloat(el.value);
    return isNaN(v) ? 0 : v;
  }
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

export interface SideLabels {
  all?: string; v?: string; h?: string;
  top?: string; right?: string; bottom?: string; left?: string;
  /** The four fields name corners clockwise from top-left (top = TL, right =
   *  TR, bottom = BR, left = BL): lay them out as a picture of the frame,
   *  bottom-left under top-left. */
  corners?: boolean;
}

/** All / Paired / Each over top, right, bottom, left (border widths, corner
 *  radii, outer margins). Field names: all, v, h, top, right, bottom, left. */
export function sidesModes(labels: SideLabels = {}): SidesMode<SideKey>[] {
  const L = {
    all: 'All', v: 'Vertical', h: 'Horizontal',
    top: 'Top', right: 'Right', bottom: 'Bottom', left: 'Left',
    ...labels,
  };
  const top    = { name: 'top',    label: L.top,    keys: ['top'] as const };
  const right  = { name: 'right',  label: L.right,  keys: ['right'] as const };
  const bottom = { name: 'bottom', label: L.bottom, keys: ['bottom'] as const };
  const left   = { name: 'left',   label: L.left,   keys: ['left'] as const };
  return [
    { id: 'all', button: '<i class="ti ti-square"></i>', title: 'All equal',
      fields: [{ name: 'all', label: L.all, keys: ['top', 'right', 'bottom', 'left'] }] },
    { id: 'xy', button: '<i class="ti ti-border-style"></i>', title: 'Paired',
      fields: [
        { name: 'v', label: L.v, keys: ['top', 'bottom'] },
        { name: 'h', label: L.h, keys: ['right', 'left'] },
      ] },
    { id: 'each', button: '<i class="ti ti-border-corners"></i>', title: 'Each individually',
      fields: labels.corners ? [top, right, left, bottom] : [top, right, bottom, left] },
  ];
}

/** Sides (null = mixed) as editor values. */
export function sidesValues(s: Sides): KeyValues<SideKey> {
  return { top: s.top, right: s.right, bottom: s.bottom, left: s.left };
}
