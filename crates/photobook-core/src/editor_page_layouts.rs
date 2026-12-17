//! WASM exports: library page layouts — apply a layout to one page of the
//! current spread (dropped from the layout browser), preview the drop, and
//! read a page back as a layout (to save it to the library).
//!
//! A layout (`PageTemplate`) is a set of cells in **content-box fractions**:
//! the page area inside its margins, tiled by the cells with the gap applied
//! on placement (`auto_layout::template_cell_rect`). `PageRegion` maps
//! between those fractions, page millimetres and the spread's normalised
//! layout coordinates for every kind of page: either half of a two-page
//! spread, a standalone cover page, and the printable page of an endpaper
//! spread (whose layout square is that page alone, with no bleed at the fold).
//!
//! A layout may also carry a recipe of frame operations (`layout_ops`) —
//! the same operations the frame panel, the Randomize dialog and the
//! Randomize Layout tool perform — run on the new frames after the tiling is
//! placed: wide asymmetric margins, mats with keylines, scattered tilted
//! prints. The result is always a plain Coincident-Edge Grid; the recipe
//! itself is not stored in the document. `build_page` is the one place a
//! layout is realised — for the drop, its preview and library thumbnails
//! (`page_layout_preview`).

use wasm_bindgen::prelude::*;
use serde::{Deserialize, Serialize};
use crate::auto_layout::{self, PageGeom, PageTemplate, PlanRect};
use crate::grid_layout::{FaceId, GridLayout, ImageContent, NewFrame, Orientation, EPS};
use crate::grid_resolver::GridResolver;
use crate::layout::{Border, BoxModel, RRect, Rect, Ring, Shadow, SplitAxis};
use crate::layout_ops::{self, LayoutOp, Len, OpContext, Rng};
use crate::page::{PhotobookDocument, SpreadKind};
use crate::tiling::{self, TilingStep};
use crate::PhotobookEditor;

/// Cells with sides within this distance (mm) of the content box are flush
/// with the page margin.
const FLUSH_MM: f32 = 0.05;
/// Fractions read back from a page are rounded to this step.
const FRACTION_STEP: f32 = 1e-4;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum PageSide { Left, Right, Whole }

impl PageSide {
    fn parse(s: &str) -> Option<PageSide> {
        match s {
            "left" => Some(PageSide::Left),
            "right" => Some(PageSide::Right),
            "page" => Some(PageSide::Whole),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self { PageSide::Left => "left", PageSide::Right => "right", PageSide::Whole => "page" }
    }
}

/// What lies beyond a page's left or right edge.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Beyond {
    /// The trim edge, with bleed beyond it.
    Outer,
    /// The fold (no bleed).
    Fold,
}

/// One page of a spread layout, with its spacing.
pub(crate) struct PageRegion {
    /// Normalised x-span of the page in the spread layout (bleed included).
    pub x0: f32,
    pub x1: f32,
    /// norm_x = (x_mm + origin_mm) / norm_w, x_mm from the page's trim left.
    origin_mm: f32,
    norm_w: f32,
    norm_h: f32,
    bleed: f32,
    lo: Beyond,
    hi: Beyond,
    /// Content box in page trim mm (inside the margins; full-bleed sides
    /// extend into the bleed).
    pub content: PlanRect,
    pub margin: f32,
    pub gap: f32,
}

impl PageRegion {
    /// Half of a two-page spread.
    pub fn two_page(geom: PageGeom, is_left: bool, margin: f32, gap: f32) -> Self {
        let b = geom.bleed_mm;
        let norm_w = 2.0 * geom.page_w_mm + 2.0 * b;
        let (origin, lo, hi) = if is_left {
            (b, Beyond::Outer, Beyond::Fold)
        } else {
            (geom.page_w_mm + b, Beyond::Fold, Beyond::Outer)
        };
        Self::build(geom, origin, norm_w, lo, hi, margin, gap)
    }

    /// A page that is the whole layout square: bleed only beyond outer sides.
    fn single(geom: PageGeom, lo: Beyond, hi: Beyond, margin: f32, gap: f32) -> Self {
        let b = geom.bleed_mm;
        let bleed_of = |s: Beyond| if s == Beyond::Outer { b } else { 0.0 };
        let norm_w = geom.page_w_mm + bleed_of(lo) + bleed_of(hi);
        Self::build(geom, bleed_of(lo), norm_w, lo, hi, margin, gap)
    }

    fn build(geom: PageGeom, origin_mm: f32, norm_w: f32, lo: Beyond, hi: Beyond, margin: f32, gap: f32) -> Self {
        let (pw, ph, b) = (geom.page_w_mm, geom.page_h_mm, geom.bleed_mm);
        let margin = margin.max(0.0);
        let gap = gap.max(0.0);
        // Content inset per side: the margin, else full bleed (outer sides
        // extend into the bleed; the fold stays at the fold).
        let inset = |s: Beyond| if margin > 0.0 { margin } else if s == Beyond::Outer { -b } else { 0.0 };
        let (il, ir, iv) = (inset(lo), inset(hi), inset(Beyond::Outer));
        let content = PlanRect { x: il, y: iv, w: pw - il - ir, h: ph - 2.0 * iv };
        let outer_mm = |s: Beyond| if s == Beyond::Outer { b } else { 0.0 };
        PageRegion {
            x0: (origin_mm - outer_mm(lo)) / norm_w,
            x1: (origin_mm + pw + outer_mm(hi)) / norm_w,
            origin_mm, norm_w, norm_h: ph + 2.0 * b, bleed: b, lo, hi, content, margin, gap,
        }
    }

    /// The page `side` of spread `spread_idx`. Errors on the wraparound
    /// cover (its pages are not separate layouts) and on a side that does
    /// not exist.
    pub fn for_spread(doc: &PhotobookDocument, spread_idx: usize, side: PageSide, margin: f32, gap: f32) -> Result<Self, String> {
        let spread = doc.spreads.get(spread_idx).ok_or("No such spread.")?;
        let geom = PageGeom { page_w_mm: doc.page_size.width_mm, page_h_mm: doc.page_size.height_mm, bleed_mm: doc.bleed_mm };
        if spread.kind == SpreadKind::Cover {
            return Err("Layouts can’t be applied to the wraparound cover.".into());
        }
        let single = spread.kind.is_single_page().then_some((Beyond::Outer, Beyond::Outer))
            .or(match doc.endpaper_side(spread_idx) {
                Some("left") => Some((Beyond::Fold, Beyond::Outer)),  // printable right page
                Some("right") => Some((Beyond::Outer, Beyond::Fold)), // printable left page
                _ => None,
            });
        match (single, side) {
            (Some((lo, hi)), PageSide::Whole) => Ok(Self::single(geom, lo, hi, margin, gap)),
            (None, PageSide::Left) => Ok(Self::two_page(geom, true, margin, gap)),
            (None, PageSide::Right) => Ok(Self::two_page(geom, false, margin, gap)),
            _ => Err("That page does not exist on this spread.".into()),
        }
    }

