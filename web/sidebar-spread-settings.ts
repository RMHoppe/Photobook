// sidebar-spread-settings.ts — SpreadSettingsPanel (shown in sidebar when nothing is selected).

import type { SpreadSettingsData, BackgroundImage, BgSpan, SpreadKind } from './types.js';
import { isSinglePageKind } from './types.js';
import { colorField, bindInputs, numField, setNumField, readNumField } from './ui-fields.js';
import { isImageDrag, readImageDrop, type ImageDropPayload } from './image-drop.js';

export type { SpreadSettingsData };

/** Background-photo actions; main.ts snapshots undo and calls the editor. */
export interface BackgroundHandlers {
  onDrop:    (span: BgSpan, payload: ImageDropPayload) => void;
  onSpan:    (from: BgSpan, to: BgSpan) => void;
  onOpacity: (span: BgSpan, opacity: number) => void;
  onFlip:    (span: BgSpan, axis: 'h' | 'v') => void;
  onRemove:  (span: BgSpan) => void;
  onAdjust:  (active: boolean) => void;
}

/** Background state of the current spread, as the panel shows it. */
export interface BackgroundPanelData {
  kind: SpreadKind;
  images: BackgroundImage[];
  /** "Adjust background" mode is on. */
  adjusting: boolean;
}

