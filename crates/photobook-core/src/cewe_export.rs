//! Export to a CEWE photo book project (`.mcf`), the XML format the CEWE
//! editor ("CEWE Fotowelt") opens and `cewe2pdf` reads. Pure: the document,
//! the photos' pixel sizes and the chosen product in, the XML text and the
//! photo file names out; the frontend copies the photos next to it.
//!
//! The MCF layout (as written by CEWE 8 and read by cewe2pdf):
//! * Units are 0.1 mm. A record's `bundlesize` is the whole two-page spread
//!   (or the cover: back + spine + front); `area/position` is in that spread's
//!   coordinates from the top-left trim corner, rotated clockwise about its
//!   centre, and may reach into the bleed (negative values).
//! * Records in order: `fullcover` (holds every cover area), `spine`,
//!   `fullcover`, `emptypage` (inside front cover | page 1 — holds page 1's
//!   areas), `normalpage` 1..N (one per page, but a pair's areas live on its
//!   even page, so pagenr 2k holds pages 2k and 2k+1), `emptypage` (back
//!   inside cover). Page N, the last, is a left page.
//! * A photo is `image/cutout`: the photo's pixel (x, y) is drawn at
//!   (left + x·scale, top + y·scale) in the area, i.e. `scale` is 0.1 mm per
//!   pixel and left/top are ≤ 0 for a covering photo.
//!
//! Our book rarely has the product's exact size, so geometry is mapped
//! piecewise onto the product: trim to trim (the spine to the product's
//! spine), and anything reaching the trim edge into the product's bleed.
//! Photos are re-fitted (cover + pan + zoom) to their mapped frames.
//!
//! A cutout can only place and scale a photo. One that is rotated or mirrored
//! inside its frame, or stretched to it (fill), is *baked* instead: the file
//! list asks for a new JPEG of exactly what the frame shows (`CeweRender`,
//! made by `render_photo` from the photo's bytes), and the area shows that
//! file 1:1.
//!
//! CEWE always draws text boxes above photos, so colours (page colours and
//! the pieces of split borders) are photos too: a solid-colour JPEG per
//! colour (`CeweFill`, made by `solid_jpeg`), shown at the print resolution.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use crate::font_registry::FontRegistry;
use crate::grid_layout::ImageContent;
use crate::grid_resolver::resolve_frames_mm;
use crate::layout::{BorderPosition, BoxModel, ObjectFit, Rect};
use crate::page::{BgSpan, PhotobookDocument, Spread, SpreadKind, TextElement};
use crate::utils::{image_cover_factors, parse_hex_color, BLACK, WHITE};
use crate::PhotobookEditor;

/// One CEWE photo book article (see `web/cewe-catalog.ts`), in mm.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CeweProduct {
    /// Product code, e.g. "ALB74" (`fotobook/@productname`).
    pub product: String,
    /// Article id in CEWE's catalogue (`fotobook/@art_id`).
    pub art_id: u32,
    pub name: String,
    pub page_w: f32,
    pub page_h: f32,
    pub page_bleed: f32,
    pub cover_w: f32,
    pub cover_h: f32,
    pub cover_bleed_x: f32,
    pub cover_bleed_y: f32,
    pub spine_base: f32,
    pub spine_block: f32,
    pub spine_per_block: u32,
    pub min_pages: u32,
    pub max_pages: u32,
    pub page_step: u32,
}

impl CeweProduct {
    /// Spine width for `pages` normal pages: the base width plus one block per
    /// `4 × packages_per_block` pages beyond the minimum. Fitted to covers
    /// saved by CEWE 7.0–8.0 (ALB74 at 26–102 pages, see the test); products
    /// with 4 packages per block are only confirmed at their base width.
    pub fn spine_mm(&self, pages: u32) -> f32 {
        let per = (4 * self.spine_per_block.max(1)) as f32;
        let extra = pages.saturating_sub(self.min_pages) as f32;
        self.spine_base + self.spine_block * (extra / per).floor()
    }

    /// Smallest valid page count ≥ `needed` (min + k·step). May exceed max.
    pub fn page_count_for(&self, needed: u32) -> u32 {
        let step = self.page_step.max(2);
        if needed <= self.min_pages { return self.min_pages; }
        self.min_pages + (needed - self.min_pages).div_ceil(step) * step
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CeweRequest {
    pub product: CeweProduct,
    /// Folder the photos are copied to, next to the .mcf (`<name>_mcf-Dateien`).
    pub image_dir: String,
    /// UUIDs and the save time come from the caller, so this stays pure.
    pub folder_id: String,
    pub project_id: String,
    /// "YYYY-MM-DD HH:MM".
    pub save_time: String,
    pub epoch_secs: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CeweFile {
    pub image_id: String,
    /// File name inside `image_dir`.
    pub name: String,
    /// Set when the file is not the photo itself but a JPEG rendered from it
    /// (`render_photo`); the photo is copied as it is otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub render: Option<CeweRender>,
}

/// A photo as one frame shows it, for a frame CEWE can't reproduce with a
/// cutout: the photo fitted into a `w_mm × h_mm` box as the canvas draws it
/// (cover + pan + zoom, then rotation and mirroring about the box's centre, or
/// stretched for fill), rendered at `px_w × px_h`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CeweRender {
    pub w_mm: f32,
    pub h_mm: f32,
    pub pan_x: f32,
    pub pan_y: f32,
    pub scale: f32,
    pub rotation_deg: f32,
    pub flip_h: bool,
    pub flip_v: bool,
    pub fill: bool,
    pub px_w: u32,
    pub px_h: u32,
}

/// A solid-colour JPEG of `px_w × px_h` at the print resolution, large
/// enough for every area that shows it (each from its top-left corner).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CeweFill {
    pub name: String,
    /// "#rrggbb".
    pub color: String,
    pub px_w: u32,
    pub px_h: u32,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CeweExport {
    pub mcf: String,
    /// `folderid.xml`, written into `image_dir` (CEWE matches it to the .mcf).
    pub folder_id_xml: String,
    pub files: Vec<CeweFile>,
    /// Solid-colour JPEGs to write into `image_dir` (`cewe_render_fill`).
    pub fills: Vec<CeweFill>,
    /// Things that could not be carried over exactly, for the user.
    pub warnings: Vec<String>,
    pub normal_pages: u32,
}

// ---------------------------------------------------------------------------
// Geometry mapping
// ---------------------------------------------------------------------------

/// Piecewise-linear map of one axis from our trim space to the product's.
/// An edge at or beyond the first/last source breakpoint (the trim edge, or
/// further out in our bleed) snaps to `lo`/`hi` — the product's bleed edge.
#[derive(Clone, Debug)]
struct Axis {
    src: Vec<f32>,
    dst: Vec<f32>,
    lo: f32,
    hi: f32,
}

const SNAP_MM: f32 = 0.01;
const NO_CLIP: (f32, f32) = (f32::NEG_INFINITY, f32::INFINITY);

impl Axis {
    fn new(src: Vec<f32>, dst: Vec<f32>, lo: f32, hi: f32) -> Self { Axis { src, dst, lo, hi } }

    /// Linear interpolation through the breakpoints (extrapolating the ends).
    fn lerp(&self, v: f32) -> f32 {
        let n = self.src.len();
        let i = (1..n - 1).find(|&i| v < self.src[i]).unwrap_or(n - 1);
        let (s0, s1, d0, d1) = (self.src[i - 1], self.src[i], self.dst[i - 1], self.dst[i]);
        if (s1 - s0).abs() < 1e-6 { return d0; }
        d0 + (v - s0) * (d1 - d0) / (s1 - s0)
    }

    /// Map a span [a, b] (a ≤ b), snapping trim-edge ends into the bleed.
    fn span(&self, a: f32, b: f32) -> (f32, f32) {
        let first = self.src[0];
        let last = *self.src.last().unwrap();
        let a2 = if a <= first + SNAP_MM { self.lo } else { self.lerp(a) };
        let b2 = if b >= last - SNAP_MM { self.hi } else { self.lerp(b) };
        (a2, b2.max(a2))
    }

    /// Scale of the axis around `v` (for font sizes and text boxes).
    fn slope_at(&self, v: f32) -> f32 {
        let n = self.src.len();
        let i = (1..n - 1).find(|&i| v < self.src[i]).unwrap_or(n - 1);
        let ds = self.src[i] - self.src[i - 1];
        if ds.abs() < 1e-6 { 1.0 } else { (self.dst[i] - self.dst[i - 1]) / ds }
    }
}

/// How one of our spreads lands in one CEWE record.
struct Placement {
    x: Axis,
    y: Axis,
    /// Our layout is resolved over `layout_w` mm starting at `layout_x` (an
    /// endpaper spread lays out its printable page only).
    layout_x: f32,
    layout_w: f32,
    /// Spread-x range (ours) that is printed; areas outside are dropped.
    printed: (f32, f32),
    /// CEWE x range frames are clipped to (an endpaper spread's fold).
    clip: (f32, f32),
}

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&apos;"),
            _ => o.push(c),
        }
    }
    o
}

/// Number in 0.1 mm (or any unit), at most 3 decimals, no trailing zeros.
fn num(v: f32) -> String {
    let v = if v.abs() < 0.0005 { 0.0 } else { v };
    let s = format!("{:.3}", v);
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" { "0".into() } else { s.into() }
}

/// mm → MCF units (0.1 mm).
fn u(mm: f32) -> f32 { mm * 10.0 }

fn url_encode(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { o.push(b as char); }
        else { let _ = write!(o, "%{:02X}", b); }
    }
    o
}

/// CEWE's "#AARRGGBB".
fn argb(s: &str, alpha: f32) -> String {
    let (r, g, b) = parse_hex_color(s).unwrap_or(BLACK);
    format!("#{:02x}{:02x}{:02x}{:02x}", (alpha.clamp(0.0, 1.0) * 255.0).round() as u8, r, g, b)
}

/// A photo file name that is safe in a folder, unique case-insensitively.
/// A HEIC/HEIF photo is written as a JPEG (export-dialog.ts converts it), and
/// a CR2/CR3 RAW as the JPEG inside it (raw.ts), so their names end in `.jpg`.
fn file_name_for(id: &str, taken: &mut HashSet<String>) -> String {
    let base = id.rsplit(['/', '\\']).next().unwrap_or(id);
    let clean: String = base.chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_end_matches('.').to_string();
    let clean = if clean.is_empty() { "photo.jpg".to_string() } else { clean };
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if i > 0 => (clean[..i].to_string(), clean[i..].to_string()),
        _ => (clean.clone(), String::new()),
    };
    let ext = if [".heic", ".heif", ".cr2", ".cr3"].contains(&ext.to_lowercase().as_str()) { ".jpg".to_string() } else { ext };
    let mut name = format!("{stem}{ext}");
    let mut n = 2;
    while taken.contains(&name.to_lowercase()) {
        name = format!("{stem}_{n}{ext}");
        n += 1;
    }
    taken.insert(name.to_lowercase());
    name
}

// ---------------------------------------------------------------------------
// Areas
// ---------------------------------------------------------------------------

/// One `<area>` with its paint order.
struct Area { z: u32, xml: String }

struct Ctx<'a> {
    sizes: &'a HashMap<String, (u32, u32)>,
    fonts: &'a FontRegistry,
    /// Resolution of baked photos (the document's print resolution).
    dpi: f32,
    /// File names by photo id, and by photo id + `CeweRender` for baked ones.
    names: HashMap<String, String>,
    taken: HashSet<String>,
    files: Vec<CeweFile>,
    fills: Vec<CeweFill>,
    warn: Warnings,
}