    fn nx(&self, mm: f32) -> f32 { (mm + self.origin_mm) / self.norm_w }
    fn ny(&self, mm: f32) -> f32 { (mm + self.bleed) / self.norm_h }
    fn mm_x(&self, n: f32) -> f32 { n * self.norm_w - self.origin_mm }
    fn mm_y(&self, n: f32) -> f32 { n * self.norm_h - self.bleed }

    fn side_half_gap(&self, s: Beyond) -> f32 {
        match s {
            Beyond::Outer => if self.margin > 0.0 { self.margin + self.bleed } else { 0.0 },
            Beyond::Fold => self.margin,
        }
    }

    /// The tiling frame (normalised, edges at gap centres or the page
    /// boundary) of a cell placed at `cell` (page mm).
    pub fn frame_of_cell(&self, cell: PlanRect) -> NewFrame {
        let c = self.content;
        let half = self.gap * 0.5;
        let flush = |a: f32, b: f32| (a - b).abs() < FLUSH_MM;
        let (left, gl) = if flush(cell.x, c.x) { (self.x0, self.side_half_gap(self.lo)) } else { (self.nx(cell.x - half), half) };
        let (right, gr) = if flush(cell.x + cell.w, c.x + c.w) { (self.x1, self.side_half_gap(self.hi)) } else { (self.nx(cell.x + cell.w + half), half) };
        let (top, gt) = if flush(cell.y, c.y) { (0.0, self.side_half_gap(Beyond::Outer)) } else { (self.ny(cell.y - half), half) };
        let (bottom, gb) = if flush(cell.y + cell.h, c.y + c.h) { (1.0, self.side_half_gap(Beyond::Outer)) } else { (self.ny(cell.y + cell.h + half), half) };
        NewFrame {
            left, top, right, bottom,
            half_gaps: [gt, gr, gb, gl],
            image: ImageContent::default(),
            box_model: BoxModel::default(),
            z_index: 0,
        }
    }

    /// Inverse of `frame_of_cell`: the cell (page mm) of a normalised frame.
    fn cell_of_frame(&self, (x, y, w, h): (f32, f32, f32, f32)) -> PlanRect {
        let c = self.content;
        let half = self.gap * 0.5;
        let at = |a: f32, b: f32| (a - b).abs() < EPS * 10.0;
        let l = if at(x, self.x0) { c.x } else { self.mm_x(x) + half };
        let r = if at(x + w, self.x1) { c.x + c.w } else { self.mm_x(x + w) - half };
        let t = if at(y, 0.0) { c.y } else { self.mm_y(y) + half };
        let b = if at(y + h, 1.0) { c.y + c.h } else { self.mm_y(y + h) - half };
        PlanRect { x: l, y: t, w: r - l, h: b - t }
    }

    /// Whether a face (normalised rect) lies on this page.
    fn holds(&self, (x, _, w, _): (f32, f32, f32, f32)) -> bool {
        let cx = x + w * 0.5;
        cx > self.x0 && cx < self.x1
    }

    /// Whether a face crosses one of the page's sideways boundaries.
    fn straddles(&self, (x, _, w, _): (f32, f32, f32, f32)) -> bool {
        (x < self.x0 - EPS && x + w > self.x0 + EPS) || (x < self.x1 - EPS && x + w > self.x1 + EPS)
    }
}

/// Faces of `layout` on `region`, in reading order (top, then left).
fn page_faces(layout: &GridLayout, region: &PageRegion) -> Vec<(FaceId, (f32, f32, f32, f32))> {
    let mut faces: Vec<_> = layout.faces.keys()
        .filter_map(|&id| layout.face_rect(id).map(|r| (id, r)))
        .filter(|(_, r)| region.holds(*r))
        .collect();
    faces.sort_by(|a, b| crate::auto_layout::reading_cmp((a.1 .0, a.1 .1), (b.1 .0, b.1 .1)));
    faces
}

/// A layout on the wire: the tiling as `cells` (content-box fractions) —
/// or, for scripted callers, as `steps` (cuts and pinwheel drags, `tiling.rs`)
/// — plus an optional recipe of frame operations run on the new frames, in
/// cell order.
#[derive(Deserialize)]
struct PageLayoutRequest {
    #[serde(default)]
    cells: Vec<PlanRect>,
    /// When given, the tiling is built from these and `cells` is ignored.
    #[serde(default)]
    steps: Option<Vec<TilingStep>>,
    /// Cells that are pinwheel centres (from `steps`, or found in `cells`).
    #[serde(skip)]
    pinwheel_centers: Vec<usize>,
    #[serde(default)]
    ops: Vec<LayoutOp>,
    #[serde(default)]
    gap_mm: f32,
    #[serde(default)]
    margin_mm: f32,
    /// Seed for the recipe's randomness: the same seed gives the same page,
    /// so a drop matches its preview.
    #[serde(default)]
    seed: u64,
}

impl PageLayoutRequest {
    fn parse(json: &str) -> Result<Self, String> {
        let req: Self = serde_json::from_str(json).map_err(|_| "The layout is invalid.".to_string())?;
        req.resolve()
    }

    /// Runs the steps (if any) into cells, checks the tiling and finds its
    /// pinwheel centres.
    fn resolve(mut self) -> Result<Self, String> {
        let req = &mut self;
        if let Some(steps) = &req.steps {
            let t = tiling::run_steps(steps)?;
            req.cells = t.cells;
            req.pinwheel_centers = t.pinwheel_centers;
        }
        let t = PageTemplate { id: String::new(), cells: req.cells.clone() };
        if !t.is_valid() { return Err("The layout’s cells do not tile the page.".into()); }
        if req.steps.is_none() { req.pinwheel_centers = tiling::pinwheel_centers(&req.cells); }
        Ok(self)
    }
}

#[derive(Serialize)]
struct PreviewCell {
    #[serde(flatten)]
    rect: Rect,
    rotation_deg: f32,
}

fn fail(e: &str) -> String {
    serde_json::json!({ "ok": false, "error": e }).to_string()
}

/// Indices of `cells` in reading order (top, then left).
fn reading_order(cells: &[PlanRect]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..cells.len()).collect();
    order.sort_by(|&a, &b| crate::auto_layout::reading_cmp((cells[a].x, cells[a].y), (cells[b].x, cells[b].y)));
    order
}

/// Cut every frame that crosses the fold, so a page can be replaced alone.
fn split_at_fold(layout: &mut GridLayout, region: &PageRegion, side: PageSide) {
    if side == PageSide::Whole { return; }
    let crossing = layout.faces.keys().filter_map(|&id| layout.face_rect(id)).any(|r| region.straddles(r));
    if crossing {
        for eid in layout.split_all(0.5, SplitAxis::Vertical, false) {
            layout.set_half_gap(eid, region.margin);
        }
    }
}

