use printpdf::{
    Color, IccProfile, IccProfileType, Image, ImageFilter,
    ImageXObject, IndirectFontRef, Line, Mm, OutputIntentDescription, PdfConformance,
    Px, PdfDocument, PdfDocumentReference, PdfLayerReference, Point, Rgb,
    ColorBits, ColorSpace, CurTransMat, Pt, XObjectRef,
    path,
};
use crate::layout::{BoxModel, RRect, Rect, Ring};
use crate::page::{BgSpan, PhotobookDocument, SpreadKind, TextElement};
use crate::font_registry::{font_key, FontRegistry};
use crate::text_layout::layout_text;
use crate::page_numbers::page_number_elements;
use crate::grid_resolver::resolve_frames_mm;
use crate::utils::{image_cover_factors, parse_hex_color, BLACK, WHITE};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Compact sRGB v2 ICC profile (CC0, see assets/README.txt), embedded as the
/// PDF/X-4 output intent so DeviceRGB content is interpreted as sRGB by the
/// print RIP. Tagged sRGB hand-off is the accepted standard for digital photo
/// printing; no client-side CMYK conversion is attempted.
const SRGB_ICC: &[u8] = include_bytes!("../assets/sRGB-v2-magic.icc");

// ---------------------------------------------------------------------------
// Wall-clock helper — js_sys::Date::now() in WASM, SystemTime otherwise
// ---------------------------------------------------------------------------

#[cfg(target_arch = "wasm32")]
fn now_ms() -> f64 { js_sys::Date::now() }

#[cfg(not(target_arch = "wasm32"))]
fn now_ms() -> f64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

// ---------------------------------------------------------------------------
// Per-spread phase timing — returned from pdf_export_spread_one
// ---------------------------------------------------------------------------

#[derive(Default, Serialize)]
pub(crate) struct SpreadTimes {
    pub decode_ms:   f64,
    pub crop_ms:     f64,
    pub resample_ms: f64,
    pub color_ms:    f64,
    pub encode_ms:   f64,
    pub image_count: u32,
}

/// Decoded image ready for cropping.
/// `orig_w`/`orig_h` are the full-resolution source dimensions — equal to
/// `img.width()`/`img.height()` for a full decode, smaller when a JPEG
/// scale-factor decode was used. All geometry computation uses these values
/// so that placement and crop math is independent of the chosen scale.
pub(crate) struct DecodedImage {
    pub(crate) img: image::DynamicImage,
    is_jpeg: bool,
    orig_w: u32,
    orig_h: u32,
    pub(crate) icc_profile: Option<Vec<u8>>,
}

// ---------------------------------------------------------------------------
// Export targets and page jobs
// ---------------------------------------------------------------------------

/// Which part of the document an export pass covers. Cover/Body allow the
/// frontend to produce the separate cover and interior PDFs print shops expect.
#[derive(Clone, Copy, PartialEq)]
pub enum ExportTarget {
    /// Every spread in one PDF (cover first).
    All,
    /// Cover spread only (with the wrap allowance applied).
    Cover,
    /// Interior spreads only.
    Body,
}

/// One output PDF page: a full spread, or one half of a spread when the
/// interior is exported as single pages (perfect binding).
pub(crate) struct PageJob {
    pub spread_idx: usize,
    /// Spread-space x of this page's trim-left edge (page width for the right
    /// half of a split spread, 0 otherwise).
    pub origin_x_mm: f32,
    /// Trim width of the output page.
    pub trim_w_mm: f32,
    /// Extra media allowance beyond the bleed on every side (hardcover wrap).
    pub wrap_mm: f32,
}

fn build_jobs(doc: &PhotobookDocument, target: ExportTarget) -> Vec<PageJob> {
    let page_w = doc.page_size.width_mm;
    let mut jobs = Vec::new();
    // Legacy path: a wraparound cover with cover-as-pages still set (documents
    // not yet normalized into CoverFront/CoverBack spreads). The back cover
    // becomes the LAST page of the file — held back until the end. Normalized
    // documents already store the back cover as the last spread.
    let mut back_cover: Option<PageJob> = None;

    for (i, spread) in doc.spreads.iter().enumerate() {
        let is_cover = spread.kind.is_cover();
        match target {
            ExportTarget::Cover if !is_cover => continue,
            ExportTarget::Body if is_cover => continue,
            _ => {}
        }
        let spread_w = doc.spread_width_mm(spread);
        if spread.kind == SpreadKind::Cover && doc.export_cover_pages {
            let wrap = doc.cover_wrap_mm.max(0.0);
            // Front cover is the right half of the cover spread (beyond the
            // spine, which shops in this mode generate themselves).
            jobs.push(PageJob { spread_idx: i, origin_x_mm: spread_w - page_w, trim_w_mm: page_w, wrap_mm: wrap });
            back_cover = Some(PageJob { spread_idx: i, origin_x_mm: 0.0, trim_w_mm: page_w, wrap_mm: wrap });
        } else if !is_cover && doc.export_body_pages {
            // Endpaper halves are non-printable and not part of the file —
            // shops that need blanks insert them in their own imposition.
            let endpaper_side = doc.endpaper_side(i);
            if endpaper_side != Some("left") {
                jobs.push(PageJob { spread_idx: i, origin_x_mm: 0.0,    trim_w_mm: page_w, wrap_mm: 0.0 });
            }
            if endpaper_side != Some("right") {
                jobs.push(PageJob { spread_idx: i, origin_x_mm: page_w, trim_w_mm: page_w, wrap_mm: 0.0 });
            }
        } else {
            jobs.push(PageJob {
                spread_idx: i,
                origin_x_mm: 0.0,
                trim_w_mm: spread_w,
                wrap_mm: if is_cover { doc.cover_wrap_mm.max(0.0) } else { 0.0 },
            });
        }
    }
    if let Some(back) = back_cover { jobs.push(back); }
    jobs
}

/// Number of pages in the full export (`ExportTarget::All`), which is also the
/// cover and body files of a split export added together. Print shops quote
/// by this count, so it comes from `build_jobs` and cannot drift from the PDF.
pub(crate) fn pdf_page_count(doc: &PhotobookDocument) -> u32 {
    build_jobs(doc, ExportTarget::All).len() as u32
}

/// Ids of the photos a page job may draw: its spread's frames and background
/// photos. A single-page job also lists the facing page's photos, which only
/// means they are read a page early.
fn job_image_ids<'a>(doc: &'a PhotobookDocument, job: &PageJob) -> Vec<&'a str> {
    let Some(spread) = doc.spreads.get(job.spread_idx) else { return Vec::new() };
    let mut ids: Vec<&str> = spread.images().filter_map(|i| i.image_id.as_deref()).collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}

// ---------------------------------------------------------------------------
// Staged export state
// ---------------------------------------------------------------------------

/// Mutable state shared across the three-phase stateful export:
/// `pdf_export_begin_with_bytes` → N × `pdf_export_spread_one` → `pdf_export_finish`.
/// Stored in `PhotobookEditor` so TypeScript can drive the loop with `await`
/// between spreads, allowing the browser to repaint the progress bar.
pub(crate) struct PdfExportState {
    pub pdf_doc:       PdfDocumentReference,
    pub layers:        Vec<PdfLayerReference>,
    /// Raw encoded image bytes, decoded on demand (keyed by image id). The
    /// caller may stage them all up front or page by page (see
    /// `pending_images`); each is dropped after the last job that draws it.
    pub(crate) image_src: HashMap<String, Vec<u8>>,
    /// Index of the last job that draws each image.
    last_use:          HashMap<String, usize>,
    /// Displayed full-size pixel dimensions, read from each image's header.
    dims:              HashMap<String, Option<(u32, u32)>>,
    /// Photos prepared by other workers, by (job, task index in `plan_tasks`).
    prepared:          HashMap<(usize, usize), Prepared>,
    /// Their preparation times, added to the next rendered page's.
    prep_times:        SpreadTimes,
    /// LRU cache of decoded images, bounded by `DECODED_IMAGE_BUDGET_BYTES`.
    decoded:           HashMap<String, DecodedImage>,
    decoded_order:     std::collections::VecDeque<String>,
    decoded_bytes:     usize,
    /// The editor's font registry (shared faces): text is laid out and
    /// embedded from the same bytes the canvas measured with.
    pub fonts:         FontRegistry,
    /// Faces already embedded in this PDF, by registry key.
    pub font_cache:    HashMap<String, IndirectFontRef>,
    pub bleed:         f32,
    pub ph:            f32,
    pub print_dpi:     f32,
    /// One entry per output PDF page (pre-allocated in the same order as `layers`).
    pub(crate) jobs:   Vec<PageJob>,
    pub next_job:      usize,
}

/// Budget for decoded (uncompressed) images held in memory during export.
/// Images are decoded lazily per spread and evicted LRU to stay under this.
const DECODED_IMAGE_BUDGET_BYTES: usize = 384 * 1024 * 1024;

impl PdfExportState {
    /// Ensure `id` is decoded at a resolution sufficient for `need_w × need_h`
    /// output pixels. For JPEG sources this picks the coarsest 1/N scale factor
    /// that still exceeds the needed dimensions, saving significant decode time.
    /// If a cached entry already has sufficient resolution it is reused as-is;
    /// if it is too small (image used at larger size on a later spread) it is
    /// evicted and re-decoded at the higher scale.
    fn ensure_decoded_scaled(&mut self, id: &str, need_w: u32, need_h: u32) {
        if let Some(cached) = self.decoded.get(id) {
            if cached.img.width() >= need_w && cached.img.height() >= need_h {
                self.touch_decoded(id);
                return;
            }
            // Cached version too small — evict before re-decoding at higher res.
            let sz = decoded_size_bytes(cached);
            self.decoded_bytes = self.decoded_bytes.saturating_sub(sz);
            self.decoded.remove(id);
            if let Some(pos) = self.decoded_order.iter().position(|x| x == id) {
                self.decoded_order.remove(pos);
            }
        }
        let Some(bytes) = self.image_src.get(id) else { return; };
        let Some(decoded) = decode_for(bytes, need_w, need_h) else { return; };
        let sz = decoded_size_bytes(&decoded);
        self.decoded.insert(id.to_string(), decoded);
        self.decoded_order.push_back(id.to_string());
        self.decoded_bytes += sz;
        self.evict_decoded();
    }

    fn touch_decoded(&mut self, id: &str) {
        if let Some(pos) = self.decoded_order.iter().position(|x| x == id) {
            if let Some(s) = self.decoded_order.remove(pos) {
                self.decoded_order.push_back(s);
            }
        }
    }

    /// Decoded size that prints `task` (see `need_px`), with the photo's
    /// dimensions read once from its header.
    fn print_need(&mut self, task: &PrepTask) -> (u32, u32) {
        let src = &self.image_src;
        let dims = *self.dims.entry(task.image_id.clone())
            .or_insert_with(|| src.get(&task.image_id).and_then(|b| source_dims(b)));
        task.need(dims)
    }

    /// The photo placements of every page of this export, by job: what
    /// preparation workers turn into ready image objects (`prepare_task`).
    pub(crate) fn all_tasks(&self, doc: &PhotobookDocument) -> Vec<Vec<PrepTask>> {
        self.jobs.iter()
            .map(|job| {
                let plan = plan_job(doc, job, self.bleed, self.ph);
                plan_tasks(&plan, self.ph, self.print_dpi).into_iter().map(|(_, t)| t).collect()
            })
            .collect()
    }

    /// Accept a photo placement prepared by another worker (`prepare_task`
    /// output) for task `task` of job `job`. Ignores malformed input; the
    /// placement is then prepared locally.
    pub(crate) fn stage_prepared(&mut self, job: usize, task: usize, bytes: Vec<u8>) {
        if job < self.next_job { return; }
        if let Some((prep, times)) = decode_prepared(bytes) {
            self.prepared.insert((job, task), prep);
            add_times(&mut self.prep_times, &times);
        }
    }

    /// Ids the next job draws that are not staged yet (empty when done).
    /// Placements already prepared by other workers need no source bytes.
    pub(crate) fn pending_images(&self, doc: &PhotobookDocument) -> Vec<String> {
        let Some(job) = self.jobs.get(self.next_job) else { return Vec::new() };
        let plan = plan_job(doc, job, self.bleed, self.ph);
        let mut ids: Vec<String> = plan_tasks(&plan, self.ph, self.print_dpi).into_iter()
            .enumerate()
            .filter(|(k, (_, t))| !self.prepared.contains_key(&(self.next_job, *k))
                && !self.image_src.contains_key(&t.image_id))
            .map(|(_, (_, t))| t.image_id)
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    /// Free the source bytes and decoded pixels of every image whose last
    /// job was `job`, so memory follows the pages in flight.
    fn release_after(&mut self, job: usize) {
        let done: Vec<String> = self.last_use.iter()
            .filter(|&(_, &last)| last <= job)
            .map(|(id, _)| id.clone())
            .collect();
        for id in done {
            self.last_use.remove(&id);
            self.image_src.remove(&id);
            self.dims.remove(&id);
            if let Some(d) = self.decoded.remove(&id) {
                self.decoded_bytes = self.decoded_bytes.saturating_sub(decoded_size_bytes(&d));
                self.decoded_order.retain(|x| *x != id);
            }
        }
    }

    fn evict_decoded(&mut self) {
        while self.decoded_bytes > DECODED_IMAGE_BUDGET_BYTES && self.decoded_order.len() > 1 {
            let Some(old) = self.decoded_order.pop_front() else { break; };
            if let Some(d) = self.decoded.remove(&old) {
                self.decoded_bytes = self.decoded_bytes.saturating_sub(decoded_size_bytes(&d));
            }
        }
    }
}

/// Phase 1 — allocate one PDF page per page job using pre-decoded byte maps.
/// Returns `None` only if the target selects no spreads (empty document).
pub(crate) fn pdf_export_begin_with_bytes(
    doc: &PhotobookDocument,
    image_src: HashMap<String, Vec<u8>>,
    fonts: FontRegistry,
    target: ExportTarget,
) -> Option<PdfExportState> {
    let jobs = build_jobs(doc, target);
    if jobs.is_empty() { return None; }

    let bleed     = doc.bleed_mm;
    let ph        = doc.page_size.height_mm;
    let print_dpi = doc.print_dpi;

    let title = match target {
        ExportTarget::All   => "Photobook",
        ExportTarget::Cover => "Photobook Cover",
        ExportTarget::Body  => "Photobook Body",
    };
    let page_dims = |job: &PageJob| {
        let b = bleed + job.wrap_mm;
        (Mm(job.trim_w_mm + 2.0 * b), Mm(ph + 2.0 * b))
    };

    let (first_w, first_h) = page_dims(&jobs[0]);
    let (pdf_doc, first_pi, first_li) = PdfDocument::new(title, first_w, first_h, "Layer 1");
    // PDF/X-4 with an sRGB output intent: all content stays DeviceRGB and the
    // embedded intent tells the press RIP to interpret it as sRGB.
    let pdf_doc = pdf_doc
        .with_conformance(PdfConformance::X4_2010_PDF_1_4)
        .with_creator("Photobook Editor")
        .with_producer("Photobook Editor")
        .with_target_icc_profile(
            IccProfile::new(SRGB_ICC.to_vec(), IccProfileType::Rgb)
                .with_alternate_profile(false)
                .with_range(false),
        )
        .with_output_intent(OutputIntentDescription {
            output_condition_identifier: "Custom".into(),
            output_condition: "sRGB digital printing".into(),
            registry_name: None,
            info: "sRGB IEC61966-2.1".into(),
        });
    pdf_doc.get_page(first_pi)
        .extend_with(page_box_extension(jobs[0].trim_w_mm, ph, bleed, jobs[0].wrap_mm));
    let mut layers = vec![pdf_doc.get_page(first_pi).get_layer(first_li)];

    for job in jobs.iter().skip(1) {
        let (w, h) = page_dims(job);
        let (pi, li) = pdf_doc.add_page(w, h, "Layer 1");
        pdf_doc.get_page(pi)
            .extend_with(page_box_extension(job.trim_w_mm, ph, bleed, job.wrap_mm));
        layers.push(pdf_doc.get_page(pi).get_layer(li));
    }

    let mut last_use = HashMap::new();
    for (i, job) in jobs.iter().enumerate() {
        for id in job_image_ids(doc, job) {
            last_use.insert(id.to_string(), i);
        }
    }

    Some(PdfExportState {
        pdf_doc,
        layers,
        image_src,
        last_use,
        dims: HashMap::new(),
        prepared: HashMap::new(),
        prep_times: SpreadTimes::default(),
        decoded: HashMap::new(),
        decoded_order: std::collections::VecDeque::new(),
        decoded_bytes: 0,
        fonts,
        font_cache: HashMap::new(),
        bleed,
        ph,
        print_dpi,
        jobs,
        next_job: 0,
    })
}

/// Geometry of one page job: what it prints and where, in page-media mm.
/// The renderer and the preparation tasks (`plan_tasks`) both derive from it,
/// so a photo prepared in another worker lands exactly where the local path
/// would put it.
struct JobPlan<'a> {
    spread: &'a crate::page::Spread,
    /// Media margin around the trim: bleed plus the cover wrap allowance.
    bleed: f32,
    total_w: f32,
    total_h: f32,
    origin_x: f32,
    trim_w: f32,
    /// Visible region in spread space (printable area ∩ this page's media).
    region: Rect,
    /// The page a single-page job prints, `None` for a whole spread.
    job_page: Option<BgSpan>,
    /// Frames in spread-mm space, lowest z first.
    rooms_mm: Vec<(u32, Rect)>,
    /// Background photos with their fitted and visible rects (page mm).
    backgrounds: Vec<(&'a crate::page::BackgroundImage, Rect, Rect)>,
}

fn plan_job<'a>(doc: &'a PhotobookDocument, job: &PageJob, base_bleed: f32, ph: f32) -> JobPlan<'a> {
    let (spread_idx, origin_x, trim_w) = (job.spread_idx, job.origin_x_mm, job.trim_w_mm);
    let spread   = &doc.spreads[spread_idx];
    let spread_w = doc.spread_width_mm(spread);
    let bleed    = base_bleed + job.wrap_mm;
    let total_w  = trim_w + 2.0 * bleed;
    let total_h  = ph + 2.0 * bleed;
    let page_w   = doc.page_size.width_mm;

    // The printable layout region for endpaper spreads.
    // layout_w: width passed to the resolver (one page for endpapers, full spread otherwise).
    // layout_offset_x: x offset to shift resolved frames into the printable half.
    let endpaper_side = doc.endpaper_side(spread_idx);
    let (layout_offset_x, layout_w) = doc.layout_window_mm(spread_idx);
    // Frames outside the region are skipped entirely — for split spreads the
    // other half's images are never decoded or encoded.
    let printable = Rect::new(layout_offset_x, 0.0, layout_w, ph);
    let window = Rect::new(origin_x - bleed, -bleed, trim_w + 2.0 * bleed, ph + 2.0 * bleed);
    let region = printable.intersect(&window)
        .unwrap_or(Rect::new(0.0, 0.0, 0.0, 0.0));

    // A single-page job on a two-page spread prints one page: its gutter-side
    // bleed continues that page's own background, never the facing page's.
    let job_page = (spread.kind == SpreadKind::Content && trim_w < spread_w - 0.01)
        .then(|| if origin_x < page_w * 0.5 { BgSpan::Left } else { BgSpan::Right });

    // Resolve frames against the printable page width, then shift into spread-mm space.
    let rooms_mm_raw = resolve_frames_mm(&spread.layout, layout_w, ph, bleed);
    // Sort by z_index so lower-z frames are painted first.
    let mut rooms_mm: Vec<_> = rooms_mm_raw.iter().map(|(id, r)| {
        (*id, Rect::new(r.x + layout_offset_x, r.y, r.w, r.h))
    }).collect();
    rooms_mm.sort_by_key(|(face_id, _)| {
        spread.layout.faces.get(face_id).map(|f| f.z_index).unwrap_or(0)
    });

    // Background photos: each is fitted to its page(s) incl. bleed. A spread
    // job clips Left/Right photos at the fold and never prints the endpaper's
    // blank page; a single-page job prints only its own page's photo (plus a
    // Spread one), over the whole media incl. the gutter bleed.
    let printed_x = match endpaper_side {
        Some("left")  => Rect::new(page_w, -bleed, spread_w - page_w + bleed, total_h),
        Some("right") => Rect::new(-bleed, -bleed, page_w + bleed, total_h),
        _             => Rect::new(-bleed, -bleed, spread_w + 2.0 * bleed, total_h),
    };
    let backgrounds = spread.bg_images.iter()
        .filter(|bg| bg.opacity > 0.0 && bg.image.image_id.is_some())
        .filter_map(|bg| {
            let rect = doc.bg_rect_mm(spread, bg.span, bleed);
            let shown = match job_page {
                Some(side) if bg.span != BgSpan::Spread && bg.span != side => return None,
                Some(_) => rect,
                None => doc.bg_clip_mm(spread, bg.span, bleed).intersect(&printed_x)?,
            };
            let visible = shown.intersect(&window)?;
            Some((bg, frame_page_rect(&rect, origin_x), frame_page_rect(&visible, origin_x)))
        })
        .collect();

    JobPlan {
        spread, bleed, total_w, total_h, origin_x, trim_w,
        region, job_page, rooms_mm, backgrounds,
    }
}

