// export-dialog.ts — The toolbar's "Export…" modal: choose what to export.
//
//   Print-ready PDF — closes the modal and runs the PDF flow (preflight, then
//                     export.ts with the toolbar progress bar), configured by
//                     Project Settings → Export.
//   CEWE project    — the book as a CEWE Fotowelt project. The user picks a
//                     CEWE product (format + cover/paper); Rust writes the MCF
//                     (cewe_export.rs) with the layout mapped onto that
//                     product's pages, cover and spine. The download is a ZIP of
//                     `<name>.mcf` and the photo folder `<name>_mcf-Dateien/`
//                     (original files, renamed flat) — the classic MCF project
//                     layout CEWE opens and cewe2pdf reads.

import type { PhotobookEditor } from './pkg/photobook_core.js';
import { readImageSource, type CeweProduct } from './types.js';
import { isHeicBlob, readPhotoBytes } from './heic.js';
import { exportCeweMcf, getPageSizeMm, getUsedImageIds } from './wasm-bridge.js';
import {
  CEWE_FORMATS, CEWE_PRODUCTS, defaultCeweProduct, getCeweFormat, getCeweProduct, nearestCeweFormat,
} from './cewe-catalog.js';
import { getPrintShopSpec } from './print-shop-specs.js';
import { buildZip, type ZipEntry } from './zip.js';
import type { ImageFileSource } from './export.js';
import { showToast } from './toast.js';
import { CancelledError, downloadBlob, isCancelled } from './utils.js';

type ExportKind = 'pdf' | 'cewe';

const KIND_PREF = 'photobook-export-kind';
const PRODUCT_PREF = 'photobook-cewe-product';

export interface ExportDialogDeps {
  editor: PhotobookEditor;
  getFiles: ImageFileSource;
  /** Pixel size of a photo (orientation applied), or null when unreadable. */
  ensureDimensions: (id: string) => Promise<[number, number] | null>;
  getProjectName: () => string;
  /** Run the PDF export (preflight + download); called after the modal closes. */
  exportPdf: () => void;
}

const COVER_LABEL: Record<CeweProduct['cover'], string> = { hard: 'Hardcover', soft: 'Softcover', tacked: 'Heft' };

/** A name usable as a file and folder name on every OS. */
function safeName(s: string): string {
  const n = s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim();
  return n || 'Fotobuch';
}

function pad2(n: number): string { return String(n).padStart(2, '0'); }

export class ExportDialog {
  private deps: ExportDialogDeps;
  private dialog: HTMLDialogElement;
  private ceweSection: HTMLElement;
  private formatSel: HTMLSelectElement;
  private productSel: HTMLSelectElement;
  private info: HTMLElement;
  private bar: HTMLElement;
  private progress: HTMLElement;
  private result: HTMLElement;
  private exportBtn: HTMLButtonElement;
  private closeBtn: HTMLButtonElement;
  private abort: AbortController | null = null;
  private busy = false;

  constructor(deps: ExportDialogDeps) {
    this.deps = deps;
    const d = document.createElement('dialog');
    d.className = 'confirm-dialog export-dialog';
    d.innerHTML = `
      <h3 class="export-title">Export</h3>
      <div class="export-choices" role="radiogroup">
        <label class="export-choice">
          <input type="radio" name="export-kind" value="pdf">
          <span><b>Print-ready PDF</b>
            <small>PDF/X-4 for any print shop, made with the export options in Project Settings.</small></span>
        </label>
        <label class="export-choice">
          <input type="radio" name="export-kind" value="cewe">
          <span><b>CEWE project</b>
            <small>A CEWE Fotowelt project with your photos, as a ZIP: unzip it and open the
              <code>.mcf</code> file in CEWE to review and order the book.</small></span>
        </label>
      </div>
      <div class="export-cewe" hidden>
        <label class="export-field">Format <select id="cewe-format"></select></label>
        <label class="export-field">Book <select id="cewe-product"></select></label>
        <p class="export-info" id="cewe-info"></p>
      </div>
      <div class="export-progress export-dialog-progress" hidden><div class="export-progress-bar"></div></div>
      <div class="export-result" hidden></div>
      <div class="confirm-dialog-actions">
        <button class="export-close">Close</button>
        <button class="export-go btn-confirm">Export</button>
      </div>`;
    document.body.appendChild(d);
    this.dialog = d;
    this.ceweSection = d.querySelector('.export-cewe')!;
    this.formatSel = d.querySelector('#cewe-format')!;
    this.productSel = d.querySelector('#cewe-product')!;
    this.info = d.querySelector('#cewe-info')!;
    this.progress = d.querySelector('.export-dialog-progress')!;
    this.bar = this.progress.querySelector('.export-progress-bar')!;
    this.result = d.querySelector('.export-result')!;
    this.exportBtn = d.querySelector('.export-go')!;
    this.closeBtn = d.querySelector('.export-close')!;

    this.formatSel.innerHTML = CEWE_FORMATS.map(f =>
      `<option value="${f.id}">${f.name} — ${f.pageW / 10} × ${f.pageH / 10} cm</option>`).join('');
    this.formatSel.addEventListener('change', () => this.fillProducts(defaultCeweProduct(this.formatSel.value).product));
    this.productSel.addEventListener('change', () => this.updateInfo());
    for (const r of this.kindRadios()) r.addEventListener('change', () => this.showKind());
    this.exportBtn.addEventListener('click', () => void this.run());
    this.closeBtn.addEventListener('click', () => { this.abort?.abort(); d.close(); });
    d.addEventListener('cancel', () => this.abort?.abort());
  }

