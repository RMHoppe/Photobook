// margin-mode-controller.ts — Shared margin mode selector (All / X·Y / Each).

export type MarginMode = 'all' | 'xy' | 'each';

export type Sides = { top: number | null; right: number | null; bottom: number | null; left: number | null };

export function detectSidesMode(m: Sides): MarginMode {
  const { top: t, right: r, bottom: b, left: l } = m;
  if (t === r && r === b && b === l) return 'all';
  if (t === b && l === r) return 'xy';
  return 'each';
}

export class MarginModeController {
  private _mode: MarginMode = 'each';
  private readonly _ns: string;

  constructor(private readonly el: HTMLElement, namespace = 'margin') {
    this._ns = namespace;
  }

  get mode(): MarginMode { return this._mode; }

  setMode(mode: MarginMode): void {
    this._mode = mode;
    this._apply();
  }

  bindButtons(onModeChange: (mode: MarginMode) => void): void {
    this.el.querySelectorAll<HTMLButtonElement>(`[data-${this._ns}-mode]`).forEach(btn => {
      btn.addEventListener('click', () => {
        // Call onModeChange first so it can read the current (old) mode before switching.
        // onModeChange is responsible for calling setMode itself.
        onModeChange(btn.dataset[`${this._ns}Mode`] as MarginMode);
      });
    });
  }

  private _apply(): void {
    this.el.querySelectorAll<HTMLElement>(`[data-${this._ns}-pane]`).forEach(pane => {
      pane.classList.toggle('active', pane.dataset[`${this._ns}Pane`] === this._mode);
    });
    this.el.querySelectorAll<HTMLButtonElement>(`[data-${this._ns}-mode]`).forEach(btn => {
      btn.classList.toggle('active', btn.dataset[`${this._ns}Mode`] === this._mode);
    });
  }
}

export interface SideLabels {
  all?: string; v?: string; h?: string;
  top?: string; right?: string; bottom?: string; left?: string;
  /** The four fields name corners clockwise from top-left (top = TL, right =
   *  TR, bottom = BR, left = BL): lay them out as a picture of the frame,
   *  bottom-left under top-left. */
  corners?: boolean;
}

export function marginSectionHtml(
  title: string,
  fieldFn: (name: string, label: string) => string,
  ns = 'margin',
  labels?: SideLabels,
  enableKey?: string,
): string {
  const L = {
    all: 'All', v: 'Vertical', h: 'Horizontal',
    top: 'Top', right: 'Right', bottom: 'Bottom', left: 'Left',
    ...(labels ?? {}),
  };
  const modebar = `
            <div class="margin-mode-bar">
              <button class="margin-mode-btn" data-${ns}-mode="all"  title="All equal"><i class="ti ti-square"></i></button>
              <button class="margin-mode-btn" data-${ns}-mode="xy"   title="Paired"><i class="ti ti-border-style"></i></button>
              <button class="margin-mode-btn" data-${ns}-mode="each" title="Each individually"><i class="ti ti-border-corners"></i></button>
            </div>`;
  const panes = `
        <div class="margin-pane" data-${ns}-pane="all">
          <div class="bm-grid">${fieldFn(`${ns}-all`, L.all)}</div>
        </div>
        <div class="margin-pane" data-${ns}-pane="xy">
          <div class="bm-grid">
            ${fieldFn(`${ns}-v`, L.v)}
            ${fieldFn(`${ns}-h`, L.h)}
          </div>
        </div>
        <div class="margin-pane" data-${ns}-pane="each">
          <div class="bm-grid">
            ${fieldFn(`${ns}-top`,    L.top)}
            ${fieldFn(`${ns}-right`,  L.right)}
            ${L.corners
              ? fieldFn(`${ns}-left`, L.left) + fieldFn(`${ns}-bottom`, L.bottom)
              : fieldFn(`${ns}-bottom`, L.bottom) + fieldFn(`${ns}-left`, L.left)}
          </div>
        </div>`;

  if (enableKey) {
    return `
      <div class="bm-section" data-section="${enableKey}">
        <div class="bm-section-header">
          <h4>${title}</h4>
          <label class="bm-switch"><input type="checkbox" data-enable="${enableKey}" /><span class="bm-switch-track"></span></label>
        </div>
        <div class="bm-enable-body">
          ${modebar}
          ${panes}
        </div>
      </div>`;
  }

  return `
      <div class="bm-section">
        <div class="bm-section-header">
          <h4>${title}</h4>
          ${modebar}
        </div>
        ${panes}
      </div>`;
}
