// ui-fields.ts — Shared HTML builders for labeled form fields.

import { DEFAULT_FONT_FAMILY } from './fonts.js';

export type NumFieldOpts = {
  min?: number | null; // null → no min attribute (allows negative values)
  max?: number;
  step?: number;
  fullWidth?: boolean;
};

/** `<input type="number" …>` wrapped in the `<num-input>` element (num-input.ts) that
 *  supplies the spin buttons. `attrs` is the raw attribute string of the inner input. */
export function numInput(attrs: string): string {
  return `<num-input><input type="number" ${attrs} /></num-input>`;
}

export function wrapField(label: string, input: string, fullWidth = false): string {
  return `<div class="bm-field${fullWidth ? ' bm-full-width' : ''}"><label>${label}</label>${input}</div>`;
}

export function numField(name: string, label: string, opts: NumFieldOpts = {}): string {
  const { min = 0, max = 200, step = 0.5, fullWidth = false } = opts;
  const minAttr = min !== null ? `min="${min}" ` : '';
  return wrapField(
    label,
    numInput(`${minAttr}max="${max}" step="${step}" data-field="${name}" value="0"`),
    fullWidth,
  );
}

export function numFieldWithDice(name: string, label: string, opts: NumFieldOpts = {}): string {
  const { min = 0, max = 200, step = 0.5, fullWidth = false } = opts;
  const minAttr = min !== null ? `min="${min}" ` : '';
  const maxAttr = max !== undefined ? `max="${max}" ` : '';
  return wrapField(
    label,
    `<div class="bm-input-row">${numInput(`${minAttr}${maxAttr}step="${step}" data-field="${name}" value="0"`)}<button class="bm-dice-btn" data-dice="${name}" title="Randomize across selection" hidden><i class="ti ti-dice-5"></i></button></div>`,
    fullWidth,
  );
}

export function colorField(name: string, label: string): string {
  return wrapField(label, `<input type="color" data-field="${name}" value="#000000" />`);
}

/** Write a numeric value into a [data-field] input. null/undefined → Mixed placeholder. */
export function setNumField(container: HTMLElement, name: string, value: number | null | undefined): void {
  const el = container.querySelector<HTMLInputElement>(`[data-field="${name}"]`);
  if (!el) return;
  delete el.dataset.mixed;
  if (value == null) {
    el.value = '';
    el.placeholder = 'Mixed';
    el.dataset.mixed = '1';
  } else {
    el.value = value.toFixed(2);
    el.placeholder = '';
  }
}

/** Write a value where 0 means "auto": shown as an empty field with an
 *  "Auto" placeholder (reading an empty field gives 0 again). */
export function setAutoNumField(container: HTMLElement, name: string, value: number): void {
  const el = container.querySelector<HTMLInputElement>(`[data-field="${name}"]`);
  if (!el) return;
  delete el.dataset.mixed;
  el.placeholder = 'Auto';
  el.value = value > 0 ? value.toFixed(2) : '';
}

/** Read a numeric value from a [data-field] input. Returns null if mixed; 0 if empty (not mixed). */
export function readNumField(container: HTMLElement, name: string): number | null {
  const el = container.querySelector<HTMLInputElement>(`[data-field="${name}"]`);
  if (!el || el.dataset.mixed) return null;
  const v = parseFloat(el.value);
  return isNaN(v) ? 0 : v;
}

// ---------------------------------------------------------------------------
// Continuous field edits (for merging undo steps)
// ---------------------------------------------------------------------------

/** Field kinds whose edits come as a stream (spin clicks, typing, dragging a
 *  colour picker), as opposed to one-off choices (checkboxes, selects, buttons). */
const CONTINUOUS_INPUT_TYPES = new Set(['number', 'color', 'range', 'text']);

let _lastFieldEdit: string | null = null;
const _fieldIds = new WeakMap<Element, string>();
let _nextFieldId = 0;

function _fieldIdentity(el: HTMLElement): string {
  const named = el.dataset.field ?? el.id;
  if (named) return named;
  let id = _fieldIds.get(el);
  if (!id) { id = `#${_nextFieldId++}`; _fieldIds.set(el, id); }
  return id;
}

/** Watches `root` for field edits so `lastFieldEdit` can say which continuous
 *  field the user is editing. Any click outside a number field's spin buttons
 *  (bold, align, mode buttons, checkboxes, …) ends the edit, as does an edit
 *  of a field that isn't continuous. Install once, on the document. */
export function trackFieldEdits(root: Document | HTMLElement = document): void {
  const onEdit = (e: Event) => {
    const el = e.target;
    const continuous = (el instanceof HTMLInputElement && CONTINUOUS_INPUT_TYPES.has(el.type))
      || el instanceof HTMLTextAreaElement;
    _lastFieldEdit = continuous ? _fieldIdentity(el) : null;
  };
  root.addEventListener('input', onEdit, true);
  root.addEventListener('change', onEdit, true);
  root.addEventListener('click', (e) => {
    const el = e.target as Element | null;
    if (!el?.closest?.('num-input')) _lastFieldEdit = null;
  }, true);
}

/** The continuous field edited last (its data-field or id), or null when the
 *  last edit was a one-off choice: callers then take a plain undo snapshot. */
export function lastFieldEdit(): string | null {
  return _lastFieldEdit;
}

export function bindInputs(container: HTMLElement, handler: () => void, selector = 'input, select'): void {
  container.querySelectorAll<HTMLElement>(selector).forEach(el => {
    const onInput = () => { delete el.dataset.mixed; handler(); };
    el.addEventListener('change', onInput);
    el.addEventListener('input',  onInput);
  });
}

export function selectField(
  name: string,
  label: string,
  options: [string, string][],
  fullWidth = false,
): string {
  const opts = options.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  return wrapField(
    label,
    `<select data-field="${name}"><option value="" hidden>—</option>${opts}</select>`,
    fullWidth,
  );
}

/** `<option>`s of the font-family picker: the bundled default first, then
 *  the discovered system fonts. Only these have font files, so only these
 *  render as themselves. */
export function fontFamilyOptions(families: string[]): string {
  return [DEFAULT_FONT_FAMILY, ...families.filter(f => f !== DEFAULT_FONT_FAMILY)]
    .map(f => `<option value="${f}">${f}</option>`).join('');
}

/** Select `family` in a font-family picker. A stored family that isn't
 *  offered (e.g. "Helvetica" from an older project) stays selectable as
 *  itself, marked as shown in the fallback. */
export function setFontFamilySelect(sel: HTMLSelectElement, family: string): void {
  if (family && ![...sel.options].some(o => o.value === family)) {
    sel.querySelector('option[data-unavailable]')?.remove();
    const opt = document.createElement('option');
    opt.value = family;
    opt.textContent = `${family} (shown in ${DEFAULT_FONT_FAMILY})`;
    opt.dataset.unavailable = '';
    sel.appendChild(opt);
  }
  sel.value = family;
}