  open(): void {
    const { editor } = this.deps;
    const page = getPageSizeMm(editor);
    // A CEWE preset names its format (and makes CEWE the default choice);
    // otherwise the closest format, or the last product used when it is in it.
    const spec = getPrintShopSpec(editor.get_print_spec_id());
    const format = getCeweFormat(spec?.cewe?.format ?? '') ?? nearestCeweFormat(page.width_mm, page.height_mm);
    const last = getCeweProduct(localStorage.getItem(PRODUCT_PREF) ?? '');
    this.formatSel.value = format.id;
    this.fillProducts(last?.format === format.id ? last.product : defaultCeweProduct(format.id).product);

    const kind: ExportKind = spec?.cewe ? 'cewe'
      : spec ? 'pdf'
      : localStorage.getItem(KIND_PREF) === 'cewe' ? 'cewe' : 'pdf';
    for (const r of this.kindRadios()) r.checked = r.value === kind;
    this.result.hidden = true;
    this.result.replaceChildren();
    this.progress.hidden = true;
    this.setBusy(false);
    this.showKind();
    this.dialog.showModal();
  }

  /** The PDF export uses the shared worker: block it while one runs. */
  setPdfAvailable(available: boolean): void {
    const pdf = this.kindRadios().find(r => r.value === 'pdf')!;
    pdf.disabled = !available;
    if (!available && pdf.checked) {
      this.kindRadios().find(r => r.value === 'cewe')!.checked = true;
      this.showKind();
    }
  }

  private kindRadios(): HTMLInputElement[] {
    return [...this.dialog.querySelectorAll<HTMLInputElement>('input[name="export-kind"]')];
  }

  private kind(): ExportKind {
    return (this.kindRadios().find(r => r.checked)?.value as ExportKind | undefined) ?? 'pdf';
  }

  private showKind(): void {
    const cewe = this.kind() === 'cewe';
    this.ceweSection.hidden = !cewe;
    this.exportBtn.textContent = cewe ? 'Export ZIP' : 'Export PDF';
    this.result.hidden = true;
  }

  private fillProducts(selected: string): void {
    const products = CEWE_PRODUCTS.filter(p => p.format === this.formatSel.value);
    this.productSel.innerHTML = products.map(p => {
      const label = p.name.replace(/^CEWE FOTOBUCH\s*/, '');
      return `<option value="${p.product}">${label} (${COVER_LABEL[p.cover]}, ${p.minPages}–${p.maxPages} S.)</option>`;
    }).join('');
    this.productSel.value = products.some(p => p.product === selected) ? selected : products[0]?.product ?? '';
    this.updateInfo();
  }

  private selected(): CeweProduct | undefined {
    return getCeweProduct(this.productSel.value);
  }

  private updateInfo(): void {
    const p = this.selected();
    if (!p) { this.info.textContent = ''; return; }
    const page = getPageSizeMm(this.deps.editor);
    const same = Math.abs(page.width_mm - p.pageW) < 0.5 && Math.abs(page.height_mm - p.pageH) < 0.5;
    this.info.textContent = same
      ? `Pages ${p.pageW} × ${p.pageH} mm — the same size as your book.`
      : `Your pages are ${page.width_mm} × ${page.height_mm} mm, this book's ${p.pageW} × ${p.pageH} mm: `
        + 'layouts are stretched to fit and photos re-cropped to their new frames.';
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.exportBtn.disabled = busy;
    this.formatSel.disabled = busy;
    this.productSel.disabled = busy;
    for (const r of this.kindRadios()) r.inert = busy;
    this.closeBtn.textContent = busy ? 'Cancel' : 'Close';
  }