/// Warnings, each kind reported once with a count.
#[derive(Default)]
struct Warnings { counts: Vec<(&'static str, usize)>, extra: Vec<String> }

impl Warnings {
    fn add(&mut self, msg: &'static str) {
        match self.counts.iter_mut().find(|(m, _)| *m == msg) {
            Some((_, n)) => *n += 1,
            None => self.counts.push((msg, 1)),
        }
    }
    fn into_vec(self) -> Vec<String> {
        let mut v = self.extra;
        v.extend(self.counts.into_iter().map(|(m, n)| if n > 1 { format!("{m} ({n}×)") } else { m.to_string() }));
        v
    }
}

impl Ctx<'_> {
    fn file_for(&mut self, id: &str) -> String {
        if let Some(n) = self.names.get(id) { return n.clone(); }
        let name = file_name_for(id, &mut self.taken);
        self.names.insert(id.to_string(), name.clone());
        self.files.push(CeweFile { image_id: id.to_string(), name: name.clone(), render: None });
        name
    }

    /// The file name of a baked photo; one file per distinct rendering.
    fn baked_file_for(&mut self, id: &str, render: CeweRender) -> String {
        let key = format!("{id}\n{}", serde_json::to_string(&render).unwrap_or_default());
        if let Some(n) = self.names.get(&key) { return n.clone(); }
        let base = id.rsplit(['/', '\\']).next().unwrap_or(id);
        let stem = match base.rfind('.') { Some(i) if i > 0 => &base[..i], _ => base };
        let name = file_name_for(&format!("{stem}_edit.jpg"), &mut self.taken);
        self.names.insert(key, name.clone());
        self.files.push(CeweFile { image_id: id.to_string(), name: name.clone(), render: Some(render) });
        name
    }

    /// The solid-colour file for `color` and its cutout for a w × h mm area:
    /// one file per colour at the print resolution, grown to the largest area.
    fn fill(&mut self, color: &str, w: f32, h: f32) -> (String, (f32, f32, f32)) {
        let (r, g, b) = parse_hex_color(color).unwrap_or(WHITE);
        let hex = format!("{r:02x}{g:02x}{b:02x}");
        let key = format!("fill\n{hex}");
        let name = match self.names.get(&key) {
            Some(n) => n.clone(),
            None => {
                let n = file_name_for(&format!("fill_{hex}.jpg"), &mut self.taken);
                self.names.insert(key, n.clone());
                self.fills.push(CeweFill { name: n.clone(), color: format!("#{hex}"), px_w: 1, px_h: 1 });
                n
            }
        };
        let ppmm = self.dpi.max(72.0) / 25.4;
        let px = |mm: f32| ((mm.max(0.0) * ppmm).ceil() as u32 + 1).min(65535);
        let f = self.fills.iter_mut().find(|f| f.name == name).expect("fill registered above");
        f.px_w = f.px_w.max(px(w));
        f.px_h = f.px_h.max(px(h));
        (name, (0.0, 0.0, u(1.0 / ppmm)))
    }

    /// The file and `<image>`/`<imagebackground>` cutout for `im` fitted
    /// into a w × h mm box, or None when the photo's size is unknown. A photo
    /// a cutout can't show is baked (see `CeweRender`).
    fn photo(&mut self, im: &ImageContent, w: f32, h: f32) -> Option<(String, (f32, f32, f32))> {
        let id = im.image_id.as_deref()?;
        let Some(&(pw, ph)) = self.sizes.get(id).filter(|s| s.0 > 0 && s.1 > 0) else {
            self.warn.add("A photo's size is unknown, so its frame was left empty");
            return None;
        };
        if let Some(render) = bake(im, w, h, (pw, ph), self.dpi) {
            let px_w = render.px_w;
            return Some((self.baked_file_for(id, render), (0.0, 0.0, u(w) / px_w as f32)));
        }
        // Same placement maths as the PDF export (pdf.rs prepare_image), in mm.
        let (nat_w, nat_h) = crate::utils::natural_size_mm(pw, ph);
        let total = match im.object_fit {
            ObjectFit::Contain => (w / nat_w).min(h / nat_h),
            _ => image_cover_factors(w, h, nat_w, nat_h, 0.0, im.scale).2,
        };
        let (sw, sh) = (nat_w * total, nat_h * total);
        let (left, top) = match im.object_fit {
            ObjectFit::Contain => ((w - sw) / 2.0, (h - sh) / 2.0),
            _ => (-(sw - w) * im.pan_x, -(sh - h) * im.pan_y),
        };
        Some((self.file_for(id), (u(left), u(top), u(sw) / pw as f32)))
    }
}

// ---------------------------------------------------------------------------
// Baked photos
// ---------------------------------------------------------------------------

/// Whether a cutout can't show `im` (rotated or mirrored inside its frame, or
/// stretched), and then how to render it for a w × h mm box: at `dpi`, but
/// never finer than the photo's own pixels there.
fn bake(im: &ImageContent, w: f32, h: f32, (pw, ph): (u32, u32), dpi: f32) -> Option<CeweRender> {
    let turn = im.rotation_deg.rem_euclid(360.0);
    let rotated = turn.min(360.0 - turn) > 0.01;
    let fill = im.object_fit == ObjectFit::Fill;
    // The canvas draws a contained photo upright and unmirrored.
    let turned = im.object_fit == ObjectFit::Cover && (rotated || im.flip_h || im.flip_v);
    if !(fill || turned) || w <= 0.0 || h <= 0.0 { return None; }
    // Photo pixels per mm in the box.
    let photo_ppmm = if fill { (pw as f32 / w).min(ph as f32 / h) } else {
        let (nat_w, nat_h) = crate::utils::natural_size_mm(pw, ph);
        pw as f32 / (nat_w * image_cover_factors(w, h, nat_w, nat_h, im.rotation_deg, im.scale).2)
    };
    let ppmm = (dpi / 25.4).min(photo_ppmm).max(1.0 / 25.4);
    Some(CeweRender {
        w_mm: w, h_mm: h, pan_x: im.pan_x, pan_y: im.pan_y, scale: im.scale,
        rotation_deg: if fill { 0.0 } else { im.rotation_deg },
        flip_h: !fill && im.flip_h, flip_v: !fill && im.flip_v, fill,
        px_w: ((w * ppmm).round() as u32).max(1),
        px_h: ((h * ppmm).round() as u32).max(1),
    })
}

/// Render a baked photo (`CeweRender`) from the photo's encoded bytes as an
/// sRGB JPEG, drawn as the canvas draws the frame (canvas.ts
/// `_drawImageCover`): the photo cover-fitted and panned in the frame's turned
/// axes, turned counter-clockwise and mirrored about the frame's centre.
/// None when the photo can't be decoded.
pub fn render_photo(r: &CeweRender, bytes: &[u8]) -> Option<Vec<u8>> {
    let (pw, ph) = crate::pdf::source_dims(bytes)?;
    let (w, h) = (r.w_mm, r.h_mm);
    // The photo's drawn size (mm) and its pan (`image_pan`).
    let (sw, sh) = if r.fill { (w, h) } else {
        let (nat_w, nat_h) = crate::utils::natural_size_mm(pw, ph);
        let total = image_cover_factors(w, h, nat_w, nat_h, r.rotation_deg, r.scale).2;
        (nat_w * total, nat_h * total)
    };
    let pan = crate::utils::image_pan(w, h, sw, sh, r.rotation_deg, r.pan_x, r.pan_y);
    // Decode no finer than the output needs, then sample bilinearly.
    let need = |s: f32, px: u32, box_mm: f32| ((s / box_mm * px as f32).ceil() as u32).max(1);
    let (need_w, need_h) = (need(sw, r.px_w, w), need(sh, r.px_h, h));
    let decoded = crate::pdf::decode_for(bytes, need_w, need_h)?;
    let mut img = decoded.img.to_rgb8();
    if img.width() > need_w * 5 / 4 && img.height() > need_h * 5 / 4 {
        img = image::imageops::resize(&img, need_w, need_h, image::imageops::FilterType::Triangle);
    }
    let (iw, ih) = (img.width() as f32, img.height() as f32);
    let (sin, cos) = r.rotation_deg.to_radians().sin_cos();
    let mut out = image::RgbImage::new(r.px_w, r.px_h);
    for (ox, oy, px) in out.enumerate_pixels_mut() {
        // Output pixel centre → frame mm about the centre (y down); undo the
        // mirror, then the counter-clockwise turn (the canvas draws with
        // scale(flip) · rotate(−θ)).
        let mut x = (ox as f32 + 0.5) / r.px_w as f32 * w - w / 2.0;
        let mut y = (oy as f32 + 0.5) / r.px_h as f32 * h - h / 2.0;
        if r.flip_h { x = -x; }
        if r.flip_v { y = -y; }
        let (qx, qy) = (x * cos - y * sin, x * sin + y * cos);
        // Photo mm (from its top-left corner) → photo pixels.
        let u_ = (qx - pan.off_x + sw / 2.0) / sw * iw - 0.5;
        let v_ = (qy - pan.off_y + sh / 2.0) / sh * ih - 0.5;
        *px = bilinear(&img, u_, v_);
    }
    let out = crate::pdf::convert_to_srgb(image::DynamicImage::ImageRgb8(out), decoded.icc_profile.as_deref());
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 92).encode_image(&out.to_rgb8()).ok()?;
    Some(jpeg)
}

/// Bilinear sample at pixel coordinates (centres at integers), clamped to the edge.
fn bilinear(img: &image::RgbImage, x: f32, y: f32) -> image::Rgb<u8> {
    let (w, h) = (img.width() as i64, img.height() as i64);
    let (x, y) = (x.clamp(0.0, (w - 1) as f32), y.clamp(0.0, (h - 1) as f32));
    let (x0, y0) = (x.floor() as i64, y.floor() as i64);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (fx, fy) = (x - x0 as f32, y - y0 as f32);
    let p = |x: i64, y: i64| img.get_pixel(x as u32, y as u32).0;
    let (a, b, c, d) = (p(x0, y0), p(x1, y0), p(x0, y1), p(x1, y1));
    image::Rgb(std::array::from_fn(|k| {
        let top = a[k] as f32 * (1.0 - fx) + b[k] as f32 * fx;
        let bot = c[k] as f32 * (1.0 - fx) + d[k] as f32 * fx;
        (top * (1.0 - fy) + bot * fy).round() as u8
    }))
}

/// Render a baked CEWE photo: `render_json` is a file's `render` from
/// `export_cewe_mcf`, `bytes` the photo (a HEIC already as a JPEG). Returns
/// the JPEG, empty when the photo can't be decoded.
#[wasm_bindgen]
pub fn cewe_render_photo(render_json: &str, bytes: &[u8]) -> Vec<u8> {
    serde_json::from_str::<CeweRender>(render_json).ok()
        .and_then(|r| render_photo(&r, bytes))
        .unwrap_or_default()
}