/// Where a prepared photo goes on its page.
#[derive(Clone, Copy)]
enum Slot {
    /// Index into `JobPlan::backgrounds`.
    Background(usize),
    /// Frame (face) id.
    Frame(u32),
}

/// One photo placement on a page, as plain data: everything `prepare_image`
/// needs besides the photo itself. Preparation workers receive these.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct PrepTask {
    pub image_id: String,
    /// Frame (or fitted background) rect and its visible part, page mm.
    frame: [f32; 4],
    visible: [f32; 4],
    bleed: f32,
    ph: f32,
    pan_x: f32,
    pan_y: f32,
    scale: f32,
    rotation_deg: f32,
    flip_h: bool,
    flip_v: bool,
    print_dpi: f32,
}

fn rect_arr(r: &Rect) -> [f32; 4] { [r.x, r.y, r.w, r.h] }
fn arr_rect(a: &[f32; 4]) -> Rect { Rect::new(a[0], a[1], a[2], a[3]) }

impl PrepTask {
    fn new(image_id: &str, frame: &Rect, visible: &Rect, bleed: f32, ph: f32,
           im: &crate::grid_layout::ImageContent, print_dpi: f32) -> Self {
        PrepTask {
            image_id: image_id.to_string(),
            frame: rect_arr(frame), visible: rect_arr(visible), bleed, ph,
            pan_x: im.pan_x, pan_y: im.pan_y, scale: im.scale, rotation_deg: im.rotation_deg,
            flip_h: im.flip_h, flip_v: im.flip_v, print_dpi,
        }
    }

    fn prepare(&self, decoded: &DecodedImage, times: &mut SpreadTimes) -> Option<Prepared> {
        prepare_image(
            decoded, &arr_rect(&self.frame), &arr_rect(&self.visible), self.bleed, self.ph,
            self.pan_x, self.pan_y, self.scale, self.rotation_deg, self.flip_h, self.flip_v,
            self.print_dpi, times,
        )
    }

    /// Decoded size that prints this placement (see `print_need`).
    fn need(&self, dims: Option<(u32, u32)>) -> (u32, u32) {
        need_px(dims, &arr_rect(&self.frame), self.scale, self.rotation_deg, self.print_dpi)
    }
}

/// The photo placements of a page in a fixed order: backgrounds, then the
/// visible frames that hold a photo, lowest z first.
fn plan_tasks(plan: &JobPlan, ph: f32, print_dpi: f32) -> Vec<(Slot, PrepTask)> {
    let mut tasks = Vec::new();
    for (i, (bg, rect, visible)) in plan.backgrounds.iter().enumerate() {
        let Some(id) = bg.image.image_id.as_deref() else { continue };
        tasks.push((Slot::Background(i), PrepTask::new(id, rect, visible, plan.bleed, ph, &bg.image, print_dpi)));
    }
    for (face_id, spread_rect) in &plan.rooms_mm {
        if spread_rect.intersect(&plan.region).is_none() { continue }
        let Some(face) = plan.spread.layout.faces.get(face_id) else { continue };
        let Some(id) = face.image.image_id.as_deref() else { continue };
        let fp = frame_page_rect(spread_rect, plan.origin_x);
        tasks.push((Slot::Frame(*face_id), PrepTask::new(id, &fp, &fp, plan.bleed, ph, &face.image, print_dpi)));
    }
    tasks
}

/// Paint the job's page background over the layer's current clip: white
/// paper, the page colours (`bg_fills_mm`, never on an endpaper blank), then
/// the background photos. A spread job paints each fill where it lies
/// (off-page parts are clipped away by the MediaBox); a single-page job
/// paints only its own page's colour, over its whole media incl. the gutter
/// bleed. Runs once under the frames, and again inside every background
/// border (`Border::background`), with that frame's `alpha`.
fn paint_page_background(
    layer: &PdfLayerReference,
    doc: &PhotobookDocument,
    spread_idx: usize,
    plan: &JobPlan,
    bg_prepared: &HashMap<usize, Prepared>,
    alpha: f32,
) {
    let (bleed, total_w, total_h) = (plan.bleed, plan.total_w, plan.total_h);
    let to_page_x = |spread_x: f32| spread_x - plan.origin_x + bleed;
    if alpha < 1.0 {
        layer.save_graphics_state();
        layer.set_fill_and_stroke_alpha(alpha, alpha);
    }
    layer.set_fill_color(Color::Rgb(Rgb::new(1.0, 1.0, 1.0, None)));
    fill_rect(layer, 0.0, 0.0, total_w, total_h);
    for fill in doc.bg_fills_mm(spread_idx, bleed) {
        if !fill.printed { continue }
        let (r, g, b) = rgb01(&fill.color, WHITE);
        match plan.job_page {
            Some(side) if fill.span != side => continue,
            Some(_) => {
                layer.set_fill_color(Color::Rgb(Rgb::new(r, g, b, None)));
                fill_rect(layer, 0.0, 0.0, total_w, total_h);
            }
            None => {
                let f = &fill.rect;
                layer.set_fill_color(Color::Rgb(Rgb::new(r, g, b, None)));
                // Media y runs bottom-up from the bleed edge.
                fill_rect(layer, to_page_x(f.x), total_h - (f.y + bleed + f.h), f.w, f.h);
            }
        }
    }
    let ph = total_h - 2.0 * bleed;
    for (b, (bg, _, visible)) in plan.backgrounds.iter().enumerate() {
        let Some(prep) = bg_prepared.get(&b) else { continue };
        let Some(xobj_ref) = prep.xobj_ref.clone() else { continue };
        let opacity = bg.opacity.min(1.0) * alpha;
        if opacity < 1.0 {
            layer.save_graphics_state();
            layer.set_fill_and_stroke_alpha(opacity, opacity);
        }
        let clip = RRect::new(visible.x, visible.y, visible.w, visible.h, [0.0; 4]);
        paint_image(layer, xobj_ref, prep, &clip, 0.0, bleed, ph);
        if opacity < 1.0 { layer.restore_graphics_state(); }
    }
    if alpha < 1.0 { layer.restore_graphics_state(); }
}

/// Phase 2 — render the next pending page job into the PDF.
/// Call this `jobs.len()` times (once per output page). Photos prepared by
/// other workers (`stage_prepared`) are used as they are; the rest are
/// decoded and prepared here. Returns per-phase timing data.
pub(crate) fn pdf_export_spread_one(state: &mut PdfExportState, doc: &PhotobookDocument) -> SpreadTimes {
    let i = state.next_job;
    if i >= state.jobs.len() { return SpreadTimes::default(); }
    let ph = state.ph;
    let plan = plan_job(doc, &state.jobs[i], state.bleed, ph);
    let tasks = plan_tasks(&plan, ph, state.print_dpi);
    let spread = plan.spread;
    let (bleed, origin_x, trim_w) = (plan.bleed, plan.origin_x, plan.trim_w);

    let layer = state.layers[i].clone();
    let spread_idx = state.jobs[i].spread_idx;

    // Work done by preparation workers counts towards this page.
    let mut times = std::mem::take(&mut state.prep_times);

    // Photos prepared elsewhere are used as they are. For the rest, one
    // decode per photo serves all its placements on the page, at the largest
    // size any of them needs.
    let mut ready: Vec<Option<Prepared>> = tasks.iter().enumerate()
        .map(|(k, _)| state.prepared.remove(&(i, k)))
        .collect();
    let mut image_need: HashMap<String, (u32, u32)> = HashMap::new();
    for (k, (_, task)) in tasks.iter().enumerate() {
        if ready[k].is_some() { continue; }
        let (w, h) = state.print_need(&task);
        let e = image_need.entry(task.image_id.clone()).or_insert((0, 0));
        e.0 = e.0.max(w);
        e.1 = e.1.max(h);
    }
    for (k, (_, task)) in tasks.iter().enumerate() {
        if ready[k].is_some() { continue; }
        let (need_w, need_h) = image_need.get(&task.image_id).copied().unwrap_or((0, 0));
        let t = now_ms();
        state.ensure_decoded_scaled(&task.image_id, need_w, need_h);
        times.decode_ms += now_ms() - t;
        if let Some(decoded) = state.decoded.get(&task.image_id) {
            ready[k] = task.prepare(decoded, &mut times);
        }
    }

    type CropKey = (String, u32, u32, u32, u32, bool, bool);
    let mut xobj_cache: HashMap<CropKey, XObjectRef> = HashMap::new();
    let mut prepared: HashMap<u32, Prepared> = HashMap::new();
    let mut bg_prepared: HashMap<usize, Prepared> = HashMap::new();
    for ((slot, task), prep) in tasks.iter().zip(ready) {
        let Some(mut prep) = prep else { continue };
        let key: CropKey = (task.image_id.clone(), prep.crop.left, prep.crop.top, prep.crop.width, prep.crop.height,
                            task.flip_h, task.flip_v);
        // The PDF takes the pixels; `prep` keeps only the size `paint_image` reads.
        let xobj_ref = xobj_cache.entry(key).or_insert_with(|| {
            let image_data = std::mem::take(&mut prep.xobj.image_data);
            layer.add_image(ImageXObject { image_data, ..prep.xobj.clone() })
        }).clone();
        let prep = Prepared { xobj_ref: Some(xobj_ref), ..prep };
        match *slot {
            Slot::Background(b) => { bg_prepared.insert(b, prep); }
            Slot::Frame(f) => { prepared.insert(f, prep); }
        }
        times.image_count += 1;
    }

    // Pass 0: the page background (paper, colours, photos) under every frame.
    paint_page_background(&layer, doc, spread_idx, &plan, &bg_prepared, 1.0);

    // Crop marks sit over the page backgrounds (colour and photo), as before frames.
    if doc.export_crop_marks {
        draw_crop_marks(&layer, bleed, trim_w, ph);
    }

    let rooms_mm = &plan.rooms_mm;
    let region = plan.region;

    // Pass 2: paint frames in z-order — shadow, image, then border per frame —
    // so that a frame's border is never drawn on top of a higher-z-index
    // frame's image, and its shadow falls on the frames below it.
    let mut shadow_cache: HashMap<ShadowKey, XObjectRef> = HashMap::new();
    for (face_id, spread_rect) in rooms_mm.iter() {
        let Some(_clipped) = spread_rect.intersect(&region) else { continue };
        let Some(face) = spread.layout.faces.get(face_id) else { continue };
        let frame_page = frame_page_rect(spread_rect, origin_x);
        let bm = &face.box_model;
        let opacity = bm.opacity.clamp(0.0, 1.0);
        if opacity <= 0.0 { continue; }

        let image = prepared.get(face_id)
            .and_then(|prep| prep.xobj_ref.clone().map(|x| (x, prep)));
        let shapes = bm.shapes(frame_page, 1.0);
        // An empty frame prints no photo; a shadow under it would show
        // through as a grey block (even inside a border), so it casts none.
        if bm.shadow.is_visible() && image.is_some() {
            draw_shadow(&layer, &shapes.outline, &frame_page, bm, opacity, bleed, ph, &mut shadow_cache);
        }

        // Frame opacity: constant alpha on the image and the border. They are
        // composited separately (no transparency group), as on the canvas.
        if opacity < 1.0 {
            layer.save_graphics_state();
            layer.set_fill_and_stroke_alpha(opacity, opacity);
        }
        // A background border repaints the page (rotation undone, reusing
        // its XObjects) clipped to the bordered shape. Under the photo, so
        // the photo's edge meets the page as in the grid's own gaps; the
        // part of an inner or centred one over the photo again on top.
        let bg_ring = shapes.border.filter(|_| bm.border.background);
        let paint_ring_page = |outer: &RRect, inner: Option<&RRect>| {
            use printpdf::lopdf::content::Operation;
            layer.save_graphics_state();
            apply_node_ctm(&layer, bm.face_rotation_deg, &frame_page, bleed, ph);
            add_rrect_path(&layer, outer, bleed, ph);
            let even_odd = inner.filter(|r| !r.is_empty()).map(|r| add_rrect_path(&layer, r, bleed, ph)).is_some();
            layer.add_operation(Operation::new(if even_odd { "W*" } else { "W" }, vec![]));
            layer.add_operation(Operation::new("n", vec![]));
            apply_node_ctm(&layer, -bm.face_rotation_deg, &frame_page, bleed, ph);
            paint_page_background(&layer, doc, spread_idx, &plan, &bg_prepared, opacity);
            layer.restore_graphics_state();
        };
        if let Some(ring) = &bg_ring { paint_ring_page(&ring.outer, None); }
        if let Some((xobj_ref, prep)) = image {
            paint_image(&layer, xobj_ref, prep, &shapes.clip, bm.face_rotation_deg, bleed, ph);
        }
        if let Some(ring) = &bg_ring {
            if ring.inner != shapes.clip { paint_ring_page(&ring.outer, Some(&ring.inner)); }
        } else if let Some(ring) = &shapes.border {
            layer.save_graphics_state();
            apply_node_ctm(&layer, bm.face_rotation_deg, &frame_page, bleed, ph);
            draw_border(&layer, ring, &bm.border.color, bleed, ph);
            layer.restore_graphics_state();
        }
        if opacity < 1.0 { layer.restore_graphics_state(); }
    }

    // Pass 3: text elements whose (rotated) box reaches this job's visible
    // region — so a single-page job or an endpaper's blank page doesn't carry
    // invisible text (and its font) from the facing page — then the derived
    // page numbers, only this job's own: a single-page job must not print the
    // facing page's number into its gutter bleed.
    let mut printable_texts: Vec<_> = spread.text_elements.iter()
        .filter(|t| text_bounds_mm(t, &state.fonts).intersect(&region).is_some())
        .cloned().collect();
    printable_texts.extend(
        page_number_elements(doc, state.jobs[i].spread_idx, &state.fonts).into_iter()
            .filter(|t| t.x_mm >= origin_x && t.x_mm < origin_x + trim_w),
    );
    if !printable_texts.is_empty() {
        draw_text_elements(
            &layer, &printable_texts,
            origin_x, bleed, ph,
            &state.pdf_doc, &mut state.font_cache, &state.fonts,
        );
    }

    state.release_after(i);
    state.prepared.retain(|&(job, _), _| job > i);
    state.next_job += 1;
    times
}