/// Realise a layout on `region`: replace the faces `old` with the tiling
/// (photos in reading order, `style` on every frame), then run the recipe
/// with a generator seeded by `seed`. Returns the new faces in cell order.
fn build_page(
    layout: &mut GridLayout, region: &PageRegion, old: &[FaceId], req: &PageLayoutRequest,
    images: &[String], style: &BoxModel,
) -> Vec<FaceId> {
    let base_z = old.iter().filter_map(|id| layout.faces.get(id)).map(|f| f.z_index).min().unwrap_or(0);
    let mut rank = vec![0; req.cells.len()];
    for (r, i) in reading_order(&req.cells).into_iter().enumerate() { rank[i] = r; }
    let frames: Vec<NewFrame> = req.cells.iter().enumerate().map(|(i, &c)| {
        let mut f = region.frame_of_cell(auto_layout::template_cell_rect(c, region.content, region.gap));
        f.box_model = style.clone();
        f.z_index = base_z;
        f.image = ImageContent { image_id: images.get(rank[i]).cloned(), ..ImageContent::default() };
        f
    }).collect();
    let ids = layout.replace_faces(old, &frames);
    if !req.ops.is_empty() {
        let ctx = OpContext { content_w: region.content.w, content_h: region.content.h };
        layout_ops::apply_ops(layout, &ids, &req.ops, &ctx, &mut Rng::new(req.seed));
        keep_frames_visible(layout, region, &ids);
    }
    ids
}

/// A frame keeps at least this much width and height (mm) whatever a
/// recipe's margins add up to.
const MIN_FRAME_MM: f32 = 2.0;

/// Scale back positive margins that would leave a frame (almost) no area.
fn keep_frames_visible(layout: &mut GridLayout, region: &PageRegion, ids: &[FaceId]) {
    for &id in ids {
        let (Some((_, _, w, h)), Some(f)) = (layout.face_rect(id), layout.faces.get(&id)) else { continue };
        let pairs = [(f.left_edge_id, f.right_edge_id, w * region.norm_w), (f.top_edge_id, f.bottom_edge_id, h * region.norm_h)];
        for (a, b, size) in pairs {
            let hg = |e| layout.edges.get(&e).map_or(0.0, |e| e.half_gap);
            let (ga, gb) = (hg(a), hg(b));
            let (pa, pb) = (ga.max(0.0), gb.max(0.0));
            let excess = ga + gb - (size - MIN_FRAME_MM);
            if excess > 0.0 && pa + pb > 0.0 {
                let keep = ((pa + pb - excess) / (pa + pb)).max(0.0);
                layout.set_half_gap(a, ga - pa * (1.0 - keep));
                layout.set_half_gap(b, gb - pb * (1.0 - keep));
            }
        }
    }
}

/// The most frequent value (0.1 mm buckets); ties go to the smaller one.
fn mode(values: impl Iterator<Item = f32>) -> Option<f32> {
    let mut counts: std::collections::BTreeMap<i32, usize> = Default::default();
    for v in values { *counts.entry((v * 10.0).round() as i32).or_default() += 1; }
    let best = counts.values().copied().max()?;
    counts.into_iter().find(|&(_, n)| n == best).map(|(k, _)| k as f32 / 10.0)
}

impl PhotobookEditor {
    /// Spread margin (from the trim, 0 = full bleed) and interior gap
    /// (excluding the fold), both in mm, plus whether it holds any photo.
    /// Each is the most common value on the spread, so a page that a recipe
    /// gave extra white space or random gaps doesn't skew it.
    pub(crate) fn spread_spacing(&self, spread_idx: usize) -> (f32, f32, bool) {
        let Some(spread) = self.doc.spreads.get(spread_idx) else { return (0.0, 0.0, false) };
        let bleed = self.doc.bleed_mm;
        let is_fold = |e: &crate::grid_layout::Edge| !spread.kind.is_single_page()
            && e.orientation == Orientation::Vertical && (e.offset - 0.5).abs() < EPS;
        let edges = || spread.layout.edges.values();
        // Outer edges hold margin + bleed, the fold just the margin.
        let margins = edges().filter_map(|e| {
            if e.is_boundary && e.half_gap > 0.0 { Some((e.half_gap - bleed).max(0.0)) }
            else if !e.is_boundary && is_fold(e) && e.half_gap > 0.0 { Some(e.half_gap) }
            else { None }
        });
        let margin = mode(margins).unwrap_or(0.0);
        let gap = mode(edges().filter(|e| !e.is_boundary && !is_fold(e)).map(|e| (2.0 * e.half_gap).max(0.0))).unwrap_or(0.0);
        let has_images = spread.layout.faces.values().any(|f| f.image.image_id.is_some());
        (margin, gap, has_images)
    }
}

#[wasm_bindgen]
impl PhotobookEditor {
    /// The pages of the current spread that take a layout: `["left","right"]`,
    /// `["page"]` (single-page and endpaper spreads) or `[]` (wraparound cover).
    pub fn get_layout_pages(&self) -> String {
        let idx = self.doc.current_spread;
        let sides: Vec<&str> = [PageSide::Left, PageSide::Right, PageSide::Whole].into_iter()
            .filter(|&s| PageRegion::for_spread(&self.doc, idx, s, 0.0, 0.0).is_ok())
            .map(PageSide::name)
            .collect();
        serde_json::to_string(&sides).unwrap_or_else(|_| "[]".into())
    }

    /// Where a layout dragged over the canvas at `rel_x` (CSS px from the
    /// layout rect's left) would land, for the drop preview. The request is
    /// `{cells, ops?, gap_mm, margin_mm, seed?}`; the recipe is run on a copy
    /// of the spread, so the preview shows exactly what the drop will do.
    /// Returns `{ok:true, side, page, cells}` — cells as CSS px rects
    /// relative to the layout rect plus `rotation_deg`, `page` clipped to
    /// the trim — or `{ok:false, error}`.
    pub fn page_layout_drop_preview(&self, rel_x: f32, canvas_w: f32, canvas_h: f32, request_json: &str) -> String {
        let req = match PageLayoutRequest::parse(request_json) {
            Ok(r) => r,
            Err(e) => return fail(&e),
        };
        let idx = self.doc.current_spread;
        let side = if PageRegion::for_spread(&self.doc, idx, PageSide::Whole, 0.0, 0.0).is_ok() {
            PageSide::Whole
        } else if rel_x < canvas_w * 0.5 { PageSide::Left } else { PageSide::Right };
        let region = match PageRegion::for_spread(&self.doc, idx, side, req.margin_mm, req.gap_mm) {
            Ok(r) => r,
            Err(e) => return fail(&e),
        };
        let mut layout = self.doc.spreads[idx].layout.clone();
        split_at_fold(&mut layout, &region, side);
        let old: Vec<FaceId> = page_faces(&layout, &region).into_iter().map(|(id, _)| id).collect();
        let ids = build_page(&mut layout, &region, &old, &req, &[], &BoxModel::default());

        let root = self.root_rect_with_bleed(canvas_w, canvas_h);
        let frames = GridResolver::new(&layout, &[], self.mm_to_px(canvas_w)).resolve_frames(root);
        let cells: Vec<PreviewCell> = ids.iter().filter_map(|id| {
            let f = frames.iter().find(|f| f.id == *id)?;
            let rotation_deg = layout.faces.get(id).map_or(0.0, |f| f.box_model.face_rotation_deg);
            Some(PreviewCell { rect: Rect { x: f.rect.x, y: f.rect.y, w: f.rect.w.max(0.0), h: f.rect.h.max(0.0) }, rotation_deg })
        }).collect();
        let px = |n: f32| root.x + n * root.w;
        let (x0, x1) = (px(region.x0).max(0.0), px(region.x1).min(canvas_w));
        let page = Rect { x: x0, y: 0.0, w: x1 - x0, h: canvas_h };
        serde_json::json!({ "ok": true, "side": side.name(), "page": page, "cells": cells }).to_string()
    }