/// A baseline JPEG of one colour, written directly: every 8 × 8 block
/// holds only its DC coefficient (quantiser 1, so the colour is exact to
/// 1/8 of a level), and every block after the first repeats it, which costs
/// 3 bits per block and component. Fast and small even at poster size.
pub fn solid_jpeg((r, g, b): (u8, u8, u8), w: u32, h: u32) -> Vec<u8> {
    let (w, h) = (w.clamp(1, 65535), h.clamp(1, 65535));
    let (rf, gf, bf) = (r as f32, g as f32, b as f32);
    let ycc = [
        0.299 * rf + 0.587 * gf + 0.114 * bf,
        128.0 - 0.168_736 * rf - 0.331_264 * gf + 0.5 * bf,
        128.0 + 0.5 * rf - 0.418_688 * gf - 0.081_312 * bf,
    ];
    // An 8 × 8 block of level v has DC 8·(v − 128).
    let dc = ycc.map(|v| (8.0 * (v.clamp(0.0, 255.0) - 128.0)).round() as i32);

    let mut o = vec![0xFF, 0xD8];
    o.extend([0xFF, 0xE0, 0, 16, b'J', b'F', b'I', b'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    o.extend([0xFF, 0xDB, 0, 67, 0]);
    o.extend([1u8; 64]);
    o.extend([0xFF, 0xC0, 0, 17, 8, (h >> 8) as u8, h as u8, (w >> 8) as u8, w as u8, 3,
              1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
    // DC table 0: the standard luminance table (categories 0–11); AC table
    // 0: only end-of-block, code "0".
    const DC_BITS: [u8; 16] = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
    o.extend([0xFF, 0xC4, 0, 2 + 17 + 12 + 17 + 1, 0x00]);
    o.extend(DC_BITS);
    o.extend(0..12u8);
    o.push(0x10);
    o.extend([1u8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    o.push(0x00);
    o.extend([0xFF, 0xDA, 0, 12, 3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0]);

    // Canonical codes of the DC table: (code, length) by category.
    let mut dc_codes = [(0u32, 0u32); 12];
    let (mut code, mut sym) = (0u32, 0usize);
    for (len, &n) in DC_BITS.iter().enumerate() {
        for _ in 0..n { dc_codes[sym] = (code, len as u32 + 1); code += 1; sym += 1; }
        code <<= 1;
    }
    // Bits, most significant first; a 0xFF byte is followed by a stuffed 0.
    struct Bits { acc: u64, n: u32 }
    impl Bits {
        fn put(&mut self, o: &mut Vec<u8>, bits: u32, len: u32) {
            self.acc = (self.acc << len) | bits as u64;
            self.n += len;
            while self.n >= 8 {
                self.n -= 8;
                let byte = (self.acc >> self.n) as u8;
                o.push(byte);
                if byte == 0xFF { o.push(0); }
            }
            self.acc &= (1u64 << self.n) - 1;
        }
    }
    let mut bits = Bits { acc: 0, n: 0 };
    let mcus = w.div_ceil(8) as u64 * h.div_ceil(8) as u64;
    for i in 0..mcus {
        for &d in &dc {
            let diff = if i == 0 { d } else { 0 };
            let cat = 32 - diff.unsigned_abs().leading_zeros();
            let (c, l) = dc_codes[cat as usize];
            bits.put(&mut o, c, l);
            if cat > 0 {
                let extra = if diff >= 0 { diff as u32 } else { (diff - 1) as u32 & ((1 << cat) - 1) };
                bits.put(&mut o, extra, cat);
            }
            bits.put(&mut o, 0, 1); // end of block
        }
    }
    // Pad the last byte with ones.
    let pad = (8 - bits.n % 8) % 8;
    if pad > 0 { bits.put(&mut o, (1 << pad) - 1, pad); }
    o.extend([0xFF, 0xD9]);
    o
}

/// The JPEG of a `CeweFill` ("#rrggbb", px size).
#[wasm_bindgen]
pub fn cewe_render_fill(color: &str, px_w: u32, px_h: u32) -> Vec<u8> {
    solid_jpeg(parse_hex_color(color).unwrap_or(WHITE), px_w, px_h)
}

fn position_xml(x: f32, y: f32, w: f32, h: f32, rotation_cw: f32, z: u32) -> String {
    format!(r#"<position height="{}" left="{}" rotation="{}" top="{}" width="{}" zposition="{}"/>"#,
        num(u(h)), num(u(x)), num(rotation_cw.rem_euclid(360.0)), num(u(y)), num(u(w)), z)
}

/// `<decoration>` for a frame's box model (border, corners, shadow, opacity).
/// `scale` maps our mm lengths to the product's.
fn decoration_xml(bm: &BoxModel, scale: f32, warn: &mut Warnings) -> String {
    let mut inner = String::new();
    let b = &bm.border;
    if b.any_nonzero() {
        let (t, r, bo, l) = b.side_widths();
        let w = t.max(r).max(bo).max(l);
        if [t, r, bo, l].iter().any(|s| (s - w).abs() > 0.01) {
            warn.add("CEWE borders have one width: uneven borders use their widest side");
        }
        let pos = match b.position {
            BorderPosition::Centered => "centered",
            BorderPosition::Inner => "inside",
            BorderPosition::Outer => "outside",
        };
        let _ = write!(inner, r#"<border applySpotColor="0" color="{}" enabled="1" gap="0" position="{}" width="{}"/>"#,
            argb(&b.color, 1.0), pos, num(u(w * scale)));
    }
    let (tl, tr, br, bl) = b.corner_radii();
    if [tl, tr, br, bl].iter().any(|&r| r > 0.0) {
        inner.push_str(r#"<corners enabled="yes">"#);
        for (where_, r) in [("top-left", tl), ("top-right", tr), ("bottom-right", br), ("bottom-left", bl)] {
            let (len, shape) = if r > 0.0 { (num(u(r * scale)), "convex") } else { ("0".into(), "default") };
            let _ = write!(inner, r#"<corner length="{len}" shape="{shape}" where="{where_}"/>"#);
        }
        inner.push_str("</corners>");
    }
    let s = &bm.shadow;
    if s.opacity > 0.0 && (s.distance > 0.0 || s.blur > 0.0) {
        if parse_hex_color(&s.color).is_some_and(|c| c != BLACK) {
            warn.add("CEWE shadows are black: coloured shadows were made black");
        }
        // Ours: light direction CCW from 3 o'clock, shadow the opposite way.
        // CEWE: the shadow falls toward (cos(θ−90°), sin(θ−90°)) in page
        // coordinates (y down) — so θ = 270° − ours.
        let angle = (270.0 - s.angle).rem_euclid(360.0);
        let _ = write!(inner, r#"<shadow shadowAngle="{}" shadowBlurNew="{}" shadowDistance="{}" shadowEnabled="1" shadowIntensity="{}" shadowWidthInMM="0"/>"#,
            num(angle), num(u(s.blur * scale)), num(u(s.distance * scale)),
            ((s.opacity * 255.0).round() as u32).clamp(1, 255));
    }
    let alpha = if bm.opacity < 0.999 { format!(r#" alpha="{}""#, num(bm.opacity.clamp(0.0, 1.0))) } else { String::new() };
    if inner.is_empty() { format!("<decoration{alpha}/>") } else { format!("<decoration{alpha}>{inner}</decoration>") }
}

/// Qt rich text for a text element, as CEWE stores it.
fn text_html(t: &TextElement, family: &str, size_pt: f32) -> String {
    let st = &t.style;
    let align = match t.align.as_str() { "center" => "center", "right" => "right", _ => "left" };
    let weight = if st.bold { 700 } else { 400 };
    let style = if st.italic { "italic" } else { "normal" };
    let deco = if st.underline { " text-decoration: underline;" } else { "" };
    let color = {
        let (r, g, b) = parse_hex_color(&st.color).unwrap_or(BLACK);
        format!("#{r:02x}{g:02x}{b:02x}")
    };
    let fam = esc(family);
    let size = num(size_pt);
    let line_h = (t.line_height * 100.0).round() as i32;
    let mut s = format!(
        "<!DOCTYPE HTML PUBLIC \"-//W3C//DTD HTML 4.0//EN\" \"http://www.w3.org/TR/REC-html40/strict.dtd\"><html><head><meta name=\"qrichtext\" content=\"1\" /><style type=\"text/css\">p, li {{ white-space: pre-wrap; }}</style></head>\
<body style=\" font-family:'{fam}'; font-size:{size}pt; font-weight:{weight}; font-style:{style}; letter-spacing:0px;\">\
<table style=\"-qt-table-type: root; margin-top:0px; margin-bottom:0px; margin-left:0px; margin-right:0px;\"><tr><td style=\"border: none;\">");
    for line in t.content.split('\n') {
        let _ = write!(s, "<p align=\"{align}\" style=\" margin-top:0px; margin-bottom:0px; margin-left:0px; margin-right:0px; -qt-block-indent:0; text-indent:0px; line-height:{line_h}%;\">");
        if line.is_empty() {
            s.push_str("<br />");
        } else {
            let _ = write!(s, "<span style=\" font-family:'{fam}'; font-size:{size}pt; font-weight:{weight}; font-style:{style};{deco} color:{color};\">{}</span>", esc(line));
        }
        s.push_str("</p>");
    }
    s.push_str("</td></tr></table></body></html>");
    // Never end the CDATA early (esc() already turned '>' into '&gt;').
    s.replace("]]>", "]]&gt;")
}

fn text_area(t: &TextElement, pl: &Placement, ctx: &mut Ctx, z: u32) -> String {
    let l = crate::text_layout::layout_text(t, ctx.fonts);
    let (cx, cy) = (t.x_mm + l.w_mm / 2.0, t.y_mm + l.h_mm / 2.0);
    let (sx, sy) = (pl.x.slope_at(cx), pl.y.slope_at(cy));
    let k = sx.min(sy);
    let size_pt = t.style.font_size_pt * k;
    // Room for CEWE's own font metrics: a fixed width keeps its (scaled)
    // width; point text gets 10 % + one em so it does not wrap.
    let em = size_pt * 25.4 / 72.0;
    let w = if t.width_mm > 0.0 { t.width_mm * sx } else { l.w_mm * k * 1.1 + em };
    let h = l.h_mm * k * 1.15 + em * 0.3;
    let x0 = pl.x.lerp(t.x_mm);
    let x1 = pl.x.lerp(t.x_mm + l.w_mm);
    let x = match t.align.as_str() {
        "center" => (x0 + x1) / 2.0 - w / 2.0,
        "right" => x1 - w,
        _ => x0,
    };
    let y = pl.y.lerp(cy) - h / 2.0;
    let st = &t.style;
    let h_align = match t.align.as_str() { "center" => "ALIGNHCENTER", "right" => "ALIGNRIGHT", _ => "ALIGNLEFT" };
    // Qt 6 QFont::toString(): family, size, pixel size, style hint, weight,
    // style (italic), underline, strike out, fixed pitch, ….
    let font = format!("{},{},-1,5,{},{},{},0,0,0,0,0,0,0,0,1",
        st.font_family, num(size_pt), if st.bold { 700 } else { 400 }, st.italic as u8, st.underline as u8);
    format!(
        r##"<area areatype="textarea">{}<decoration/><text applySpotColor="0" areaTextType="content"><![CDATA[{}]]><outline width="0"/><textFormat Alignment="ALIGNTOP,{}" IndentMargin="0" VerticalIndentMargin="0" backgroundColor="#00000000" font="{}" foregroundColor="{}" hasOutline="0" hyphenation="0" letterSpacing="0" lineHeight="{}"/></text></area>"##,
        position_xml(x, y, w, h, -t.rotation_deg, z),
        text_html(t, &st.font_family, size_pt), h_align, esc(&font), argb(&st.color, 1.0),
        (t.line_height * 100.0).round() as i32)
}

/// An image area showing photo file `name` through `cutout` (left, top, scale).
fn image_area_xml(position: &str, decoration: &str, name: &str, (cl, ct, cs): (f32, f32, f32)) -> String {
    format!(r#"<area areatype="imagearea">{position}{decoration}<image filename="safecontainer:/{}" useABK="0"><cutout left="{}" scale="{}" top="{}"/></image></area>"#,
        esc(name), num(cl), num(cs), num(ct))
}

/// A colour shown as a photo (see `CeweFill`): an image area of `color`
/// over the CEWE rect `q` at `position`.
fn fill_area_xml(ctx: &mut Ctx, color: &str, q: Span4, position: &str, decoration: &str) -> String {
    let (name, cut) = ctx.fill(color, q.2 - q.0, q.3 - q.1);
    image_area_xml(position, decoration, &name, cut)
}

/// A page background (`imagebackgroundarea`) showing `name` through `cutout`;
/// `pos` is CEWE's page side (LEFT_OR_TOP, RIGHT_OR_BOTTOM or BUNDLE).
fn background_area_xml(position: &str, opacity: f32, pos: &str, name: &str, (cl, ct, cs): (f32, f32, f32)) -> String {
    let alpha = if opacity < 0.999 { format!(r#" alpha="{}""#, num(opacity)) } else { String::new() };
    format!(r#"<area areatype="imagebackgroundarea">{position}<decoration{alpha}/><imagebackground backgroundPosition="{pos}" filename="safecontainer:/{}" useABK="0"><cutout left="{}" scale="{}" top="{}"/></imagebackground></area>"#,
        esc(name), num(cl), num(cs), num(ct))
}

/// What a page shows under its frames, in CEWE coordinates, as
/// `spread_areas` writes it: per page its colour (white without one), then
/// its background photo. A background border is rebuilt from these.
enum PagePiece {
    Colour { x: (f32, f32), color: String },
    Photo { x: (f32, f32), name: String, cutout: (f32, f32, f32), opacity: f32 },
}

/// A CEWE-space rectangle: x0, y0, x1, y1.
type Span4 = (f32, f32, f32, f32);

fn intersect4(a: Span4, b: Span4) -> Option<Span4> {
    let r = (a.0.max(b.0), a.1.max(b.1), a.2.min(b.2), a.3.min(b.3));
    (r.2 > r.0 + 1e-4 && r.3 > r.1 + 1e-4).then_some(r)
}

/// Decoration of one piece of a split frame: corner radii (ours, mm, TL TR
/// BR BL), an optional shadow and opacity; no border.
fn piece_decoration(radii: [f32; 4], shadow: Option<&crate::layout::Shadow>, opacity: f32,
                    scale: f32, warn: &mut Warnings) -> String {
    let mut bm = BoxModel { opacity, ..BoxModel::default() };
    let b = &mut bm.border;
    [b.radius_tl, b.radius_tr, b.radius_br, b.radius_bl] = radii;
    if let Some(s) = shadow { bm.shadow = s.clone(); }
    decoration_xml(&bm, scale, warn)
}

/// All areas of one of our spreads, placed by `pl`. `halves` are the CEWE
/// x ranges of the spread's left/right page (cover: back/front) incl. bleed.
fn spread_areas(doc: &PhotobookDocument, spread: &Spread, spread_idx: usize, pl: &Placement,
                halves: [(f32, f32); 2], ctx: &mut Ctx) -> Vec<Area> {
    let mut areas = Vec::new();
    let (y0, y1) = (pl.y.lo, pl.y.hi);
    let single = spread.kind.is_single_page();
    let span_x = |span: BgSpan| match span {
        BgSpan::Left => halves[0],
        BgSpan::Right => halves[1],
        BgSpan::Spread => (halves[0].0, halves[1].1),
    };

    // Page colours (`bg_fills_mm`: one per page, one on a single-page
    // spread) and background photos, on the page's CEWE range; never on an
    // endpaper blank. A colour is a background area showing a solid-colour
    // photo, so it can't also be a page's background photo: a colour under
    // an opaque background photo is left out (it doesn't show), and a
    // translucent photo over a colour becomes an ordinary image area.
    let fills: Vec<_> = doc.bg_fills_mm(spread_idx, doc.bleed_mm).into_iter().filter(|f| f.printed).collect();
    let page_pos = |span: BgSpan| match span {
        _ if single => "BUNDLE",
        BgSpan::Left => "LEFT_OR_TOP",
        BgSpan::Right => "RIGHT_OR_BOTTOM",
        BgSpan::Spread => "BUNDLE",
    };
    // Background photos: (span, file, cutout, opacity).
    let mut photos = Vec::new();
    for bg in &spread.bg_images {
        if bg.image.image_id.is_none() || bg.opacity <= 0.0 || doc.bg_on_endpaper(spread_idx, bg.span) { continue }
        let span = if single { BgSpan::Spread } else { spread.normalize_bg_span(bg.span) };
        let (a, b) = span_x(span);
        let Some((name, cut)) = ctx.photo(&bg.image, b - a, y1 - y0) else { continue };
        photos.push((span, name, cut, bg.opacity));
    }
    let covers = |photo: BgSpan, page: BgSpan| photo == BgSpan::Spread || photo == page;
    let mut over_colour = vec![false; photos.len()];
    for fill in &fills {
        if parse_hex_color(&fill.color).unwrap_or(WHITE) == WHITE { continue } // CEWE's default paper
        let under: Vec<usize> = (0..photos.len()).filter(|&i| covers(photos[i].0, fill.span)).collect();
        if under.iter().any(|&i| photos[i].3 >= 0.999) { continue }
        for &i in &under { over_colour[i] = true; }
        let (a, b) = span_x(fill.span);
        let z = 1 + areas.len() as u32;
        let (name, cut) = ctx.fill(&fill.color, b - a, y1 - y0);
        areas.push(Area { z, xml: background_area_xml(&position_xml(a, y0, b - a, y1 - y0, 0.0, z), 1.0, page_pos(fill.span), &name, cut) });
    }
    let mut page: Vec<PagePiece> = (if single { vec![BgSpan::Spread] } else { vec![BgSpan::Left, BgSpan::Right] })
        .into_iter().map(|span| PagePiece::Colour {
            x: span_x(span),
            color: fills.iter().find(|f| f.span == span).map_or_else(|| "#ffffff".to_string(), |f| f.color.clone()),
        }).collect();
    for ((span, name, cut, opacity), over) in photos.into_iter().zip(over_colour) {
        let (a, b) = span_x(span);
        let z = 10 + areas.len() as u32;
        let position = position_xml(a, y0, b - a, y1 - y0, 0.0, z);
        let xml = if over {
            let alpha = if opacity < 0.999 { format!(r#" alpha="{}""#, num(opacity)) } else { String::new() };
            image_area_xml(&position, &format!("<decoration{alpha}/>"), &name, cut)
        } else {
            background_area_xml(&position, opacity, page_pos(span), &name, cut)
        };
        areas.push(Area { z, xml });
        page.push(PagePiece::Photo { x: (a, b), name, cutout: cut, opacity });
    }

    // Frames, lowest z first (as the PDF paints them).
    let ph = doc.page_size.height_mm;
    let mut frames: Vec<(i32, u32, Rect)> = resolve_frames_mm(&spread.layout, pl.layout_w, ph, doc.bleed_mm)
        .into_iter()
        .filter_map(|(id, r)| Some((spread.layout.faces.get(&id)?.z_index, id, Rect::new(r.x + pl.layout_x, r.y, r.w, r.h))))
        .collect();
    frames.sort_by_key(|(z, id, _)| (*z, *id));
    let n_frames = frames.len() as u32;
    for (i, (_, face_id, r)) in frames.into_iter().enumerate() {
        let face = &spread.layout.faces[&face_id];
        let bm = &face.box_model;
        if r.x + r.w <= pl.printed.0 + SNAP_MM || r.x >= pl.printed.1 - SNAP_MM { continue }
        // Our rect (mm) → CEWE x0, y0, x1, y1, clipped at an endpaper's fold.
        let map = |q: Rect| -> Option<Span4> {
            let (x0, x1) = pl.x.span(q.x, q.x + q.w);
            let (x0, x1) = (x0.max(pl.clip.0), x1.min(pl.clip.1));
            let (y0, y1) = pl.y.span(q.y, q.y + q.h);
            (x1 > x0 && y1 > y0).then_some((x0, y0, x1, y1))
        };
        let Some(frame) = map(r) else { continue };
        let (x0, fy0, w, h) = (frame.0, frame.1, frame.2 - frame.0, frame.3 - frame.1);
        let scale = pl.x.slope_at(r.x + r.w / 2.0).min(pl.y.slope_at(r.y + r.h / 2.0));
        // Ten z slots per frame: its pieces when it is split (see below).
        let z = 100 + 10 * i as u32;
        let rot_cw = -bm.face_rotation_deg;
        let photo = ctx.photo(&face.image, w, h);

        // CEWE borders have one width and one colour. A border that shows the
        // page, or an uneven one round a photo, is built from pieces instead:
        // an underlay over the ring's outer shape (the border colour, or what
        // the page shows there), with the photo above it, borderless, over
        // the part of the frame the ring leaves.
        let b = &bm.border;
        let shapes = bm.shapes(r, 1.0);
        let (wt, wr, wb, wl) = b.side_widths();
        let uneven = [wr, wb, wl].iter().any(|s| (s - wt).abs() > 0.01);
        let split = shapes.border.filter(|_| b.background
            || (uneven && photo.is_some() && face.image.object_fit != ObjectFit::Contain && bm.opacity >= 0.999));
        let Some(ring) = split else {
            let image = photo.map_or_else(String::new, |(name, (cl, ct, cs))| format!(
                r#"<image filename="safecontainer:/{}" useABK="0"><cutout left="{}" scale="{}" top="{}"/></image>"#,
                esc(&name), num(cl), num(cs), num(ct)));
            let deco = decoration_xml(bm, scale, &mut ctx.warn);
            areas.push(Area { z, xml: format!(r#"<area areatype="imagearea">{}{deco}{image}</area>"#,
                position_xml(x0, fy0, w, h, rot_cw, z)) });
            continue;
        };

        // A piece's position: CEWE turns each area about its own centre, so
        // the piece's centre is turned about the frame's (as ours turns).
        let (fcx, fcy) = (x0 + w / 2.0, fy0 + h / 2.0);
        let (sin, cos) = rot_cw.to_radians().sin_cos();
        let place = |q: Span4, z: u32| {
            let (dx, dy) = ((q.0 + q.2) / 2.0 - fcx, (q.1 + q.3) / 2.0 - fcy);
            let (cx, cy) = (fcx + dx * cos - dy * sin, fcy + dx * sin + dy * cos);
            let (qw, qh) = (q.2 - q.0, q.3 - q.1);
            position_xml(cx - qw / 2.0, cy - qh / 2.0, qw, qh, rot_cw, z)
        };
        let Some(under) = map(ring.outer.rect()) else { continue };
        // A piece's rounded corners: those it shares with the underlay.
        let corners = |q: Span4| -> [f32; 4] {
            let at = |a: f32, b: f32| (a - b).abs() < 1e-3;
            let [tl, tr, br, bl] = ring.outer.radii;
            [(at(q.0, under.0) && at(q.1, under.1), tl), (at(q.2, under.2) && at(q.1, under.1), tr),
             (at(q.2, under.2) && at(q.3, under.3), br), (at(q.0, under.0) && at(q.3, under.3), bl)]
                .map(|(on, r)| if on { r } else { 0.0 })
        };
        let shadow = Some(&bm.shadow);
        // Each piece takes the next of the frame's z slots.
        let mut k = 0;
        let mut next_z = || { k += 1; z + k - 1 };
        let rotated = rot_cw.rem_euclid(360.0).min(360.0 - rot_cw.rem_euclid(360.0)) > 0.01;
        if !b.background {
            let deco = piece_decoration(ring.outer.radii, shadow, bm.opacity, scale, &mut ctx.warn);
            let zk = next_z();
            let xml = fill_area_xml(ctx, &b.color, under, &place(under, zk), &deco);
            areas.push(Area { z: zk, xml });
        } else if rotated {
            // A turned piece would turn the page's photo with it: one
            // colour, the page's under the frame's centre.
            let colour = page.iter().find_map(|p| match p {
                PagePiece::Colour { x, color } if fcx >= x.0 && fcx <= x.1 => Some(color.clone()),
                _ => None,
            }).unwrap_or_else(|| "#ffffff".to_string());
            let exact = page.iter().all(|p| match p {
                PagePiece::Colour { x, color } => *color == colour || intersect4(under, (x.0, y0, x.1, y1)).is_none(),
                PagePiece::Photo { x, .. } => intersect4(under, (x.0, y0, x.1, y1)).is_none(),
            });
            if !exact { ctx.warn.add("A rotated frame's background border shows the page colour only in CEWE"); }
            let deco = piece_decoration(ring.outer.radii, shadow, bm.opacity, scale, &mut ctx.warn);
            let zk = next_z();
            let xml = fill_area_xml(ctx, &colour, under, &place(under, zk), &deco);
            areas.push(Area { z: zk, xml });
        } else {
            // What the page shows under the ring: its colours (with the
            // shadow), then its background photo over the same rect.
            for p in &page {
                let x = match p { PagePiece::Colour { x, .. } | PagePiece::Photo { x, .. } => *x };
                let Some(q) = intersect4(under, (x.0, y0, x.1, y1)) else { continue };
                let zk = next_z();
                let xml = match p {
                    PagePiece::Colour { color, .. } => {
                        let deco = piece_decoration(corners(q), shadow, bm.opacity, scale, &mut ctx.warn);
                        fill_area_xml(ctx, color, q, &place(q, zk), &deco)
                    }
                    PagePiece::Photo { name, cutout: (cl, ct, cs), opacity, .. } => {
                        // The background's pixels stay put: shift the cutout
                        // by the piece's offset in the background's area.
                        let deco = piece_decoration(corners(q), None, opacity * bm.opacity, scale, &mut ctx.warn);
                        image_area_xml(&place(q, zk), &deco, name, (cl - u(q.0 - x.0), ct - u(q.1 - y0), *cs))
                    }
                };
                areas.push(Area { z: zk, xml });
            }
        }
        // The photo over what the ring leaves of the frame: the frame for an
        // outer ring, else the ring's inside. Its pixels stay where they were.
        let inside = if b.position == BorderPosition::Outer { shapes.clip } else { ring.inner };
        if let (Some((name, (cl, ct, cs))), Some(q)) = (photo, map(inside.rect()).filter(|_| !inside.is_empty())) {
            let deco = piece_decoration(inside.radii, None, bm.opacity, scale, &mut ctx.warn);
            let zk = next_z();
            areas.push(Area { z: zk, xml: image_area_xml(&place(q, zk), &deco, &name, (cl - u(q.0 - x0), ct - u(q.1 - fy0), cs)) });
        }
    }

    // Text, above everything (as in the editor).
    for (i, t) in spread.text_elements.iter().enumerate() {
        let l = crate::text_layout::layout_text(t, ctx.fonts);
        let cx = t.x_mm + l.w_mm / 2.0;
        if cx < pl.printed.0 || cx > pl.printed.1 { continue }
        if t.content.trim().is_empty() { continue }
        let z = (100 + 10 * n_frames).max(1000) + i as u32;
        let xml = text_area(t, pl, ctx, z);
        areas.push(Area { z, xml });
    }
    areas
}

// ---------------------------------------------------------------------------
// Book structure
// ---------------------------------------------------------------------------

/// Build the MCF for `doc` as the product in `req`.
pub fn build_mcf(doc: &PhotobookDocument, sizes: &HashMap<String, (u32, u32)>, fonts: &FontRegistry,
                 req: &CeweRequest) -> CeweExport {
    let p = &req.product;
    let mut ctx = Ctx { sizes, fonts, dpi: doc.print_dpi, names: HashMap::new(), taken: HashSet::new(),
                        files: Vec::new(), fills: Vec::new(), warn: Warnings::default() };

    let (pw, ph) = (doc.page_size.width_mm, doc.page_size.height_mm);
    let content: Vec<usize> = (0..doc.spreads.len()).filter(|&i| doc.spreads[i].kind == SpreadKind::Content).collect();
    let n = content.len() as u32;

    // CEWE bundle k shows pages (2k | 2k+1); bundle 0 is (inside cover | 1).
    // With endpapers our spreads are exactly those bundles (first spread's
    // left and last spread's right page are the inside covers). Without, a
    // spread is a pair of pages and CEWE's page 1 stays blank.
    let (bundles, needed): (Vec<u32>, u32) = if doc.endpapers && n >= 2 {
        let needed = 2 * (n - 1);
        let total = p.page_count_for(needed);
        // Padding goes before the last spread, which must end the book.
        let b = (0..n).map(|j| if j == n - 1 { total / 2 } else { j }).collect();
        (b, needed)
    } else {
        ((0..n).map(|j| j + 1).collect(), 2 * n + 2)
    };
    let pages = p.page_count_for(needed);
    if !doc.endpapers && n > 0 {
        ctx.warn.extra.push("CEWE's first page (opposite the inside cover) is left blank: turn on endpapers to design it.".into());
    }
    if pages > needed {
        ctx.warn.extra.push(format!("{} blank page{} added: this CEWE book has {} pages minimum, in steps of {}.",
            pages - needed, if pages - needed == 1 { "" } else { "s" }, p.min_pages, p.page_step));
    }
    if pages > p.max_pages {
        ctx.warn.extra.push(format!("The book has {} pages, more than this CEWE product's maximum of {}.", pages, p.max_pages));
    }
    if doc.page_numbers.is_some() {
        ctx.warn.extra.push("Page numbers are not exported: turn them on in CEWE (Page numbering).".into());
    }

    // --- Content bundles -----------------------------------------------------
    let (cpw, cph, cb) = (p.page_w, p.page_h, p.page_bleed);
    let y_page = Axis::new(vec![0.0, ph], vec![0.0, cph], -cb, cph + cb);
    let mut bundle_areas: HashMap<u32, Vec<Area>> = HashMap::new();
    for (j, &si) in content.iter().enumerate() {
        let spread = &doc.spreads[si];
        let (layout_x, layout_w, printed) = match doc.endpaper_side(si) {
            Some("left") => (pw, pw, (pw, 2.0 * pw + 1.0)),
            Some("right") => (0.0, pw, (-1.0, pw)),
            _ => (0.0, 2.0 * pw, (-1.0, 2.0 * pw + 1.0)),
        };
        // On an endpaper spread the printable page's layout reaches into its
        // fold-side bleed; in CEWE that would be the inside cover — stop at the fold.
        let clip = match doc.endpaper_side(si) {
            Some("left") => (cpw, f32::INFINITY),
            Some("right") => (f32::NEG_INFINITY, cpw),
            _ => (f32::NEG_INFINITY, f32::INFINITY),
        };
        let pl = Placement {
            x: Axis::new(vec![0.0, pw, 2.0 * pw], vec![0.0, cpw, 2.0 * cpw], -cb, 2.0 * cpw + cb),
            y: y_page.clone(), layout_x, layout_w, printed, clip,
        };
        let areas = spread_areas(doc, spread, si, &pl, [(-cb, cpw), (cpw, 2.0 * cpw + cb)], &mut ctx);
        bundle_areas.entry(bundles[j]).or_default().extend(areas);
    }

    // --- Cover --------------------------------------------------------------
    let spine = p.spine_mm(pages);
    let (cw, ch, cbx, cby) = (p.cover_w, p.cover_h, p.cover_bleed_x, p.cover_bleed_y);
    let cover_total = 2.0 * cw + spine;
    let y_cover = Axis::new(vec![0.0, ph], vec![0.0, ch], -cby, ch + cby);
    let back = (-cbx, cw + spine / 2.0);
    let front = (cw + spine / 2.0, cover_total + cbx);
    let mut cover_areas = Vec::new();
    for (si, spread) in doc.spreads.iter().enumerate() {
        let pl = match spread.kind {
            SpreadKind::Content => continue,
            SpreadKind::Cover => {
                let sp = doc.spine_mm();
                Placement {
                    x: Axis::new(vec![0.0, pw, pw + sp, 2.0 * pw + sp], vec![0.0, cw, cw + spine, cover_total], -cbx, cover_total + cbx),
                    y: y_cover.clone(), layout_x: 0.0, layout_w: 2.0 * pw + sp, printed: (-1.0, 2.0 * pw + sp + 1.0), clip: NO_CLIP,
                }
            }
            SpreadKind::CoverBack => Placement {
                x: Axis::new(vec![0.0, pw], vec![0.0, cw], -cbx, cw),
                y: y_cover.clone(), layout_x: 0.0, layout_w: pw, printed: (-1.0, pw + 1.0), clip: NO_CLIP,
            },
            SpreadKind::CoverFront => Placement {
                x: Axis::new(vec![0.0, pw], vec![cw + spine, cover_total], cw + spine, cover_total + cbx),
                y: y_cover.clone(), layout_x: 0.0, layout_w: pw, printed: (-1.0, pw + 1.0), clip: NO_CLIP,
            },
        };
        let halves = match spread.kind {
            SpreadKind::CoverBack => [(-cbx, cw), (cw, cw)],
            SpreadKind::CoverFront => [(cw + spine, cw + spine), (cw + spine, cover_total + cbx)],
            _ => [back, front],
        };
        // Keep the two single cover pages' areas apart in z.
        let base = if spread.kind == SpreadKind::CoverFront { 5000 } else { 0 };
        for mut a in spread_areas(doc, spread, si, &pl, halves, &mut ctx) {
            let z = a.z + base;
            a.xml = a.xml.replacen(&format!(r#"zposition="{}""#, a.z), &format!(r#"zposition="{z}""#), 1);
            a.z = z;
            cover_areas.push(a);
        }
    }

    // --- XML ----------------------------------------------------------------
    let mut x = String::new();
    let _ = writeln!(x, r#"<?xml version="1.0" encoding="UTF-8"?>"#);
    let _ = writeln!(x, r#"<fotobook art_id="{}" article_name="{}" externalProjectId="" folderID="{}" imagedir="{}" isDataMcf="0" productname="{}" startdatecalendarium="" useSpineLogo="0" version="4.0">"#,
        p.art_id, url_encode(&p.name), esc(&req.folder_id), esc(&req.image_dir), esc(&p.product));
    let _ = writeln!(x, r#"    <project createdWithHPSVersion="8.0.2" createdWithHPSVersionBuild="20241203" multiPurposeText="" projectID="{}" projectIDCreatedEpoch="{}"/>"#,
        esc(&req.project_id), req.epoch_secs);
    let _ = writeln!(x, r#"    <savingVersion compatibilityVersion="6.4.2" programversion="8.0.2" programversionBuild="20241203" savetime="{}"/>"#, esc(&req.save_time));
    let _ = writeln!(x, r#"    <articleConfig normalpages="{}" pagenaming="1" totalpages="{}"/>"#, pages, pages + 5);
    x.push_str("    <addOns/>\n    <extra>\n        <imageQuality version=\"1.2.5\"/>\n    </extra>\n");

    let bundle_size = |w: f32, h: f32| format!(r#"<bundlesize height="{}" width="{}"/>"#, num(u(h)), num(u(w)));
    let cover_size = bundle_size(cover_total, ch);
    let page_size = bundle_size(2.0 * cpw, cph);
    let write_page = |x: &mut String, typ: &str, nr: u32, size: &str, align: u32, areas: Option<&mut Vec<Area>>| {
        let _ = writeln!(x, r#"    <page designStyleID="0" pagenr="{nr}" rotation="0" type="{typ}">"#);
        let _ = writeln!(x, "        {size}");
        let _ = writeln!(x, r#"        <designElementIDs background="201"/>"#);
        let _ = writeln!(x, r#"        <background alignment="{align}" designElementId="201" rotation="0" type="1"/>"#);
        if let Some(areas) = areas {
            areas.sort_by_key(|a| a.z);
            // The XML carries the z the area was built with; write the paint
            // order instead (1, 2, … as CEWE saves it), so it agrees with the
            // order after the cover's offset and across merged spreads.
            for (i, a) in areas.iter().enumerate() {
                let xml = a.xml.replacen(&format!(r#"zposition="{}""#, a.z), &format!(r#"zposition="{}""#, i + 1), 1);
                let _ = writeln!(x, "        {xml}");
            }
        }
        x.push_str("    </page>\n");
    };
    write_page(&mut x, "fullcover", 0, &cover_size, 4, Some(&mut cover_areas));
    write_page(&mut x, "spine", 0, &cover_size, 4, None);
    write_page(&mut x, "fullcover", 0, &cover_size, 4, None);
    write_page(&mut x, "emptypage", 0, &page_size, 1, bundle_areas.get_mut(&0));
    for nr in 1..=pages {
        let areas = if nr % 2 == 0 { bundle_areas.get_mut(&(nr / 2)) } else { None };
        write_page(&mut x, "normalpage", nr, &page_size, if nr % 2 == 0 { 1 } else { 3 }, areas);
    }
    write_page(&mut x, "emptypage", 0, &page_size, 3, None);
    x.push_str("    <userfeedback></userfeedback>\n</fotobook>\n");

    let folder_id_xml = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<mcfkey folderID=\"{}\" padding=\"{}\"/>\n",
        esc(&req.folder_id), "a".repeat(74));

    CeweExport { mcf: x, folder_id_xml, files: ctx.files, fills: ctx.fills, warnings: ctx.warn.into_vec(), normal_pages: pages }
}

#[wasm_bindgen]
impl PhotobookEditor {
    /// Export the document as a CEWE project (see `cewe_export.rs`).
    /// `request_json` is a `CeweRequest`; returns a `CeweExport` as JSON, or
    /// `{"error": …}` for a malformed request.
    pub fn export_cewe_mcf(&self, request_json: &str) -> String {
        match serde_json::from_str::<CeweRequest>(request_json) {
            Ok(req) => serde_json::to_string(&build_mcf(&self.doc, &self.image_sizes, &self.fonts, &req))
                .unwrap_or_else(|e| format!(r#"{{"error":{:?}}}"#, e.to_string())),
            Err(e) => format!(r#"{{"error":{:?}}}"#, e.to_string()),
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn product() -> CeweProduct {
        CeweProduct {
            product: "ALB74".into(), art_id: 8594, name: "CEWE FOTOBUCH Groß Panorama".into(),
            page_w: 270.0, page_h: 205.0, page_bleed: 3.0, cover_w: 275.0, cover_h: 210.0,
            cover_bleed_x: 10.0, cover_bleed_y: 10.0, spine_base: 9.0, spine_block: 1.5,
            spine_per_block: 2, min_pages: 26, max_pages: 134, page_step: 4,
        }
    }

    pub(crate) fn request() -> CeweRequest {
        CeweRequest {
            product: product(), image_dir: "Book_mcf-Dateien".into(), folder_id: "fid".into(),
            project_id: "pid".into(), save_time: "2026-12-12 12:00".into(), epoch_secs: 0,
        }
    }

    #[test]
    fn spine_matches_cewe_saved_covers() {
        let p = product();
        // (pages, spine mm) of ALB74 covers saved by CEWE 7.0–8.0:
        // cover bundle width − 2 × cover width.
        for (pages, spine) in [(26, 9.0), (30, 9.0), (42, 12.0), (54, 13.5), (74, 18.0),
                               (86, 19.5), (90, 21.0), (94, 21.0), (102, 22.5)] {
            assert_eq!(p.spine_mm(pages), spine, "{pages} pages");
        }
    }

    #[test]
    fn page_counts_round_up_to_the_product_step() {
        let p = product();
        assert_eq!(p.page_count_for(2), 26);
        assert_eq!(p.page_count_for(26), 26);
        assert_eq!(p.page_count_for(27), 30);
        assert_eq!(p.page_count_for(30), 30);
    }

    #[test]
    fn axis_maps_trim_to_trim_and_snaps_into_bleed() {
        let a = Axis::new(vec![0.0, 297.0, 594.0], vec![0.0, 270.0, 540.0], -3.0, 543.0);
        assert_eq!(a.span(-3.0, 148.5), (-3.0, 135.0));
        let (l, r) = a.span(297.0, 597.0);
        assert!((l - 270.0).abs() < 1e-3 && r == 543.0);
    }

    #[test]
    fn file_names_are_flat_safe_and_unique() {
        let mut t = HashSet::new();
        assert_eq!(file_name_for("Trip/a.jpg", &mut t), "a.jpg");
        assert_eq!(file_name_for("Kyoto/A.JPG", &mut t), "A_2.JPG");
        assert_eq!(file_name_for("x/b?c.jpg", &mut t), "b_c.jpg");
        // HEIC photos are written as JPEGs; the new name stays unique.
        assert_eq!(file_name_for("iPhone/IMG_1.HEIC", &mut t), "IMG_1.jpg");
        assert_eq!(file_name_for("Other/IMG_1.heif", &mut t), "IMG_1_2.jpg");
        assert_eq!(file_name_for("100EOS5D/_07A9400.CR2", &mut t), "_07A9400.jpg");
        assert_eq!(file_name_for("R5/IMG_2.cr3", &mut t), "IMG_2.jpg");
    }

    #[test]
    fn cutout_covers_the_frame_like_the_pdf() {
        let sizes: HashMap<String, (u32, u32)> = [("p.jpg".to_string(), (4000, 3000))].into();
        let fonts = FontRegistry::new();
        let mut ctx = Ctx { sizes: &sizes, fonts: &fonts, dpi: 300.0, names: HashMap::new(), taken: HashSet::new(), files: vec![], fills: vec![], warn: Warnings::default() };
        let mut im = ImageContent { image_id: Some("p.jpg".into()), ..ImageContent::default() };
        // A square frame: the 4:3 photo covers it by height, centred.
        let (name, (l, t, s)) = ctx.photo(&im, 100.0, 100.0).unwrap();
        assert_eq!(name, "p.jpg");
        assert!((s * 3000.0 - 1000.0).abs() < 0.01);       // height fills 1000 units
        assert!((l - -(s * 4000.0 - 1000.0) / 2.0).abs() < 0.01);
        assert!(t.abs() < 0.01);
        // Pan right edge.
        im.pan_x = 1.0;
        let (_, (l2, _, _)) = ctx.photo(&im, 100.0, 100.0).unwrap();
        assert!((l2 - -(s * 4000.0 - 1000.0)).abs() < 0.01);
        assert_eq!(ctx.files.len(), 1, "one file per photo");
        assert!(ctx.files[0].render.is_none());
    }

    #[test]
    fn turned_mirrored_and_stretched_photos_are_baked() {
        let sizes: HashMap<String, (u32, u32)> = [("a/p.jpg".to_string(), (4000, 3000)), ("s.jpg".to_string(), (400, 300))].into();
        let fonts = FontRegistry::new();
        let mut ctx = Ctx { sizes: &sizes, fonts: &fonts, dpi: 300.0, names: HashMap::new(), taken: HashSet::new(), files: vec![], fills: vec![], warn: Warnings::default() };
        let turned = ImageContent { image_id: Some("a/p.jpg".into()), rotation_deg: 11.0, pan_x: 0.0, ..ImageContent::default() };
        let (name, (l, t, s)) = ctx.photo(&turned, 100.0, 50.0).unwrap();
        assert_eq!(name, "p_edit.jpg");
        let r = ctx.files[0].render.clone().expect("baked");
        // At 300 dpi, covering the frame 1:1.
        assert_eq!((r.px_w, r.px_h), (1181, 591));
        assert_eq!((l, t), (0.0, 0.0));
        assert!((s * r.px_w as f32 - 1000.0).abs() < 0.01);
        assert_eq!((r.rotation_deg, r.pan_x, r.w_mm, r.h_mm), (11.0, 0.0, 100.0, 50.0));
        // The same rendering again is the same file; another one is a new file.
        assert_eq!(ctx.photo(&turned, 100.0, 50.0).unwrap().0, "p_edit.jpg");
        let mirrored = ImageContent { flip_h: true, rotation_deg: 0.0, ..turned.clone() };
        assert_eq!(ctx.photo(&mirrored, 100.0, 50.0).unwrap().0, "p_edit_2.jpg");
        assert_eq!(ctx.files.len(), 2);
        // A small photo is rendered no finer than its own pixels.
        let small = ImageContent { image_id: Some("s.jpg".into()), flip_v: true, ..ImageContent::default() };
        ctx.photo(&small, 100.0, 75.0).unwrap();
        let r = ctx.files[2].render.clone().unwrap();
        assert_eq!((r.px_w, r.px_h), (400, 300));
        // Stretched: baked unturned; contained: the canvas ignores turns.
        let fill = ImageContent { object_fit: ObjectFit::Fill, rotation_deg: 30.0, ..small.clone() };
        ctx.photo(&fill, 100.0, 50.0).unwrap();
        let r = ctx.files[3].render.clone().unwrap();
        assert!(r.fill && r.rotation_deg == 0.0 && !r.flip_v);
        let contain = ImageContent { object_fit: ObjectFit::Contain, ..turned.clone() };
        assert_eq!(ctx.photo(&contain, 100.0, 50.0).unwrap().0, "p.jpg");
        assert!(ctx.warn.into_vec().is_empty(), "nothing left to warn about");
    }

    /// A 100 × 100 px PNG in quadrants: red, green / blue, white.
    fn quadrants() -> Vec<u8> {
        let img = image::RgbImage::from_fn(100, 100, |x, y| image::Rgb(match (x < 50, y < 50) {
            (true, true) => [255, 0, 0], (false, true) => [0, 255, 0],
            (true, false) => [0, 0, 255], (false, false) => [255, 255, 255],
        }));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        png
    }

    #[test]
    fn baked_photo_turns_and_mirrors_like_the_canvas() {
        let png = quadrants();
        let render = |rotation_deg: f32, flip_h: bool, flip_v: bool| {
            let r = CeweRender { w_mm: 50.0, h_mm: 50.0, pan_x: 0.5, pan_y: 0.5, scale: 1.0, rotation_deg,
                                 flip_h, flip_v, fill: false, px_w: 40, px_h: 40 };
            let img = image::load_from_memory(&render_photo(&r, &png).unwrap()).unwrap().to_rgb8();
            assert_eq!((img.width(), img.height()), (40, 40));
            // Colours at the quadrant centres: TL, TR, BL, BR.
            [(10, 10), (30, 10), (10, 30), (30, 30)].map(|(x, y)| {
                let p = img.get_pixel(x, y).0;
                match p.map(|c| c > 128) {
                    [true, false, false] => 'r', [false, true, false] => 'g',
                    [false, false, true] => 'b', [true, true, true] => 'w', _ => '?',
                }
            }).iter().collect::<String>()
        };
        assert_eq!(render(0.0, false, false), "rgbw");
        assert_eq!(render(0.0, true, false), "grwb");
        assert_eq!(render(0.0, false, true), "bwrg");
        // Counter-clockwise: the top right comes to the top left.
        assert_eq!(render(90.0, false, false), "gwrb");
        assert_eq!(render(180.0, false, false), "wbgr");
        // Turned, then mirrored about the frame (canvas: scale(flip) · rotate).
        assert_eq!(render(90.0, true, false), "wgbr");
    }

    #[test]
    fn shadow_direction_round_trips() {
        // Our default (light from top-left, shadow bottom-right) is CEWE's 135°.
        let mut bm = BoxModel::default();
        bm.shadow = crate::layout::Shadow { distance: 2.0, opacity: 0.5, ..bm.shadow };
        let xml = decoration_xml(&bm, 1.0, &mut Warnings::default());
        assert!(xml.contains(r#"shadowAngle="135""#), "{xml}");
        assert!(xml.contains(r#"shadowDistance="20""#), "{xml}");
    }

    #[test]
    fn book_structure_has_cewe_records() {
        let mut ed = PhotobookEditor::new(297.0, 210.0, 3.0);
        ed.set_endpapers(true);
        while ed.doc.spreads.iter().filter(|s| s.kind == SpreadKind::Content).count() < 3 {
            assert!(ed.add_page());
        }
        let doc = &ed.doc;
        let out = build_mcf(doc, &HashMap::new(), &FontRegistry::new(), &request());
        assert_eq!(out.normal_pages, 26);
        let types: Vec<&str> = out.mcf.lines().filter(|l| l.trim_start().starts_with("<page ")).map(|l| {
            let rest = &l[l.find(" type=\"").unwrap() + 7..];
            &rest[..rest.find('"').unwrap()]
        }).collect();
        assert_eq!(&types[..4], &["fullcover", "spine", "fullcover", "emptypage"]);
        assert_eq!(types.iter().filter(|t| **t == "normalpage").count(), 26);
        assert_eq!(*types.last().unwrap(), "emptypage");
        // The last spread's left page is the book's last page (pagenr 26).
        let last = out.mcf.find("pagenr=\"26\"").unwrap();
        assert!(out.mcf[last..].find("imagearea").unwrap() < out.mcf[last..].find("</page>").unwrap());
    }

    /// One `<area>` of an export, read back: type, position (left, top,
    /// width, height) and cutout (left, top, scale) in 0.1 mm, photo file,
    /// colour (ARGB) of a solid-colour fill file.
    #[derive(Debug)]
    struct ReadArea { kind: String, pos: [f32; 4], cut: Option<[f32; 3]>, file: Option<String>, color: Option<u32> }

    fn attr(s: &str, key: &str) -> Option<String> {
        let k = format!(" {key}=\"");
        let i = s.find(&k)? + k.len();
        Some(s[i..i + s[i..].find('"')?].to_string())
    }

    /// The areas of normal page `nr`, in paint order.
    fn page_areas(mcf: &str, nr: u32) -> Vec<ReadArea> {
        let start = mcf.find(&format!(r#"pagenr="{nr}" "#)).unwrap();
        let end = start + mcf[start..].find("</page>").unwrap();
        let f = |s: &str, k: &str| attr(s, k).unwrap().parse::<f32>().unwrap();
        mcf[start..end].split("<area ").skip(1).map(|a| {
            let a = format!(" {a}");
            let p = &a[a.find("<position").unwrap()..];
            ReadArea {
                kind: attr(&a, "areatype").unwrap(),
                pos: [f(p, "left"), f(p, "top"), f(p, "width"), f(p, "height")],
                cut: a.find("<cutout").map(|i| { let c = &a[i..]; [f(c, "left"), f(c, "top"), f(c, "scale")] }),
                file: attr(&a, "filename").map(|s| s.trim_start_matches("safecontainer:/").to_string()),
                color: attr(&a, "filename").and_then(|f| f.strip_prefix("safecontainer:/fill_")?.get(..6)
                    .and_then(|h| u32::from_str_radix(h, 16).ok())).map(|c| 0xFF00_0000 | c),
            }
        }).collect()
    }

    /// The fill JPEG decodes to its colour at its size.
    #[test]
    fn solid_jpeg_decodes_to_its_colour() {
        for (rgb, w, h) in [((255, 0, 0), 37, 21), ((12, 200, 99), 8, 8), ((255, 255, 255), 1, 1), ((0, 0, 0), 300, 17), ((128, 64, 250), 1000, 9)] {
            let jpeg = solid_jpeg(rgb, w, h);
            let img = image::load_from_memory_with_format(&jpeg, image::ImageFormat::Jpeg).unwrap().to_rgb8();
            assert_eq!((img.width(), img.height()), (w, h));
            for p in [img.get_pixel(0, 0), img.get_pixel(w - 1, h - 1), img.get_pixel(w / 2, h / 2)] {
                let d = p.0.iter().zip([rgb.0, rgb.1, rgb.2]).map(|(a, b)| (*a as i32 - b as i32).abs()).max().unwrap();
                assert!(d <= 2, "{rgb:?} decoded as {p:?}");
            }
        }
        // A3 at 300 dpi stays small.
        assert!(solid_jpeg((10, 20, 30), 4961, 3508).len() < 400_000);
    }

    /// CEWE draws text boxes above photos, so no colour is a text box: page
    /// colours are background areas and split borders' pieces image areas,
    /// all showing one fill file per colour, big enough for its largest use.
    #[test]
    fn colours_are_photos_not_text_boxes() {
        let (mut ed, si, left) = two_frames();
        ed.doc.spreads[si].left_bg = "#00ff00".into();
        border(&mut ed, si, left, [4.0, 2.0, 2.0, 4.0], BorderPosition::Outer, false);
        let sizes: HashMap<String, (u32, u32)> = [("p.jpg".to_string(), (4000, 3000))].into();
        let out = build_mcf(&ed.doc, &sizes, &FontRegistry::new(), &request());
        assert!(!out.mcf.contains("backgroundcolor"), "no coloured text box");
        let areas = page_areas(&out.mcf, 2);
        let page = areas.iter().find(|a| a.color == Some(0xFF00_FF00)).expect("green page");
        assert_eq!(page.kind, "imagebackgroundarea");
        assert!(out.mcf.contains(r#"backgroundPosition="LEFT_OR_TOP" filename="safecontainer:/fill_00ff00.jpg""#));
        let red = areas.iter().find(|a| a.color == Some(0xFFFF_0000)).expect("red underlay");
        assert_eq!(red.kind, "imagearea");
        let fill = out.fills.iter().find(|f| f.name == "fill_00ff00.jpg").unwrap();
        let cut = page.cut.unwrap();
        assert!(fill.px_w as f32 * cut[2] >= page.pos[2] && fill.px_h as f32 * cut[2] >= page.pos[3], "{fill:?} covers {page:?}");
        assert!((cut[2] - 254.0 / 300.0).abs() < 1e-3, "print resolution");
        assert_eq!(out.fills.len(), 2);
    }

    /// A colour under an opaque background photo is left out; under a
    /// translucent one it is the page background, the photo an image area.
    #[test]
    fn background_photo_over_a_page_colour() {
        use crate::page::BackgroundImage;
        for (opacity, colour, photo_kind) in [(1.0, false, "imagebackgroundarea"), (0.5, true, "imagearea")] {
            let (mut ed, si, _) = two_frames();
            let sp = &mut ed.doc.spreads[si];
            sp.left_bg = "#0000ff".into();
            let mut im = ImageContent::default();
            im.place("bg.jpg");
            sp.set_bg_image(BackgroundImage { span: BgSpan::Left, image: im, opacity });
            let sizes: HashMap<String, (u32, u32)> = [("p.jpg".to_string(), (4000, 3000)), ("bg.jpg".to_string(), (6000, 4000))].into();
            let out = build_mcf(&ed.doc, &sizes, &FontRegistry::new(), &request());
            let areas = page_areas(&out.mcf, 2);
            let blue = areas.iter().position(|a| a.color == Some(0xFF00_00FF));
            assert_eq!(blue.is_some(), colour, "opacity {opacity}");
            let bg = areas.iter().position(|a| a.file.as_deref() == Some("bg.jpg")).unwrap();
            assert_eq!(areas[bg].kind, photo_kind);
            if let Some(blue) = blue { assert!(blue < bg && areas[blue].kind == "imagebackgroundarea"); }
        }
    }

    fn close4(a: [f32; 4], b: [f32; 4]) -> bool { a.iter().zip(b).all(|(x, y)| (x - y).abs() < 0.05) }

    /// A book of the test product's page size (so CEWE positions equal
    /// ours) whose content spread holds two frames side by side, the left
    /// one 10 mm from the page edges and showing `p.jpg`. Returns the
    /// editor, the spread index and the left frame.
    fn two_frames() -> (PhotobookEditor, usize, crate::grid_layout::FaceId) {
        let mut ed = PhotobookEditor::new(270.0, 205.0, 3.0);
        let si = ed.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
        ed.doc.current_spread = si;
        ed.doc.current_spread_mut().layout = crate::grid_layout::GridLayout::new();
        let root = *ed.doc.current_spread().layout.faces.keys().next().unwrap();
        assert!(ed.split_face_at(root, "v", 0.5));
        let layout = &ed.doc.current_spread().layout;
        let left = *layout.faces.keys()
            .min_by(|a, b| layout.face_rect(**a).unwrap().0.total_cmp(&layout.face_rect(**b).unwrap().0)).unwrap();
        ed.select_face(left);
        ed.set_selection_outer_margins(r#"{"top":10,"right":null,"bottom":10,"left":10}"#);
        ed.doc.current_spread_mut().layout.faces.get_mut(&left).unwrap().image.place("p.jpg");
        (ed, si, left)
    }

    /// The left frame's rect (mm) and the export's areas on its page (2).
    fn export_left(ed: &PhotobookEditor, si: usize, left: crate::grid_layout::FaceId) -> (Rect, Vec<ReadArea>, Vec<String>) {
        let r = resolve_frames_mm(&ed.doc.spreads[si].layout, 540.0, 205.0, 3.0)
            .into_iter().find(|(id, _)| *id == left).unwrap().1;
        assert!(r.x > 5.0 && r.y > 5.0, "frame away from the page edges: {r:?}");
        let sizes: HashMap<String, (u32, u32)> = [("p.jpg".to_string(), (4000, 3000)), ("bg.jpg".to_string(), (6000, 4000))].into();
        let out = build_mcf(&ed.doc, &sizes, &FontRegistry::new(), &request());
        assert!(!out.mcf[out.mcf.find(r#"pagenr="2" "#).unwrap()..].split("</page>").next().unwrap().contains("<border "),
            "no native CEWE border on a split frame");
        (r, page_areas(&out.mcf, 2), out.warnings)
    }

    fn border(ed: &mut PhotobookEditor, si: usize, id: crate::grid_layout::FaceId, w: [f32; 4], pos: BorderPosition, background: bool) {
        let b = &mut ed.doc.spreads[si].layout.faces.get_mut(&id).unwrap().box_model.border;
        [b.width_top, b.width_right, b.width_bottom, b.width_left] = w;
        b.position = pos;
        b.color = "#ff0000".into();
        b.background = background;
    }

    /// An uneven coloured border (the margin tool's 4 / 2 / 2 / 4 mm) is an
    /// underlay of exactly the ring's outer rect under the borderless photo.
    #[test]
    fn uneven_border_is_an_underlay_under_the_photo() {
        let (mut ed, si, left) = two_frames();
        let (_, plain, _) = export_left(&ed, si, left);
        let plain_photo = plain.iter().find(|a| a.file.as_deref() == Some("p.jpg")).unwrap();
        border(&mut ed, si, left, [4.0, 2.0, 2.0, 4.0], BorderPosition::Outer, false);
        let (r, areas, warnings) = export_left(&ed, si, left);
        let under = areas.iter().position(|a| a.color == Some(0xFFFF_0000)).expect("red underlay");
        assert!(close4(areas[under].pos, [u(r.x - 4.0), u(r.y - 4.0), u(r.w + 6.0), u(r.h + 6.0)]), "{:?}", areas[under]);
        let photo = areas.iter().position(|a| a.file.as_deref() == Some("p.jpg")).unwrap();
        assert!(under < photo, "underlay below the photo");
        assert!(close4(areas[photo].pos, plain_photo.pos) && areas[photo].cut == plain_photo.cut, "photo unchanged");
        assert!(!warnings.iter().any(|w| w.contains("widest side")), "{warnings:?}");
    }

    /// An inner border shrinks the photo's area; its pixels stay in place.
    #[test]
    fn inner_border_keeps_the_photo_in_place() {
        let (mut ed, si, left) = two_frames();
        let (_, plain, _) = export_left(&ed, si, left);
        let p0 = plain.iter().find(|a| a.file.as_deref() == Some("p.jpg")).unwrap();
        border(&mut ed, si, left, [3.0, 1.0, 1.0, 1.0], BorderPosition::Inner, false);
        let (r, areas, _) = export_left(&ed, si, left);
        let p = areas.iter().find(|a| a.file.as_deref() == Some("p.jpg")).unwrap();
        assert!(close4(p.pos, [u(r.x + 1.0), u(r.y + 3.0), u(r.w - 2.0), u(r.h - 4.0)]), "{p:?}");
        let (c, c0) = (p.cut.unwrap(), p0.cut.unwrap());
        assert!((p.pos[0] + c[0] - (p0.pos[0] + c0[0])).abs() < 0.05 && (p.pos[1] + c[1] - (p0.pos[1] + c0[1])).abs() < 0.05);
        assert_eq!(c[2], c0[2]);
    }

    /// A background border is rebuilt from what the page shows under its
    /// ring: the page colours (split at the fold) and the background photo,
    /// whose pixels line up with the page's background area.
    #[test]
    fn background_border_shows_page_colour_and_background_photo() {
        let (mut ed, si, left) = two_frames();
        {
            use crate::page::BackgroundImage;
            let sp = &mut ed.doc.spreads[si];
            sp.left_bg = "#00ff00".into();
            let mut im = ImageContent::default();
            im.place("bg.jpg");
            sp.set_bg_image(BackgroundImage { span: BgSpan::Spread, image: im, opacity: 1.0 });
        }
        // 2 mm short of the fold, then a 6 mm ring to the right: over the
        // fold onto the (white) right page.
        ed.set_selection_outer_margins(r#"{"top":null,"right":2,"bottom":null,"left":null}"#);
        border(&mut ed, si, left, [0.0, 6.0, 0.0, 0.0], BorderPosition::Outer, true);
        let (r, areas, warnings) = export_left(&ed, si, left);
        assert!(r.x + r.w < 270.0 && r.x + r.w + 6.0 > 270.0, "ring crosses the fold: {r:?}");
        let (x0, x1, y, h) = (u(r.x), u(r.x + r.w + 6.0), u(r.y), u(r.h));
        let green = areas.iter().position(|a| a.color == Some(0xFF00_FF00) && a.pos[1] > 0.0).expect("green piece, not the page fill");
        assert!(close4(areas[green].pos, [x0, y, 2700.0 - x0, h]), "{:?}", areas[green]);
        let white = areas.iter().position(|a| a.color == Some(0xFFFF_FFFF)).expect("white piece");
        assert!(close4(areas[white].pos, [2700.0, y, x1 - 2700.0, h]), "{:?}", areas[white]);
        let bg = areas.iter().find(|a| a.kind == "imagebackgroundarea").unwrap();
        let piece = areas.iter().position(|a| a.kind == "imagearea" && a.file.as_deref() == Some("bg.jpg")).expect("photo piece");
        let (pp, pc, bc) = (areas[piece].pos, areas[piece].cut.unwrap(), bg.cut.unwrap());
        assert!(close4(pp, [x0, y, x1 - x0, h]), "{pp:?}");
        assert!((pp[0] + pc[0] - (bg.pos[0] + bc[0])).abs() < 0.05 && (pp[1] + pc[1] - (bg.pos[1] + bc[1])).abs() < 0.05,
            "background pixels line up");
        assert_eq!(pc[2], bc[2]);
        let photo = areas.iter().position(|a| a.file.as_deref() == Some("p.jpg")).unwrap();
        assert!(close4(areas[photo].pos, [x0, y, u(r.w), h]));
        assert!(green < piece && white < piece && piece < photo, "colours, background photo, then the photo");
        assert!(!warnings.iter().any(|w| w.contains("page colour")), "{warnings:?}");
    }
    /// Export a project file to a CEWE project folder, for checking the
    /// result in CEWE or with cewe2pdf. Env: `CEWE_PROJECT` (.photobook),
    /// `CEWE_PHOTOS` (folder the project's relative image ids are relative to;
    /// absolute ids, as the desktop app writes them, are read as they are),
    /// `CEWE_OUT` (output folder), optional `CEWE_ENRICH=1` (adds text,
    /// decorations, colours and background/cover photos to exercise them;
    /// needs `cover_back.jpg`, `cover_front.jpg` and `background.jpg` in
    /// `CEWE_PHOTOS`),
    /// `CEWE_ENDPAPERS=1`.
    #[test]
    #[ignore]
    fn export_cewe_project() {
        use crate::page::{BackgroundImage, TextStyle};
        let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
        let (project, photos, out) = (var("CEWE_PROJECT"), var("CEWE_PHOTOS"), var("CEWE_OUT"));
        let path = |id: &str| if std::path::Path::new(id).is_absolute() { id.to_string() } else { format!("{photos}/{id}") };
        let file: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&project).unwrap()).unwrap();
        let mut ed = PhotobookEditor::new(297.0, 210.0, 3.0);
        assert!(ed.load_state(&file["document"].to_string()));
        let fonts = concat!(env!("CARGO_MANIFEST_DIR"), "/../../web/fonts/");
        for (f, b, i) in [("Regular", false, false), ("Bold", true, false), ("Italic", false, true), ("BoldItalic", true, true)] {
            ed.register_font("Noto Sans", b, i, std::fs::read(format!("{fonts}NotoSans-{f}.ttf")).unwrap());
        }
        if std::env::var("CEWE_ENDPAPERS").is_ok() {
            ed.set_endpapers(true);
            while ed.doc.spreads.iter().filter(|s| s.kind == SpreadKind::Content).count() < 3 { ed.add_page(); }
        }
        if std::env::var("CEWE_ENRICH").is_ok() {
            let text = |id, x, y, content: &str, size, align: &str, color: &str| TextElement {
                id, content: content.into(), x_mm: x, y_mm: y,
                style: TextStyle { color: color.into(), bold: true, ..TextStyle::with_size(size) },
                rotation_deg: 0.0, align: align.into(), width_mm: 0.0, line_height: 1.2,
            };
            let pw = ed.doc.page_size.width_mm;
            let cover_w = ed.doc.spread_width_mm(&ed.doc.spreads[0]);
            let cover = &mut ed.doc.spreads[0];
            let ids: Vec<u32> = { let mut v: Vec<u32> = cover.layout.faces.keys().copied().collect(); v.sort(); v };
            cover.layout.faces.get_mut(&ids[0]).unwrap().image.place("cover_back.jpg");
            cover.layout.faces.get_mut(&ids[1]).unwrap().image.place("cover_front.jpg");
            cover.text_elements.push(text(9001, cover_w - pw / 2.0 - 40.0, 20.0, "Cover title", 40.0, "center", "#ffffff"));
            let content = ed.doc.spreads.iter().position(|s| s.kind == SpreadKind::Content).unwrap();
            let sp = &mut ed.doc.spreads[content];
            let mut ids: Vec<u32> = sp.layout.faces.keys().copied().collect();
            ids.sort();
            {
                let f = sp.layout.faces.get_mut(&ids[0]).unwrap();
                f.box_model.border.width_top = 3.0; f.box_model.border.width_right = 3.0;
                f.box_model.border.width_bottom = 3.0; f.box_model.border.width_left = 3.0;
                f.box_model.border.color = "#ffffff".into();
                f.box_model.border.position = BorderPosition::Inner;
            }
            if let Some(f) = ids.get(1).and_then(|id| sp.layout.faces.get_mut(id)) {
                f.box_model.border.radius_tl = 8.0; f.box_model.border.radius_tr = 8.0;
                f.box_model.border.radius_br = 8.0; f.box_model.border.radius_bl = 8.0;
            }
            if let Some(f) = ids.get(2).and_then(|id| sp.layout.faces.get_mut(id)) {
                f.box_model.face_rotation_deg = 6.0;
                f.box_model.shadow.distance = 3.0; f.box_model.shadow.blur = 2.0; f.box_model.shadow.opacity = 0.6;
            }
            if let Some(f) = ids.get(3).and_then(|id| sp.layout.faces.get_mut(id)) { f.box_model.opacity = 0.6; }
            sp.text_elements.push(text(9002, 20.0, 180.0, "Two lines\nof text", 28.0, "left", "#ffff00"));
            sp.text_elements.push(text(9003, 400.0, 10.0, "right aligned", 18.0, "right", "#000000"));
            // A plain spread after it: colour on the left, background photo on the right.
            ed.doc.current_spread = content;
            ed.add_page();
            let sp = &mut ed.doc.spreads[content + 1];
            sp.left_bg = "#d9534f".into();
            let mut im = ImageContent::default();
            im.place("background.jpg");
            sp.set_bg_image(BackgroundImage { span: BgSpan::Right, image: im, opacity: 1.0 });
            sp.text_elements.push(text(9004, 330.0, 90.0, "Background photo", 30.0, "center", "#000000"));
        }
        // Photos whose file is missing export as empty frames, in both outputs.
        let exists = |id: &Option<String>| id.as_deref().map_or(true, |id| std::path::Path::new(&path(id)).exists());
        let mut missing = 0;
        for s in &mut ed.doc.spreads {
            for f in s.layout.faces.values_mut() {
                if !exists(&f.image.image_id) { f.image.clear(); missing += 1; }
            }
            let before = s.bg_images.len();
            s.bg_images.retain(|b| exists(&b.image.image_id));
            missing += before - s.bg_images.len();
        }
        if missing > 0 { println!("{missing} photos missing, left empty"); }
        let mut sizes = HashMap::new();
        for s in &ed.doc.spreads {
            let ids = s.layout.faces.values().filter_map(|f| f.image.image_id.clone())
                .chain(s.bg_images.iter().filter_map(|b| b.image.image_id.clone()));
            for id in ids {
                // The oriented size, as the app registers it.
                let (w, h) = image::image_dimensions(path(&id)).unwrap();
                let turned = crate::pdf::exif_orientation(&std::fs::read(path(&id)).unwrap()) >= 5;
                sizes.insert(id, if turned { (h, w) } else { (w, h) });
            }
        }
        let name = std::path::Path::new(&project).file_stem().unwrap().to_string_lossy().to_string();
        let req = CeweRequest { image_dir: format!("{name}_mcf-Dateien"), ..request() };
        let res = build_mcf(&ed.doc, &sizes, &ed.fonts, &req);
        let dir = std::path::Path::new(&out).join(&req.image_dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(std::path::Path::new(&out).join(format!("{name}.mcf")), &res.mcf).unwrap();
        std::fs::write(dir.join("folderid.xml"), &res.folder_id_xml).unwrap();
        for f in &res.files {
            match &f.render {
                Some(r) => std::fs::write(dir.join(&f.name), render_photo(r, &std::fs::read(path(&f.image_id)).unwrap()).unwrap()).unwrap(),
                None => { std::fs::copy(path(&f.image_id), dir.join(&f.name)).unwrap(); }
            }
        }
        for f in &res.fills {
            std::fs::write(dir.join(&f.name), cewe_render_fill(&f.color, f.px_w, f.px_h)).unwrap();
        }
        println!("{} pages, {} photos, warnings: {:#?}", res.normal_pages, res.files.len(), res.warnings);
        // Our own PDF of the same document, to compare positions against.
        if let Ok(ref_pdf) = std::env::var("CEWE_REF_PDF") {
            use crate::pdf::{pdf_export_begin_with_bytes, pdf_export_finish, pdf_export_spread_one, ExportTarget};
            let mut reg = FontRegistry::new();
            for (f, b, i) in [("Regular", false, false), ("Bold", true, false), ("Italic", false, true), ("BoldItalic", true, true)] {
                reg.register("Noto Sans", b, i, std::fs::read(format!("{fonts}NotoSans-{f}.ttf")).unwrap());
            }
            let src = sizes.keys().map(|id| (id.clone(), std::fs::read(path(id)).unwrap())).collect();
            let mut state = pdf_export_begin_with_bytes(&ed.doc, src, reg, ExportTarget::All).unwrap();
            while state.next_job < state.jobs.len() { pdf_export_spread_one(&mut state, &ed.doc); }
            std::fs::write(ref_pdf, pdf_export_finish(state)).unwrap();
        }
    }
}
