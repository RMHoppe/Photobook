// print-shop-specs.ts — Catalog of print-shop spec presets.
//
// Each spec is data, not code: choosing one in Project Settings prefills the
// listed settings, arms its preflight rules before export, and installs its
// page-count rules (enforced when adding/removing spreads). Onboarding a new
// print shop means adding one entry here with the values from their spec sheet.
//
// The Peecho and CEWE presets are generated from their shops' catalogues
// (pod/peecho-catalog.ts, cewe-catalog.ts), one per product line and size or
// per format; the generic entries are starting points to be replaced with
// real shop specs as shops are onboarded.

import type { PrintShopSpec, PreflightRules } from './types.js';
import { CEWE_FORMATS, CEWE_PRODUCTS, defaultCeweProduct, getCeweProduct, type CeweProduct } from './cewe-catalog.js';
import { PEECHO_OFFERINGS, peechoSizes, type PeechoCategory } from './pod/peecho-catalog.js';

/** Rules used when no preset is selected: only warn about very low DPI. */
export const DEFAULT_PREFLIGHT_RULES: PreflightRules = {
  min_effective_dpi: 150,
  min_interior_pages: 0,
  max_interior_pages: 0,
  page_count_multiple_of: 0,
  check_gutter: true,
};

/** The structural settings of each Peecho product line, which the catalogue
 *  does not carry. Sizes and page limits come from PEECHO_OFFERINGS.
 *
 *  Peecho takes one PDF of single pages with the front cover first and the
 *  back cover last, and generates the spine, blanks, bleed and cut marks
 *  itself (content size = book size, RGB, 300 dpi, 10 mm safe margin). The
 *  layflat's PDF page 2 is the first right-hand book page and its
 *  second-to-last page a left-hand one, which is the endpapers option; for
 *  hard- and softcovers Peecho adds the inside covers and binding sheets
 *  itself, so endpapers stay off. Sources are Peecho's "File set up
 *  guidelines" for each line (pod/peecho/). */
const PEECHO_LINES: { category: PeechoCategory; name: string; endpapers: boolean; check_gutter: boolean }[] = [
  { category: 'layflat',   name: 'Layflat',   endpapers: true,  check_gutter: false },  // no inner margin
  { category: 'hardcover', name: 'Hardcover', endpapers: false, check_gutter: true },
  { category: 'softcover', name: 'Softcover', endpapers: false, check_gutter: true },
];

/** Size of the presets saved before they were generated per size: their ids
 *  carry no size suffix, so projects that store them keep resolving. */
const PEECHO_LEGACY_SIZE = { widthMm: 297, heightMm: 210 };

function peechoSizeLabel(w: number, h: number): string {
  const named: Record<string, string> = {
    '297x210': 'A4 landscape', '210x297': 'A4 portrait',
    '210x148': 'A5 landscape', '148x210': 'A5 portrait',
    '280x216': 'Letter landscape', '216x280': 'Letter portrait',
  };
  const kind = named[`${w}x${h}`] ?? (w === h ? (w > 250 ? 'Large square' : 'Square') : `${w}×${h} mm`);
  return `${kind} (${w}×${h} mm)`;
}

/** One preset per Peecho product line and page size. Peecho counts PDF pages
 *  including both covers, while the page-count rules count interior pages
 *  (content spreads × 2, endpaper halves included). With endpapers the two
 *  skipped endpaper blanks cancel against the two cover pages, so the PDF has
 *  exactly the interior pages; without, it has two more. A size offered in
 *  several page ranges (standard, ">300 pgs" and luxury variants) gets the
 *  union of their ranges, which the catalogue keeps contiguous; the quote
 *  picks the matching variant for the actual page count. */
function peechoSpecs(): PrintShopSpec[] {
  const isLegacy = (size: { widthMm: number; heightMm: number }) =>
    size.widthMm === PEECHO_LEGACY_SIZE.widthMm && size.heightMm === PEECHO_LEGACY_SIZE.heightMm;
  return PEECHO_LINES.flatMap(line => peechoSizes(line.category)
    // The legacy size first (the default), the others in catalogue order.
    .sort((a, b) => Number(isLegacy(b)) - Number(isLegacy(a)))
    .map((size): PrintShopSpec => {
      const offerings = PEECHO_OFFERINGS.filter(o => o.category === line.category
        && o.widthMm === size.widthMm && o.heightMm === size.heightMm);
      const coverPages = line.endpapers ? 0 : 2;
      const legacy = isLegacy(size);
      return {
        id: legacy ? `peecho-${line.category}` : `peecho-${line.category}-${size.widthMm}x${size.heightMm}`,
        name: `Peecho — ${line.name}, ${peechoSizeLabel(size.widthMm, size.heightMm)}`,
        order: { providerId: 'peecho', productId: line.category },
        settings: {
          page_width_mm: size.widthMm,
          page_height_mm: size.heightMm,
          bleed_mm: 0,
          safe_zone_mm: 10,
          print_dpi: 300,
          endpapers: line.endpapers,
          export_crop_marks: false,
          export_split_cover: false,
          export_body_pages: true,
          export_cover_pages: true,
          cover_wrap_mm: 0,
        },
        rules: {
          min_effective_dpi: 200,  // the spec asks for 300 dpi; warn below 200
          min_interior_pages: Math.min(...offerings.map(o => o.minPages)) - coverPages,
          max_interior_pages: Math.max(...offerings.map(o => o.maxPages)) - coverPages,
          page_count_multiple_of: 2,  // Peecho requires an even PDF page count
          check_gutter: line.check_gutter,
        },
      };
    }));
}