    /// Replace the frames of page `side` ("left" | "right" | "page") of the
    /// current spread with a layout (`{cells, ops?, gap_mm, margin_mm, seed?}`).
    /// The page's photos move into the new cells in reading order; any that
    /// do not fit are removed from the page. A frame spanning the fold is cut
    /// at the fold first. A layout without a recipe keeps the page's frame
    /// styling if all its frames share one (upright); a recipe starts from
    /// plain frames. Returns `{ok:true, frames, dropped}` or `{ok:false,
    /// error}`. The caller snapshots undo first.
    pub fn apply_page_layout(&mut self, side: &str, request_json: &str) -> String {
        let Some(side) = PageSide::parse(side) else { return fail("Unknown page.") };
        let req = match PageLayoutRequest::parse(request_json) {
            Ok(r) => r,
            Err(e) => return fail(&e),
        };
        let idx = self.doc.current_spread;
        let region = match PageRegion::for_spread(&self.doc, idx, side, req.margin_mm, req.gap_mm) {
            Ok(r) => r,
            Err(e) => return fail(&e),
        };

        let spread = &mut self.doc.spreads[idx];
        let layout = &mut spread.layout;
        split_at_fold(layout, &region, side);

        let old = page_faces(layout, &region);
        let mut images: Vec<String> = Vec::new();
        for (id, _) in &old {
            if let Some(img) = layout.faces[id].image.image_id.as_ref() {
                if !images.contains(img) { images.push(img.clone()); }
            }
        }
        let style = if req.ops.is_empty() {
            old.first()
                .map(|(id, _)| layout.faces[id].box_model.clone())
                .filter(|bm| old.iter().all(|(id, _)| layout.faces[id].box_model == *bm))
                .map(|bm| BoxModel { face_rotation_deg: 0.0, ..bm })
                .unwrap_or_default()
        } else {
            BoxModel::default()
        };
        let removed: Vec<FaceId> = old.iter().map(|(id, _)| *id).collect();
        let ids = build_page(layout, &region, &removed, &req, &images, &style);
        spread.pinwheel_centers.retain(|id| !removed.contains(id));
        // The layout's pinwheel centres dissolve on delete, like drawn ones.
        spread.pinwheel_centers.extend(req.pinwheel_centers.iter().filter_map(|&i| ids.get(i)));

        self.selection.clear();
        self.selected_segments.clear();
        self.mark_structure_dirty();
        let dropped = images.len().saturating_sub(ids.len());
        serde_json::json!({ "ok": true, "frames": ids.len(), "dropped": dropped }).to_string()
    }

    /// Page `side` of the current spread as a layout, for saving to the
    /// library: `{ok:true, cells, ops}` — the tiling (content-box fractions
    /// measured with the spread's own margin and gap, in reading order) and a
    /// recipe that restores each frame's extra margins, rotation, border and
    /// stacking — or `{ok:false, error}`.
    pub fn get_page_layout(&self, side: &str) -> String {
        let Some(side) = PageSide::parse(side) else { return fail("Unknown page.") };
        let idx = self.doc.current_spread;
        let (margin, gap, _) = self.spread_spacing(idx);
        let region = match PageRegion::for_spread(&self.doc, idx, side, margin, gap) {
            Ok(r) => r,
            Err(e) => return fail(&e),
        };
        let layout = &self.doc.spreads[idx].layout;
        if layout.faces.keys().filter_map(|&id| layout.face_rect(id)).any(|r| region.straddles(r)) {
            return fail("A frame spans the fold — split it at the fold first.");
        }
        let round = |v: f32| (v / FRACTION_STEP).round() * FRACTION_STEP;
        let faces = page_faces(layout, &region);
        let cells: Vec<PlanRect> = faces.iter().map(|&(_, r)| {
            let f = auto_layout::cell_fractions(region.cell_of_frame(r), region.content, region.gap);
            let (x0, y0) = (round(f.x).clamp(0.0, 1.0), round(f.y).clamp(0.0, 1.0));
            let (x1, y1) = (round(f.x + f.w).clamp(0.0, 1.0), round(f.y + f.h).clamp(0.0, 1.0));
            PlanRect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
        }).collect();
        if !(PageTemplate { id: String::new(), cells: cells.clone() }).is_valid() {
            return fail("This page’s frames can’t be read as a layout (frames too thin for the gap?).");
        }
        let ops = page_recipe(layout, &region, &faces);
        serde_json::json!({ "ok": true, "cells": cells, "ops": ops }).to_string()
    }
}

/// Values in a saved recipe are rounded to 0.01 mm / degree.
fn round2(v: f32) -> f32 { (v * 100.0).round() / 100.0 }