function spanLabels(kind: SpreadKind): Record<BgSpan, string> {
  if (isSinglePageKind(kind)) return { left: 'Page', right: 'Page', spread: 'Page' };
  if (kind === 'cover') return { left: 'Back cover', right: 'Front cover', spread: 'Whole cover' };
  return { left: 'Left page', right: 'Right page', spread: 'Whole spread' };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

export class SpreadSettingsPanel {
  private containerEl: HTMLElement;
  private onChange: (data: SpreadSettingsData) => void;
  private bg: BackgroundHandlers;
  /** Layout currently built: 'two' (left/right pages), 'one' (single page), or null. */
  private _builtMode: 'one' | 'two' | null = null;
  /** Kind + spans + photos the background section was rendered for; values
   *  (opacity, adjust toggle) update in place while this stays the same. */
  private _bgKey = '';

  constructor(containerEl: HTMLElement, onChange: (data: SpreadSettingsData) => void, bg: BackgroundHandlers) {
    this.containerEl = containerEl;
    this.onChange = onChange;
    this.bg = bg;
  }

  /** `singlePage` — standalone front/back cover page (one background field). */
  show(data: SpreadSettingsData, singlePage = false, bgData?: BackgroundPanelData): void {
    const mode = singlePage ? 'one' : 'two';
    if (this._builtMode !== mode) this._build(mode);
    this._populate(data);
    if (bgData) this._showBackgrounds(bgData);
  }

  private _build(mode: 'one' | 'two'): void {
    this._builtMode = mode;
    this._bgKey = '';
    const fields = mode === 'one'
      ? colorField('left-bg', 'Page')
      : `${colorField('left-bg',  'Left page')}
         ${colorField('right-bg', 'Right page')}`;
    this.containerEl.innerHTML = `
      <div class="bm-section" data-section="bg-colors">
        <h4>${mode === 'one' ? 'Page background' : 'Page backgrounds'}</h4>
        <div class="bm-grid">
          ${fields}
        </div>
      </div>
      <div class="bm-section" data-section="bg-photos">
        <h4>Background photo</h4>
        <div class="bg-slots"></div>
        <button class="bg-adjust-btn" data-bg-adjust title="Drag on the canvas to pan the background photo, scroll to zoom (Shift: rotate)">
          <i class="ti ti-hand-move"></i> Adjust background
        </button>
      </div>
    `;
    const colors = this.containerEl.querySelector<HTMLElement>('[data-section="bg-colors"]')!;
    bindInputs(colors, () => this._emit(), 'input');
    const adjust = this.containerEl.querySelector<HTMLButtonElement>('[data-bg-adjust]')!;
    adjust.addEventListener('click', () => this.bg.onAdjust(!adjust.classList.contains('active')));
  }

  private _populate(data: SpreadSettingsData): void {
    this._setColor('left-bg',  data.left_bg  || '#ffffff');
    this._setColor('right-bg', data.right_bg || '#ffffff');
  }

  // -------------------------------------------------------------------------
  // Background photos
  // -------------------------------------------------------------------------

  private _showBackgrounds(d: BackgroundPanelData): void {
    const single = isSinglePageKind(d.kind);
    const key = JSON.stringify([d.kind, d.images.map(b => [b.span, b.image.image_id])]);
    if (key !== this._bgKey) {
      this._bgKey = key;
      this._renderSlots(d, single);
    }
    for (const b of d.images) {
      const field = `bg-opacity-${b.span}`;
      const el = this.containerEl.querySelector<HTMLInputElement>(`[data-field="${field}"]`);
      if (el && document.activeElement !== el) setNumField(this.containerEl, field, b.opacity);
    }
    const adjust = this.containerEl.querySelector<HTMLButtonElement>('[data-bg-adjust]')!;
    // Nothing to adjust without a photo: hide the button rather than show a dead one.
    adjust.hidden = d.images.length === 0;
    adjust.classList.toggle('active', d.adjusting);
  }

  /** One slot per page (Left/Right), or one for the whole spread / single
   *  page. An empty slot is a drop target; a filled one holds the controls. */
  private _renderSlots(d: BackgroundPanelData, single: boolean): void {
    const labels = spanLabels(d.kind);
    const bySpan = new Map(d.images.map(b => [b.span, b]));
    const spans: BgSpan[] = single || bySpan.has('spread') ? ['spread'] : ['left', 'right'];
    const spanOptions: BgSpan[] = single ? [] : ['left', 'right', 'spread'];

    const slotHtml = (span: BgSpan): string => {
      const b = bySpan.get(span);
      const label = labels[span];
      if (!b) {
        return `<div class="bg-slot">
          <div class="bg-drop" data-drop="${span}"><span>${label}: drop a photo</span></div>
        </div>`;
      }
      const name = escapeHtml((b.image.image_id ?? '').split('/').pop() ?? '');
      const select = spanOptions.length === 0 ? `<span class="bg-slot-label">${label}</span>` :
        `<select data-bg-span="${span}" title="Pages the photo covers">${spanOptions.map(s =>
          `<option value="${s}"${s === span ? ' selected' : ''}>${labels[s]}</option>`).join('')}</select>`;
      return `<div class="bg-slot" data-slot="${span}">
        <div class="bg-slot-head">
          ${select}
          <button data-bg-flip="h" data-span="${span}" title="Mirror left / right"><i class="ti ti-flip-horizontal"></i></button>
          <button data-bg-flip="v" data-span="${span}" title="Mirror top / bottom"><i class="ti ti-flip-vertical"></i></button>
          <button data-bg-remove="${span}" title="Remove background photo"><i class="ti ti-trash"></i></button>
        </div>
        <div class="bg-drop filled" data-drop="${span}" title="Drop a photo to replace"><span>${name}</span></div>
        <div class="bm-grid">${numField(`bg-opacity-${span}`, 'Opacity (0–1)', { max: 1, step: 0.05, fullWidth: true })}</div>
      </div>`;
    };
    // A whole-spread drop target next to the two page slots while both are empty.
    const wholeDrop = !single && spans.length === 2 && d.images.length === 0
      ? `<div class="bg-slot"><div class="bg-drop" data-drop="spread"><span>${labels.spread}: drop a photo</span></div></div>`
      : '';

    const slots = this.containerEl.querySelector<HTMLElement>('.bg-slots')!;
    slots.innerHTML = spans.map(slotHtml).join('') + wholeDrop;

    slots.querySelectorAll<HTMLElement>('[data-drop]').forEach(el => {
      const span = el.dataset.drop as BgSpan;
      el.addEventListener('dragover', (e) => {
        if (!isImageDrag(e.dataTransfer)) return;
        e.preventDefault();
        el.classList.add('drag-over');
      });
      el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
      el.addEventListener('drop', (e) => {
        e.preventDefault();
        el.classList.remove('drag-over');
        const payload = readImageDrop(e.dataTransfer);
        if (payload) this.bg.onDrop(span, payload);
      });
    });
    slots.querySelectorAll<HTMLSelectElement>('[data-bg-span]').forEach(el => {
      el.addEventListener('change', () => this.bg.onSpan(el.dataset.bgSpan as BgSpan, el.value as BgSpan));
    });
    slots.querySelectorAll<HTMLButtonElement>('[data-bg-flip]').forEach(el => {
      el.addEventListener('click', () => this.bg.onFlip(el.dataset.span as BgSpan, el.dataset.bgFlip as 'h' | 'v'));
    });
    slots.querySelectorAll<HTMLButtonElement>('[data-bg-remove]').forEach(el => {
      el.addEventListener('click', () => this.bg.onRemove(el.dataset.bgRemove as BgSpan));
    });
    for (const span of spans) {
      const el = slots.querySelector<HTMLInputElement>(`[data-field="bg-opacity-${span}"]`);
      const emit = () => {
        const v = readNumField(slots, `bg-opacity-${span}`);
        if (v !== null) this.bg.onOpacity(span, Math.min(1, Math.max(0, v)));
      };
      // Typing fires `input`; the num-input spin buttons fire `change`.
      el?.addEventListener('input', emit);
      el?.addEventListener('change', emit);
    }
  }

  private _setColor(name: string, value: string): void {
    const el = this.containerEl.querySelector<HTMLInputElement>(`[data-field="${name}"]`);
    if (el) el.value = value;
  }

  private _emit(): void {
    const gc = (name: string): string | null => {
      const el = this.containerEl.querySelector<HTMLInputElement>(`[data-field="${name}"]`);
      return el ? el.value : null;
    };
    const left = gc('left-bg') ?? '#ffffff';
    // Single-page spreads keep left_bg == right_bg (one page, one colour).
    this.onChange({
      left_bg:  left,
      right_bg: gc('right-bg') ?? left,
    });
  }
}