/// Phase 3 — serialize the finished PDF to bytes.
pub(crate) fn pdf_export_finish(state: PdfExportState) -> Vec<u8> {
    let mut buf = std::io::BufWriter::new(Vec::new());
    let _ = state.pdf_doc.save(&mut buf);
    buf.into_inner().unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Single-call export (tests)
// ---------------------------------------------------------------------------

#[cfg(test)]
pub(crate) fn export_pdf(doc: &PhotobookDocument, images: HashMap<String, Vec<u8>>, fonts: &FontRegistry) -> Vec<u8> {
    let Some(mut state) = pdf_export_begin_with_bytes(doc, images, fonts.clone(), ExportTarget::All) else {
        return Vec::new();
    };
    while state.next_job < state.jobs.len() {
        let _ = pdf_export_spread_one(&mut state, doc);
    }
    pdf_export_finish(state)
}

// ---------------------------------------------------------------------------
// Image decoding
// ---------------------------------------------------------------------------

fn decode_image_bytes(bytes: &[u8]) -> Option<DecodedImage> {
    use image::ImageDecoder;
    use std::io::Cursor;
    let format = image::guess_format(bytes).ok()?;
    // Keep the source profile alongside unconverted pixels. Conversion belongs
    // after the frame crop and print-size resampling, not at full resolution.
    let (img, icc_profile) = match format {
        image::ImageFormat::Jpeg => {
            let mut decoder = image::codecs::jpeg::JpegDecoder::new(Cursor::new(bytes)).ok()?;
            let profile = decoder.icc_profile();
            (image::DynamicImage::from_decoder(decoder).ok()?, profile)
        }
        image::ImageFormat::Png => {
            let mut decoder = image::codecs::png::PngDecoder::new(Cursor::new(bytes)).ok()?;
            let profile = decoder.icc_profile();
            (image::DynamicImage::from_decoder(decoder).ok()?, profile)
        }
        _ => (image::load_from_memory_with_format(bytes, format).ok()?, None),
    };
    let is_jpeg = matches!(format, image::ImageFormat::Jpeg);
    let (orig_w, orig_h) = (img.width(), img.height());
    Some(DecodedImage { img, is_jpeg, orig_w, orig_h, icc_profile })
}

/// Attempt a scale-factor JPEG decode. Returns `None` for non-JPEG bytes,
/// unreadable files, or when no scale reduction is useful (denom would be 1).
fn jpeg_scaled_decode(bytes: &[u8], need_w: u32, need_h: u32) -> Option<DecodedImage> {
    use jpeg_decoder::PixelFormat;

    if image::guess_format(bytes).ok() != Some(image::ImageFormat::Jpeg) {
        return None;
    }

    // Read just the JPEG header to get source dimensions.
    let mut hdr = jpeg_decoder::Decoder::new(std::io::Cursor::new(bytes));
    hdr.read_info().ok()?;
    let info = hdr.info()?;
    let (orig_w, orig_h) = (info.width as u32, info.height as u32);

    // Pick the coarsest 1/N that still delivers >= need_w × need_h decoded pixels.
    let denom = pick_scale_denom(orig_w, orig_h, need_w, need_h);
    if denom == 1 { return None; } // no benefit — caller will do a full decode

    // `scale` takes the requested output size (the smallest IDCT scale that
    // reaches it on either axis), not a ratio: ask for the 1/denom size.
    let mut dec = jpeg_decoder::Decoder::new(std::io::Cursor::new(bytes));
    let d = denom as u32;
    let (sw, sh) = dec.scale(orig_w.div_ceil(d) as u16, orig_h.div_ceil(d) as u16).ok()?;
    if (sw as u32) < need_w || (sh as u32) < need_h { return None; }
    let pixels = dec.decode().ok()?;
    let scaled_info = dec.info()?;
    let (sw, sh) = (scaled_info.width as u32, scaled_info.height as u32);

    let img = match scaled_info.pixel_format {
        PixelFormat::RGB24 => image::DynamicImage::ImageRgb8(
            image::RgbImage::from_raw(sw, sh, pixels)?,
        ),
        PixelFormat::L8 => image::DynamicImage::ImageLuma8(
            image::GrayImage::from_raw(sw, sh, pixels)?,
        ),
        _ => return None, // CMYK or other — caller falls back to full decode
    };
    Some(DecodedImage { img, is_jpeg: true, orig_w, orig_h, icc_profile: dec.icc_profile() })
}

/// Turn stored pixels into the displayed orientation (EXIF 1–8), as browsers
/// do for every photo the editor shows. A quarter turn swaps the full-size
/// dimensions too, so placement maths sees the photo as the canvas does.
fn apply_orientation(d: DecodedImage, orientation: u8) -> DecodedImage {
    let img = match orientation {
        2 => d.img.fliph(),
        3 => d.img.rotate180(),
        4 => d.img.flipv(),
        5 => d.img.rotate90().fliph(),  // transpose
        6 => d.img.rotate90(),
        7 => d.img.rotate90().flipv(),  // transverse
        8 => d.img.rotate270(),
        _ => return d,
    };
    let (orig_w, orig_h) = if orientation >= 5 { (d.orig_h, d.orig_w) } else { (d.orig_w, d.orig_h) };
    DecodedImage { img, orig_w, orig_h, ..d }
}

/// Decoded size (displayed orientation, whole photo) that prints a photo of
/// `dims` at `dpi` in `frame`: its rendered size on paper, from the same
/// cover/rotation/zoom maths as `prepare_image`, plus 2 % for rounding. A JPEG
/// then decodes at the coarsest 1/N scale that still reaches it. Without
/// dimensions it falls back to 1.5× the frame.
fn need_px(dims: Option<(u32, u32)>, frame: &Rect, user_scale: f32, rotation_deg: f32, dpi: f32) -> (u32, u32) {
    let Some((w, h)) = dims else {
        return (
            ((frame.w / 25.4 * dpi) * 1.5).ceil() as u32,
            ((frame.h / 25.4 * dpi) * 1.5).ceil() as u32,
        );
    };
    // With pixel dimensions in, total_scale is mm per source pixel.
    let (_, _, total_scale) = image_cover_factors(frame.w, frame.h, w as f32, h as f32, rotation_deg, user_scale);
    let px = |n: u32| (n as f32 * total_scale / 25.4 * dpi * 1.02).ceil() as u32;
    (px(w), px(h))
}

/// Decode `bytes` upright (EXIF orientation applied) at the coarsest scale
/// that still covers `need_w × need_h` displayed pixels.
pub(crate) fn decode_for(bytes: &[u8], need_w: u32, need_h: u32) -> Option<DecodedImage> {
    // The need is in displayed orientation; a quarter turn swaps the axes of
    // the stored pixels.
    let orientation = exif_orientation(bytes);
    let (dec_w, dec_h) = if orientation >= 5 { (need_h, need_w) } else { (need_w, need_h) };
    let decoded = jpeg_scaled_decode(bytes, dec_w, dec_h).or_else(|| decode_image_bytes(bytes))?;
    Some(apply_orientation(decoded, orientation))
}

fn add_times(sum: &mut SpreadTimes, t: &SpreadTimes) {
    sum.decode_ms += t.decode_ms;
    sum.crop_ms += t.crop_ms;
    sum.resample_ms += t.resample_ms;
    sum.color_ms += t.color_ms;
    sum.encode_ms += t.encode_ms;
}

/// Prepare one photo placement (a `PrepTask` as JSON) from the photo's
/// encoded bytes, for `stage_prepared` in the exporting worker. Returns an
/// empty vector when the task can't be prepared here (unreadable photo, or a
/// non-JPEG source, whose image object isn't a plain JPEG): the exporting
/// worker then prepares it itself.
pub(crate) fn prepare_task(task_json: &str, bytes: &[u8]) -> Vec<u8> {
    (|| {
        let task: PrepTask = serde_json::from_str(task_json).ok()?;
        let mut times = SpreadTimes::default();
        let t = now_ms();
        let need = task.need(source_dims(bytes));
        let decoded = decode_for(bytes, need.0, need.1)?;
        times.decode_ms += now_ms() - t;
        if !decoded.is_jpeg { return None; }
        let prep = task.prepare(&decoded, &mut times)?;
        encode_prepared(&prep, &times)
    })().unwrap_or_default()
}

/// Placement of a prepared photo; the JPEG data follows it on the wire.
#[derive(Serialize, Deserialize)]
struct PreparedHeader {
    width: usize,
    height: usize,
    crop: [u32; 4],
    new_x_mm: f32,
    new_y_mm: f32,
    final_scale_x: f32,
    final_scale_y: f32,
    /// Turn: CCW degrees about a page point (mm), see `Turn`.
    rotate: Option<(f32, f32, f32)>,
    dpi: f32,
    times: [f64; 5],
}

/// `[u32 LE header length][JSON header][JPEG bytes]`. Only plain RGB JPEG
/// image objects travel; anything else is prepared where it is drawn.
fn encode_prepared(p: &Prepared, t: &SpreadTimes) -> Option<Vec<u8>> {
    let x = &p.xobj;
    if !matches!(x.image_filter, Some(ImageFilter::DCT)) || !matches!(x.color_space, ColorSpace::Rgb)
        || x.smask.is_some() || x.clipping_bbox.is_some() {
        return None;
    }
    let header = serde_json::to_vec(&PreparedHeader {
        width: x.width.0,
        height: x.height.0,
        crop: [p.crop.left, p.crop.top, p.crop.width, p.crop.height],
        new_x_mm: p.new_x_mm,
        new_y_mm: p.new_y_mm,
        final_scale_x: p.final_scale_x,
        final_scale_y: p.final_scale_y,
        rotate: p.rotate.map(|t| (t.angle_ccw, t.cx_mm, t.cy_mm)),
        dpi: p.dpi,
        times: [t.decode_ms, t.crop_ms, t.resample_ms, t.color_ms, t.encode_ms],
    }).ok()?;
    let mut out = Vec::with_capacity(4 + header.len() + x.image_data.len());
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    out.extend_from_slice(&x.image_data);
    Some(out)
}

fn decode_prepared(mut bytes: Vec<u8>) -> Option<(Prepared, SpreadTimes)> {
    let len = u32::from_le_bytes(bytes.get(0..4)?.try_into().ok()?) as usize;
    let h: PreparedHeader = serde_json::from_slice(bytes.get(4..4 + len)?).ok()?;
    // The JPEG follows the header: shift it to the front instead of copying it.
    bytes.drain(..4 + len);
    let jpeg = bytes;
    if jpeg.is_empty() { return None; }
    let prep = Prepared {
        xobj: ImageXObject {
            width: Px(h.width),
            height: Px(h.height),
            color_space: ColorSpace::Rgb,
            bits_per_component: ColorBits::Bit8,
            interpolate: true,
            image_data: jpeg,
            image_filter: Some(ImageFilter::DCT),
            smask: None,
            clipping_bbox: None,
        },
        xobj_ref: None,
        crop: CropRect { left: h.crop[0], top: h.crop[1], width: h.crop[2], height: h.crop[3] },
        new_x_mm: h.new_x_mm,
        new_y_mm: h.new_y_mm,
        final_scale_x: h.final_scale_x,
        final_scale_y: h.final_scale_y,
        rotate: h.rotate.map(|(angle_ccw, cx_mm, cy_mm)| Turn { angle_ccw, cx_mm, cy_mm }),
        dpi: h.dpi,
    };
    let t = h.times;
    let times = SpreadTimes { decode_ms: t[0], crop_ms: t[1], resample_ms: t[2], color_ms: t[3], encode_ms: t[4], image_count: 0 };
    Some((prep, times))
}

/// Full-size pixel dimensions as displayed (EXIF orientation applied), read
/// from the header only.
pub(crate) fn source_dims(bytes: &[u8]) -> Option<(u32, u32)> {
    let (w, h) = if image::guess_format(bytes).ok()? == image::ImageFormat::Jpeg {
        let mut dec = jpeg_decoder::Decoder::new(std::io::Cursor::new(bytes));
        dec.read_info().ok()?;
        let info = dec.info()?;
        (info.width as u32, info.height as u32)
    } else {
        image::io::Reader::new(std::io::Cursor::new(bytes))
            .with_guessed_format().ok()?
            .into_dimensions().ok()?
    };
    if w == 0 || h == 0 { return None; }
    Some(if exif_orientation(bytes) >= 5 { (h, w) } else { (w, h) })
}

/// EXIF orientation (1–8) of a JPEG, 1 when it has none.
pub(crate) fn exif_orientation(bytes: &[u8]) -> u8 {
    jpeg_exif(bytes).and_then(tiff_orientation).unwrap_or(1)
}

/// The TIFF block of a JPEG's EXIF segment (APP1 "Exif\0\0").
fn jpeg_exif(b: &[u8]) -> Option<&[u8]> {
    if b.get(0..2)? != [0xFF, 0xD8] { return None; }
    let mut i = 2;
    while i + 4 <= b.len() {
        if b[i] != 0xFF { return None; }
        let marker = b[i + 1];
        match marker {
            0xFF => { i += 1; continue; }                    // fill byte
            0xDA | 0xD9 => return None,                      // scan data / end
            0x01 | 0xD0..=0xD7 => { i += 2; continue; }      // no length
            _ => {}
        }
        let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        if len < 2 { return None; }
        let seg = b.get(i + 4..i + 2 + len)?;
        if marker == 0xE1 && seg.starts_with(b"Exif\0\0") { return Some(&seg[6..]); }
        i += 2 + len;
    }
    None
}

/// Orientation tag (0x0112) of IFD0 in a TIFF block.
fn tiff_orientation(t: &[u8]) -> Option<u8> {
    let le = match t.get(0..2)? { b"II" => true, b"MM" => false, _ => return None };
    let u16_at = |o: usize| t.get(o..o + 2).map(|s| {
        if le { u16::from_le_bytes([s[0], s[1]]) } else { u16::from_be_bytes([s[0], s[1]]) }
    });
    let u32_at = |o: usize| t.get(o..o + 4).map(|s| {
        let a = [s[0], s[1], s[2], s[3]];
        if le { u32::from_le_bytes(a) } else { u32::from_be_bytes(a) }
    });
    let ifd = u32_at(4)? as usize;
    for k in 0..u16_at(ifd)? as usize {
        let entry = ifd + 2 + 12 * k;
        if u16_at(entry)? == 0x0112 {
            // A SHORT value sits left-justified in the entry's value field.
            let v = u16_at(entry + 8)?;
            return (1..=8).contains(&v).then_some(v as u8);
        }
    }
    None
}

/// Convert only the final print-sized pixels. Untagged images keep the existing
/// sRGB assumption; malformed/unsupported profiles retain the decoder's output.
/// In particular, do not apply a CMYK profile to pixels already decoded as RGB.
pub(crate) fn convert_to_srgb(img: image::DynamicImage, icc: Option<&[u8]>) -> image::DynamicImage {
    use moxcms::{ColorProfile, DataColorSpace, Layout, TransformOptions};
    let converted = (|| {
        let source = ColorProfile::new_from_slice(icc?).ok()?;
        let (layout, pixels) = match source.color_space {
            DataColorSpace::Rgb => (Layout::Rgba, img.to_rgba8().into_raw()),
            DataColorSpace::Gray => (Layout::GrayAlpha, img.to_luma_alpha8().into_raw()),
            _ => return None,
        };
        let destination = ColorProfile::new_srgb();
        let transform = source.create_transform_8bit(
            layout, &destination, Layout::Rgba, TransformOptions::default(),
        ).ok()?;
        let mut output = vec![0; img.width() as usize * img.height() as usize * 4];
        transform.transform(&pixels, &mut output).ok()?;
        let rgba = image::RgbaImage::from_raw(img.width(), img.height(), output)?;
        let converted = image::DynamicImage::ImageRgba8(rgba);
        Some(if img.color().has_alpha() { converted } else {
            image::DynamicImage::ImageRgb8(converted.to_rgb8())
        })
    })();
    converted.unwrap_or(img)
}

/// Largest power-of-2 denominator such that `src / denom >= need` on both axes.
fn pick_scale_denom(src_w: u32, src_h: u32, need_w: u32, need_h: u32) -> u16 {
    let mut best = 1u16;
    for d in [2u16, 4, 8] {
        let d32 = d as u32;
        if src_w / d32 >= need_w && src_h / d32 >= need_h {
            best = d;
        }
    }
    best
}

/// Approximate retained bytes for a decoded image (RGBA, 4 bytes/px).
fn decoded_size_bytes(d: &DecodedImage) -> usize {
    (d.img.width() as usize)
        .saturating_mul(d.img.height() as usize)
        .saturating_mul(4)
        .saturating_add(d.icc_profile.as_ref().map_or(0, Vec::len))
}

// ---------------------------------------------------------------------------
// Image placement — crop to visible region, deduplicate, then embed
// ---------------------------------------------------------------------------

/// All data needed to paint one image frame. The `xobj` is the ready-to-embed
/// `ImageXObject`; `xobj_ref` is filled in after deduplication (initially None).
struct Prepared {
    xobj: ImageXObject,
    xobj_ref: Option<XObjectRef>,
    crop: CropRect,
    new_x_mm: f32,
    new_y_mm: f32,
    final_scale_x: f32,
    final_scale_y: f32,
    rotate: Option<Turn>,
    dpi: f32,
}

/// Encode a DynamicImage as an `ImageXObject`.
/// JPEG sources → DCTDecode; PNGs → FlateDecode.
fn image_to_xobject(img: &image::DynamicImage, is_jpeg: bool) -> Option<ImageXObject> {
    if is_jpeg {
        let rgb = img.to_rgb8();
        let mut jpeg_bytes: Vec<u8> = Vec::new();
        {
            use image::codecs::jpeg::JpegEncoder;
            JpegEncoder::new_with_quality(&mut jpeg_bytes, 92)
                .encode_image(&rgb)
                .ok()?;
        }
        Some(ImageXObject {
            width: Px(rgb.width() as usize),
            height: Px(rgb.height() as usize),
            color_space: ColorSpace::Rgb,
            bits_per_component: ColorBits::Bit8,
            interpolate: true,
            image_data: jpeg_bytes,
            image_filter: Some(ImageFilter::DCT),
            smask: None,
            clipping_bbox: None,
        })
    } else {
        Some(Image::from_dynamic_image(img).image)
    }
}

/// Crop rectangle in source-image pixel space (top-left origin).
struct CropRect {
    left: u32,
    top: u32,
    width: u32,
    height: u32,
}

/// A placed photo's turn: `angle_ccw` degrees counter-clockwise about a point
/// in PDF page coordinates (mm, bottom-left origin, bleed included), the
/// frame's centre.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Turn {
    angle_ccw: f32,
    cx_mm: f32,
    cy_mm: f32,
}

/// The pixels of a placed photo (`img_w × img_h` px drawn `sw × sh` mm with
/// its bottom-left corner at `x_mm, y_mm` before `turn`) that `visible` shows:
/// the bounding box of its corners turned back into the photo, clamped to it.
#[allow(clippy::too_many_arguments)]
fn compute_crop(
    visible: &Rect,
    bleed: f32,
    page_h_mm: f32,
    img_w: u32,
    img_h: u32,
    sw: f32,
    sh: f32,
    x_mm: f32,
    y_mm: f32,
    turn: Option<Turn>,
) -> CropRect {
    let px_per_mm_x = img_w as f32 / sw;
    let px_per_mm_y = img_h as f32 / sh;

    // Visible rectangle in PDF coords (mm, bottom-left origin).
    let frame_x = visible.x + bleed;
    let frame_y = page_h_mm + bleed - visible.y - visible.h;

    // A page point → photo pixel (top-left origin), undoing the turn.
    let to_px = |fx: f32, fy: f32| -> (f32, f32) {
        let (px, py) = match turn {
            Some(t) => {
                let (sin, cos) = t.angle_ccw.to_radians().sin_cos();
                let (dx, dy) = (fx - t.cx_mm, fy - t.cy_mm);
                (t.cx_mm + dx * cos + dy * sin, t.cy_mm - dx * sin + dy * cos)
            }
            None => (fx, fy),
        };
        ((px - x_mm) * px_per_mm_x, img_h as f32 - (py - y_mm) * px_per_mm_y)
    };

    let corners = [
        to_px(frame_x, frame_y),
        to_px(frame_x + visible.w, frame_y),
        to_px(frame_x + visible.w, frame_y + visible.h),
        to_px(frame_x, frame_y + visible.h),
    ];

    let min_x = corners.iter().map(|c| c.0).fold(f32::INFINITY,  f32::min);
    let max_x = corners.iter().map(|c| c.0).fold(f32::NEG_INFINITY, f32::max);
    let min_y = corners.iter().map(|c| c.1).fold(f32::INFINITY,  f32::min);
    let max_y = corners.iter().map(|c| c.1).fold(f32::NEG_INFINITY, f32::max);

    // Add 1-pixel margin for sub-pixel rounding, then clamp to image bounds.
    let left  = ((min_x - 1.0).floor() as i64).clamp(0, img_w as i64) as u32;
    let top   = ((min_y - 1.0).floor() as i64).clamp(0, img_h as i64) as u32;
    let right = ((max_x + 1.0).ceil()  as i64).clamp(0, img_w as i64) as u32;
    let bot   = ((max_y + 1.0).ceil()  as i64).clamp(0, img_h as i64) as u32;

    let width  = right.saturating_sub(left).max(1);
    let height = bot.saturating_sub(top).max(1);

    CropRect { left, top, width, height }
}