/// The recipe that turns plain tiles of `region` back into `faces` (reading
/// order): margins beyond the page spacing, rotation, border, shadow,
/// opacity, stacking.
fn page_recipe(layout: &GridLayout, region: &PageRegion, faces: &[(FaceId, (f32, f32, f32, f32))]) -> Vec<LayoutOp> {
    const SIDES: [&str; 4] = ["top", "right", "bottom", "left"];
    let mut ops = Vec::new();
    let set = |field: String, value: Option<f32>, add: Option<f32>, i: usize| LayoutOp::Set {
        field, value: value.map(Len::Mm), add: add.map(Len::Mm), cells: Some(vec![i]),
    };
    // A field per side, or one `-all` when the sides agree.
    let per_side = |ops: &mut Vec<LayoutOp>, kind: &str, vals: [f32; 4], relative: bool, i: usize| {
        let mk = |side: &str, v: f32| {
            let field = format!("{kind}-{side}");
            if relative { set(field, None, Some(v), i) } else { set(field, Some(v), None, i) }
        };
        if vals.iter().all(|v| (v - vals[0]).abs() < 0.005) {
            if vals[0].abs() >= 0.005 { ops.push(mk("all", vals[0])); }
        } else {
            for (s, v) in SIDES.iter().zip(vals) { if v.abs() >= 0.005 { ops.push(mk(s, v)); } }
        }
    };
    for (i, &(id, r)) in faces.iter().enumerate() {
        let f = &layout.faces[&id];
        let base = region.frame_of_cell(region.cell_of_frame(r)).half_gaps;
        let hg = |e| layout.edges.get(&e).map_or(0.0, |e| e.half_gap);
        let actual = [hg(f.top_edge_id), hg(f.right_edge_id), hg(f.bottom_edge_id), hg(f.left_edge_id)];
        per_side(&mut ops, "margin", std::array::from_fn(|k| round2(actual[k] - base[k])), true, i);
        let rot = round2(f.box_model.face_rotation_deg);
        if rot != 0.0 { ops.push(set("rotation".into(), Some(rot), None, i)); }
        let b = &f.box_model.border;
        per_side(&mut ops, "bw", [b.width_top, b.width_right, b.width_bottom, b.width_left].map(round2), false, i);
        per_side(&mut ops, "radius", [b.radius_tl, b.radius_tr, b.radius_br, b.radius_bl].map(round2), false, i);
        let d = Border::default();
        if b.any_nonzero() && (b.color != d.color || b.position != d.position || b.background) {
            ops.push(LayoutOp::BorderStyle {
                color: Some(b.color.clone()), position: Some(b.position),
                background: b.background.then_some(true), cells: Some(vec![i]),
            });
        }
        let sh = &f.box_model.shadow;
        if round2(sh.opacity) > 0.0 {
            for (field, v) in [("shadow-distance", sh.distance), ("shadow-blur", sh.blur), ("shadow-opacity", sh.opacity)] {
                if round2(v) != 0.0 { ops.push(set(field.into(), Some(round2(v)), None, i)); }
            }
            let d = Shadow::default();
            if sh.color != d.color || round2(sh.angle) != d.angle {
                ops.push(LayoutOp::ShadowStyle { color: Some(sh.color.clone()), angle: Some(round2(sh.angle)), cells: Some(vec![i]) });
            }
        }
        let opacity = round2(f.box_model.opacity);
        if opacity != 1.0 { ops.push(set("opacity".into(), Some(opacity), None, i)); }
    }
    let z: Vec<i32> = faces.iter().map(|(id, _)| layout.faces[id].z_index).collect();
    if z.iter().any(|&v| v != z[0]) {
        let mut order: Vec<usize> = (0..faces.len()).collect();
        order.sort_by_key(|&i| (z[i], faces[i].0));
        ops.push(LayoutOp::Order { cells: order });
    }
    ops
}

#[derive(Deserialize)]
struct PreviewRequest {
    #[serde(flatten)]
    layout: PageLayoutRequest,
    page_w_mm: f32,
    page_h_mm: f32,
}

#[derive(Serialize)]
struct PreviewFrame {
    x: f32, y: f32, w: f32, h: f32,
    rotation_deg: f32,
    z: i32,
    /// The frame's shapes in page mm (`BoxModel::shapes`).
    clip: RRect,
    border: Option<Ring>,
    outline: RRect,
    border_color: String,
    /// The border shows the page (`Border::background`).
    border_background: bool,
    /// Widest border side in mm (thumbnails draw thin borders as keylines).
    border_width: f32,
    shadow: Shadow,
    /// Resolved shadow offset in mm (y down).
    shadow_offset: [f32; 2],
    opacity: f32,
}

/// A layout realised on a standalone page, for library thumbnails and for
/// authoring presets: `{cells, ops?, gap_mm, margin_mm, seed?, page_w_mm,
/// page_h_mm}` → `{ok:true, frames}` with each frame's inner rect in page mm
/// (from the trim's top-left), rotation, z, border, shadow and opacity,
/// back to front; or `{ok:false, error}`. Runs exactly the code a drop runs.
#[wasm_bindgen]
pub fn page_layout_preview(request_json: &str) -> String {
    let Ok(mut req) = serde_json::from_str::<PreviewRequest>(request_json) else { return fail("The layout is invalid.") };
    req.layout = match req.layout.resolve() { Ok(l) => l, Err(e) => return fail(&e) };
    if !(req.page_w_mm > 0.0 && req.page_h_mm > 0.0) { return fail("Invalid page size."); }
    let geom = PageGeom { page_w_mm: req.page_w_mm, page_h_mm: req.page_h_mm, bleed_mm: 0.0 };
    let region = PageRegion::single(geom, Beyond::Outer, Beyond::Outer, req.layout.margin_mm, req.layout.gap_mm);
    let mut layout = GridLayout::new();
    let old: Vec<FaceId> = layout.faces.keys().copied().collect();
    let ids = build_page(&mut layout, &region, &old, &req.layout, &[], &BoxModel::default());
    let rects = crate::grid_resolver::resolve_frames_mm(&layout, req.page_w_mm, req.page_h_mm, 0.0);
    let mut frames: Vec<PreviewFrame> = ids.iter().filter_map(|id| {
        let (_, r): &(FaceId, Rect) = rects.iter().find(|(fid, _)| fid == id)?;
        let bm = &layout.faces[id].box_model;
        let shapes = bm.shapes(*r, 1.0);
        let (wt, wr, wb, wl) = bm.border.side_widths();
        Some(PreviewFrame {
            x: r.x, y: r.y, w: r.w.max(0.0), h: r.h.max(0.0),
            rotation_deg: bm.face_rotation_deg, z: layout.faces[id].z_index,
            clip: shapes.clip, border: shapes.border, outline: shapes.outline,
            border_color: bm.border.color.clone(), border_background: bm.border.background,
            border_width: wt.max(wr).max(wb).max(wl),
            shadow: bm.shadow.clone(), opacity: bm.opacity,
            shadow_offset: { let (dx, dy) = bm.shadow.offset_mm(); [dx, dy] },
        })
    }).collect();
    frames.sort_by_key(|f| f.z);
    serde_json::json!({ "ok": true, "frames": frames }).to_string()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(any(test, all(target_arch = "wasm32", feature = "wasm-test")))]
pub(crate) mod test_impls {
    use crate::PhotobookEditor;
    use crate::grid_resolver::resolve_frames_mm;

    fn req(cells: &[(f32, f32, f32, f32)], gap: f32, margin: f32) -> String {
        let cells: Vec<serde_json::Value> = cells.iter()
            .map(|&(x, y, w, h)| serde_json::json!({ "x": x, "y": y, "w": w, "h": h }))
            .collect();
        serde_json::json!({ "cells": cells, "gap_mm": gap, "margin_mm": margin }).to_string()
    }

    const PINWHEEL: [(f32, f32, f32, f32); 5] = [
        (0.0, 0.0, 2.0 / 3.0, 1.0 / 3.0),
        (2.0 / 3.0, 0.0, 1.0 / 3.0, 2.0 / 3.0),
        (1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0),
        (0.0, 1.0 / 3.0, 1.0 / 3.0, 2.0 / 3.0),
        (1.0 / 3.0, 2.0 / 3.0, 2.0 / 3.0, 1.0 / 3.0),
    ];