  private async run(): Promise<void> {
    if (this.busy) return;
    const kind = this.kind();
    localStorage.setItem(KIND_PREF, kind);
    if (kind === 'pdf') {
      this.dialog.close();
      this.deps.exportPdf();
      return;
    }
    await this.runCewe();
  }

  private async runCewe(): Promise<void> {
    const product = this.selected();
    if (!product) return;
    const { editor, getFiles, ensureDimensions } = this.deps;
    localStorage.setItem(PRODUCT_PREF, product.product);
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const setProgress = (f: number) => { this.bar.style.width = `${Math.round(f * 100)}%`; };
    this.result.hidden = true;
    this.progress.hidden = false;
    setProgress(0);
    this.setBusy(true);
    try {
      // Cutouts need every photo's pixel size.
      const used = [...getUsedImageIds(editor)];
      let done = 0;
      for (const id of used) {
        if (signal.aborted) throw new CancelledError();
        const dims = await ensureDimensions(id).catch(() => null);
        if (dims) editor.register_image_size(id, dims[0], dims[1]);
        setProgress(0.1 * (++done / Math.max(1, used.length)));
      }

      const name = safeName(this.deps.getProjectName());
      const imageDir = `${name}_mcf-Dateien`;
      const now = new Date();
      const res = exportCeweMcf(editor, {
        product,
        imageDir,
        folderId: crypto.randomUUID(),
        projectId: crypto.randomUUID(),
        saveTime: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
        epochSecs: Math.floor(now.getTime() / 1000),
      });

      const sources = await getFiles(new Set(res.files.map(f => f.imageId)));
      // A HEIC goes in as a JPEG made in memory (CEWE's file name says .jpg).
      const blobs = new Map(await Promise.all(sources.map(async f => {
        const blob = typeof f.source === 'string' ? new Blob([await readImageSource(f.source)]) : f.source;
        return [f.id, await isHeicBlob(blob) ? new Blob([await readPhotoBytes(blob) as BlobPart]) : blob] as const;
      })));
      const missing = res.files.filter(f => !blobs.has(f.imageId));
      const entries: ZipEntry[] = [
        { name: `${name}.mcf`, data: new Blob([res.mcf], { type: 'application/xml' }) },
        { name: `${imageDir}/folderid.xml`, data: new Blob([res.folderIdXml], { type: 'application/xml' }) },
        ...res.files.filter(f => blobs.has(f.imageId))
          .map(f => ({ name: `${imageDir}/${f.name}`, data: blobs.get(f.imageId)! })),
      ];
      const zip = await buildZip(entries, f => setProgress(0.1 + 0.9 * f), signal);

      downloadBlob(zip, `${name} (CEWE).zip`);

      const warnings = [...res.warnings];
      if (missing.length > 0) {
        warnings.unshift(`${missing.length} photo${missing.length === 1 ? ' is' : 's are'} not loaded and missing from the ZIP — `
          + 'CEWE will ask for them. Open their folder in the image browser and export again.');
      }
      this.showResult(name, product, res.normalPages, warnings);
    } catch (err) {
      if (!isCancelled(err)) {
        console.error('CEWE export failed', err);
        showToast('CEWE export failed: ' + (err as Error).message, 'error');
      }
    } finally {
      this.abort = null;
      this.progress.hidden = true;
      this.setBusy(false);
    }
  }

  private showResult(name: string, product: CeweProduct, pages: number, warnings: string[]): void {
    const head = document.createElement('p');
    head.textContent = `Downloaded “${name} (CEWE).zip”: ${product.name}, ${pages} pages. `
      + `Unzip it and open “${name}.mcf” in CEWE Fotowelt (keep the ${name}_mcf-Dateien folder next to it).`;
    this.result.replaceChildren(head);
    if (warnings.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'export-warnings';
      ul.replaceChildren(...warnings.map(w => {
        const li = document.createElement('li');
        li.textContent = w;
        return li;
      }));
      this.result.append(ul);
    }
    this.result.hidden = false;
  }
}