/// Compute the crop, resample, and encode the image for one frame.
/// `frame_rect` places the image (cover fit + pan); `visible` — the frame
/// itself, or the part of it inside the page — bounds the crop.
/// Returns `None` if the image is degenerate. The caller embeds the
/// `ImageXObject` once and may reuse it across frames with the same crop.
///
/// The photo is placed as the canvas draws it (canvas.ts `_drawImageCover`):
/// cover-fitted and panned in the frame's turned axes, then turned
/// counter-clockwise and mirrored about the frame's centre. A single mirror
/// reverses the turn (F·R(θ) = R(−θ)·F), so the PDF mirrors the pixels, places
/// the mirrored photo at the mirrored pan offset and turns it by ∓θ about the
/// frame's centre.
#[allow(clippy::too_many_arguments)]
fn prepare_image(
    decoded: &DecodedImage,
    frame_rect: &Rect,
    visible: &Rect,
    bleed: f32,
    page_h_mm: f32,
    pan_x: f32,
    pan_y: f32,
    user_scale: f32,
    rotation_deg: f32,
    flip_h: bool,
    flip_v: bool,
    print_dpi: f32,
    times: &mut SpreadTimes,
) -> Option<Prepared> {
    let img_w = decoded.img.width();
    let img_h = decoded.img.height();
    if img_w == 0 || img_h == 0 { return None; }

    // Use the original source dimensions for all physical-size and geometry
    // computations. For a scale-factor JPEG decode orig_w/orig_h are larger
    // than img_w/img_h; for a full decode they are equal.
    let orig_w = decoded.orig_w;
    let orig_h = decoded.orig_h;

    let (nat_w_mm, nat_h_mm) = crate::utils::natural_size_mm(orig_w, orig_h);
    if nat_w_mm <= 0.0 || nat_h_mm <= 0.0 { return None; }

    // 1–3. Cover scale, rotation compensation, and total scale via shared helper.
    let (_, _, total_scale) = image_cover_factors(
        frame_rect.w, frame_rect.h, nat_w_mm, nat_h_mm, rotation_deg, user_scale,
    );
    let sw = nat_w_mm * total_scale; // rendered width in mm
    let sh = nat_h_mm * total_scale; // rendered height in mm

    // 4. The photo's centre before the turn: the frame's centre plus the pan
    //    offset (`image_pan`: in the turned axes, so it turns with the
    //    photo), mirrored with the photo. PDF coords, y up.
    let fcx = frame_rect.x + bleed + frame_rect.w / 2.0;
    let fcy = page_h_mm + bleed - frame_rect.y - frame_rect.h / 2.0;
    let pan = crate::utils::image_pan(frame_rect.w, frame_rect.h, sw, sh, rotation_deg, pan_x, pan_y);
    let (mut off_x, mut off_y) = (pan.off_x, pan.off_y); // off_y downwards
    if flip_h { off_x = -off_x; }
    if flip_v { off_y = -off_y; }
    let x_mm = fcx + off_x - sw / 2.0;
    let y_mm = fcy - off_y - sh / 2.0;
    let angle = if flip_h != flip_v { -rotation_deg } else { rotation_deg };
    let turn = (angle.abs() > 0.001).then_some(Turn { angle_ccw: angle, cx_mm: fcx, cy_mm: fcy });

    // 5. The visible part, in the placed (mirrored) photo's pixels, and the
    //    same pixels of the photo as stored.
    let placed = compute_crop(visible, bleed, page_h_mm, orig_w, orig_h, sw, sh, x_mm, y_mm, turn);
    let crop = CropRect {
        left: if flip_h { orig_w - placed.left - placed.width } else { placed.left },
        top: if flip_v { orig_h - placed.top - placed.height } else { placed.top },
        width: placed.width,
        height: placed.height,
    };

    // 6. Map the original-coord crop into decoded-image pixel coords, then crop.
    //    When scale_factor == 1 (full decode) these are identical.
    let t = now_ms();
    let sc_left   = (crop.left as u64 * img_w as u64 / orig_w as u64) as u32;
    let sc_top    = (crop.top  as u64 * img_h as u64 / orig_h as u64) as u32;
    let sc_right  = ((crop.left + crop.width)  as u64 * img_w as u64).div_ceil(orig_w as u64) as u32;
    let sc_bottom = ((crop.top  + crop.height) as u64 * img_h as u64).div_ceil(orig_h as u64) as u32;
    let sc_right  = sc_right.min(img_w);
    let sc_bottom = sc_bottom.min(img_h);
    let sc_w = sc_right.saturating_sub(sc_left).max(1);
    let sc_h = sc_bottom.saturating_sub(sc_top).max(1);
    let cropped = decoded.img.crop_imm(sc_left, sc_top, sc_w, sc_h);
    times.crop_ms += now_ms() - t;

    // 7. Resample to print_dpi — use original-coord crop extents for the size
    //    calculation so the result is correct regardless of decode scale.
    let crop_rendered_w_in = crop.width  as f32 * sw / (orig_w as f32 * 25.4);
    let crop_rendered_h_in = crop.height as f32 * sh / (orig_h as f32 * 25.4);
    let target_w = ((crop_rendered_w_in * print_dpi).round() as u32).clamp(1, sc_w);
    let target_h = ((crop_rendered_h_in * print_dpi).round() as u32).clamp(1, sc_h);
    let t = now_ms();
    let final_img = if target_w < sc_w || target_h < sc_h {
        cropped.resize_exact(target_w, target_h, image::imageops::FilterType::Triangle)
    } else {
        cropped
    };
    times.resample_ms += now_ms() - t;

    let t = now_ms();
    let final_img = convert_to_srgb(final_img, decoded.icc_profile.as_deref());
    times.color_ms += now_ms() - t;

    let final_img = match (flip_h, flip_v) {
        (true,  true)  => final_img.fliph().flipv(),
        (true,  false) => final_img.fliph(),
        (false, true)  => final_img.flipv(),
        (false, false) => final_img,
    };

    // 8. Build ImageXObject (JPEG or FlateDecode depending on source format).
    let t = now_ms();
    let xobj = image_to_xobject(&final_img, decoded.is_jpeg)?;
    times.encode_ms += now_ms() - t;

    // 9. Adjust placement — all in original-coord space so scaling is transparent.
    let new_x_mm = x_mm + placed.left as f32 * sw / orig_w as f32;
    let new_y_mm = y_mm + (orig_h - placed.top - placed.height) as f32 * sh / orig_h as f32;
    let final_scale_x = crop.width  as f32 * total_scale / final_img.width()  as f32;
    let final_scale_y = crop.height as f32 * total_scale / final_img.height() as f32;

    Some(Prepared {
        xobj,
        xobj_ref: None,
        crop,
        new_x_mm,
        new_y_mm,
        final_scale_x,
        final_scale_y,
        rotate: turn,
        dpi: crate::utils::NAT_DPI,
    })
}

/// Apply a combined node-transform CTM (CCW rotation + uniform scale) centred on `frame`.
/// Does nothing when the transform is effectively the identity.
/// Must be called inside a `save_graphics_state` / `restore_graphics_state` pair.
fn apply_node_ctm(
    layer: &PdfLayerReference,
    rotation_deg: f32,
    frame: &Rect,
    bleed: f32,
    page_h_mm: f32,
) {
    if rotation_deg.abs() < 0.001 { return; }
    // Frame centre in PDF pt coords (bottom-left origin).
    let cx = mm_to_pt(frame.x + bleed + frame.w / 2.0);
    let cy = mm_to_pt(page_h_mm + bleed - frame.y - frame.h / 2.0);
    let rad = rotation_deg.to_radians();
    let cos_r = rad.cos();
    let sin_r = rad.sin();
    // Rotation CTM centred on (cx, cy): T(cx,cy) · R(θ) · T(-cx,-cy)
    let a = cos_r;
    let b = sin_r;
    let c = -sin_r;
    let d = cos_r;
    let e = cx * (1.0 - cos_r) + cy * sin_r;
    let f = cy * (1.0 - cos_r) - cx * sin_r;
    use printpdf::lopdf::content::Operation;
    use printpdf::lopdf::Object::Real;
    layer.add_operation(Operation::new("cm", vec![Real(a), Real(b), Real(c), Real(d), Real(e), Real(f)]));
}

/// Paint a previously-registered image XObject onto the layer, clipped to
/// `clip` (page mm) and rotated about its centre.
fn paint_image(
    layer: &PdfLayerReference,
    xobj_ref: XObjectRef,
    prep: &Prepared,
    clip: &RRect,
    face_rotation_deg: f32,
    bleed: f32,
    page_h_mm: f32,
) {
    let img_w = match &prep.xobj.width { Px(w) => *w as f32, };
    let img_h = match &prep.xobj.height { Px(h) => *h as f32, };

    let image_w_pt = img_w / prep.dpi * 72.0 * prep.final_scale_x;
    let image_h_pt = img_h / prep.dpi * 72.0 * prep.final_scale_y;

    // Applied in order: size, place, then turn about the frame's centre.
    let mut transforms = vec![
        CurTransMat::Scale(image_w_pt, image_h_pt),
        CurTransMat::Translate(Pt(mm_to_pt(prep.new_x_mm)), Pt(mm_to_pt(prep.new_y_mm))),
    ];
    if let Some(t) = prep.rotate {
        let (cx, cy) = (mm_to_pt(t.cx_mm), mm_to_pt(t.cy_mm));
        transforms.push(CurTransMat::Translate(Pt(-cx), Pt(-cy)));
        transforms.push(CurTransMat::Rotate(t.angle_ccw));
        transforms.push(CurTransMat::Translate(Pt(cx), Pt(cy)));
    }

    use printpdf::lopdf::content::Operation;

    layer.save_graphics_state();
    apply_node_ctm(layer, face_rotation_deg, &clip.rect(), bleed, page_h_mm);
    add_rrect_path(layer, clip, bleed, page_h_mm);
    layer.add_operation(Operation::new("W", vec![]));
    layer.add_operation(Operation::new("n", vec![]));
    layer.use_xobject(xobj_ref, &transforms);
    layer.restore_graphics_state();
}

// ---------------------------------------------------------------------------
// Drop shadows
// ---------------------------------------------------------------------------

/// Shadow mask resolution: the mask is blurred, so a modest resolution is
/// enough; large frames drop below it to stay within `SHADOW_MAX_PX`.
const SHADOW_DPI: f32 = 100.0;
const SHADOW_MAX_PX: f32 = 1024.0;
/// Below this blur (mm) the shadow is a hard-edged vector fill.
const SHADOW_MIN_BLUR_MM: f32 = 0.05;

/// Mask cache key within a spread: outline size, corner radii and blur in 0.01 mm,
/// pixels per mm in 0.001, and the colour (baked into the image).
type ShadowKey = (i32, i32, [i32; 4], i32, i32, String);

/// Paint `bm`'s drop shadow of `outline` under the frame `frame` (both page
/// mm, top-left origin; the frame's centre is the rotation centre). PDF has
/// no blur operator, so a blurred shadow is an image of the shadow colour
/// whose soft mask is the blurred outline. The offset is applied in page
/// space before the frame's rotation, so the light direction stays fixed to
/// the page.
#[allow(clippy::too_many_arguments)]
fn draw_shadow(
    layer: &PdfLayerReference,
    outline: &RRect,
    frame: &Rect,
    bm: &BoxModel,
    frame_opacity: f32,
    bleed: f32,
    page_h_mm: f32,
    cache: &mut HashMap<ShadowKey, XObjectRef>,
) {
    use printpdf::lopdf::content::Operation;
    use printpdf::lopdf::Object::Real;
    let sh = &bm.shadow;
    let alpha = (sh.opacity * frame_opacity).clamp(0.0, 1.0);
    let (ow, oh) = (outline.w, outline.h);
    if alpha <= 0.0 || outline.is_empty() { return; }
    let (dx, dy) = sh.offset_mm();

    layer.save_graphics_state();
    layer.add_operation(Operation::new("cm", vec![
        Real(1.0), Real(0.0), Real(0.0), Real(1.0), Real(mm_to_pt(dx)), Real(-mm_to_pt(dy)),
    ]));
    apply_node_ctm(layer, bm.face_rotation_deg, frame, bleed, page_h_mm);
    let blur = sh.blur.max(0.0);
    if blur < SHADOW_MIN_BLUR_MM {
        let (cr, cg, cb) = rgb01(&sh.color, BLACK);
        layer.set_fill_and_stroke_alpha(alpha, alpha);
        layer.set_fill_color(Color::Rgb(Rgb::new(cr, cg, cb, None)));
        add_rrect_path(layer, outline, bleed, page_h_mm);
        layer.add_operation(Operation::new("f", vec![]));
    } else {
        // Gaussian σ = blur / 2; 3σ of padding holds the whole falloff.
        let pad = 1.5 * blur;
        let ppm = (SHADOW_DPI / 25.4).min(SHADOW_MAX_PX / (ow.max(oh) + 2.0 * pad));
        let q = |v: f32| (v * 100.0).round() as i32;
        let key: ShadowKey = (q(ow), q(oh), outline.radii.map(q),
                              q(blur), (ppm * 1000.0).round() as i32, sh.color.clone());
        let (wpx, hpx) = shadow_mask_size(ow, oh, pad, ppm);
        let xobj = cache.entry(key).or_insert_with(|| {
            layer.add_image(shadow_xobject(shadow_mask(outline, blur / 2.0, pad, ppm), &sh.color))
        }).clone();
        if alpha < 1.0 { layer.set_fill_and_stroke_alpha(alpha, alpha); }
        let x = mm_to_pt(outline.x - pad + bleed);
        let h_mm = hpx as f32 / ppm;
        let y = mm_to_pt(page_h_mm + bleed - (outline.y - pad) - h_mm);
        layer.use_xobject(xobj, &[
            CurTransMat::Scale(mm_to_pt(wpx as f32 / ppm), mm_to_pt(h_mm)),
            CurTransMat::Translate(Pt(x), Pt(y)),
        ]);
    }
    layer.restore_graphics_state();
}

/// Pixel size of the mask of a `w × h` mm outline with `pad` mm around it.
fn shadow_mask_size(w: f32, h: f32, pad: f32, ppm: f32) -> (usize, usize) {
    let px = |mm: f32| ((mm + 2.0 * pad) * ppm).ceil().max(1.0) as usize;
    (px(w), px(h))
}

/// A greyscale shadow mask, row-major from the top-left.
struct ShadowMask {
    width: usize,
    height: usize,
    data: Vec<u8>,
}

/// Rasterise the rounded rect `outline` (its size and corners, in mm) with
/// `pad` mm around it at `ppm` pixels per mm, antialiased, then blur it with
/// a Gaussian of `sigma` mm (approximated by three box blurs).
fn shadow_mask(outline: &RRect, sigma: f32, pad: f32, ppm: f32) -> ShadowMask {
    let (w, h, radii) = (outline.w, outline.h, outline.radii);
    let (width, height) = shadow_mask_size(w, h, pad, ppm);
    let (hw, hh) = (w / 2.0, h / 2.0);
    let mut px = vec![0f32; width * height];
    for j in 0..height {
        let y = (j as f32 + 0.5) / ppm - pad - hh;
        for i in 0..width {
            let x = (i as f32 + 0.5) / ppm - pad - hw;
            // Signed distance to the rounded rectangle (mm, negative inside),
            // using the radius of the corner whose quadrant holds the pixel
            // (y grows downward here, so y < 0 is the top half).
            let radius = match (x < 0.0, y < 0.0) {
                (true, true) => radii[0], (false, true) => radii[1],
                (false, false) => radii[2], (true, false) => radii[3],
            };
            let qx = x.abs() - (hw - radius);
            let qy = y.abs() - (hh - radius);
            let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
            let sd = outside + qx.max(qy).min(0.0) - radius;
            px[j * width + i] = (0.5 - sd * ppm).clamp(0.0, 1.0);
        }
    }
    let sigma_px = sigma * ppm;
    if sigma_px > 0.0 {
        let mut tmp = vec![0f32; px.len()];
        for r in box_radii_for_gauss(sigma_px) {
            box_blur_h(&px, &mut tmp, width, height, r);
            box_blur_v(&tmp, &mut px, width, height, r);
        }
    }
    let data = px.iter().map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8).collect();
    ShadowMask { width, height, data }
}

/// Radii of three successive box blurs that approximate a Gaussian of
/// standard deviation `sigma` px (W. Jarosz, "Fast image convolutions").
fn box_radii_for_gauss(sigma: f32) -> [usize; 3] {
    let n = 3.0;
    let w_ideal = (12.0 * sigma * sigma / n + 1.0).sqrt();
    let mut wl = w_ideal.floor() as i32;
    if wl % 2 == 0 { wl -= 1; }
    let wl = wl.max(1);
    let wu = wl + 2;
    let m_ideal = (12.0 * sigma * sigma - n * (wl * wl) as f32 - 4.0 * n * wl as f32 - 3.0 * n)
        / (-4.0 * wl as f32 - 4.0);
    let m = m_ideal.round() as i32;
    std::array::from_fn(|k| (((if (k as i32) < m { wl } else { wu }) - 1) / 2).max(0) as usize)
}

/// Horizontal box blur of radius `r` (zero outside the image).
fn box_blur_h(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let norm = 1.0 / (2 * r + 1) as f32;
    for j in 0..h {
        let row = &src[j * w..(j + 1) * w];
        let mut acc: f32 = row[..r.min(w)].iter().sum();
        for i in 0..w {
            if i + r < w { acc += row[i + r]; }
            if i > r { acc -= row[i - r - 1]; }
            dst[j * w + i] = acc * norm;
        }
    }
}

/// Vertical box blur of radius `r` (zero outside the image).
fn box_blur_v(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let norm = 1.0 / (2 * r + 1) as f32;
    let mut acc = vec![0f32; w];
    for j in 0..r.min(h) {
        for i in 0..w { acc[i] += src[j * w + i]; }
    }
    for j in 0..h {
        if j + r < h { for i in 0..w { acc[i] += src[(j + r) * w + i]; } }
        if j > r { for i in 0..w { acc[i] -= src[(j - r - 1) * w + i]; } }
        for i in 0..w { dst[j * w + i] = acc[i] * norm; }
    }
}