    /// A content spread whose right page holds two photos.
    fn editor_with_photos() -> PhotobookEditor {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let idx = ed.doc.spreads.iter().position(|s| s.kind == crate::page::SpreadKind::Content).unwrap();
        ed.doc.current_spread = idx;
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &req(&[(0.0, 0.0, 0.5, 1.0), (0.5, 0.0, 0.5, 1.0)], 4.0, 10.0))).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let layout = &mut ed.doc.current_spread_mut().layout;
        let mut right: Vec<_> = layout.faces.values_mut().filter(|f| f.image.image_id.is_none()).collect();
        right.sort_by_key(|f| f.id);
        for (f, id) in right.into_iter().rev().take(2).zip(["b", "a"]) {
            f.image.image_id = Some(id.into());
        }
        ed
    }

    pub fn page_layout_tiles_page_and_keeps_photos() {
        let mut ed = editor_with_photos();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &req(&PINWHEEL, 4.0, 10.0))).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(res["dropped"], 0);
        let spread = ed.doc.current_spread();
        let frames = resolve_frames_mm(&spread.layout, 420.0, 297.0, 3.0);
        let right: Vec<_> = frames.iter().filter(|(_, r)| r.x >= 210.0).collect();
        assert_eq!(right.len(), 5);
        // Inside the 10 mm margin, and the cells' area = content minus gaps.
        for (_, r) in &right {
            assert!(r.x >= 220.0 - 0.01 && r.x + r.w <= 410.0 + 0.01 && r.y >= 9.99 && r.y + r.h <= 287.01, "{r:?}");
        }
        // Pinwheel centre: equal thirds of content + gap, minus the gap.
        let centre = right.iter().find(|(_, r)| r.x > 280.0 && r.x + r.w < 350.0 && r.y > 100.0 && r.y + r.h < 200.0).unwrap().1;
        assert!((centre.w - ((190.0 + 4.0) / 3.0 - 4.0)).abs() < 0.05, "{centre:?}");
        // Photos moved into the first cells in reading order; left page untouched.
        let ids: Vec<_> = spread.layout.faces.values().filter_map(|f| f.image.image_id.clone()).collect();
        assert_eq!(ids.len(), 2);
        assert!(frames.iter().any(|(_, r)| r.x < 210.0));
    }

    pub fn page_layout_round_trips_through_save() {
        let mut ed = editor_with_photos();
        ed.apply_page_layout("right", &req(&PINWHEEL, 4.0, 10.0));
        let v: serde_json::Value = serde_json::from_str(&ed.get_page_layout("right")).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        let mut got: Vec<(f32, f32, f32, f32)> = v["cells"].as_array().unwrap().iter().map(|c| (
            c["x"].as_f64().unwrap() as f32, c["y"].as_f64().unwrap() as f32,
            c["w"].as_f64().unwrap() as f32, c["h"].as_f64().unwrap() as f32,
        )).collect();
        let mut want = PINWHEEL.to_vec();
        let key = |c: &(f32, f32, f32, f32)| ((c.1 * 1e3) as i32, (c.0 * 1e3) as i32);
        got.sort_by_key(key);
        want.sort_by_key(key);
        for (g, w) in got.iter().zip(&want) {
            for (a, b) in [(g.0, w.0), (g.1, w.1), (g.2, w.2), (g.3, w.3)] {
                assert!((a - b).abs() < 1e-3, "{got:?} vs {want:?}");
            }
        }
    }

    pub fn page_layout_extra_photos_dropped_and_fold_split() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        let idx = ed.doc.spreads.iter().position(|s| s.kind == crate::page::SpreadKind::Content).unwrap();
        ed.doc.current_spread = idx;
        // One frame across the whole spread holding a panorama.
        let layout = &mut ed.doc.current_spread_mut().layout;
        *layout = crate::grid_layout::GridLayout::new();
        layout.faces.values_mut().next().unwrap().image.image_id = Some("pano".into());
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("left", &req(&[(0.0, 0.0, 1.0, 1.0)], 4.0, 0.0))).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let faces = &ed.doc.current_spread().layout.faces;
        assert_eq!(faces.len(), 2, "the right half survives as its own frame");
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("left", &req(&[(0.0, 0.0, 1.0, 0.5), (0.0, 0.5, 1.0, 0.5)], 4.0, 0.0))).unwrap();
        assert_eq!(res["dropped"], 0);
        let layout = &mut ed.doc.current_spread_mut().layout;
        let empty_left = layout.faces.keys().copied()
            .filter(|&id| layout.face_rect(id).unwrap().0 < 0.25)
            .find(|id| layout.faces[id].image.image_id.is_none()).unwrap();
        layout.faces.get_mut(&empty_left).unwrap().image.image_id = Some("x".into());
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("left", &req(&[(0.0, 0.0, 1.0, 1.0)], 4.0, 0.0))).unwrap();
        assert_eq!(res["dropped"], 1);
        let ids: Vec<_> = ed.doc.current_spread().layout.faces.values().filter_map(|f| f.image.image_id.clone()).collect();
        assert_eq!(ids, ["pano"], "the first photo in reading order stays");
        // Invalid cells are rejected.
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("left", &req(&[(0.0, 0.0, 0.6, 1.0), (0.5, 0.0, 0.5, 1.0)], 4.0, 0.0))).unwrap();
        assert_eq!(res["ok"], false);
    }

    /// The offset-print recipe used by the recipe tests: extra white space
    /// on two sides, a tilt, a white outer border, on the first of two cells.
    fn recipe_req(seed: u64) -> String {
        serde_json::json!({ "gap_mm": 4.0, "margin_mm": 10.0, "seed": seed,
            "cells": [{ "x": 0.0, "y": 0.0, "w": 0.5, "h": 1.0 }, { "x": 0.5, "y": 0.0, "w": 0.5, "h": 1.0 }],
            "ops": [
                { "op": "set", "field": "margin-left", "add": "25%w", "cells": [0] },
                { "op": "set", "field": "margin-top", "add": 20, "cells": [0] },
                { "op": "set", "field": "rotation", "value": -4, "cells": [0] },
                { "op": "set", "field": "bw-all", "value": 3, "cells": [0] },
                { "op": "border-style", "color": "#ffffff", "position": "outer", "cells": [0] },
                { "op": "order", "cells": [1, 0] },
            ] }).to_string()
    }

    pub fn page_layout_recipe_writes_plain_grid_state() {
        let mut ed = editor_with_photos();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &recipe_req(1))).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let spread = ed.doc.current_spread();
        let frames = resolve_frames_mm(&spread.layout, 420.0, 297.0, 3.0);
        let first = frames.iter().map(|(id, r)| (id, r)).filter(|(_, r)| r.x >= 210.0).min_by(|a, b| a.1.x.total_cmp(&b.1.x)).unwrap();
        // Content box 190 × 277 mm from (220, 10); the left tile is (190 + 4) / 2 − 4 = 93 mm wide.
        let r = first.1;
        assert!((r.x - (220.0 + 0.25 * 190.0)).abs() < 0.05, "{r:?}");
        assert!((r.y - 30.0).abs() < 0.05, "{r:?}");
        assert!((r.w - (93.0 - 0.25 * 190.0)).abs() < 0.05, "{r:?}");
        let face = &spread.layout.faces[first.0];
        assert_eq!(face.box_model.face_rotation_deg, -4.0);
        assert_eq!(face.box_model.border.width_bottom, 3.0);
        assert_eq!(face.box_model.border.position, crate::layout::BorderPosition::Outer);
        let top_z = spread.layout.faces.values().map(|f| f.z_index).max().unwrap();
        assert_eq!(face.z_index, top_z, "ordered last = in front");
        // The extra white space is not mistaken for page spacing.
        let (margin, gap, _) = ed.spread_spacing(ed.doc.current_spread);
        assert!((margin - 10.0).abs() < 0.01 && (gap - 4.0).abs() < 0.01, "{margin} {gap}");
        // A plain layout dropped afterwards starts from plain, upright frames.
        ed.apply_page_layout("right", &req(&[(0.0, 0.0, 1.0, 1.0)], 4.0, 10.0));
        let layout = &ed.doc.current_spread().layout;
        assert!(layout.faces.values().all(|f| f.box_model.face_rotation_deg == 0.0 && !f.box_model.border.any_nonzero()));
    }

    pub fn page_layout_recipe_round_trips_through_save() {
        let mut ed = editor_with_photos();
        ed.apply_page_layout("right", &recipe_req(1));
        let before = resolve_frames_mm(&ed.doc.current_spread().layout, 420.0, 297.0, 3.0);
        let v: serde_json::Value = serde_json::from_str(&ed.get_page_layout("right")).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        // Re-applying the saved layout reproduces the page.
        let again = serde_json::json!({ "cells": v["cells"], "ops": v["ops"], "gap_mm": 4.0, "margin_mm": 10.0 }).to_string();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &again)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let layout = &ed.doc.current_spread().layout;
        let after = resolve_frames_mm(layout, 420.0, 297.0, 3.0);
        let key = |v: &[(u32, crate::layout::Rect)]| {
            let mut k: Vec<(i32, i32, i32, i32)> = v.iter().map(|(_, r)| ((r.x * 10.0).round() as i32, (r.y * 10.0).round() as i32, (r.w * 10.0).round() as i32, (r.h * 10.0).round() as i32)).collect();
            k.sort();
            k
        };
        assert_eq!(key(&before), key(&after));
        assert!(layout.faces.values().any(|f| f.box_model.face_rotation_deg == -4.0 && f.box_model.border.color == "#ffffff"));
    }

    /// A shadow and frame opacity set by a recipe read back as the same
    /// ops (deltas from plain frames) and re-apply to the same frames.
    pub fn page_layout_recipe_round_trips_shadow() {
        let mut ed = editor_with_photos();
        let recipe = serde_json::json!({ "gap_mm": 4.0, "margin_mm": 10.0,
            "cells": [{ "x": 0.0, "y": 0.0, "w": 0.5, "h": 1.0 }, { "x": 0.5, "y": 0.0, "w": 0.5, "h": 1.0 }],
            "ops": [
                { "op": "set", "field": "shadow-distance", "value": 1.5, "cells": [0] },
                { "op": "set", "field": "shadow-blur", "value": 2, "cells": [0] },
                { "op": "set", "field": "shadow-opacity", "value": 0.35, "cells": [0] },
                { "op": "shadow-style", "color": "#203040", "angle": 120, "cells": [0] },
                { "op": "set", "field": "opacity", "value": 0.7, "cells": [1] },
            ] }).to_string();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &recipe)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let v: serde_json::Value = serde_json::from_str(&ed.get_page_layout("right")).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        let ops = v["ops"].as_array().unwrap();
        let has = |field: &str, value: f64| ops.iter().any(|o| o["field"] == field && (o["value"].as_f64().unwrap_or(-1.0) - value).abs() < 1e-6);
        assert!(has("shadow-distance", 1.5) && has("shadow-blur", 2.0) && has("shadow-opacity", 0.35) && has("opacity", 0.7), "{v}");
        assert!(ops.iter().any(|o| o["op"] == "shadow-style" && o["color"] == "#203040" && o["angle"] == 120.0), "{v}");

        // Re-applied over plain frames, the saved recipe restores both.
        ed.apply_page_layout("right", &req(&[(0.0, 0.0, 1.0, 1.0)], 4.0, 10.0));
        let again = serde_json::json!({ "cells": v["cells"], "ops": v["ops"], "gap_mm": 4.0, "margin_mm": 10.0 }).to_string();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &again)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let layout = &ed.doc.current_spread().layout;
        let shadowed: Vec<_> = layout.faces.values().filter(|f| f.box_model.shadow.is_visible()).collect();
        assert_eq!(shadowed.len(), 1);
        let s = &shadowed[0].box_model.shadow;
        assert_eq!((s.distance, s.blur, s.opacity, s.angle, s.color.as_str()), (1.5, 2.0, 0.35, 120.0, "#203040"));
        assert_eq!(layout.faces.values().filter(|f| f.box_model.opacity == 0.7).count(), 1);
    }

    /// A tiling given as steps (quadrant cut + pinwheel drag) builds the
    /// pinwheel, registers its centre like a drawn one (delete dissolves it),
    /// and reads back as the same steps.
    pub fn page_layout_steps_build_pinwheel() {
        let mut ed = editor_with_photos();
        let req = serde_json::json!({ "gap_mm": 4.0, "margin_mm": 10.0, "steps": [
            { "op": "cut", "cell": 0, "axis": "grid", "parts": 2 },
            { "op": "pinwheel", "cells": [0, 1, 2, 3], "drag": [0.15, -0.15] },
        ] }).to_string();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &req)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(res["frames"], 5);
        assert_eq!(ed.doc.current_spread().pinwheel_centers.len(), 1, "centre registered");

        // Saved as plain cells; placing those finds the pinwheel again.
        let v: serde_json::Value = serde_json::from_str(&ed.get_page_layout("right")).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert!(v.get("steps").is_none(), "layouts are stored as cells: {v}");
        let req = serde_json::json!({ "gap_mm": 4.0, "margin_mm": 10.0, "cells": v["cells"] }).to_string();
        let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("right", &req)).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let centres = &ed.doc.current_spread().pinwheel_centers;
        assert_eq!(centres.len(), 1, "the replaced centre is dropped, the new one registered");
        let centre = centres[0];

        ed.selection = vec![centre];
        assert!(ed.delete_selected());
        let right = |ed: &PhotobookEditor| ed.doc.current_spread().layout.faces.keys()
            .filter_map(|&id| ed.doc.current_spread().layout.face_rect(id)).filter(|r| r.0 >= 0.5 - 1e-4).count();
        assert_eq!(right(&ed), 4, "dissolving the centre restores the four quadrants");
    }

    /// A seeded "Randomize Layout" recipe is the tool: gaps only between the
    /// frames, rotations in range, every frame still inside the page; the
    /// preview's seed gives the drop's result.
    pub fn page_layout_randomize_recipe_matches_preview() {
        let cells = serde_json::json!([
            { "x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5 }, { "x": 0.5, "y": 0.0, "w": 0.5, "h": 0.5 },
            { "x": 0.0, "y": 0.5, "w": 0.5, "h": 0.5 }, { "x": 0.5, "y": 0.5, "w": 0.5, "h": 0.5 }]);
        let ops = serde_json::json!([{ "op": "randomize-layout", "gap_min": 2, "gap_max": 14, "rot_min": -6, "rot_max": 6 }]);
        let request = |seed: u64| serde_json::json!({ "cells": cells, "ops": ops, "gap_mm": 4.0, "margin_mm": 10.0, "seed": seed }).to_string();
        let mut ed = editor_with_photos();
        let preview = |ed: &PhotobookEditor, seed| -> serde_json::Value {
            serde_json::from_str(&ed.page_layout_drop_preview(900.0, 1000.0, 707.0, &request(seed))).unwrap()
        };
        let p1 = preview(&ed, 9);
        assert_eq!(p1["ok"], true, "{p1}");
        assert_eq!(preview(&ed, 9)["cells"], p1["cells"], "same seed, same preview");
        assert_ne!(preview(&ed, 10)["cells"], p1["cells"], "another seed, another scatter");
        ed.apply_page_layout("right", &request(9));
        let layout = &ed.doc.current_spread().layout;
        let rots: Vec<f32> = layout.faces.values().filter(|f| f.box_model.face_rotation_deg != 0.0).map(|f| f.box_model.face_rotation_deg).collect();
        assert_eq!(rots.len(), 4);
        assert!(rots.iter().all(|r| (-6.0..=6.0).contains(r)));
        // Outer margins untouched (the tool only randomizes inner gaps).
        let (margin, _, _) = ed.spread_spacing(ed.doc.current_spread);
        assert!((margin - 10.0).abs() < 0.01, "{margin}");
        let mut zs: Vec<i32> = layout.faces.values().map(|f| f.z_index).collect();
        zs.sort();
        zs.dedup();
        assert_eq!(zs.len(), layout.faces.len(), "distinct stacking");
    }

    pub fn page_layout_preview_realises_recipe() {
        let request = serde_json::json!({ "page_w_mm": 200.0, "page_h_mm": 300.0, "gap_mm": 4.0, "margin_mm": 10.0,
            "cells": [{ "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0 }],
            "ops": [{ "op": "set", "field": "margin-all", "add": "10%" }, { "op": "set", "field": "margin-left", "add": 1000 }] }).to_string();
        let v: serde_json::Value = serde_json::from_str(&super::page_layout_preview(&request)).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        let f = &v["frames"][0];
        // 10 % of the 180 mm shorter content side on top of the 10 mm margin.
        assert!((f["y"].as_f64().unwrap() - 28.0).abs() < 0.05, "{f}");
        // An impossible margin is scaled back so the frame stays visible.
        assert!(f["w"].as_f64().unwrap() >= super::MIN_FRAME_MM as f64 - 0.01, "{f}");
        assert!(f["x"].as_f64().unwrap() + f["w"].as_f64().unwrap() <= 200.0, "{f}");

        // Steps instead of cells: a three-way multi-cut.
        let request = serde_json::json!({ "page_w_mm": 200.0, "page_h_mm": 300.0, "gap_mm": 4.0, "margin_mm": 10.0,
            "steps": [{ "op": "cut", "cell": 0, "axis": "v", "parts": 3 }] }).to_string();
        let v: serde_json::Value = serde_json::from_str(&super::page_layout_preview(&request)).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["frames"].as_array().unwrap().len(), 3, "{v}");
    }

    pub fn page_layout_rejected_on_wraparound_cover() {
        let mut ed = PhotobookEditor::new(210.0, 297.0, 3.0);
        if let Some(idx) = ed.doc.spreads.iter().position(|s| s.kind == crate::page::SpreadKind::Cover) {
            ed.doc.current_spread = idx;
            assert_eq!(ed.get_layout_pages(), "[]");
            let res: serde_json::Value = serde_json::from_str(&ed.apply_page_layout("left", &req(&[(0.0, 0.0, 1.0, 1.0)], 4.0, 0.0))).unwrap();
            assert_eq!(res["ok"], false);
        }
    }
}

/// A tiling's cells from cut / pinwheel steps: `[steps]` → `{ok:true,
/// cells, pinwheel_centers}` (cells in creation order) or `{ok:false, error}`.
#[wasm_bindgen]
pub fn tiling_from_steps(steps_json: &str) -> String {
    let steps: Vec<TilingStep> = match serde_json::from_str(steps_json) {
        Ok(s) => s,
        Err(e) => return fail(&format!("Invalid steps: {e}")),
    };
    match tiling::run_steps(&steps) {
        Ok(t) => serde_json::json!({ "ok": true, "cells": t.cells, "pinwheel_centers": t.pinwheel_centers }).to_string(),
        Err(e) => fail(&e),
    }
}

/// The cut / pinwheel steps that draw a tiling: `[cells]` → `{ok:true,
/// steps, order}` (`order[k]` = the input cell that step-built frame `k`
/// is) or `{ok:false, error}` when it can't be drawn with cuts and pinwheels.
#[wasm_bindgen]
pub fn tiling_to_steps(cells_json: &str) -> String {
    let Ok(cells) = serde_json::from_str::<Vec<PlanRect>>(cells_json) else { return fail("Invalid cells.") };
    match tiling::decompose(&cells) {
        Some((steps, order)) => serde_json::json!({ "ok": true, "steps": steps, "order": order }).to_string(),
        None => fail("This tiling can’t be drawn with cuts and pinwheels."),
    }
}

#[cfg(test)]
mod tests {
    use super::test_impls as t;
    #[test] fn page_layout_tiles_page_and_keeps_photos() { t::page_layout_tiles_page_and_keeps_photos(); }
    #[test] fn page_layout_round_trips_through_save() { t::page_layout_round_trips_through_save(); }
    #[test] fn page_layout_extra_photos_dropped_and_fold_split() { t::page_layout_extra_photos_dropped_and_fold_split(); }
    #[test] fn page_layout_recipe_writes_plain_grid_state() { t::page_layout_recipe_writes_plain_grid_state(); }
    #[test] fn page_layout_recipe_round_trips_through_save() { t::page_layout_recipe_round_trips_through_save(); }
    #[test] fn page_layout_randomize_recipe_matches_preview() { t::page_layout_randomize_recipe_matches_preview(); }
    #[test] fn page_layout_preview_realises_recipe() { t::page_layout_preview_realises_recipe(); }
    #[test] fn page_layout_rejected_on_wraparound_cover() { t::page_layout_rejected_on_wraparound_cover(); }
    #[test] fn page_layout_steps_build_pinwheel() { t::page_layout_steps_build_pinwheel(); }
    #[test] fn page_layout_recipe_round_trips_shadow() { t::page_layout_recipe_round_trips_shadow(); }
}