export const PRINT_SHOP_SPECS: PrintShopSpec[] = [
  ...peechoSpecs(),
  {
    id: 'generic-digital',
    name: 'Generic digital print (spreads)',
    settings: {
      bleed_mm: 3,
      safe_zone_mm: 5,
      print_dpi: 300,
      export_crop_marks: false,
      export_split_cover: false,
      export_body_pages: false,
      export_cover_pages: false,
      cover_wrap_mm: 0,
    },
    rules: {
      min_effective_dpi: 150,
      min_interior_pages: 0,
      max_interior_pages: 0,
      page_count_multiple_of: 2,
      check_gutter: true,
    },
  },
  {
    id: 'hardcover-layflat',
    name: 'Hardcover layflat (cover + spreads)',
    settings: {
      bleed_mm: 3,
      safe_zone_mm: 8,
      print_dpi: 300,
      export_crop_marks: false,
      export_split_cover: true,
      export_body_pages: false,
      export_cover_pages: false,
      cover_wrap_mm: 15,
    },
    rules: {
      min_effective_dpi: 150,
      min_interior_pages: 8,
      max_interior_pages: 100,
      page_count_multiple_of: 2,
      check_gutter: false,
    },
  },
  {
    id: 'perfect-bound',
    name: 'Perfect-bound (cover + single pages)',
    settings: {
      bleed_mm: 3,
      safe_zone_mm: 10,
      print_dpi: 300,
      export_crop_marks: false,
      export_split_cover: true,
      export_body_pages: true,
      export_cover_pages: false,
      cover_wrap_mm: 0,
    },
    rules: {
      min_effective_dpi: 150,
      min_interior_pages: 24,
      max_interior_pages: 400,
      page_count_multiple_of: 4,
      check_gutter: true,
    },
  },
  // CEWE photo books: one preset per format, 
  // (Export… → CEWE project) rather than a PDF. Page size and bleed come from CEWE's
  // catalogue; CEWE books start on a right-hand page opposite the inside
  // cover and end on a left-hand one, which is the endpapers option. CEWE
  // counts the pages between the inside covers: interior pages − 2 here
  // (26 minimum, in steps of 4). The page limits differ per book (cover and
  // paper), so the rules here span the format; `specRules` narrows them to
  // the book chosen in Project Settings.
  ...CEWE_FORMATS.map((f): PrintShopSpec => {
    const products = CEWE_PRODUCTS.filter(p => p.format === f.id);
    const p = products[0];
    return {
      id: `cewe-${f.id}`,
      name: `CEWE — Fotobuch ${f.name} (${f.pageW / 10}×${f.pageH / 10} cm)`,
      cewe: { format: f.id },
      settings: {
        page_width_mm: f.pageW,
        page_height_mm: f.pageH,
        bleed_mm: p?.pageBleed ?? 3,
        safe_zone_mm: p?.safe ?? 5,
        print_dpi: 300,
        endpapers: true,
        export_crop_marks: false,
        export_split_cover: false,
        export_body_pages: false,
        export_cover_pages: false,
        cover_wrap_mm: 0,
      },
      rules: {
        min_effective_dpi: 150,  // CEWE flags photos below ~120–210 dpi
        min_interior_pages: Math.min(...products.map(q => q.minPages)) + 2,
        max_interior_pages: Math.max(...products.map(q => q.maxPages)) + 2,
        page_count_multiple_of: 4,  // CEWE's page step (26 + 2 = 28, 32, …)
        check_gutter: true,      // most CEWE formats are glued
      },
    };
  }),
];

/** `<option>`s for a preset `<select>`, grouped by shop ("Shop — Product"
 *  names; names without a shop go under "Generic"). */
export function printShopOptionsHtml(): string {
  const groups = new Map<string, string[]>();
  for (const s of PRINT_SHOP_SPECS) {
    const i = s.name.indexOf(' — ');
    const [shop, label] = i >= 0 ? [s.name.slice(0, i), s.name.slice(i + 3)] : ['Generic', s.name];
    if (!groups.has(shop)) groups.set(shop, []);
    groups.get(shop)!.push(`<option value="${s.id}">${label}</option>`);
  }
  return [...groups].map(([shop, opts]) => `<optgroup label="${shop}">${opts.join('')}</optgroup>`).join('');
}

export function getPrintShopSpec(id: string): PrintShopSpec | undefined {
  return PRINT_SHOP_SPECS.find(s => s.id === id);
}

/** The CEWE book a project with a CEWE preset is made for: `product` (the
 *  document's `cewe_product`) when it is of the preset's format, else the
 *  format's default book. Undefined for other presets. */
export function ceweProductFor(spec: PrintShopSpec | undefined, product: string): CeweProduct | undefined {
  if (!spec?.cewe) return undefined;
  const chosen = getCeweProduct(product);
  return chosen?.format === spec.cewe.format ? chosen : defaultCeweProduct(spec.cewe.format);
}

/** The rules a project is held to: its preset's (the defaults without one),
 *  with a CEWE preset's page limits taken from the chosen book. CEWE counts
 *  the pages between the inside covers, two fewer than the interior pages. */
export function specRules(spec: PrintShopSpec | undefined, ceweProduct: string): PreflightRules {
  if (!spec) return DEFAULT_PREFLIGHT_RULES;
  const book = ceweProductFor(spec, ceweProduct);
  if (!book) return spec.rules;
  return { ...spec.rules, min_interior_pages: book.minPages + 2, max_interior_pages: book.maxPages + 2 };
}