/// The shadow as an image XObject: solid `color`, shaped by `mask` as its
/// soft mask (same size, for the widest reader support; the flat colour
/// compresses to almost nothing).
fn shadow_xobject(mask: ShadowMask, color: &str) -> ImageXObject {
    let (r, g, b) = parse_hex_color(color).unwrap_or(BLACK);
    let rgb = [r, g, b];
    let n = mask.width * mask.height;
    let mut image_data = Vec::with_capacity(n * 3);
    for _ in 0..n { image_data.extend_from_slice(&rgb); }
    ImageXObject {
        width: Px(mask.width),
        height: Px(mask.height),
        color_space: ColorSpace::Rgb,
        bits_per_component: ColorBits::Bit8,
        interpolate: true,
        image_data,
        image_filter: None,
        smask: Some(printpdf::SMask {
            width: mask.width as i64,
            height: mask.height as i64,
            interpolate: true,
            bits_per_component: 8,
            matte: mask.data.into_iter().map(i64::from).collect(),
        }),
        clipping_bbox: None,
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn frame_page_rect(spread_rect: &Rect, region_x: f32) -> Rect {
    Rect::new(spread_rect.x - region_x, spread_rect.y, spread_rect.w, spread_rect.h)
}

/// `r` (page mm, top-left origin, y down) in PDF points with y up: `x, y`
/// become the bottom-left corner. The radii keep their visual order (TL, TR,
/// BR, BL), which `rounded_rect_ops` maps onto the y-up edges.
fn pdf_rrect(r: &RRect, bleed: f32, page_h_mm: f32) -> RRect {
    RRect {
        x: mm_to_pt(r.x + bleed),
        y: mm_to_pt(page_h_mm + bleed - r.y - r.h),
        w: mm_to_pt(r.w),
        h: mm_to_pt(r.h),
        radii: r.radii.map(mm_to_pt),
    }
}

/// Path ops of a rounded rect in PDF space (see `pdf_rrect`; its radii
/// already fit). Falls back to the `re` operator when every corner is sharp,
/// for maximum compatibility. The caller adds the paint/clip operator.
fn rounded_rect_ops(r: &RRect) -> Vec<printpdf::lopdf::content::Operation> {
    use printpdf::lopdf::content::Operation;
    use printpdf::lopdf::Object::Real;

    let RRect { x, y, w, h, radii: [tl, tr, br, bl] } = *r;
    if tl <= 0.0 && tr <= 0.0 && br <= 0.0 && bl <= 0.0 {
        return vec![Operation::new("re", vec![Real(x), Real(y), Real(w), Real(h)])];
    }
    let mut ops = Vec::with_capacity(10);
    // Bézier approximation constant for a quarter-circle arc.
    const K: f32 = 0.5523;

    // Counter-clockwise path from the bottom edge (Y-up coordinates: the
    // bottom edge carries the visual BL/BR corners, the top edge TL/TR).
    // A zero radius degenerates its curve to the corner point.
    ops.push(Operation::new("m", vec![Real(x + bl), Real(y)]));
    ops.push(Operation::new("l", vec![Real(x + w - br), Real(y)]));
    ops.push(Operation::new("c", vec![
        Real(x + w - br + K * br), Real(y),
        Real(x + w), Real(y + br - K * br),
        Real(x + w), Real(y + br),
    ]));
    ops.push(Operation::new("l", vec![Real(x + w), Real(y + h - tr)]));
    ops.push(Operation::new("c", vec![
        Real(x + w), Real(y + h - tr + K * tr),
        Real(x + w - tr + K * tr), Real(y + h),
        Real(x + w - tr), Real(y + h),
    ]));
    ops.push(Operation::new("l", vec![Real(x + tl), Real(y + h)]));
    ops.push(Operation::new("c", vec![
        Real(x + tl - K * tl), Real(y + h),
        Real(x), Real(y + h - tl + K * tl),
        Real(x), Real(y + h - tl),
    ]));
    ops.push(Operation::new("l", vec![Real(x), Real(y + bl)]));
    ops.push(Operation::new("c", vec![
        Real(x), Real(y + bl - K * bl),
        Real(x + bl - K * bl), Real(y),
        Real(x + bl), Real(y),
    ]));
    ops.push(Operation::new("h", vec![]));
    ops
}
/// Add the path of `r` (page mm, top-left origin) to the layer.
fn add_rrect_path(layer: &PdfLayerReference, r: &RRect, bleed: f32, page_h_mm: f32) {
    for op in rounded_rect_ops(&pdf_rrect(r, bleed, page_h_mm)) { layer.add_operation(op); }
}


#[inline]
fn mm_to_pt(mm: f32) -> f32 { mm * 72.0 / 25.4 }

/// A hex colour as 0..1 RGB floats, `fallback` when it does not parse.
fn rgb01(color: &str, fallback: (u8, u8, u8)) -> (f32, f32, f32) {
    let (r, g, b) = parse_hex_color(color).unwrap_or(fallback);
    (r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0)
}

/// Fill a rectangle with the layer's current fill colour (PDF bottom-left coords).
fn fill_rect(layer: &PdfLayerReference, x: f32, y: f32, w: f32, h: f32) {
    if w <= 0.0 || h <= 0.0 { return; }
    layer.add_rect(printpdf::Rect {
        ll: Point::new(Mm(x), Mm(y)),
        ur: Point::new(Mm(x + w), Mm(y + h)),
        mode: path::PaintMode::Fill,
        winding: path::WindingOrder::NonZero,
    });
}

/// Build a lopdf dictionary that overrides TrimBox and adds BleedBox on a page.
///
/// The printpdf serializer writes TrimBox = MediaBox by default, which incorrectly
/// includes the bleed area. We replace it with the actual trim (content) rectangle and
/// add the BleedBox that preflighting tools use to identify the bleed extent.
/// When a cover wrap allowance is present the media extends `wrap` beyond the
/// BleedBox on every side (MediaBox ⊇ BleedBox ⊇ TrimBox).
///
/// All coordinates are in PDF user-space points (1 pt = 1/72 inch).
///   MediaBox / BleedBox: [0, 0, total_w_pt, total_h_pt]
///   TrimBox:             [bleed_pt, bleed_pt, total_w_pt − bleed_pt, total_h_pt − bleed_pt]
fn page_box_extension(trim_w: f32, ph: f32, bleed: f32, wrap: f32) -> printpdf::lopdf::Dictionary {
    const PT_PER_MM: f32 = 72.0 / 25.4;
    let margin_pt = (bleed + wrap) * PT_PER_MM;  // trim inset from the media edge
    let wrap_pt   = wrap * PT_PER_MM;            // bleed-box inset from the media edge
    let total_w   = (trim_w + 2.0 * (bleed + wrap)) * PT_PER_MM;
    let total_h   = (ph     + 2.0 * (bleed + wrap)) * PT_PER_MM;

    use printpdf::lopdf::Object::{Array, Real};
    let trim_box  = Array(vec![Real(margin_pt), Real(margin_pt), Real(total_w - margin_pt), Real(total_h - margin_pt)]);
    let bleed_box = Array(vec![Real(wrap_pt),   Real(wrap_pt),   Real(total_w - wrap_pt),   Real(total_h - wrap_pt)]);

    let mut dict = printpdf::lopdf::Dictionary::new();
    dict.set("TrimBox",  trim_box);
    dict.set("BleedBox", bleed_box);
    dict
}

fn draw_crop_marks(layer: &PdfLayerReference, bleed: f32, pw: f32, ph: f32) {
    let mark_len = 5.0_f32;
    let offset = bleed;
    let total_w = pw + 2.0 * bleed;
    let total_h = ph + 2.0 * bleed;
    layer.set_outline_color(Color::Rgb(Rgb::new(0.0, 0.0, 0.0, None)));
    layer.set_outline_thickness(0.25);

    for (cx, cy) in [(offset, offset), (offset + pw, offset), (offset, offset + ph), (offset + pw, offset + ph)] {
        let h_start = if cx <= offset { (cx - mark_len).max(0.0) } else { cx };
        let h_end   = if cx <= offset { cx } else { (cx + mark_len).min(total_w) };
        layer.add_line(Line {
            points: vec![
                (Point::new(Mm(h_start), Mm(cy)), false),
                (Point::new(Mm(h_end),   Mm(cy)), false),
            ],
            is_closed: false,
        });
        let v_start = if cy <= offset { (cy - mark_len).max(0.0) } else { cy };
        let v_end   = if cy <= offset { cy } else { (cy + mark_len).min(total_h) };
        layer.add_line(Line {
            points: vec![
                (Point::new(Mm(cx), Mm(v_start)), false),
                (Point::new(Mm(cx), Mm(v_end)),   false),
            ],
            is_closed: false,
        });
    }
}

/// Fill a border ring (page mm) with the even-odd rule.
fn draw_border(layer: &PdfLayerReference, ring: &Ring, color: &str, bleed: f32, page_h_mm: f32) {
    use printpdf::lopdf::content::Operation;
    let (cr, cg, cb) = rgb01(color, BLACK);
    layer.save_graphics_state();
    layer.set_fill_color(Color::Rgb(Rgb::new(cr, cg, cb, None)));
    add_rrect_path(layer, &ring.outer, bleed, page_h_mm);
    if !ring.inner.is_empty() { add_rrect_path(layer, &ring.inner, bleed, page_h_mm); }
    layer.add_operation(Operation::new("f*", vec![]));
    layer.restore_graphics_state();
}

// ---------------------------------------------------------------------------
// Text element rendering
// ---------------------------------------------------------------------------

/// Axis-aligned bounds, in spread mm, of a text element's laid-out box after
/// its rotation about the box centre (as `draw_text_elements` rotates it).
fn text_bounds_mm(el: &TextElement, fonts: &FontRegistry) -> Rect {
    let layout = layout_text(el, fonts);
    let (sin_r, cos_r) = el.rotation_deg.to_radians().sin_cos();
    let (half_w, half_h) = (layout.w_mm / 2.0, layout.h_mm / 2.0);
    let ext_x = half_w * cos_r.abs() + half_h * sin_r.abs();
    let ext_y = half_w * sin_r.abs() + half_h * cos_r.abs();
    let (cx, cy) = (el.x_mm + half_w, el.y_mm + half_h);
    Rect::new(cx - ext_x, cy - ext_y, 2.0 * ext_x, 2.0 * ext_y)
}

/// Draw all text elements onto `layer`, line by line as `layout_text` placed
/// them (the canvas draws the same layout). Every face is embedded: the
/// element's registered font, else Noto Sans; glyph ids are written directly,
/// so any character the font covers comes out (no WinAnsi limit).
///
/// `spread_offset_x` is the left edge of this page's region within the spread
/// (non-zero for the right half of a cover spread split across two pages).
fn draw_text_elements(
    layer: &PdfLayerReference,
    elements: &[TextElement],
    spread_offset_x: f32,
    bleed: f32,
    page_h_mm: f32,
    pdf_doc: &PdfDocumentReference,
    font_cache: &mut HashMap<String, IndirectFontRef>,
    fonts: &FontRegistry,
) {
    use printpdf::lopdf::content::Operation;
    use printpdf::lopdf::Object::{Array, Real};
    use printpdf::lopdf::StringFormat::Hexadecimal;

    for el in elements {
        // The frontend always registers Noto Sans; without it there is no
        // embeddable font, and an unembedded one would break PDF/X-4.
        let Some(face) = fonts.resolve(&el.style.font_family, el.style.bold, el.style.italic) else { continue };
        let layout = layout_text(el, fonts);
        // Only add a face that draws glyphs: the subsetter drops fonts with
        // no used glyphs, which would leave a dangling Tf reference.
        if layout.lines.iter().all(|l| l.glyphs.is_empty()) { continue; }
        let key = font_key(&face.family, face.bold, face.italic);
        let font = match font_cache.get(&key) {
            Some(f) => f.clone(),
            None => match pdf_doc.add_external_font(std::io::Cursor::new(face.bytes.as_slice())) {
                Ok(f) => { font_cache.insert(key, f.clone()); f }
                Err(_) => continue,
            },
        };
        let (r, g, b) = rgb01(&el.style.color, BLACK);

        // Local layout point (mm, y down from the element's top-left) → page
        // point (pt, y up). Rotation is counter-clockwise about the box
        // centre, exactly as the canvas rotates the element.
        let (sin_r, cos_r) = el.rotation_deg.to_radians().sin_cos();
        let (half_w, half_h) = (layout.w_mm / 2.0, layout.h_mm / 2.0);
        let (cx, cy) = (el.x_mm - spread_offset_x + half_w, el.y_mm + half_h);
        let to_page = |lx: f32, ly: f32| -> (f32, f32) {
            let (dx, dy) = (lx - half_w, ly - half_h);
            let x = cx + dx * cos_r + dy * sin_r;
            let y = cy - dx * sin_r + dy * cos_r;
            (mm_to_pt(x + bleed), mm_to_pt(page_h_mm + bleed - y))
        };

        layer.save_graphics_state();
        layer.set_fill_color(Color::Rgb(Rgb::new(r, g, b, None)));
        layer.begin_text_section();
        layer.set_font(&font, el.style.font_size_pt);
        for line in layout.lines.iter().filter(|l| !l.glyphs.is_empty()) {
            let (tx, ty) = to_page(line.x_mm, line.baseline_mm);
            layer.add_operation(Operation::new("Tm", vec![
                Real(cos_r), Real(sin_r), Real(-sin_r), Real(cos_r), Real(tx), Real(ty),
            ]));
            // TJ: runs of 2-byte glyph ids, separated by kerning adjustments
            // in thousandths of an em (positive moves left).
            let mut parts = Vec::new();
            let mut run: Vec<u8> = Vec::new();
            for gl in &line.glyphs {
                if gl.kern_before != 0.0 {
                    if !run.is_empty() {
                        parts.push(printpdf::lopdf::Object::String(std::mem::take(&mut run), Hexadecimal));
                    }
                    parts.push(Real(-gl.kern_before * 1000.0 / layout.units_per_em));
                }
                run.extend_from_slice(&gl.gid.to_be_bytes());
            }
            if !run.is_empty() {
                parts.push(printpdf::lopdf::Object::String(run, Hexadecimal));
            }
            layer.add_operation(Operation::new("TJ", vec![Array(parts)]));
        }
        layer.end_text_section();

        if !layout.underlines.is_empty() {
            layer.add_operation(Operation::new("RG", vec![Real(r), Real(g), Real(b)]));
            for u in &layout.underlines {
                let (x0, y0) = to_page(u.x_mm, u.y_mm);
                let (x1, y1) = to_page(u.x_mm + u.w_mm, u.y_mm);
                layer.add_operation(Operation::new("w", vec![Real(mm_to_pt(u.thickness_mm))]));
                layer.add_operation(Operation::new("m", vec![Real(x0), Real(y0)]));
                layer.add_operation(Operation::new("l", vec![Real(x1), Real(y1)]));
                layer.add_operation(Operation::new("S", vec![]));
            }
        }

        layer.restore_graphics_state();
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::PhotobookDocument;

    fn adobe_profile() -> Vec<u8> {
        moxcms::ColorProfile::new_adobe_rgb().encode().unwrap()
    }

    fn tagged_jpeg(profile: &[u8]) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(256, 256, image::Rgb([128, 64, 32]));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 100)
            .encode_image(&img).unwrap();
        let mut tagged = vec![0xff, 0xd8, 0xff, 0xe2];
        tagged.extend_from_slice(&((profile.len() + 16) as u16).to_be_bytes());
        tagged.extend_from_slice(b"ICC_PROFILE\0\x01\x01");
        tagged.extend_from_slice(profile);
        tagged.extend_from_slice(&jpeg[2..]);
        tagged
    }

    fn assert_adobe_sample(pixel: &[u8]) {
        // Adobe RGB (gamma 563/256) -> XYZ -> sRGB, independently calculated.
        // Allow for 8-bit rounding and JPEG quantisation.
        for (&actual, expected) in pixel.iter().zip([146u8, 62, 23]) {
            assert!(actual.abs_diff(expected) <= 3, "unexpected colour: {pixel:?}");
        }
    }

    #[test]
    fn export_converts_adobe_rgb_after_print_resampling() {
        let profile = adobe_profile();
        let pixels = image::RgbImage::from_pixel(256, 256, image::Rgb([128, 64, 32]));
        let mut png_bytes = Vec::new();
        let mut info = png::Info::with_size(256, 256);
        info.color_type = png::ColorType::Rgb;
        info.icc_profile = Some(std::borrow::Cow::Borrowed(&profile));
        png::Encoder::with_info(&mut png_bytes, info).unwrap().write_header().unwrap()
            .write_image_data(pixels.as_raw()).unwrap();

        // Exercise PNG, full JPEG, and scale-factor JPEG profile extraction.
        let jpeg = tagged_jpeg(&profile);
        let decoded_images = [
            decode_image_bytes(&png_bytes).unwrap(),
            decode_image_bytes(&jpeg).unwrap(),
            jpeg_scaled_decode(&jpeg, 24, 24).unwrap(),
        ];
        for decoded in decoded_images {
            assert_eq!(decoded.icc_profile.as_deref(), Some(profile.as_slice()));
            // Decoding must retain the source colour values, not convert early.
            assert!(decoded.img.to_rgb8().get_pixel(0, 0)[0].abs_diff(128) <= 1);
            let rect = Rect::new(0.0, 0.0, 25.4, 25.4);
            let prepared = prepare_image(
                &decoded, &rect, &rect, 0.0, 25.4,
                0.0, 0.0, 1.0, 0.0, false, false, 24.0, &mut SpreadTimes::default(),
            ).unwrap();
            assert_eq!((prepared.xobj.width.0, prepared.xobj.height.0), (24, 24));
            if decoded.is_jpeg {
                let rgb = image::load_from_memory(&prepared.xobj.image_data).unwrap().to_rgb8();
                assert_adobe_sample(&rgb.get_pixel(0, 0).0);
            } else {
                assert_adobe_sample(&prepared.xobj.image_data[..3]);
                assert!(prepared.xobj.smask.is_none());
            }
        }
    }

    #[test]
    fn colour_conversion_preserves_alpha_and_srgb_colours() {
        let img = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            2, 3, image::Rgba([128, 64, 32, 79]),
        ));
        let converted = convert_to_srgb(img.clone(), Some(&adobe_profile())).to_rgba8();
        assert_eq!(converted.dimensions(), (2, 3));
        for pixel in converted.pixels() {
            assert_adobe_sample(&pixel.0[..3]);
            assert_eq!(pixel[3], 79);
        }
        let converted = convert_to_srgb(img.clone(), Some(SRGB_ICC)).to_rgba8();
        for (actual, expected) in converted.as_raw().iter().zip(img.as_bytes()) {
            assert!(actual.abs_diff(*expected) <= 1);
        }
        for profile in [None, Some(b"invalid ICC".as_slice())] {
            assert_eq!(convert_to_srgb(img.clone(), profile).as_bytes(), img.as_bytes());
        }
    }

    #[test]
    fn colour_conversion_handles_greyscale_profile() {
        let profile = moxcms::ColorProfile::new_gray_with_gamma(1.0).encode().unwrap();
        let img = image::DynamicImage::ImageLumaA8(image::GrayAlphaImage::from_pixel(
            1, 1, image::LumaA([128, 79]),
        ));
        let converted = convert_to_srgb(img, Some(&profile)).to_rgba8();
        // Linear-light 0.5 is approximately 188 in sRGB.
        let pixel = converted.get_pixel(0, 0);
        for channel in &pixel.0[..3] { assert!(channel.abs_diff(188) <= 1); }
        assert_eq!(pixel[3], 79);
    }

    fn assert_valid_pdf(bytes: &[u8]) {
        assert!(!bytes.is_empty(), "PDF must not be empty");
        assert!(bytes.starts_with(b"%PDF-"), "PDF must start with %PDF- header");
    }

    /// Build a one-spread document with a single unsplit frame, optionally
    /// with an image assigned.
    fn doc_single_frame(img_id: Option<&str>) -> PhotobookDocument {
        let mut doc = PhotobookDocument::new(210.0, 297.0, 3.0);
        if let Some(id) = img_id {
            let spread = &mut doc.spreads[1];
            let face_id = *spread.layout.faces.keys().next().unwrap();
            spread.layout.faces.get_mut(&face_id).unwrap().image.image_id = Some(id.to_string());
            doc.current_spread = 1;
        }
        doc
    }

    #[test]
    fn pdf_empty_frame_produces_valid_pdf() {
        let doc = doc_single_frame(None);
        let pdf = export_pdf(&doc, HashMap::new(), &FontRegistry::new());
        assert_valid_pdf(&pdf);
    }

    /// A 40×20 JPEG, red on the left half and blue on the right, with an EXIF
    /// orientation tag in the given byte order.
    fn oriented_jpeg(orientation: u16, little_endian: bool) -> Vec<u8> {
        use image::codecs::jpeg::JpegEncoder;
        let img = image::RgbImage::from_fn(40, 20, |x, _| {
            if x < 20 { image::Rgb([255, 0, 0]) } else { image::Rgb([0, 0, 255]) }
        });
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 95).encode_image(&img).unwrap();
        let (w16, w32): (fn(u16) -> [u8; 2], fn(u32) -> [u8; 4]) = if little_endian {
            (u16::to_le_bytes, u32::to_le_bytes)
        } else {
            (u16::to_be_bytes, u32::to_be_bytes)
        };
        let mut tiff = Vec::new();
        tiff.extend_from_slice(if little_endian { b"II" } else { b"MM" });
        tiff.extend_from_slice(&w16(42));
        tiff.extend_from_slice(&w32(8));
        tiff.extend_from_slice(&w16(1));                    // one entry
        tiff.extend_from_slice(&w16(0x0112));
        tiff.extend_from_slice(&w16(3));                    // SHORT
        tiff.extend_from_slice(&w32(1));
        tiff.extend_from_slice(&w16(orientation));
        tiff.extend_from_slice(&[0, 0]);
        tiff.extend_from_slice(&w32(0));                    // no next IFD
        let mut app1 = b"Exif\0\0".to_vec();
        app1.extend_from_slice(&tiff);
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&app1);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    #[test]
    fn exif_orientation_turns_the_decoded_photo_upright() {
        for le in [true, false] {
            let bytes = oriented_jpeg(6, le);
            assert_eq!(exif_orientation(&bytes), 6);
            let d = apply_orientation(decode_image_bytes(&bytes).unwrap(), 6);
            assert_eq!((d.img.width(), d.img.height()), (20, 40));
            assert_eq!((d.orig_w, d.orig_h), (20, 40));
            // A quarter turn clockwise puts the stored left (red) half on top.
            let rgb = d.img.to_rgb8();
            let top = rgb.get_pixel(10, 5);
            let bottom = rgb.get_pixel(10, 35);
            assert!(top[0] > 200 && top[2] < 60, "top {top:?}");
            assert!(bottom[2] > 200 && bottom[0] < 60, "bottom {bottom:?}");
        }
        assert_eq!(exif_orientation(&oriented_jpeg(1, true)), 1);
        let (b64, _) = make_jpeg(8, 8);
        use base64::Engine;
        let plain = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        assert_eq!(exif_orientation(&plain), 1);
    }

    #[test]
    fn scaled_jpeg_decode_keeps_the_needed_size() {
        let (b64, _) = make_jpeg(800, 600);
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        // Half size (400×300) is the coarsest scale that still covers 300×200.
        let d = jpeg_scaled_decode(&bytes, 300, 200).unwrap();
        assert_eq!((d.img.width(), d.img.height()), (400, 300));
        assert_eq!((d.orig_w, d.orig_h), (800, 600));
        assert!(jpeg_scaled_decode(&bytes, 500, 200).is_none(), "needs the full size");
    }

    #[test]
    fn prepared_photos_match_the_local_path() {
        use base64::Engine;
        let b64 = |w, h| base64::engine::general_purpose::STANDARD.decode(make_jpeg(w, h).0).unwrap();
        let mut doc = doc_with_n_frames(3, "a");
        let faces: Vec<u32> = doc.spreads[1].layout.faces.keys().copied().collect();
        let photos = [("a", b64(800, 600)), ("b", oriented_jpeg(6, true)), ("c", b64(1600, 900))];
        for (n, f) in faces.iter().enumerate() {
            let id = photos[n % photos.len()].0;
            let im = &mut doc.spreads[1].layout.faces.get_mut(f).unwrap().image;
            im.image_id = Some(id.to_string());
            im.rotation_deg = 7.0;
            im.pan_x = 0.3;
        }
        let src: HashMap<String, Vec<u8>> = photos.iter().map(|(id, b)| (id.to_string(), b.clone())).collect();
        let state = pdf_export_begin_with_bytes(&doc, src.clone(), FontRegistry::new(), ExportTarget::All).unwrap();
        let tasks = state.all_tasks(&doc);
        let job = tasks.iter().position(|t| !t.is_empty()).unwrap();
        assert_eq!(tasks[job].len(), faces.len());

        // Each prepared placement equals the one the page would make itself.
        let plan = plan_job(&doc, &state.jobs[job], state.bleed, state.ph);
        for (task, (_, local_task)) in tasks[job].iter().zip(plan_tasks(&plan, state.ph, state.print_dpi)) {
            let bytes = &src[&task.image_id];
            let (remote, _) = decode_prepared(prepare_task(&serde_json::to_string(task).unwrap(), bytes)).unwrap();
            let need = local_task.need(source_dims(bytes));
            let local = local_task.prepare(&decode_for(bytes, need.0, need.1).unwrap(), &mut SpreadTimes::default()).unwrap();
            assert_eq!(remote.xobj.image_data, local.xobj.image_data);
            assert_eq!((remote.xobj.width.0, remote.xobj.height.0), (local.xobj.width.0, local.xobj.height.0));
            assert_eq!((remote.crop.left, remote.crop.top, remote.crop.width, remote.crop.height),
                       (local.crop.left, local.crop.top, local.crop.width, local.crop.height));
            assert_eq!((remote.new_x_mm, remote.new_y_mm, remote.final_scale_x, remote.final_scale_y),
                       (local.new_x_mm, local.new_y_mm, local.final_scale_x, local.final_scale_y));
            assert_eq!(remote.rotate, local.rotate);
        }

        // A page whose photos all arrived prepared needs no source bytes.
        let mut state = pdf_export_begin_with_bytes(&doc, HashMap::new(), FontRegistry::new(), ExportTarget::All).unwrap();
        let mut drawn = 0;
        while state.next_job < state.jobs.len() {
            let j = state.next_job;
            for (k, task) in tasks[j].iter().enumerate() {
                state.stage_prepared(j, k, prepare_task(&serde_json::to_string(task).unwrap(), &src[&task.image_id]));
            }
            assert!(state.pending_images(&doc).is_empty());
            drawn += pdf_export_spread_one(&mut state, &doc).image_count;
        }
        assert_eq!(drawn as usize, faces.len());
        assert_valid_pdf(&pdf_export_finish(state));
    }

    /// The colour the PDF paints at a page point (PDF coords, mm) for a
    /// prepared photo: the turn undone, then the bitmap read; None outside it.
    fn painted_at(prep: &Prepared, x: f32, y: f32) -> Option<[u8; 3]> {
        let (x, y) = match prep.rotate {
            Some(t) => {
                let (sin, cos) = t.angle_ccw.to_radians().sin_cos();
                let (dx, dy) = (x - t.cx_mm, y - t.cy_mm);
                (t.cx_mm + dx * cos + dy * sin, t.cy_mm - dx * sin + dy * cos)
            }
            None => (x, y),
        };
        let img = image::load_from_memory(&prep.xobj.image_data).unwrap().to_rgb8();
        let mm = |px: u32, scale: f32| px as f32 / prep.dpi * 25.4 * scale;
        let (w, h) = (mm(img.width(), prep.final_scale_x), mm(img.height(), prep.final_scale_y));
        let (u, v) = ((x - prep.new_x_mm) / w, 1.0 - (y - prep.new_y_mm) / h);
        if !(0.0..=1.0).contains(&u) || !(0.0..=1.0).contains(&v) { return None; }
        let px = |f: f32, n: u32| ((f * n as f32) as u32).min(n - 1);
        Some(img.get_pixel(px(u, img.width()), px(v, img.height())).0)
    }

    /// A 400 × 400 px JPEG in quadrants: red, green / blue, white.
    fn quadrant_jpeg() -> Vec<u8> {
        let img = image::RgbImage::from_fn(400, 400, |x, y| image::Rgb(match (x < 200, y < 200) {
            (true, true) => [255, 0, 0], (false, true) => [0, 255, 0],
            (true, false) => [0, 0, 255], (false, false) => [255, 255, 255],
        }));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 95).encode_image(&img).unwrap();
        jpeg
    }

    #[test]
    fn turned_and_mirrored_photos_are_placed_like_the_canvas() {
        // The same expectations as the CEWE export's baked photos
        // (cewe_export.rs baked_photo_turns_and_mirrors_like_the_canvas).
        let jpeg = quadrant_jpeg();
        let (bleed, ph) = (3.0, 100.0);
        let frame = Rect::new(10.0, 20.0, 50.0, 50.0);
        let quadrants = |rotation_deg: f32, flip_h: bool, flip_v: bool| -> String {
            let decoded = decode_for(&jpeg, 400, 400).unwrap();
            let prep = prepare_image(&decoded, &frame, &frame, bleed, ph, 0.5, 0.5, 1.0, rotation_deg,
                                     flip_h, flip_v, 300.0, &mut SpreadTimes::default()).unwrap();
            // Quadrant centres of the frame, TL TR BL BR, in PDF coords.
            let at = |fx: f32, fy: f32| (frame.x + bleed + fx * frame.w, ph + bleed - frame.y - fy * frame.h);
            [(0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75)].map(|(fx, fy)| {
                let (x, y) = at(fx, fy);
                match painted_at(&prep, x, y).expect("covered").map(|c| c > 128) {
                    [true, false, false] => 'r', [false, true, false] => 'g',
                    [false, false, true] => 'b', [true, true, true] => 'w', _ => '?',
                }
            }).iter().collect()
        };
        assert_eq!(quadrants(0.0, false, false), "rgbw");
        assert_eq!(quadrants(0.0, true, false), "grwb");
        assert_eq!(quadrants(0.0, false, true), "bwrg");
        assert_eq!(quadrants(90.0, false, false), "gwrb");
        assert_eq!(quadrants(180.0, false, false), "wbgr");
        assert_eq!(quadrants(90.0, true, false), "wgbr");
    }

    #[test]
    fn a_turned_photo_pans_along_its_own_axes() {
        // A 2:1 photo, red left and blue right, in a square frame turned a
        // quarter: the canvas pans along the photo's long side, now upright,
        // so a pan to the start fills the frame red and to the end blue.
        let img = image::RgbImage::from_fn(800, 400, |x, _| image::Rgb(if x < 400 { [255, 0, 0] } else { [0, 0, 255] }));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 95).encode_image(&img).unwrap();
        let (bleed, ph) = (3.0, 100.0);
        let frame = Rect::new(10.0, 20.0, 50.0, 50.0);
        for (pan_x, want) in [(0.0, [true, false]), (1.0, [false, true])] {
            let decoded = decode_for(&jpeg, 800, 400).unwrap();
            let prep = prepare_image(&decoded, &frame, &frame, bleed, ph, pan_x, 0.5, 1.0, 90.0,
                                     false, false, 300.0, &mut SpreadTimes::default()).unwrap();
            for (fx, fy) in [(0.1, 0.1), (0.9, 0.1), (0.1, 0.9), (0.9, 0.9), (0.5, 0.5)] {
                let (x, y) = (frame.x + bleed + fx * frame.w, ph + bleed - frame.y - fy * frame.h);
                let c = painted_at(&prep, x, y).expect("covered");
                assert_eq!([c[0] > 128, c[2] > 128], want, "pan {pan_x} at ({fx}, {fy}): {c:?}");
            }
        }
    }

    #[test]
    fn turned_photo_panned_to_its_edge_still_covers_the_frame() {
        let img = image::RgbImage::from_pixel(1200, 400, image::Rgb([200, 100, 50]));
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 90).encode_image(&img).unwrap();
        let (bleed, ph) = (3.0, 100.0);
        let frame = Rect::new(10.0, 20.0, 60.0, 40.0);
        for (pan_x, pan_y, rot, flip_h) in [(0.0, 0.42, 11.0, false), (1.0, 0.0, -25.0, false), (0.0, 1.0, 40.0, true)] {
            let decoded = decode_for(&jpeg, 1200, 400).unwrap();
            let prep = prepare_image(&decoded, &frame, &frame, bleed, ph, pan_x, pan_y, 1.2, rot,
                                     flip_h, false, 300.0, &mut SpreadTimes::default()).unwrap();
            for (fx, fy) in [(0.01, 0.01), (0.99, 0.01), (0.01, 0.99), (0.99, 0.99), (0.5, 0.5)] {
                let (x, y) = (frame.x + bleed + fx * frame.w, ph + bleed - frame.y - fy * frame.h);
                assert!(painted_at(&prep, x, y).is_some(), "pan {pan_x},{pan_y} turn {rot}: ({fx}, {fy}) uncovered");
            }
        }
    }

    #[test]
    fn staged_images_follow_the_pages() {
        let mut doc = doc_single_frame(Some("a"));
        doc.add_spread();
        let last = doc.spreads.len() - 1;
        let face_id = *doc.spreads[last].layout.faces.keys().next().unwrap();
        doc.spreads[last].layout.faces.get_mut(&face_id).unwrap().image.image_id = Some("b".into());
        let (b64, _) = make_jpeg(64, 64);
        use base64::Engine;
        let jpeg = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();

        let mut state = pdf_export_begin_with_bytes(
            &doc, HashMap::new(), FontRegistry::new(), ExportTarget::All,
        ).unwrap();
        let mut seen = Vec::new();
        while state.next_job < state.jobs.len() {
            for id in state.pending_images(&doc) {
                seen.push(id.clone());
                state.image_src.insert(id, jpeg.clone());
            }
            assert!(state.image_src.len() <= 1, "only the page in flight is held");
            pdf_export_spread_one(&mut state, &doc);
            // Each photo sits on one page, so it is gone once that page is done.
            assert!(state.image_src.is_empty());
        }
        assert_eq!(seen, ["a", "b"]);
        assert!(state.image_src.is_empty() && state.decoded.is_empty());
        assert_valid_pdf(&pdf_export_finish(state));
    }

    #[test]
    fn pdf_single_jpeg_produces_valid_pdf() {
        let (b64, _) = make_jpeg(100, 100);
        let doc = doc_single_frame(Some("img"));
        let pdf = run_export(&doc, "img", &b64, 100, 100);
        assert_valid_pdf(&pdf);
    }

    #[test]
    fn pdf_single_png_produces_valid_pdf() {
        let (b64, _) = make_png(100, 100);
        let doc = doc_single_frame(Some("img"));
        let pdf = run_export(&doc, "img", &b64, 100, 100);
        assert_valid_pdf(&pdf);
    }

    #[test]
    fn pdf_tiny_image_produces_valid_pdf() {
        // 1×1 pixel is the smallest valid image.
        let (b64, _) = make_jpeg(1, 1);
        let doc = doc_single_frame(Some("img"));
        let pdf = run_export(&doc, "img", &b64, 1, 1);
        assert_valid_pdf(&pdf);
    }

    #[test]
    fn pdf_unknown_image_id_produces_valid_pdf() {
        // Frame references an image that isn't in the images JSON → should not
        // crash; the frame is rendered as empty.
        let (b64, _) = make_jpeg(100, 100);
        let doc = doc_single_frame(Some("missing_id"));
        let pdf = run_export(&doc, "other_id", &b64, 100, 100);
        assert_valid_pdf(&pdf);
    }

    #[test]
    fn pdf_single_jpeg_is_larger_than_empty() {
        let (b64, _) = make_jpeg(300, 300);
        let empty_pdf  = export_pdf(&doc_single_frame(None), HashMap::new(), &FontRegistry::new());
        let filled_pdf = run_export(&doc_single_frame(Some("img")), "img", &b64, 300, 300);
        assert!(filled_pdf.len() > empty_pdf.len(),
            "PDF with an image should be larger than one without");
    }

    /// Generate a synthetic PNG of size `w × h` pixels and return it as a
    /// base64-encoded string together with the raw byte length.
    fn make_png(w: u32, h: u32) -> (String, usize) {
        use image::{RgbaImage, Rgba};
        let mut img = RgbaImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                img.put_pixel(x, y, Rgba([(x * 255 / w.max(1)) as u8, (y * 255 / h.max(1)) as u8, 128, 255]));
            }
        }
        let mut png_bytes = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png).unwrap();
        let raw_len = png_bytes.len();
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
        (b64, raw_len)
    }

    /// Generate a synthetic JPEG of size `w × h` pixels and return it as a
    /// base64-encoded string together with the raw byte length for comparison.
    fn make_jpeg(w: u32, h: u32) -> (String, usize) {
        use image::{RgbImage, Rgb};
        use image::codecs::jpeg::JpegEncoder;

        let mut img = RgbImage::new(w, h);
        // Fill with a simple gradient so JPEG has something real to compress.
        for y in 0..h {
            for x in 0..w {
                img.put_pixel(x, y, Rgb([
                    (x * 255 / w) as u8,
                    (y * 255 / h) as u8,
                    128,
                ]));
            }
        }
        let mut jpeg_bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg_bytes, 90)
            .encode_image(&img)
            .unwrap();

        let raw_len = jpeg_bytes.len();
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg_bytes);
        (b64, raw_len)
    }

    /// Build a one-spread document split into `n_cols` equal vertical frames.
    fn doc_with_n_frames(n_cols: usize, img_id: &str) -> PhotobookDocument {
        let mut doc = PhotobookDocument::new(210.0, 297.0, 3.0);
        let spread = &mut doc.spreads[1];
        let layout = &mut spread.layout;

        let mut current_id: u32 = *layout.faces.keys().next().unwrap();
        for i in 0..n_cols.saturating_sub(1) {
            let ratio = 1.0 / (n_cols - i) as f32;
            let (rx, ry, rw, rh) = layout.face_rect(current_id).unwrap();
            let x = rx + ratio * rw;
            layout.split_face(current_id, x, crate::layout::SplitAxis::Vertical);
            if let Some(face) = layout.faces.get_mut(&current_id) {
                face.image.image_id = Some(img_id.to_string());
            }
            let probe_x = (x + rx + rw) / 2.0;
            current_id = layout.face_at(probe_x, ry + rh * 0.5)
                .unwrap_or(current_id);
        }
        if let Some(face) = layout.faces.get_mut(&current_id) {
            face.image.image_id = Some(img_id.to_string());
        }

        doc.current_spread = 1;
        doc
    }

    fn run_export(doc: &PhotobookDocument, img_id: &str, b64: &str, w: u32, h: u32) -> Vec<u8> {
        use base64::Engine;
        let _ = (w, h);
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        export_pdf(doc, HashMap::from([(img_id.to_string(), bytes)]), &FontRegistry::new())
    }

    #[test]
    fn pdf_size_scales_with_placement_count() {
        let (b64, src_bytes) = make_jpeg(3000, 2000);
        println!("Source JPEG size: {} KB", src_bytes / 1024);

        let sizes: Vec<(usize, usize)> = (1..=4)
            .map(|n| {
                let doc = doc_with_n_frames(n, "img");
                let pdf = run_export(&doc, "img", &b64, 3000, 2000);
                let kb = pdf.len() / 1024;
                println!("{n} frame(s): {} KB", kb);
                (n, pdf.len())
            })
            .collect();

        // Validate PDFs are non-empty.
        for (n, sz) in &sizes {
            assert!(*sz > 0, "{n} frames produced empty PDF");
        }

        // With cropping + print-DPI resampling the spread width is constant,
        // so N placements should not cost significantly more than 1.
        // Allow up to 1.5× growth from 1 → 4 frames (mostly PDF structure overhead).
        let size_1 = sizes[0].1 as f64;
        let size_4 = sizes[3].1 as f64;
        let ratio = size_4 / size_1;
        println!("Size ratio 4-frame / 1-frame: {:.2}×", ratio);
        assert!(
            ratio < 1.5,
            "4-frame PDF is {:.2}× the 1-frame size — cropping is not working correctly",
            ratio
        );
    }

    /// Verify that TrimBox and BleedBox are correctly set in the exported PDF.
    ///
    /// The exact page width varies per spread (cover includes spine), so we derive
    /// expected values from the MediaBox rather than hard-coding mm arithmetic.
    /// Invariants that must hold for every page:
    ///   BleedBox == MediaBox          (full bleed-extended page)
    ///   TrimBox  == MediaBox inset by bleed_pt on all four sides
    #[test]
    fn pdf_page_boxes_trimbox_and_bleedbox() {
        const PT_PER_MM: f32 = 72.0 / 25.4;
        let bleed_pt = 3.0_f32 * PT_PER_MM; // doc uses 3mm bleed

        let doc = doc_single_frame(None);
        let pdf = export_pdf(&doc, HashMap::new(), &FontRegistry::new());

        let parsed = printpdf::lopdf::Document::load_mem(&pdf)
            .expect("PDF should be parseable by lopdf");

        let pages = parsed.get_pages();
        assert!(!pages.is_empty(), "PDF should have at least one page");

        let tol = 0.01_f32;
        for (_page_num, page_id) in pages {
            let page_dict = parsed.get_object(page_id)
                .and_then(|o| o.as_dict())
                .expect("page object should be a dictionary");

            let get_box = |key: &[u8]| -> Vec<f32> {
                page_dict.get(key)
                    .unwrap_or_else(|_| panic!("/{} should be present", String::from_utf8_lossy(key)))
                    .as_array()
                    .unwrap_or_else(|_| panic!("/{} should be an array", String::from_utf8_lossy(key)))
                    .iter()
                    .map(|o| o.as_float().expect("box element should be numeric"))
                    .collect()
            };

            let media  = get_box(b"MediaBox");
            let trim   = get_box(b"TrimBox");
            let bleed  = get_box(b"BleedBox");

            assert_eq!(media.len(), 4);
            assert_eq!(trim.len(),  4);
            assert_eq!(bleed.len(), 4);

            // BleedBox == MediaBox
            for i in 0..4 {
                assert!((bleed[i] - media[i]).abs() < tol,
                    "BleedBox[{i}] ({}) should equal MediaBox[{i}] ({})", bleed[i], media[i]);
            }

            // TrimBox is MediaBox inset by bleed_pt
            assert!((trim[0] - bleed_pt).abs() < tol,          "TrimBox x0 wrong: got {}", trim[0]);
            assert!((trim[1] - bleed_pt).abs() < tol,          "TrimBox y0 wrong: got {}", trim[1]);
            assert!((trim[2] - (media[2] - bleed_pt)).abs() < tol, "TrimBox x1 wrong: got {}", trim[2]);
            assert!((trim[3] - (media[3] - bleed_pt)).abs() < tol, "TrimBox y1 wrong: got {}", trim[3]);
        }
    }

    fn export_with_target(doc: &PhotobookDocument, target: ExportTarget) -> Vec<u8> {
        export_with_target_fonts(doc, target, &FontRegistry::new())
    }

    fn page_dicts(parsed: &printpdf::lopdf::Document) -> Vec<printpdf::lopdf::Dictionary> {
        parsed.get_pages().values()
            .map(|id| parsed.get_object(*id).and_then(|o| o.as_dict()).unwrap().clone())
            .collect()
    }

    fn box_array(dict: &printpdf::lopdf::Dictionary, key: &[u8]) -> Vec<f32> {
        dict.get(key).unwrap().as_array().unwrap()
            .iter().map(|o| o.as_float().unwrap()).collect()
    }

    /// The exported PDF must identify as PDF/X-4: PDF 1.6 header, GTS_PDFX
    /// output intent with an embedded RGB destination profile (under the
    /// spec-correct /DestOutputProfile key), XMP metadata, and a document ID.
    #[test]
    fn pdf_is_pdfx4_with_srgb_output_intent() {
        let doc = doc_single_frame(None);
        let pdf = export_pdf(&doc, HashMap::new(), &FontRegistry::new());
        assert!(pdf.starts_with(b"%PDF-1.6"), "PDF/X-4 export should be PDF 1.6");

        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        let catalog = parsed.catalog().expect("catalog");

        let intents = catalog.get(b"OutputIntents").expect("OutputIntents present")
            .as_array().expect("OutputIntents is an array");
        assert_eq!(intents.len(), 1);
        let intent = intents[0].as_dict().expect("output intent dictionary");
        assert_eq!(intent.get(b"S").unwrap().as_name().unwrap(), b"GTS_PDFX");
        let profile_id = intent.get(b"DestOutputProfile")
            .expect("DestOutputProfile present (not the misspelled long form)")
            .as_reference().unwrap();
        let profile = parsed.get_object(profile_id).unwrap().as_stream().unwrap();
        assert_eq!(profile.dict.get(b"N").unwrap().as_i64().unwrap(), 3,
            "destination profile should be 3-component (RGB)");
        assert!(!profile.content.is_empty(), "ICC profile bytes should be embedded");

        assert!(catalog.has(b"Metadata"), "XMP metadata stream should be referenced");
        assert!(parsed.trailer.has(b"ID"), "trailer should carry a document ID");

        // The XMP packet must be scannable in the raw bytes (uncompressed).
        let needle = b"pdfxid:GTS_PDFXVersion";
        assert!(pdf.windows(needle.len()).any(|w| w == needle),
            "uncompressed XMP packet with pdfxid:GTS_PDFXVersion should be present");
    }

    /// Every dictionary in the file, including those nested inline.
    fn all_dicts(parsed: &printpdf::lopdf::Document) -> Vec<printpdf::lopdf::Dictionary> {
        use printpdf::lopdf::Object;
        fn walk(o: &Object, out: &mut Vec<printpdf::lopdf::Dictionary>) {
            match o {
                Object::Dictionary(d) => { out.push(d.clone()); for (_, v) in d.iter() { walk(v, out); } }
                Object::Stream(s) => walk(&Object::Dictionary(s.dict.clone()), out),
                Object::Array(a) => for v in a { walk(v, out); },
                _ => {}
            }
        }
        let mut out = Vec::new();
        for o in parsed.objects.values() { walk(o, &mut out); }
        out
    }

    fn doc_with_shadow(blur: f32) -> PhotobookDocument {
        let mut doc = doc_single_frame(Some("img"));
        let face = doc.spreads[1].layout.faces.values_mut().next().unwrap();
        face.box_model.face_rotation_deg = 4.0;
        face.box_model.border.radius_tl = 3.0;
        face.box_model.shadow = crate::layout::Shadow {
            distance: 2.0, angle: 135.0, blur, color: "#203040".into(), opacity: 0.4,
        };
        face.box_model.opacity = 0.6;
        doc
    }

    /// A frame with a blurred shadow and opacity < 1 still exports as PDF/X-4:
    /// the shadow is an image with an indirect soft mask, the opacity an
    /// ExtGState alpha (scaled into the shadow's alpha too).
    #[test]
    fn pdf_shadow_and_opacity_stay_pdfx4() {
        let (b64, _) = make_jpeg(100, 100);
        let pdf = run_export(&doc_with_shadow(3.0), "img", &b64, 100, 100);
        assert!(pdf.starts_with(b"%PDF-1.6"));
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        let catalog = parsed.catalog().unwrap();
        let intents = catalog.get(b"OutputIntents").unwrap().as_array().unwrap();
        assert_eq!(intents[0].as_dict().unwrap().get(b"S").unwrap().as_name().unwrap(), b"GTS_PDFX");

        let masked: Vec<_> = parsed.objects.values().filter_map(|o| o.as_stream().ok())
            .filter(|s| s.dict.get(b"Subtype").and_then(|v| v.as_name()).ok() == Some(b"Image"))
            .filter_map(|s| s.dict.get(b"SMask").ok().and_then(|m| m.as_reference().ok()).map(|r| (s, r)))
            .collect();
        assert_eq!(masked.len(), 1, "one shadow image with an indirect soft mask");
        let (image, mask_ref) = masked[0];
        let mask = parsed.get_object(mask_ref).unwrap().as_stream().unwrap();
        assert_eq!(mask.dict.get(b"ColorSpace").unwrap().as_name().unwrap(), b"DeviceGray");
        for key in [&b"Width"[..], b"Height"] {
            assert_eq!(mask.dict.get(key).unwrap().as_i64().unwrap(), image.dict.get(key).unwrap().as_i64().unwrap());
        }
        assert_ne!(image.dict.get(b"Width").unwrap().as_i64().unwrap(), image.dict.get(b"Height").unwrap().as_i64().unwrap(),
            "the mask follows the (non-square) outline");

        let alphas: Vec<f32> = all_dicts(&parsed).iter()
            .filter_map(|d| d.get(b"ca").ok().and_then(|v| v.as_float().ok())).collect();
        assert!(alphas.iter().any(|a| (a - 0.6).abs() < 1e-3), "frame opacity: {alphas:?}");
        assert!(alphas.iter().any(|a| (a - 0.24).abs() < 1e-3), "shadow alpha × frame opacity: {alphas:?}");
    }

    /// Image XObjects in the file: (width, height) in pixels.
    fn image_sizes(parsed: &printpdf::lopdf::Document) -> Vec<(i64, i64)> {
        parsed.objects.values().filter_map(|o| o.as_stream().ok())
            .filter(|s| s.dict.get(b"Subtype").and_then(|v| v.as_name()).ok() == Some(b"Image"))
            .map(|s| (s.dict.get(b"Width").unwrap().as_i64().unwrap(), s.dict.get(b"Height").unwrap().as_i64().unwrap()))
            .collect()
    }

    /// Single-page jobs: each page's gutter-side bleed continues its own
    /// colour and Left/Right photo; the facing page's are not drawn at all.
    #[test]
    fn pdf_body_pages_keep_gutter_bleed_to_their_own_page() {
        let (b64, _) = make_jpeg(400, 300);
        let mut doc = doc_with_background(crate::page::BgSpan::Right, 0.7);
        doc.spreads[1].left_bg = "#ff0000".into();
        doc.spreads[1].right_bg = "#00ff00".into();
        doc.export_body_pages = true;
        let pdf = run_export(&doc, "bg", &b64, 400, 300);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).unwrap();
        let pages: Vec<String> = parsed.get_pages().values()
            .map(|id| String::from_utf8_lossy(&parsed.get_page_content(*id).unwrap()).into_owned())
            .collect();
        let (left, right) = (&pages[pages.len() - 2], &pages[pages.len() - 1]);
        assert!(left.contains("1 0 0 rg") && !left.contains("0 1 0 rg"), "left page: own colour only\n{left}");
        assert!(!left.contains(" Do"), "left page: no facing photo\n{left}");
        assert!(right.contains("0 1 0 rg") && !right.contains("1 0 0 rg"), "right page: own colour only\n{right}");
        // The photo's clip starts at the media's gutter edge (x = 0).
        let clip = right.lines().skip_while(|l| !l.contains("/GS")).find(|l| l.ends_with(" re")).unwrap();
        assert!(clip.starts_with("0 0 "), "photo covers the gutter bleed: {clip}");
        // Fitted to page + bleed on all sides: the same crop as the spread
        // view, which only clips it at the fold.
        let r = doc.bg_rect_mm(&doc.spreads[1], crate::page::BgSpan::Right, 3.0);
        assert_eq!((r.x, r.w), (207.0, 216.0));
        let c = doc.bg_clip_mm(&doc.spreads[1], crate::page::BgSpan::Right, 3.0);
        assert_eq!((c.x, c.w), (210.0, 213.0));
    }

    fn doc_with_background(span: crate::page::BgSpan, opacity: f32) -> PhotobookDocument {
        let mut doc = PhotobookDocument::new(210.0, 297.0, 3.0);
        let mut image = crate::grid_layout::ImageContent::default();
        image.place("bg");
        doc.spreads[1].left_bg = "#203040".into();
        doc.spreads[1].set_bg_image(crate::page::BackgroundImage { span, image, opacity });
        doc
    }

    /// A background photo with opacity < 1 is drawn behind the (empty) frames
    /// of a spread and the file stays PDF/X-4: the photo is an image XObject,
    /// the fade an ExtGState constant alpha.
    #[test]
    fn pdf_background_photo_with_opacity_stays_pdfx4() {
        let (b64, _) = make_jpeg(400, 300);
        let doc = doc_with_background(crate::page::BgSpan::Spread, 0.5);
        let pdf = run_export(&doc, "bg", &b64, 400, 300);
        assert!(pdf.starts_with(b"%PDF-1.6"));
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        let intents = parsed.catalog().unwrap().get(b"OutputIntents").unwrap().as_array().unwrap();
        assert_eq!(intents[0].as_dict().unwrap().get(b"S").unwrap().as_name().unwrap(), b"GTS_PDFX");
        // The whole photo is visible across the spread (cover-fit to 426 × 303 mm).
        let sizes = image_sizes(&parsed);
        assert_eq!(sizes.len(), 1, "{sizes:?}");
        assert!(sizes[0].0 >= 395, "uncropped width: {sizes:?}");
        let alphas: Vec<f32> = all_dicts(&parsed).iter()
            .filter_map(|d| d.get(b"ca").ok().and_then(|v| v.as_float().ok())).collect();
        assert!(alphas.iter().any(|a| (a - 0.5).abs() < 1e-3), "background opacity: {alphas:?}");
    }

    /// A background border paints the page again: the same photo XObject is
    /// drawn a second time under an even-odd clip, so the file does not grow
    /// by a second copy of the photo.
    #[test]
    fn pdf_background_border_reuses_the_background_photo() {
        let (b64, _) = make_jpeg(400, 300);
        let mut doc = doc_with_background(crate::page::BgSpan::Spread, 1.0);
        let layout = &mut doc.spreads[1].layout;
        // The spread starts with one frame per page; border either.
        let id = *layout.faces.keys().next().unwrap();
        let face = layout.faces.get_mut(&id).unwrap();
        let b = &mut face.box_model.border;
        [b.width_top, b.width_right, b.width_bottom, b.width_left] = [4.0; 4];
        b.position = crate::layout::BorderPosition::Outer;
        b.background = true;
        face.box_model.face_rotation_deg = 5.0;
        let pdf = run_export(&doc, "bg", &b64, 400, 300);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        assert_eq!(image_sizes(&parsed).len(), 1, "one copy of the photo");
        let ops: Vec<_> = parsed.get_pages().values().flat_map(|&id| {
            let bytes = parsed.get_page_content(id).unwrap();
            printpdf::lopdf::content::Content::decode(&bytes).unwrap().operations
        }).collect();
        let draws = ops.iter().filter(|o| o.operator == "Do").count();
        assert!(draws >= 2, "background drawn under the frames and in the border: {draws}");
        assert!(ops.iter().any(|o| o.operator == "W"), "border clip");
    }

    /// Single-page interior jobs crop a spread background to their page, a
    /// page background is cropped to what reaches the other page's bleed, and
    /// nothing is drawn on an endpaper's blank page.
    #[test]
    fn pdf_background_photo_follows_page_jobs() {
        let (b64, _) = make_jpeg(400, 300);
        let mut doc = doc_with_background(crate::page::BgSpan::Spread, 1.0);
        doc.export_body_pages = true;
        let pdf = run_export(&doc, "bg", &b64, 400, 300);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).unwrap();
        let sizes = image_sizes(&parsed);
        assert_eq!(sizes.len(), 2, "one crop per page: {sizes:?}");
        assert!(sizes.iter().all(|&(w, _)| w > 190 && w < 215), "each page holds half: {sizes:?}");
        assert!(all_dicts(&parsed).iter().all(|d| d.get(b"ca").is_err()), "opaque: no alpha");

        let mut doc = doc_with_background(crate::page::BgSpan::Right, 1.0);
        doc.export_body_pages = true;
        let pdf = run_export(&doc, "bg", &b64, 400, 300);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).unwrap();
        // Only the right page carries it (incl. its gutter bleed).
        let widths: Vec<i64> = image_sizes(&parsed).iter().map(|s| s.0).collect();
        assert_eq!(widths.len(), 1, "{widths:?}");
        assert!(widths[0] > 200, "{widths:?}");

        // On the endpaper's blank page it is not exported at all.
        let mut doc = doc_with_background(crate::page::BgSpan::Left, 1.0);
        doc.add_spread();
        doc.endpapers = true;
        let pdf = run_export(&doc, "bg", &b64, 400, 300);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).unwrap();
        assert!(image_sizes(&parsed).is_empty());
    }

    #[test]
    fn pdf_hard_shadow_is_a_vector_fill() {
        let (b64, _) = make_jpeg(100, 100);
        let pdf = run_export(&doc_with_shadow(0.0), "img", &b64, 100, 100);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        assert!(!parsed.objects.values().filter_map(|o| o.as_stream().ok())
            .any(|s| s.dict.get(b"SMask").map_or(false, |m| m.as_reference().is_ok())), "no mask image");
        let alphas: Vec<f32> = all_dicts(&parsed).iter()
            .filter_map(|d| d.get(b"ca").ok().and_then(|v| v.as_float().ok())).collect();
        assert!(alphas.iter().any(|a| (a - 0.24).abs() < 1e-3), "{alphas:?}");
    }

    #[test]
    fn shadow_mask_is_a_blurred_outline() {
        // σ = 1 mm at 10 px/mm, 3σ padding: a 10 × 6 mm outline.
        let m = shadow_mask(&RRect::new(0.0, 0.0, 10.0, 6.0, [1.0; 4]), 1.0, 3.0, 10.0);
        assert_eq!((m.width, m.height), (160, 120));
        let at = |x: usize, y: usize| m.data[y * m.width + x];
        assert_eq!(at(80, 60), 255, "solid in the middle");
        assert_eq!(at(0, 0), 0, "clear at the padding corner");
        let edge = at(30, 60); // on the left edge of the outline
        assert!((100..=155).contains(&edge), "half-covered at the edge: {edge}");
        // Blurring keeps the shadow's mass (the 10 × 6 mm rounded rect).
        let mass: f32 = m.data.iter().map(|&v| v as f32 / 255.0).sum::<f32>() / 100.0;
        let area = 60.0 - (4.0 - std::f32::consts::PI);
        assert!((mass - area).abs() < 0.5, "{mass} vs {area}");
        // Three boxes reproduce the requested σ.
        for sigma in [1.0f32, 4.0, 13.0] {
            let var: f32 = box_radii_for_gauss(sigma).iter().map(|&r| { let w = (2 * r + 1) as f32; (w * w - 1.0) / 12.0 }).sum();
            assert!((var.sqrt() - sigma).abs() < 0.5, "{sigma}: {}", var.sqrt());
        }
    }

    #[test]
    fn rounded_rect_path_rounds_each_corner_on_its_own() {
        use printpdf::lopdf::Object;
        let pts = |op: &printpdf::lopdf::content::Operation| -> Vec<f32> {
            op.operands.iter().map(|o| match o { Object::Real(v) => *v, _ => f32::NAN }).collect()
        };
        assert_eq!(rounded_rect_ops(&RRect::new(0.0, 0.0, 20.0, 10.0, [0.0; 4]))[0].operator, "re");
        // Only the visual top-left corner rounded (PDF y-up: top edge at y = 10).
        let ops = rounded_rect_ops(&RRect::new(0.0, 0.0, 20.0, 10.0, [5.0, 0.0, 0.0, 0.0]));
        assert_eq!(pts(&ops[0]), vec![0.0, 0.0], "sharp bottom-left corner");
        let tl = ops.iter().filter(|o| o.operator == "c").nth(2).unwrap();
        assert_eq!(pts(tl)[4..], [0.0, 5.0], "top-left arc ends 5 below the top edge");
        assert_eq!(pts(&ops[5]), vec![5.0, 10.0], "top edge stops 5 short of the corner");
        let br = ops.iter().find(|o| o.operator == "c").unwrap();
        assert_eq!(pts(br)[4..], [20.0, 0.0], "bottom-right arc degenerates to the corner");
    }

    #[test]
    fn shadow_mask_rounds_only_its_rounded_corners() {
        // No blur: TL rounded with 3 mm, the others sharp, at 10 px/mm.
        let m = shadow_mask(&RRect::new(0.0, 0.0, 10.0, 6.0, [3.0, 0.0, 0.0, 0.0]), 0.0, 1.0, 10.0);
        let at = |x: usize, y: usize| m.data[y * m.width + x];
        let (x0, y0, x1, y1) = (10, 10, 10 + 100 - 1, 10 + 60 - 1); // outline pixels
        assert_eq!(at(x0, y0), 0, "rounded top-left corner is cut away");
        assert_eq!(at(x1, y0), 255, "sharp top-right corner");
        assert_eq!(at(x1, y1), 255, "sharp bottom-right corner");
        assert_eq!(at(x0, y1), 255, "sharp bottom-left corner");
    }

    #[test]
    fn build_jobs_cover_body_split_and_single_pages() {
        let mut doc = doc_single_frame(None); // cover + 1 content spread
        doc.export_body_pages = true;

        let cover = build_jobs(&doc, ExportTarget::Cover);
        assert_eq!(cover.len(), 1);
        assert!((cover[0].trim_w_mm - doc.spread_width_mm(&doc.spreads[0])).abs() < 1e-4);

        let body = build_jobs(&doc, ExportTarget::Body);
        assert_eq!(body.len(), 2, "one content spread → two single pages");
        assert_eq!(body[0].origin_x_mm, 0.0);
        assert!((body[1].origin_x_mm - 210.0).abs() < 1e-4);
        assert!((body[0].trim_w_mm - 210.0).abs() < 1e-4);

        doc.export_body_pages = false;
        let all = build_jobs(&doc, ExportTarget::All);
        assert_eq!(all.len(), 2, "spread mode: one page per spread");
    }

    /// Body-as-single-pages export: each output page is one trim page wide.
    #[test]
    fn pdf_body_pages_have_single_page_media() {
        const PT_PER_MM: f32 = 72.0 / 25.4;
        let mut doc = doc_single_frame(None);
        doc.export_body_pages = true;

        let pdf = export_with_target(&doc, ExportTarget::Body);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).unwrap();
        let pages = page_dicts(&parsed);
        assert_eq!(pages.len(), 2);
        for page in &pages {
            let media = box_array(page, b"MediaBox");
            let expected_w = (210.0 + 2.0 * 3.0) * PT_PER_MM;
            assert!((media[2] - expected_w).abs() < 0.01,
                "single-page media width: got {}, want {}", media[2], expected_w);
        }
    }

    /// Cover wrap allowance: MediaBox ⊇ BleedBox ⊇ TrimBox with the wrap
    /// between media and bleed, and the bleed between bleed-box and trim.
    #[test]
    fn pdf_cover_wrap_extends_media_beyond_bleed() {
        const PT_PER_MM: f32 = 72.0 / 25.4;
        let mut doc = doc_single_frame(None);
        doc.cover_wrap_mm = 15.0;

        let pdf = export_with_target(&doc, ExportTarget::Cover);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).unwrap();
        let pages = page_dicts(&parsed);
        assert_eq!(pages.len(), 1);

        let media = box_array(&pages[0], b"MediaBox");
        let bleed = box_array(&pages[0], b"BleedBox");
        let trim  = box_array(&pages[0], b"TrimBox");

        let wrap_pt  = 15.0 * PT_PER_MM;
        let bleed_pt = 3.0 * PT_PER_MM;
        let tol = 0.01;
        assert!((bleed[0] - (media[0] + wrap_pt)).abs() < tol, "BleedBox inset by wrap");
        assert!((trim[0]  - (bleed[0] + bleed_pt)).abs() < tol, "TrimBox inset by bleed inside BleedBox");

        // Cover trim width = 2 pages + spine (minimum 5mm applies here).
        let spine = doc.spine_mm();
        let expected_trim_w = (2.0 * 210.0 + spine) * PT_PER_MM;
        assert!(((trim[2] - trim[0]) - expected_trim_w).abs() < tol,
            "cover trim width: got {}, want {}", trim[2] - trim[0], expected_trim_w);
    }

    /// Peecho-style export: one file of single pages where the front cover
    /// (right half of the cover spread) comes first and the back cover
    /// (left half) comes last; endpaper blanks are not emitted.
    #[test]
    fn build_jobs_cover_pages_orders_front_first_back_last() {
        let mut doc = doc_single_frame(None); // cover + 1 content spread
        doc.add_spread();                     // need ≥2 content spreads for endpapers
        doc.export_cover_pages = true;
        doc.export_body_pages = true;
        doc.endpapers = true;

        let jobs = build_jobs(&doc, ExportTarget::All);
        let cover_w = doc.spread_width_mm(&doc.spreads[0]);

        // front cover, 1 page (left endpaper skipped), 2 pages, 1 page
        // (right endpaper skipped), back cover
        assert_eq!(jobs.len(), 1 + 1 + 1 + 1);
        assert_eq!(jobs[0].spread_idx, 0);
        assert!((jobs[0].origin_x_mm - (cover_w - 210.0)).abs() < 1e-4,
            "front cover is the right half of the cover spread");
        assert!((jobs[0].trim_w_mm - 210.0).abs() < 1e-4);
        // Spread 1 has a left endpaper: only its right page is emitted.
        assert_eq!(jobs[1].spread_idx, 1);
        assert!((jobs[1].origin_x_mm - 210.0).abs() < 1e-4);
        // Spread 2 has a right endpaper: only its left page is emitted.
        assert_eq!(jobs[2].spread_idx, 2);
        assert_eq!(jobs[2].origin_x_mm, 0.0);
        // Back cover last.
        let back = jobs.last().unwrap();
        assert_eq!(back.spread_idx, 0);
        assert_eq!(back.origin_x_mm, 0.0);
        assert!((back.trim_w_mm - 210.0).abs() < 1e-4);
    }

    /// The quoted page count is the full export's job count for every
    /// combination of the structural export settings, and equals the cover and
    /// body files together. Covers the case the old TypeScript estimate got
    /// wrong (body pages on, cover pages off: the wraparound cover is an extra
    /// page) and the legacy wraparound cover with cover-as-pages set.
    #[test]
    fn pdf_page_count_matches_build_jobs() {
        for body_pages in [false, true] {
            for cover_pages in [false, true] {
                for endpapers in [false, true] {
                    for normalized in [false, true] {
                        let mut doc = doc_single_frame(None);
                        doc.add_spread();
                        doc.add_spread();
                        doc.export_body_pages = body_pages;
                        doc.endpapers = endpapers;
                        if normalized {
                            doc.set_cover_pages_mode(cover_pages);
                        } else {
                            doc.export_cover_pages = cover_pages; // legacy wraparound cover
                        }
                        let all = build_jobs(&doc, ExportTarget::All).len();
                        let split = build_jobs(&doc, ExportTarget::Cover).len()
                            + build_jobs(&doc, ExportTarget::Body).len();
                        let what = format!("body={body_pages} cover={cover_pages} endpapers={endpapers} normalized={normalized}");
                        assert_eq!(pdf_page_count(&doc) as usize, all, "{what}");
                        assert_eq!(all, split, "{what}");
                    }
                }
            }
        }

        // The diverged case: cover + 3 content spreads, body as single pages,
        // wraparound cover → 1 cover page + 6 interior pages.
        let mut doc = doc_single_frame(None);
        doc.add_spread();
        doc.add_spread();
        doc.export_body_pages = true;
        assert_eq!(pdf_page_count(&doc), 7);
        // Legacy wraparound cover with cover-as-pages: front + 6 + back.
        doc.export_cover_pages = true;
        assert_eq!(pdf_page_count(&doc), 8);
    }

    #[test]
    fn page_count_rules_enforce_min_and_block_removal() {
        let mut doc = doc_single_frame(None); // 1 content spread = 2 pages
        doc.page_rule_min = 16;
        doc.page_rule_max = 120;
        doc.page_rule_multiple = 2;
        let added = doc.enforce_page_count_rules();
        assert_eq!(added, 7, "2 → 16 pages needs 7 more spreads");
        assert_eq!(doc.interior_page_count(), 16);
        assert!(!doc.can_remove_spreads(doc.spreads_to_remove()), "at the minimum, removal is blocked");
        assert!(doc.fits_page_max(doc.spreads_to_add()));

        doc.page_rule_max = 16;
        assert!(!doc.fits_page_max(doc.spreads_to_add()), "adding would pass the maximum");
        assert!(!doc.over_page_max());
        doc.add_spread();
        assert!(doc.over_page_max(), "the maximum is advisory");
    }

    /// CEWE-style rules (multiple of 4): Add and Remove step two spreads, and
    /// one spread from a count off the multiple.
    #[test]
    fn page_count_multiple_steps_back_onto_the_multiple() {
        let mut doc = doc_single_frame(None);
        doc.page_rule_min = 4;
        doc.page_rule_multiple = 4;
        assert_eq!(doc.enforce_page_count_rules(), 1, "2 → 4 pages");
        assert_eq!((doc.spreads_to_add(), doc.spreads_to_remove()), (2, 2));
        doc.add_spread(); // 6 pages: off the multiple
        assert_eq!((doc.spreads_to_add(), doc.spreads_to_remove()), (1, 1));
        doc.page_rule_multiple = 2;
        assert_eq!((doc.spreads_to_add(), doc.spreads_to_remove()), (1, 1));
    }

    /// Crop marks are opt-in: the default export must not contain the mark
    /// strokes, the opted-in export must paint more content.
    #[test]
    fn crop_marks_are_off_by_default() {
        let mut doc = doc_single_frame(None);
        let without = export_pdf(&doc, HashMap::new(), &FontRegistry::new());
        doc.export_crop_marks = true;
        let with = export_pdf(&doc, HashMap::new(), &FontRegistry::new());
        assert!(with.len() > without.len(),
            "enabling crop marks should add content ({} vs {} bytes)", with.len(), without.len());
    }

    // --- Text ---------------------------------------------------------------

    fn text_el(id: u32, content: &str, align: &str) -> TextElement {
        let mut t = TextElement::new(id, 20.0, 30.0);
        t.content = content.into();
        t.align = align.into();
        t.style.font_size_pt = 36.0;
        t
    }

    fn text_doc(texts: Vec<TextElement>) -> PhotobookDocument {
        let mut doc = doc_single_frame(None);
        doc.spreads[1].text_elements = texts;
        doc
    }

    /// Decoded content operations of every page that draws text.
    fn text_pages(pdf: &[u8]) -> (printpdf::lopdf::Document, Vec<Vec<printpdf::lopdf::content::Operation>>) {
        let parsed = printpdf::lopdf::Document::load_mem(pdf).expect("parseable PDF");
        let pages = parsed.get_pages().values().filter_map(|&id| {
            let bytes = parsed.get_page_content(id).ok()?;
            let ops = printpdf::lopdf::content::Content::decode(&bytes).ok()?.operations;
            ops.iter().any(|o| o.operator == "TJ").then_some(ops)
        }).collect();
        (parsed, pages)
    }

    fn reals(op: &printpdf::lopdf::content::Operation) -> Vec<f32> {
        op.operands.iter().map(|o| o.as_float().unwrap()).collect()
    }

    /// Glyph id → Unicode from every ToUnicode CMap in the file.
    fn to_unicode_map(parsed: &printpdf::lopdf::Document) -> HashMap<u16, char> {
        let mut map = HashMap::new();
        for o in parsed.objects.values() {
            let Ok(stream) = o.as_stream() else { continue };
            let content = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
            let text = String::from_utf8_lossy(&content);
            if !text.contains("beginbfchar") { continue; }
            for line in text.lines() {
                let hex: Vec<&str> = line.split(|c| c == '<' || c == '>')
                    .map(str::trim).filter(|t| !t.is_empty()).collect();
                if let [g, u] = hex[..] {
                    if let (Ok(g), Ok(u)) = (u16::from_str_radix(g, 16), u32::from_str_radix(u, 16)) {
                        if let Some(c) = char::from_u32(u) { map.insert(g, c); }
                    }
                }
            }
        }
        map
    }

    fn tj_gids(op: &printpdf::lopdf::content::Operation) -> Vec<u16> {
        op.operands[0].as_array().unwrap().iter()
            .filter_map(|o| o.as_str().ok())
            .flat_map(|b| b.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect::<Vec<_>>())
            .collect()
    }

    #[test]
    fn pdf_text_is_pdfx4_with_only_embedded_fonts() {
        let fonts = crate::font_registry::test_registry();
        let mut times = text_el(2, "Old project", "left");
        times.style.font_family = "Times New Roman".into();
        let mut courier = text_el(3, "Mono", "left");
        courier.style.font_family = "Courier".into();
        courier.style.bold = true;
        let pdf = export_pdf(&text_doc(vec![text_el(1, "Hello", "left"), times, courier]), HashMap::new(), &fonts);
        assert!(pdf.starts_with(b"%PDF-1.6"));
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        let intents = parsed.catalog().unwrap().get(b"OutputIntents").unwrap().as_array().unwrap();
        assert_eq!(intents[0].as_dict().unwrap().get(b"S").unwrap().as_name().unwrap(), b"GTS_PDFX");

        let dicts = all_dicts(&parsed);
        let is_type = |d: &printpdf::lopdf::Dictionary, t: &[u8]|
            d.get(b"Type").ok().and_then(|v| v.as_name().ok()) == Some(t);
        let fonts_in_pdf: Vec<_> = dicts.iter().filter(|d| is_type(d, b"Font")).collect();
        assert!(!fonts_in_pdf.is_empty());
        for f in &fonts_in_pdf {
            let sub = f.get(b"Subtype").unwrap().as_name().unwrap();
            assert!(sub == b"Type0" || sub == b"CIDFontType2",
                "only embedded CID fonts, got {}", String::from_utf8_lossy(sub));
            let base = f.get(b"BaseFont").unwrap().as_name().unwrap();
            for b14 in ["Helvetica", "Times-Roman", "Times-Bold", "Courier", "Courier-Bold", "Symbol"] {
                assert_ne!(base, b14.as_bytes(), "base-14 font must not appear");
            }
        }
        let descriptors: Vec<_> = dicts.iter().filter(|d| is_type(d, b"FontDescriptor")).collect();
        // Regular (Hello + Times fallback share it) and Bold (Courier fallback).
        assert_eq!(descriptors.len(), 2, "one embedded face per resolved style");
        assert!(descriptors.iter().all(|d| d.has(b"FontFile2")), "every font is embedded");
    }

    #[test]
    fn pdf_centred_line_is_offset_by_half_the_width_difference() {
        let fonts = crate::font_registry::test_registry();
        let el = text_el(1, "Wide line\nab", "center");
        let pdf = export_pdf(&text_doc(vec![el.clone()]), HashMap::new(), &fonts);
        let (_, pages) = text_pages(&pdf);
        assert_eq!(pages.len(), 1);
        let tms: Vec<Vec<f32>> = pages[0].iter().filter(|o| o.operator == "Tm").map(reals).collect();
        assert_eq!(tms.len(), 2);

        // Independent measurement of the two lines from the font itself.
        let face = fonts.resolve("Noto Sans", false, false).unwrap();
        let width_mm = |s: &str| -> f32 {
            let g = face.shape(s);
            let units: f32 = g.iter().enumerate()
                .map(|(i, gl)| gl.advance + if i > 0 { gl.kern_before } else { 0.0 }).sum();
            units / face.units_per_em * 36.0 * 25.4 / 72.0
        };
        let (w0, w1) = (width_mm("Wide line"), width_mm("ab"));
        assert_eq!(&tms[0][..4], &[1.0, 0.0, -0.0, 1.0][..]);
        let bleed = doc_single_frame(None).bleed_mm;
        assert!((tms[0][4] - mm_to_pt(20.0 + bleed)).abs() < 0.01, "wide line starts at x: {}", tms[0][4]);
        let offset_pt = tms[1][4] - tms[0][4];
        assert!((offset_pt - mm_to_pt((w0 - w1) / 2.0)).abs() < 0.01,
            "centre offset {offset_pt} pt vs {} pt", mm_to_pt((w0 - w1) / 2.0));
        // Second baseline one line height (1.2 × 36 pt) below the first.
        assert!((tms[0][5] - tms[1][5] - 36.0 * 1.2).abs() < 0.01);
    }

    #[test]
    fn pdf_non_latin1_text_round_trips() {
        let fonts = crate::font_registry::test_registry();
        let sample = "Zoë – Ωμέγα – Привет – €";
        let pdf = export_pdf(&text_doc(vec![text_el(1, sample, "left")]), HashMap::new(), &fonts);
        let (parsed, pages) = text_pages(&pdf);
        let map = to_unicode_map(&parsed);
        let tj = pages[0].iter().find(|o| o.operator == "TJ").unwrap();
        let text: String = tj_gids(tj).iter().map(|g| map.get(g).copied().unwrap_or('\u{FFFD}')).collect();
        assert_eq!(text, sample);
    }

    #[test]
    fn pdf_underline_spans_the_measured_line() {
        let fonts = crate::font_registry::test_registry();
        let mut el = text_el(1, "Underlined", "left");
        el.style.underline = true;
        let pdf = export_pdf(&text_doc(vec![el.clone()]), HashMap::new(), &fonts);
        let (_, pages) = text_pages(&pdf);
        let m = reals(pages[0].iter().find(|o| o.operator == "m").unwrap());
        let l = reals(pages[0].iter().find(|o| o.operator == "l").unwrap());
        let layout = layout_text(&el, &fonts);
        assert!((l[0] - m[0] - mm_to_pt(layout.lines[0].width_mm)).abs() < 0.01);
        assert!(layout.lines[0].width_mm > 30.0, "real width, not 0.5 em per char guess");
    }

    /// Page numbers print on every interior page of a body-pages export,
    /// each page carrying only its own number, and never on the cover.
    #[test]
    fn pdf_page_numbers_on_each_interior_page_not_the_cover() {
        let fonts = crate::font_registry::test_registry();
        let mut doc = doc_single_frame(None);
        doc.add_spread();
        doc.endpapers = true;
        doc.page_numbers = Some(crate::page_numbers::PageNumbering::default());
        doc.export_body_pages = true;
        let pdf = export_with_target_fonts(&doc, ExportTarget::All, &fonts);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        let map = to_unicode_map(&parsed);
        let page_texts: Vec<Vec<String>> = parsed.get_pages().values().map(|&id| {
            let bytes = parsed.get_page_content(id).unwrap();
            let ops = printpdf::lopdf::content::Content::decode(&bytes).unwrap().operations;
            ops.iter().filter(|o| o.operator == "TJ")
                .map(|o| tj_gids(o).iter().map(|g| map.get(g).copied().unwrap_or('?')).collect())
                .collect()
        }).collect();
        // Cover spread, then spread 1 (left endpaper skipped) and spread 2
        // (right endpaper skipped): one page each.
        assert_eq!(page_texts, vec![vec![], vec!["1".to_string()], vec!["2".to_string()]],
            "{page_texts:?}");

        // Spread pages: both numbers on one page.
        doc.endpapers = false;
        doc.export_body_pages = false;
        let pdf = export_with_target_fonts(&doc, ExportTarget::Body, &fonts);
        let (_, pages) = text_pages(&pdf);
        assert_eq!(pages.len(), 2);
        assert!(pages.iter().all(|ops| ops.iter().filter(|o| o.operator == "TJ").count() == 2));
    }

    /// A single-page job carries only the text that reaches its page: a text
    /// on the facing page is left out (not just pushed off the media box), a
    /// text box across the fold is on both pages.
    #[test]
    fn pdf_body_pages_carry_only_their_own_text() {
        let fonts = crate::font_registry::test_registry();
        let mut doc = doc_single_frame(None); // 210 mm pages: fold at x = 210
        doc.export_body_pages = true;
        let text = |id: u32, x: f32, content: &str, width_mm: f32| {
            let mut t = TextElement::new(id, x, 50.0);
            t.content = content.into();
            t.width_mm = width_mm;
            t
        };
        doc.spreads[1].text_elements = vec![
            text(1, 20.0, "L", 0.0),
            text(2, 200.0, "F", 30.0), // box 200–230 mm, across the fold
            text(3, 260.0, "R", 0.0),
        ];
        let pdf = export_with_target_fonts(&doc, ExportTarget::Body, &fonts);
        let parsed = printpdf::lopdf::Document::load_mem(&pdf).expect("parseable PDF");
        let map = to_unicode_map(&parsed);
        let mut page_texts: Vec<Vec<String>> = parsed.get_pages().values().map(|&id| {
            let bytes = parsed.get_page_content(id).unwrap();
            let ops = printpdf::lopdf::content::Content::decode(&bytes).unwrap().operations;
            ops.iter().filter(|o| o.operator == "TJ")
                .map(|o| tj_gids(o).iter().map(|g| map.get(g).copied().unwrap_or('?')).collect())
                .collect()
        }).collect();
        page_texts.iter_mut().for_each(|p| p.sort());
        assert_eq!(page_texts, vec![vec!["F".to_string(), "L".to_string()],
                                    vec!["F".to_string(), "R".to_string()]], "{page_texts:?}");
    }

    fn export_with_target_fonts(doc: &PhotobookDocument, target: ExportTarget, fonts: &FontRegistry) -> Vec<u8> {
        let mut state = pdf_export_begin_with_bytes(doc, HashMap::new(), fonts.clone(), target)
            .expect("export should produce at least one page");
        while state.next_job < state.jobs.len() {
            let _ = pdf_export_spread_one(&mut state, doc);
        }
        pdf_export_finish(state)
    }
}

/// Export speed on real photos (ignored; release build):
/// `EXPORT_BENCH_DIR=<folder of JPEGs> cargo test --release bench_export -- --ignored --nocapture`.
/// Lays the photos out on spreads of 1–8 frames and prints time per photo by phase.
#[cfg(test)]
mod bench {
    use super::*;
    use crate::layout::SplitAxis;

    #[test]
    #[ignore]
    fn bench_export() {
        let Ok(dir) = std::env::var("EXPORT_BENCH_DIR") else { return };
        let limit: usize = std::env::var("EXPORT_BENCH_N").ok().and_then(|n| n.parse().ok()).unwrap_or(40);
        let mut paths: Vec<_> = std::fs::read_dir(&dir).unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("jpg") || x.eq_ignore_ascii_case("jpeg")))
            .collect();
        paths.sort();
        paths.truncate(limit);

        let mut doc = PhotobookDocument::new(210.0, 297.0, 3.0);
        let grids = [(1, 1), (2, 1), (2, 2), (3, 2), (4, 2)];
        let mut next = 0;
        let mut g = 0;
        while next < paths.len() {
            doc.add_spread();
            let s = doc.spreads.len() - 1;
            let (cols, rows) = grids[g % grids.len()];
            g += 1;
            let layout = &mut doc.spreads[s].layout;
            let first = *layout.faces.keys().next().unwrap();
            let (x0, y0, w, h) = layout.face_rect(first).unwrap();
            let mut col_ids = vec![first];
            for c in 1..cols {
                let probe = layout.face_at(x0 + w * (c as f32 - 0.5) / cols as f32 + 0.01, y0 + h * 0.5).unwrap();
                col_ids.push(layout.split_face(probe, x0 + w * c as f32 / cols as f32, SplitAxis::Vertical).unwrap());
            }
            let mut ids = Vec::new();
            for &cid in &col_ids {
                let mut cur = cid;
                for r in 1..rows {
                    let (_, ry, _, rh) = layout.face_rect(cur).unwrap();
                    let _ = r;
                    let new = layout.split_face(cur, ry + rh / (rows - ids.len() % rows.max(1)).max(1) as f32, SplitAxis::Horizontal).unwrap();
                    ids.push(cur);
                    cur = new;
                }
                ids.push(cur);
            }
            for fid in ids {
                if next >= paths.len() { break; }
                layout.faces.get_mut(&fid).unwrap().image.image_id = Some(next.to_string());
                next += 1;
            }
        }

        let mut src = HashMap::new();
        for (i, p) in paths.iter().enumerate() { src.insert(i.to_string(), std::fs::read(p).unwrap()); }
        let t0 = now_ms();
        let mut state = pdf_export_begin_with_bytes(&doc, src, FontRegistry::new(), ExportTarget::All).unwrap();
        let mut sum = SpreadTimes::default();
        while state.next_job < state.jobs.len() {
            let t = pdf_export_spread_one(&mut state, &doc);
            sum.decode_ms += t.decode_ms; sum.crop_ms += t.crop_ms; sum.resample_ms += t.resample_ms;
            sum.color_ms += t.color_ms; sum.encode_ms += t.encode_ms; sum.image_count += t.image_count;
        }
        let pdf = pdf_export_finish(state);
        let total = now_ms() - t0;
        let n = sum.image_count.max(1) as f64;
        println!("{} photos, {:.0} ms total, {:.0} ms/photo: decode {:.0}, crop {:.0}, resample {:.0}, colour {:.0}, encode {:.0}; PDF {:.1} MB",
            sum.image_count, total, total / n, sum.decode_ms / n, sum.crop_ms / n, sum.resample_ms / n,
            sum.color_ms / n, sum.encode_ms / n, pdf.len() as f64 / 1048576.0);
    }
}
