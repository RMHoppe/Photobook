//! Auto-layout planner: turns a group of photos into pages of aspect-aware,
//! face-aware guillotine layouts.
//!
//! Pipeline (pure — no editor state):
//! 1. Sort by capture time (missing timestamps last, then by id).
//! 2. Cluster into **events** by adaptive gap detection (`detect_events`): a
//!    break is a boundary when it is much longer than the gaps around it.
//!    Long pauses between big events are hard page breaks; elsewhere a page
//!    may cross an event boundary at a penalty (`event_sections`), so small
//!    events share pages instead of leaving them sparse.
//! 3. Partition each section into pages of `min..=max` photos with a DP over
//!    (images placed, pages used); page cost = best layout cost + density.
//! 4. Per page, enumerate slicing trees over the photos in reading order and
//!    size every cell from its photo's aspect ratio (a linear `w = αh + β`
//!    model per subtree, gaps included), so cells match their photos and
//!    cropping is minimal.
//!    Library page templates (`PlanOptions::templates`, fixed cell grids in
//!    content-box fractions) compete with the generated trees on the same
//!    cost, minus a preference bonus; photos are matched to their cells.
//! 5. Per cell, pick the pan that keeps detected face boxes — and, more
//!    softly, the salient subject box — inside the trim.
//!
//! All plan geometry is in page **trim coordinates** (mm, origin at the
//! page's top-left trim corner); full-bleed content extends into negative /
//! beyond-trim coordinates by up to the bleed.

use std::collections::HashMap;
use serde::{Deserialize, Serialize};
use crate::layout::SplitAxis;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// A face bounding box, normalised to the (EXIF-oriented) image: 0..1.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct FaceBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PlanImage {
    pub id: String,
    /// Pixel dimensions as displayed (after EXIF orientation).
    pub width: u32,
    pub height: u32,
    /// Capture time in ms since the epoch (EXIF, else file mtime). None = unknown.
    #[serde(default)]
    pub timestamp_ms: Option<f64>,
    #[serde(default)]
    pub faces: Vec<FaceBox>,
    /// Main subject from saliency (`saliency.rs`), normalised like `faces`.
    #[serde(default)]
    pub subject: Option<FaceBox>,
}

/// A library page layout: cells as fractions of the page's content box,
/// tiling the unit square. Cell spacing is applied on placement
/// (`template_cell_rect`), so one template fits any gap and margin.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PageTemplate {
    #[serde(default)]
    pub id: String,
    pub cells: Vec<PlanRect>,
}

impl PageTemplate {
    /// Cells inside the unit square that tile it exactly.
    pub fn is_valid(&self) -> bool {
        let rects: Vec<(f32, f32, f32, f32)> = self.cells.iter()
            .map(|c| (c.x, c.y, c.x + c.w, c.y + c.h))
            .collect();
        self.cells.iter().all(|c| [c.x, c.y, c.w, c.h].iter().all(|v| v.is_finite()) && c.w > 1e-4 && c.h > 1e-4)
            && crate::grid_layout::rectangles_cover_bounds(&rects, crate::grid_layout::SelectionBounds {
                left: 0.0, top: 0.0, right: 1.0, bottom: 1.0,
            })
    }

    /// Cells in reading order (top to bottom, then left to right).
    pub fn reading_order(&self) -> Vec<PlanRect> {
        let mut cells = self.cells.clone();
        cells.sort_by(|a, b| {
            let (ay, by) = ((a.y * 1e4).round(), (b.y * 1e4).round());
            ay.total_cmp(&by).then(a.x.total_cmp(&b.x))
        });
        cells
    }
}

/// Place a template cell (content-box fractions) into `content` (mm) with
/// `gap` between cells. Interior cuts sit at `content.x − gap/2 + f·(w + gap)`,
/// so equal fractions always give equal cells whatever their position.
pub fn template_cell_rect(cell: PlanRect, content: PlanRect, gap: f32) -> PlanRect {
    let (sw, sh) = (content.w + gap, content.h + gap);
    PlanRect {
        x: content.x + cell.x * sw,
        y: content.y + cell.y * sh,
        w: cell.w * sw - gap,
        h: cell.h * sh - gap,
    }
}

/// Inverse of `template_cell_rect`: the content-box fractions of a cell.
pub fn cell_fractions(rect: PlanRect, content: PlanRect, gap: f32) -> PlanRect {
    let (sw, sh) = (content.w + gap, content.h + gap);
    PlanRect {
        x: (rect.x - content.x) / sw,
        y: (rect.y - content.y) / sh,
        w: (rect.w + gap) / sw,
        h: (rect.h + gap) / sh,
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct PlanOptions {
    #[serde(default = "default_min_per_page")]
    pub min_per_page: u32,
    #[serde(default = "default_max_per_page")]
    pub max_per_page: u32,
    /// Event clustering sensitivity, 0..=1 (higher = more, smaller events).
    /// `None` disables event splitting.
    #[serde(default)]
    pub event_sensitivity: Option<f32>,
    /// Gap between frames in mm.
    #[serde(default)]
    pub gap_mm: f32,
    /// Page margin from the trim in mm. 0 = full bleed.
    #[serde(default)]
    pub margin_mm: f32,
    /// Variation seed ("Shuffle"). 0 = deterministic best layout.
    #[serde(default)]
    pub seed: u32,
    /// Library page layouts to choose from (invalid ones are ignored).
    #[serde(default)]
    pub templates: Vec<PageTemplate>,
    /// Also consider generated, aspect-fitted slicing trees. When false they
    /// are still used for photo counts no template covers.
    #[serde(default = "default_true")]
    pub generated: bool,
    /// 0..=1: how strongly library templates are preferred over generated
    /// trees (a cost bonus, so a template may crop a little more).
    #[serde(default)]
    pub library_preference: f32,
}

fn default_min_per_page() -> u32 { 1 }
fn default_max_per_page() -> u32 { 4 }
fn default_true() -> bool { true }

#[derive(Clone, Debug, Deserialize)]
pub struct PlanRequest {
    pub images: Vec<PlanImage>,
    pub options: PlanOptions,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct PlanRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl PlanRect {
    fn right(&self) -> f32 { self.x + self.w }
    fn bottom(&self) -> f32 { self.y + self.h }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PlanNode {
    Leaf {
        image_id: String,
        rect: PlanRect,
        pan_x: f32,
        pan_y: f32,
        /// 0 = every face fully inside the trim; 1 = all faces lost.
        face_cut: f32,
    },
    /// `axis` is the divider orientation: `v` = children side by side.
    Split {
        axis: SplitAxis,
        rect: PlanRect,
        children: Vec<PlanNode>,
    },
    /// A library template: leaves tiling `rect` (the content box), not
    /// necessarily guillotine-cut (e.g. a pinwheel). `template` is its id.
    Free {
        template: String,
        rect: PlanRect,
        children: Vec<PlanNode>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PlannedPage {
    /// Index of the event this page belongs to (blank pad pages repeat the last).
    pub event: u32,
    /// None = blank pad page (no frames beyond the empty page face).
    pub root: Option<PlanNode>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Plan {
    pub page_w_mm: f32,
    pub page_h_mm: f32,
    pub bleed_mm: f32,
    pub gap_mm: f32,
    pub margin_mm: f32,
    pub pages: Vec<PlannedPage>,
    pub image_count: u32,
    pub event_count: u32,
    /// Leaves whose faces could not all be kept inside the trim.
    pub face_cut_count: u32,
}

/// Page geometry the planner lays out into.
#[derive(Clone, Copy, Debug)]
pub struct PageGeom {
    pub page_w_mm: f32,
    pub page_h_mm: f32,
    pub bleed_mm: f32,
}

/// Content rectangle of a page in trim coordinates. A margin of 0 means full
/// bleed on the outer edges (never across the fold).
pub fn content_rect(geom: PageGeom, margin_mm: f32, is_left: bool) -> PlanRect {
    let (w, h, b) = (geom.page_w_mm, geom.page_h_mm, geom.bleed_mm);
    if margin_mm > 0.0 {
        return PlanRect { x: margin_mm, y: margin_mm, w: w - 2.0 * margin_mm, h: h - 2.0 * margin_mm };
    }
    let x = if is_left { -b } else { 0.0 };
    PlanRect { x, y: -b, w: w + b, h: h + 2.0 * b }
}

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

pub const MAX_PER_PAGE: u32 = 9;
/// Pages with up to this many photos consider every slicing tree; above it,
/// only trees of depth ≤ 2 (rows of columns / columns of rows).
const FULL_ENUM_MAX: usize = 6;
const FACE_WEIGHT: f32 = 3.0;
/// Cost per unit of the subject box cut away (softer than faces: saliency is
/// a guess, and its box is often generous).
const SUBJECT_WEIGHT: f32 = 0.6;
/// Subject weight relative to all faces together when steering the pan.
const SUBJECT_PAN_WEIGHT_WITH_FACES: f32 = 0.3;
/// Library-preference bonus at `library_preference` = 1.
const LIBRARY_BONUS_MAX: f32 = 0.4;
/// Per inversion of capture order when matching photos to template cells.
const ORDER_PENALTY: f32 = 0.004;
/// Templates with up to this many cells try every photo↔cell assignment;
/// larger ones match by aspect rank.
const FULL_PERM_MAX: usize = 5;
const DENSITY_WEIGHT: f32 = 0.12;
/// Penalty per photo short of `min_per_page` (only paid when unavoidable).
const UNDERFILL_PENALTY: f32 = 10.0;
/// Trees within this cost of the best are interchangeable under a seed.
const SHUFFLE_TOLERANCE: f32 = 0.04;
const SHUFFLE_PAGE_JITTER: f32 = 0.06;
const MIN_CELL_MM: f32 = 25.0;
/// Shapes that survive the aspect-only screening into the face-aware pass.
const FULL_EVAL_TOP: usize = 16;
/// Page counts tracked either side of the unconstrained optimum per prefix.
const DP_BAND: usize = 6;
/// Cost of a page that crosses a soft event boundary (see `event_sections`):
/// a small event may share its neighbour's page when that saves a sparse page.
const MIX_PENALTY: f32 = 0.1;
/// Pauses at least this long between two events that each fill more than a
/// page are hard page breaks; shorter pauses or small events are soft.
const HARD_BREAK_GAP_S: f64 = 3.0 * 3600.0;
const INVALID: f32 = 1.0e6;

// ---------------------------------------------------------------------------
// Slicing-tree shapes
// ---------------------------------------------------------------------------

/// A slicing tree over leaf indices relative to the page's first photo.
#[derive(Clone, Debug)]
enum Shape {
    Leaf(usize),
    Node(SplitAxis, Vec<Shape>),
}


/// All canonical slicing trees over leaves `lo..hi` (a node's children never
/// split along the node's own axis, so every layout appears exactly once).
fn gen_shapes(lo: usize, hi: usize, parent: Option<SplitAxis>, depth: usize) -> Vec<Shape> {
    if hi - lo == 1 { return vec![Shape::Leaf(lo)]; }
    if depth == 0 { return Vec::new(); }
    let mut out = Vec::new();
    let n_cuts = hi - lo - 1;
    for axis in [SplitAxis::Vertical, SplitAxis::Horizontal] {
        if parent == Some(axis) { continue; }
        // Every non-empty subset of the n_cuts interior cut points.
        for mask in 1u32..(1u32 << n_cuts) {
            let mut parts = Vec::new();
            let mut start = lo;
            for c in 0..n_cuts {
                if mask & (1 << c) != 0 {
                    parts.push((start, lo + c + 1));
                    start = lo + c + 1;
                }
            }
            parts.push((start, hi));
            let child_sets: Vec<Vec<Shape>> = parts.iter()
                .map(|&(a, b)| gen_shapes(a, b, Some(axis), depth - 1))
                .collect();
            if child_sets.iter().any(|s| s.is_empty()) { continue; }
            // Cartesian product of the children's alternatives.
            let mut combos: Vec<Vec<Shape>> = vec![Vec::new()];
            for set in &child_sets {
                let mut next = Vec::with_capacity(combos.len() * set.len());
                for prefix in &combos {
                    for s in set {
                        let mut v = prefix.clone();
                        v.push(s.clone());
                        next.push(v);
                    }
                }
                combos = next;
            }
            out.extend(combos.into_iter().map(|c| Shape::Node(axis, c)));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Deterministic hashing for shuffle variation
// ---------------------------------------------------------------------------

fn hash01(seed: u32, a: u32, b: u32) -> f32 {
    let mut x = (seed as u64) << 40 ^ (a as u64) << 20 ^ (b as u64) ^ 0x9E37_79B9_7F4A_7C15;
    x ^= x >> 30; x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27; x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^= x >> 31;
    (x >> 40) as f32 / (1u64 << 24) as f32
}

// ---------------------------------------------------------------------------
// Face-aware crop
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CropResult {
    pub pan_x: f32,
    pub pan_y: f32,
    /// Fraction of the photo's area cropped away by cover-fitting (0..1).
    pub crop: f32,
    pub face_cut: f32,
    /// Fraction of the subject box outside `cell ∩ trim` (0 without a subject).
    pub subject_cut: f32,
}

/// Overlap length of [a, b] with [lo, hi].
fn overlap(a: f32, b: f32, lo: f32, hi: f32) -> f32 {
    (b.min(hi) - a.max(lo)).max(0.0)
}

/// A box the pan tries to keep visible, in displayed-image mm.
struct Region {
    x: (f32, f32),
    y: (f32, f32),
    weight: f32,
    /// Faces: a half-cut face is about as bad as a lost one (`face_score`).
    /// The subject: credit is linear in the visible fraction.
    steep: bool,
}

impl Region {
    fn credit(&self, visible: f32) -> f32 {
        self.weight * if self.steep { face_score(visible) } else { visible }
    }
}

/// Visible fraction of a region's span along one axis for image offset
/// `off`. The image starts at `cell_lo - off`; the window is [win_lo, win_hi].
fn axis_frac((a, b): (f32, f32), off: f32, cell_lo: f32, (win_lo, win_hi): (f32, f32)) -> f32 {
    let (pa, pb) = (cell_lo - off + a, cell_lo - off + b);
    if pb - pa <= 1e-6 { 1.0 } else { overlap(pa, pb, win_lo, win_hi) / (pb - pa) }
}

/// Cover-fit photo `img_w × img_h` (px) into `cell` and choose the pan that
/// keeps the most face area — and, with less weight, the salient `subject`
/// box — inside `cell ∩ trim`. With neither the photo is centred; with only
/// a subject the pan centres on it as far as the crop allows.
pub fn face_aware_crop(img_w: f32, img_h: f32, faces: &[FaceBox], subject: Option<FaceBox>, cell: PlanRect, trim: PlanRect) -> CropResult {
    if img_w <= 0.0 || img_h <= 0.0 || cell.w <= 0.0 || cell.h <= 0.0 {
        return CropResult { pan_x: 0.5, pan_y: 0.5, crop: 1.0, face_cut: 0.0, subject_cut: 0.0 };
    }
    let (rc, ri) = (cell.w / cell.h, img_w / img_h);
    let crop = 1.0 - (rc / ri).min(ri / rc);
    let s = (cell.w / img_w).max(cell.h / img_h);
    let (sw, sh) = (img_w * s, img_h * s);
    let (ovx, ovy) = ((sw - cell.w).max(0.0), (sh - cell.h).max(0.0));

    let win_x = (cell.x.max(trim.x), cell.right().min(trim.right()));
    let win_y = (cell.y.max(trim.y), cell.bottom().min(trim.bottom()));

    // Faces share weight 1 by area; the subject adds its own share.
    let face_area: f32 = faces.iter().map(|f| (f.w * f.h).max(1e-6)).sum();
    let mut regions: Vec<Region> = faces.iter().map(|f| Region {
        x: (f.x * sw, (f.x + f.w) * sw),
        y: (f.y * sh, (f.y + f.h) * sh),
        weight: (f.w * f.h).max(1e-6) / face_area,
        steep: true,
    }).collect();
    if let Some(b) = subject.filter(|b| b.w > 0.0 && b.h > 0.0) {
        regions.push(Region {
            x: (b.x * sw, (b.x + b.w) * sw),
            y: (b.y * sh, (b.y + b.h) * sh),
            weight: if faces.is_empty() { 1.0 } else { SUBJECT_PAN_WEIGHT_WITH_FACES },
            steep: false,
        });
    }
    // The pan aims at the faces' union centre, else the subject's centre.
    let aim: Vec<&Region> = if faces.is_empty() { regions.iter().collect() } else { regions.iter().filter(|r| r.steep).collect() };

    // Choose the offset along one axis; the other axis' visible fractions
    // are fixed (`other`), so a region's credit uses frac_this · frac_other.
    let best_offset = |ov: f32, along_x: bool, cell_lo: f32, win: (f32, f32), other: &[f32]| -> f32 {
        if ov <= 1e-6 { return 0.0; }
        if regions.is_empty() { return ov * 0.5; }
        let span = |r: &Region| if along_x { r.x } else { r.y };
        let union_lo = aim.iter().map(|r| span(r).0).fold(f32::MAX, f32::min);
        let union_hi = aim.iter().map(|r| span(r).1).fold(f32::MIN, f32::max);
        let win_mid = (win.0 + win.1) * 0.5;
        let preferred = (cell_lo + (union_lo + union_hi) * 0.5 - win_mid).clamp(0.0, ov);
        let mut cands = vec![preferred, ov * 0.5];
        for r in &regions {
            let (a, b) = span(r);
            cands.push(cell_lo + a - win.0);
            cands.push(cell_lo + b - win.1);
            cands.push(cell_lo + (a + b) * 0.5 - win_mid);
        }
        let mut best = (f32::MIN, f32::MAX, preferred);
        for c in cands {
            let off = c.clamp(0.0, ov);
            let score: f32 = regions.iter().zip(other)
                .map(|(r, o)| r.credit(axis_frac(span(r), off, cell_lo, win) * o)).sum();
            let dist = (off - preferred).abs();
            if score > best.0 + 1e-6 || ((score - best.0).abs() <= 1e-6 && dist < best.1) {
                best = (score, dist, off);
            }
        }
        best.2
    };

    let (off_x, off_y) = if ovx >= ovy {
        let fr_y: Vec<f32> = regions.iter().map(|r| axis_frac(r.y, 0.0, cell.y, win_y)).collect();
        (best_offset(ovx, true, cell.x, win_x, &fr_y), 0.0)
    } else {
        let fr_x: Vec<f32> = regions.iter().map(|r| axis_frac(r.x, 0.0, cell.x, win_x)).collect();
        (0.0, best_offset(ovy, false, cell.y, win_y, &fr_x))
    };

    let visible = |r: &Region| axis_frac(r.x, off_x, cell.x, win_x) * axis_frac(r.y, off_y, cell.y, win_y);
    let face_cut = if faces.is_empty() { 0.0 } else {
        let kept: f32 = regions.iter().filter(|r| r.steep).map(|r| r.credit(visible(r))).sum();
        (1.0 - kept).clamp(0.0, 1.0)
    };
    let subject_cut = regions.iter().find(|r| !r.steep).map_or(0.0, |r| (1.0 - visible(r)).clamp(0.0, 1.0));

    CropResult {
        pan_x: if ovx > 1e-6 { off_x / ovx } else { 0.5 },
        pan_y: if ovy > 1e-6 { off_y / ovy } else { 0.5 },
        crop,
        face_cut,
        subject_cut,
    }
}

/// A half-cut face is about as bad as a missing one: credit drops steeply
/// below fully visible.
fn face_score(visible_frac: f32) -> f32 {
    (1.0 - (1.0 - visible_frac) * 2.0).max(0.0)
}

// ---------------------------------------------------------------------------
// Page layout solver
// ---------------------------------------------------------------------------

struct Photo<'a> {
    id: &'a str,
    w: f32,
    h: f32,
    aspect: f32,
    ts: Option<f64>,
    faces: &'a [FaceBox],
    subject: Option<FaceBox>,
}

/// Width as a linear function of height for a subtree: `w = α·h + β`.
fn natural(shape: &Shape, photos: &[Photo], base: usize, gap: f32) -> (f32, f32) {
    match shape {
        Shape::Leaf(i) => (photos[base + i].aspect, 0.0),
        Shape::Node(axis, children) => {
            let g = gap * (children.len() as f32 - 1.0);
            match axis {
                // Side by side at a common height.
                SplitAxis::Vertical => {
                    let (mut a, mut b) = (0.0, g);
                    for c in children {
                        let (ca, cb) = natural(c, photos, base, gap);
                        a += ca;
                        b += cb;
                    }
                    (a, b)
                }
                // Stacked at a common width: h = w·Σ(1/α) − Σ(β/α) + g.
                SplitAxis::Horizontal => {
                    let (mut inv, mut b_over_a) = (0.0, 0.0);
                    for c in children {
                        let (ca, cb) = natural(c, photos, base, gap);
                        inv += 1.0 / ca;
                        b_over_a += cb / ca;
                    }
                    let alpha = 1.0 / inv;
                    (alpha, (b_over_a - g) * alpha)
                }
            }
        }
    }
}

/// Size every cell of `shape` inside `rect`. Returns false if a gap leaves
/// no room.
fn place(shape: &Shape, rect: PlanRect, photos: &[Photo], base: usize, gap: f32, out: &mut Vec<(usize, PlanRect)>) -> bool {
    match shape {
        Shape::Leaf(i) => { out.push((*i, rect)); true }
        Shape::Node(axis, children) => {
            let n = children.len() as f32;
            let along = match axis { SplitAxis::Vertical => rect.w, SplitAxis::Horizontal => rect.h };
            let avail = along - gap * (n - 1.0);
            if avail <= 1.0 { return false; }
            // Children ≤ MAX_PER_PAGE: a stack buffer keeps this hot path allocation-free.
            let mut sizes = [0.0f32; MAX_PER_PAGE as usize];
            for (c, s) in children.iter().zip(sizes.iter_mut()) {
                let (a, b) = natural(c, photos, base, gap);
                *s = match axis {
                    SplitAxis::Vertical   => a * rect.h + b,
                    SplitAxis::Horizontal => (rect.w - b) / a,
                }.max(1e-3);
            }
            let total: f32 = sizes.iter().sum();
            let mut pos = match axis { SplitAxis::Vertical => rect.x, SplitAxis::Horizontal => rect.y };
            for (c, s) in children.iter().zip(&sizes) {
                let len = avail * s / total;
                let r = match axis {
                    SplitAxis::Vertical   => PlanRect { x: pos, y: rect.y, w: len, h: rect.h },
                    SplitAxis::Horizontal => PlanRect { x: rect.x, y: pos, w: rect.w, h: len },
                };
                if !place(c, r, photos, base, gap, out) { return false; }
                pos += len + gap;
            }
            true
        }
    }
}

fn build_node(shape: &Shape, rect: PlanRect, photos: &[Photo], base: usize, gap: f32, cells: &HashMap<usize, (PlanRect, CropResult)>) -> PlanNode {
    match shape {
        Shape::Leaf(i) => {
            let (r, c) = cells[i];
            PlanNode::Leaf {
                image_id: photos[base + i].id.to_string(),
                rect: r,
                pan_x: c.pan_x,
                pan_y: c.pan_y,
                face_cut: c.face_cut,
            }
        }
        Shape::Node(axis, children) => {
            let mut sub = Vec::with_capacity(children.len());
            for c in children {
                let r = subtree_rect(c, cells);
                sub.push(build_node(c, r, photos, base, gap, cells));
            }
            PlanNode::Split { axis: *axis, rect, children: sub }
        }
    }
}

/// Bounding rect of a subtree's placed leaves.
fn subtree_rect(shape: &Shape, cells: &HashMap<usize, (PlanRect, CropResult)>) -> PlanRect {
    match shape {
        Shape::Leaf(i) => cells[i].0,
        Shape::Node(_, children) => {
            let rs: Vec<PlanRect> = children.iter().map(|c| subtree_rect(c, cells)).collect();
            let x0 = rs.iter().map(|r| r.x).fold(f32::MAX, f32::min);
            let y0 = rs.iter().map(|r| r.y).fold(f32::MAX, f32::min);
            let x1 = rs.iter().map(|r| r.right()).fold(f32::MIN, f32::max);
            let y1 = rs.iter().map(|r| r.bottom()).fold(f32::MIN, f32::max);
            PlanRect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
        }
    }
}

/// A page layout candidate.
#[derive(Clone, Debug)]
enum Candidate {
    /// Index into `Planner::shapes[k]`.
    Tree(usize),
    /// Index into `Planner::templates[k]`, and the photo (relative index)
    /// placed in each of its cells (reading order).
    Template(usize, Vec<usize>),
}

/// Result of laying out one page.
struct PageSolution {
    /// Layout cost without the candidate bias: the bias steers the choice
    /// within a page, but must not make extra pages (extra bonuses) pay.
    cost: f32,
    cand: Candidate,
    cells: HashMap<usize, (PlanRect, CropResult)>,
}

/// A valid library template, cells in reading order.
struct Template {
    id: String,
    cells: Vec<PlanRect>,
}

struct Planner<'a> {
    photos: Vec<Photo<'a>>,
    opts: PlanOptions,
    geom: PageGeom,
    shapes: HashMap<usize, Vec<Shape>>,
    /// Templates by cell count.
    templates: HashMap<usize, Vec<Template>>,
    /// All permutations of 0..k, for k ≤ FULL_PERM_MAX.
    perms: HashMap<usize, Vec<Vec<usize>>>,
}

/// Every permutation of `0..k` (identity first).
fn permutations(k: usize) -> Vec<Vec<usize>> {
    fn rec(cur: &mut Vec<usize>, used: &mut Vec<bool>, out: &mut Vec<Vec<usize>>) {
        if cur.len() == used.len() { out.push(cur.clone()); return; }
        for i in 0..used.len() {
            if used[i] { continue; }
            used[i] = true;
            cur.push(i);
            rec(cur, used, out);
            cur.pop();
            used[i] = false;
        }
    }
    let mut out = Vec::new();
    rec(&mut Vec::with_capacity(k), &mut vec![false; k], &mut out);
    out
}

fn inversions(perm: &[usize]) -> usize {
    (0..perm.len()).map(|i| (i + 1..perm.len()).filter(|&j| perm[j] < perm[i]).count()).sum()
}

impl<'a> Planner<'a> {
    fn shapes_for(&mut self, k: usize) -> &Vec<Shape> {
        self.shapes.entry(k).or_insert_with(|| {
            let depth = if k <= FULL_ENUM_MAX { k } else { 2 };
            gen_shapes(0, k, None, depth)
        })
    }

    /// Cost of a placed layout. `crop_of` decides how each cell is cropped:
    /// plain aspect crop for the screening pass, face-aware for the final one.
    fn score(&self, placed: &[(usize, PlanRect)], base: usize, content: PlanRect,
             mut crop_of: impl FnMut(&Photo, PlanRect) -> CropResult) -> f32 {
        let k = placed.len() as f32;
        let total_area = content.w * content.h;
        let (mut sum_crop, mut max_crop, mut faces, mut penalty) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
        for &(i, r) in placed {
            let c = crop_of(&self.photos[base + i], r);
            sum_crop += c.crop;
            max_crop = max_crop.max(c.crop);
            faces += c.face_cut;
            penalty += SUBJECT_WEIGHT * c.subject_cut;
            let share = r.w * r.h * k / total_area;
            penalty += (0.4 - share).max(0.0) + (share - 2.5).max(0.0) * 0.1;
            penalty += (MIN_CELL_MM - r.w.min(r.h)).max(0.0) * 0.05;
        }
        sum_crop / k + 0.5 * max_crop + FACE_WEIGHT * faces + penalty
    }

    /// Photo↔cell assignments to try for template cells `cells` and photos
    /// `base..base+k`: every permutation for small pages, else the identity
    /// plus a match by aspect rank (widest photo to widest cell).
    fn assignments(&mut self, cells: &[PlanRect], base: usize) -> Vec<Vec<usize>> {
        let k = cells.len();
        if k <= FULL_PERM_MAX {
            return self.perms.entry(k).or_insert_with(|| permutations(k)).clone();
        }
        let mut by_cell: Vec<usize> = (0..k).collect();
        by_cell.sort_by(|&a, &b| (cells[a].w / cells[a].h).total_cmp(&(cells[b].w / cells[b].h)));
        let mut by_photo: Vec<usize> = (0..k).collect();
        by_photo.sort_by(|&a, &b| self.photos[base + a].aspect.total_cmp(&self.photos[base + b].aspect));
        let mut ranked = vec![0; k];
        for (c, p) in by_cell.into_iter().zip(by_photo) { ranked[c] = p; }
        let identity: Vec<usize> = (0..k).collect();
        if ranked == identity { vec![identity] } else { vec![identity, ranked] }
    }

    /// Place a candidate's cells: `(photo index relative to base, rect)`.
    /// False if a gap leaves no room.
    fn place_candidate(&self, cand: &Candidate, k: usize, base: usize, content: PlanRect, out: &mut Vec<(usize, PlanRect)>) -> bool {
        let gap = self.opts.gap_mm;
        match cand {
            Candidate::Tree(si) => place(&self.shapes[&k][*si], content, &self.photos, base, gap, out),
            Candidate::Template(ti, perm) => {
                for (cell, &p) in self.templates[&k][*ti].cells.iter().zip(perm) {
                    let r = template_cell_rect(*cell, content, gap);
                    if r.w <= 1.0 || r.h <= 1.0 { return false; }
                    out.push((p, r));
                }
                true
            }
        }
    }

    /// Cost adjustment for a candidate beyond its layout score: templates
    /// earn the library bonus and pay for reordering photos.
    fn candidate_bias(&self, cand: &Candidate) -> f32 {
        match cand {
            Candidate::Tree(_) => 0.0,
            Candidate::Template(_, perm) =>
                ORDER_PENALTY * inversions(perm) as f32
                    - LIBRARY_BONUS_MAX * self.opts.library_preference.clamp(0.0, 1.0),
        }
    }

    /// Best layout for photos `base..base+k` on a page. Every candidate is
    /// screened on aspect fit alone; only the best `FULL_EVAL_TOP` get the
    /// (costlier) face-aware evaluation.
    fn solve_page(&mut self, base: usize, k: usize, is_left: bool) -> PageSolution {
        let content = content_rect(self.geom, self.opts.margin_mm, is_left);
        let trim = PlanRect { x: 0.0, y: 0.0, w: self.geom.page_w_mm, h: self.geom.page_h_mm };

        let n_templates = self.templates.get(&k).map_or(0, |t| t.len());
        let mut cands: Vec<Candidate> = Vec::new();
        if self.opts.generated || n_templates == 0 {
            self.shapes_for(k);
            cands.extend((0..self.shapes[&k].len()).map(Candidate::Tree));
        }
        for ti in 0..n_templates {
            let cells = self.templates[&k][ti].cells.clone();
            for perm in self.assignments(&cells, base) {
                cands.push(Candidate::Template(ti, perm));
            }
        }

        let aspect_crop = |p: &Photo, r: PlanRect| {
            let (rc, ri) = (r.w / r.h, p.aspect);
            CropResult { pan_x: 0.5, pan_y: 0.5, crop: 1.0 - (rc / ri).min(ri / rc), face_cut: 0.0, subject_cut: 0.0 }
        };
        let mut buf = Vec::with_capacity(k);
        let mut screened: Vec<(f32, usize)> = Vec::with_capacity(cands.len());
        for (ci, cand) in cands.iter().enumerate() {
            buf.clear();
            if self.place_candidate(cand, k, base, content, &mut buf) {
                screened.push((self.score(&buf, base, content, aspect_crop) + self.candidate_bias(cand), ci));
            }
        }
        if screened.is_empty() {
            return PageSolution { cost: INVALID, cand: Candidate::Tree(0), cells: HashMap::new() };
        }
        screened.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        screened.truncate(FULL_EVAL_TOP);

        let has_focus = (base..base + k).any(|i| !self.photos[i].faces.is_empty() || self.photos[i].subject.is_some());
        let mut scored: Vec<(f32, usize)> = screened.iter().map(|&(cheap, ci)| {
            if !has_focus { return (cheap, ci); }
            buf.clear();
            self.place_candidate(&cands[ci], k, base, content, &mut buf);
            let crop = |p: &Photo, r: PlanRect| face_aware_crop(p.w, p.h, p.faces, p.subject, r, trim);
            (self.score(&buf, base, content, crop) + self.candidate_bias(&cands[ci]), ci)
        }).collect();
        // Shuffle tolerance and the pick work on the biased cost.
        scored.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));

        let best = scored[0].0;
        let pick = if self.opts.seed == 0 { 0 } else {
            let near = scored.iter().take_while(|s| s.0 <= best + SHUFFLE_TOLERANCE).count();
            let h = hash01(self.opts.seed, base as u32, k as u32);
            ((h * near as f32) as usize).min(near - 1)
        };
        let (biased, ci) = scored[pick];
        let cost = biased - self.candidate_bias(&cands[ci]);
        buf.clear();
        self.place_candidate(&cands[ci], k, base, content, &mut buf);
        let cells = buf.iter().map(|&(i, r)| {
            let p = &self.photos[base + i];
            (i, (r, face_aware_crop(p.w, p.h, p.faces, p.subject, r, trim)))
        }).collect();
        PageSolution { cost, cand: cands.swap_remove(ci), cells }
    }

    /// The plan node for a solved page.
    fn page_node(&self, sol: &PageSolution, base: usize, k: usize, content: PlanRect) -> PlanNode {
        let gap = self.opts.gap_mm;
        match &sol.cand {
            Candidate::Tree(si) => build_node(&self.shapes[&k][*si], content, &self.photos, base, gap, &sol.cells),
            Candidate::Template(ti, perm) => PlanNode::Free {
                template: self.templates[&k][*ti].id.clone(),
                rect: content,
                children: perm.iter().map(|&i| {
                    let (r, c) = sol.cells[&i];
                    PlanNode::Leaf {
                        image_id: self.photos[base + i].id.to_string(),
                        rect: r,
                        pan_x: c.pan_x,
                        pan_y: c.pan_y,
                        face_cut: c.face_cut,
                    }
                }).collect(),
            },
        }
    }

    /// Density + shuffle terms added to a page's layout cost in the partition DP.
    fn page_extra(&self, base: usize, k: usize, layout_cost: f32, single_crop: f32) -> f32 {
        let (lo, hi) = (self.opts.min_per_page as f32, self.opts.max_per_page as f32);
        let target = (lo + hi) * 0.5;
        let span = (hi - lo).max(1.0);
        let mut density = DENSITY_WEIGHT * ((k as f32 - target) / span).powi(2);
        // A photo that fits the page shape well may stand alone more readily.
        if k == 1 && single_crop < 0.15 { density *= 0.5; }
        let under = (lo - k as f32).max(0.0) * UNDERFILL_PENALTY;
        let jitter = if self.opts.seed == 0 { 0.0 }
            else { SHUFFLE_PAGE_JITTER * hash01(self.opts.seed ^ 0x5A5A, base as u32, k as u32) };
        layout_cost + density + under + jitter
    }

    /// Cost table for one event (photos `start..end`): `table[p]` = best
    /// total cost for exactly `p` pages, plus the page sizes that achieve it.
    ///
    /// An unconstrained DP first finds the optimal page count of every
    /// prefix; the page-count DP then only tracks counts within ±`DP_BAND` of
    /// that path, which keeps large events O(n·band·k) instead of O(n²·k).
    fn plan_event(&self, start: usize, end: usize, page_cost: &HashMap<(usize, usize), f32>) -> Vec<Option<(f32, Vec<usize>)>> {
        let n = end - start;
        let kmax = self.opts.max_per_page as usize;
        let cost = |i: usize, k: usize| page_cost[&(start + i - k, k)];

        // Unconstrained: best[i], pages[i] = page count of that optimum.
        let mut best = vec![f32::INFINITY; n + 1];
        let mut pages = vec![0usize; n + 1];
        best[0] = 0.0;
        for i in 1..=n {
            for k in 1..=kmax.min(i) {
                let c = best[i - k] + cost(i, k);
                if c < best[i] { best[i] = c; pages[i] = pages[i - k] + 1; }
            }
        }

        // Banded: slot d ↔ page count pages[i] + d − DP_BAND.
        let w = 2 * DP_BAND + 1;
        let p_of = |i: usize, d: usize| (pages[i] + d).checked_sub(DP_BAND);
        let mut f = vec![f32::INFINITY; (n + 1) * w];
        let mut back = vec![0u8; (n + 1) * w];
        f[DP_BAND] = 0.0; // i = 0, p = 0
        for i in 1..=n {
            for d in 0..w {
                let Some(p) = p_of(i, d).filter(|&p| p >= 1) else { continue };
                for k in 1..=kmax.min(i) {
                    // Slot of p − 1 pages at prefix i − k.
                    let Some(dp) = (p - 1 + DP_BAND).checked_sub(pages[i - k]).filter(|&d| d < w) else { continue };
                    let prev = f[(i - k) * w + dp];
                    if !prev.is_finite() { continue; }
                    let c = prev + cost(i, k);
                    if c < f[i * w + d] { f[i * w + d] = c; back[i * w + d] = k as u8; }
                }
            }
        }

        let max_p = pages[n] + DP_BAND;
        let mut table = vec![None; max_p + 1];
        for d in 0..w {
            let Some(p) = p_of(n, d).filter(|&p| p >= 1) else { continue };
            if !f[n * w + d].is_finite() { continue; }
            let mut sizes = Vec::with_capacity(p);
            let (mut i, mut pp) = (n, p);
            while i > 0 {
                let slot = pp + DP_BAND - pages[i];
                let k = back[i * w + slot] as usize;
                sizes.push(k);
                i -= k;
                pp -= 1;
            }
            sizes.reverse();
            table[p] = Some((f[n * w + d], sizes));
        }
        table
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/// Plan pages for `req`. `page_multiple` is the page-count granularity the
/// result should land on (2 = whole spreads); blank pages pad only when no
/// re-partition reaches it.
pub fn plan(req: &PlanRequest, geom: PageGeom, page_multiple: u32) -> Plan {
    let mut opts = req.options.clone();
    opts.max_per_page = opts.max_per_page.clamp(1, MAX_PER_PAGE);
    opts.min_per_page = opts.min_per_page.clamp(1, opts.max_per_page);
    opts.gap_mm = opts.gap_mm.max(0.0);
    opts.margin_mm = opts.margin_mm.max(0.0);

    let mut photos: Vec<Photo> = req.images.iter()
        .filter(|im| im.width > 0 && im.height > 0)
        .map(|im| Photo {
            id: &im.id,
            w: im.width as f32,
            h: im.height as f32,
            aspect: im.width as f32 / im.height as f32,
            ts: im.timestamp_ms.filter(|t| t.is_finite()),
            faces: &im.faces,
            subject: im.subject,
        })
        .collect();
    photos.sort_by(|a, b| match (a.ts, b.ts) {
        (Some(x), Some(y)) => x.total_cmp(&y).then_with(|| a.id.cmp(b.id)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.id.cmp(b.id),
    });

    let ts: Vec<Option<f64>> = photos.iter().map(|p| p.ts).collect();
    let events = match opts.event_sensitivity {
        Some(s) => detect_events(&ts, s),
        None if photos.is_empty() => Vec::new(),
        None => vec![(0, photos.len())],
    };
    let mut event_of = vec![0u32; photos.len()];
    for (ei, &(s, e)) in events.iter().enumerate() {
        event_of[s..e].iter_mut().for_each(|x| *x = ei as u32);
    }
    let (sections, soft) = event_sections(&events, &ts, opts.max_per_page as usize);

    let image_count = photos.len() as u32;
    let mut templates: HashMap<usize, Vec<Template>> = HashMap::new();
    for t in opts.templates.iter().filter(|t| t.is_valid() && t.cells.len() <= MAX_PER_PAGE as usize) {
        templates.entry(t.cells.len()).or_default().push(Template { id: t.id.clone(), cells: t.reading_order() });
    }
    let mut planner = Planner { photos, opts: opts.clone(), geom, shapes: HashMap::new(), templates, perms: HashMap::new() };

    // Page cost for every (start, k) inside a section, laid out as a left page
    // (sides differ only by which outer edge bleeds; final pages re-solve),
    // plus the mixing penalty for each soft event boundary the page crosses.
    let kmax = opts.max_per_page as usize;
    let mut page_cost: HashMap<(usize, usize), f32> = HashMap::new();
    for &(s, e) in &sections {
        for base in s..e {
            for k in 1..=kmax.min(e - base) {
                let sol = planner.solve_page(base, k, true);
                let single_crop = if k == 1 { sol.cells.get(&0).map_or(1.0, |c| c.1.crop) } else { 1.0 };
                let crossed = soft.iter().filter(|&&b| b > base && b < base + k).count();
                page_cost.insert((base, k), planner.page_extra(base, k, sol.cost, single_crop) + MIX_PENALTY * crossed as f32);
            }
        }
    }

    let tables: Vec<Vec<Option<(f32, Vec<usize>)>>> = sections.iter()
        .map(|&(s, e)| planner.plan_event(s, e, &page_cost))
        .collect();

    // Natural page count per section, then shift counts (±) across sections
    // so the total lands on `page_multiple` at the lowest added cost.
    let natural: Vec<usize> = tables.iter().map(|t| {
        t.iter().enumerate()
            .filter_map(|(p, o)| o.as_ref().map(|(c, _)| (p, *c)))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map_or(0, |(p, _)| p)
    }).collect();
    let natural_total: usize = natural.iter().sum();
    let m = page_multiple.max(1) as usize;
    let mut counts = natural.clone();
    if natural_total % m != 0 {
        let up = natural_total.div_ceil(m) * m;
        let down = natural_total / m * m;
        let mut best: Option<(f32, Vec<usize>)> = None;
        for target in [down, up] {
            if target == 0 { continue; }
            if let Some(sol) = rebalance(&tables, &natural, target) {
                if best.as_ref().is_none_or(|b| sol.0 < b.0) { best = Some(sol); }
            }
        }
        if let Some((_, c)) = best { counts = c; }
    }

    // Emit pages, re-solving each with its real side (even index = left page).
    let mut pages: Vec<PlannedPage> = Vec::new();
    let mut face_cut_count = 0;
    for (si, &(s, _)) in sections.iter().enumerate() {
        let Some((_, sizes)) = &tables[si][counts[si]] else { continue };
        let mut base = s;
        for &k in sizes {
            let is_left = pages.len() % 2 == 0;
            let sol = planner.solve_page(base, k, is_left);
            let content = content_rect(geom, opts.margin_mm, is_left);
            face_cut_count += sol.cells.values().filter(|c| c.1.face_cut > 0.01).count() as u32;
            let root = planner.page_node(&sol, base, k, content);
            pages.push(PlannedPage { event: event_of[base], root: Some(root) });
            base += k;
        }
    }
    while !pages.is_empty() && pages.len() % m != 0 {
        let event = pages.last().map_or(0, |p| p.event);
        pages.push(PlannedPage { event, root: None });
    }

    Plan {
        page_w_mm: geom.page_w_mm,
        page_h_mm: geom.page_h_mm,
        bleed_mm: geom.bleed_mm,
        gap_mm: opts.gap_mm,
        margin_mm: opts.margin_mm,
        pages,
        image_count,
        event_count: events.len() as u32,
        face_cut_count,
    }
}

/// Neighbouring gaps on each side that set a gap's local reference.
const EVENT_WINDOW: usize = 10;
/// Breaks shorter than this never start an event, however bursty the shooting.
const EVENT_MIN_GAP_S: f64 = 15.0 * 60.0;
/// A boundary gap must exceed the local (geometric-mean) gap by this factor —
/// at sensitivity 0 and 1; 0.5 gives ~16×, close to PhotoTOC's 17.
const EVENT_FACTOR_FEW: f64 = 64.0;
const EVENT_FACTOR_MANY: f64 = 4.0;
/// Local reference when a gap has no neighbours (a lone pair of photos).
const EVENT_LONE_REF_S: f64 = 60.0;

/// Split time-sorted photos into events (`(start, end)` index ranges) by
/// adaptive gap clustering, after PhotoTOC (Platt et al., 2003): in log time,
/// gap *i* is a boundary when it exceeds the mean log gap of up to
/// `EVENT_WINDOW` neighbours on each side by `log(factor)`. Relative to its
/// surroundings, a 40-minute pause in a burst of shots splits while hours
/// between sparse snapshots do not. Pairs with an unknown timestamp (sorted
/// last) are never boundaries.
fn detect_events(ts: &[Option<f64>], sensitivity: f32) -> Vec<(usize, usize)> {
    let n = ts.len();
    if n == 0 { return Vec::new(); }
    let s = sensitivity.clamp(0.0, 1.0) as f64;
    let log_factor = (1.0 - s) * EVENT_FACTOR_FEW.ln() + s * EVENT_FACTOR_MANY.ln();

    // log(1 + seconds) of every consecutive pair; None across unknown times.
    let gaps: Vec<Option<f64>> = (1..n)
        .map(|i| match (ts[i - 1], ts[i]) {
            (Some(a), Some(b)) => Some(((b - a).max(0.0) / 1000.0 + 1.0).ln()),
            _ => None,
        })
        .collect();

    let mut events = Vec::new();
    let mut start = 0;
    for (g, gap) in gaps.iter().enumerate() {
        let Some(lg) = *gap else { continue };
        if lg < (EVENT_MIN_GAP_S + 1.0).ln() { continue; }
        let lo = g.saturating_sub(EVENT_WINDOW);
        let hi = (g + EVENT_WINDOW + 1).min(gaps.len());
        let (sum, cnt) = (lo..hi)
            .filter(|&j| j != g)
            .filter_map(|j| gaps[j])
            .fold((0.0, 0usize), |(s, c), v| (s + v, c + 1));
        let reference = if cnt > 0 { sum / cnt as f64 } else { (EVENT_LONE_REF_S + 1.0).ln() };
        if lg >= reference + log_factor {
            events.push((start, g + 1));
            start = g + 1;
        }
    }
    events.push((start, n));
    events
}

/// Group events into page-planning *sections*. A boundary between two events
/// is hard — the sections split there — when the pause is at least
/// `HARD_BREAK_GAP_S` and both events hold more than a page of photos.
/// Other boundaries are soft: a page may cross them at `MIX_PENALTY`, so a
/// few snapshots, or a party split at a lull, need not leave sparse pages.
/// Returns the sections and the soft boundaries (index of the first photo
/// after the boundary).
fn event_sections(events: &[(usize, usize)], ts: &[Option<f64>], max_per_page: usize) -> (Vec<(usize, usize)>, Vec<usize>) {
    let mut sections = Vec::new();
    let mut soft = Vec::new();
    let Some(&(first, _)) = events.first() else { return (sections, soft) };
    let mut start = first;
    for w in events.windows(2) {
        let ((a0, a1), (b0, b1)) = (w[0], w[1]);
        let gap_s = match (ts[a1 - 1], ts[b0]) {
            (Some(x), Some(y)) => (y - x) / 1000.0,
            _ => f64::INFINITY,
        };
        let large = a1 - a0 > max_per_page && b1 - b0 > max_per_page;
        if large && gap_s >= HARD_BREAK_GAP_S {
            sections.push((start, b0));
            start = b0;
        } else {
            soft.push(b0);
        }
    }
    sections.push((start, events.last().map_or(start, |e| e.1)));
    (sections, soft)
}

/// Choose per-section page counts summing to `target` with minimal total cost
/// (knapsack over events). None if unreachable.
fn rebalance(tables: &[Vec<Option<(f32, Vec<usize>)>>], natural: &[usize], target: usize) -> Option<(f32, Vec<usize>)> {
    // g[t] = (cost, counts) for the events processed so far totalling t pages.
    let mut g: HashMap<usize, (f32, Vec<usize>)> = HashMap::from([(0, (0.0, Vec::new()))]);
    for (ei, table) in tables.iter().enumerate() {
        let mut next: HashMap<usize, (f32, Vec<usize>)> = HashMap::new();
        for (&t, (c, counts)) in &g {
            for (p, opt) in table.iter().enumerate() {
                let Some((pc, _)) = opt else { continue };
                // Only consider counts near the natural one — rebalancing is a nudge.
                if p.abs_diff(natural[ei]) > DP_BAND || t + p > target { continue; }
                let cost = c + pc;
                if next.get(&(t + p)).is_none_or(|e| cost < e.0) {
                    let mut v = counts.clone();
                    v.push(p);
                    next.insert(t + p, (cost, v));
                }
            }
        }
        g = next;
    }
    g.remove(&target)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(any(test, all(target_arch = "wasm32", feature = "wasm-test")))]
pub(crate) mod test_impls {
    use super::*;

    const A4: PageGeom = PageGeom { page_w_mm: 210.0, page_h_mm: 297.0, bleed_mm: 3.0 };

    fn img(id: &str, w: u32, h: u32, ts_min: Option<f64>) -> PlanImage {
        PlanImage { id: id.into(), width: w, height: h, timestamp_ms: ts_min.map(|m| m * 60_000.0), faces: vec![], subject: None }
    }

    fn opts(min: u32, max: u32) -> PlanOptions {
        PlanOptions {
            min_per_page: min, max_per_page: max, event_sensitivity: None, gap_mm: 4.0, margin_mm: 10.0, seed: 0,
            templates: vec![], generated: true, library_preference: 0.0,
        }
    }

    fn leaves(node: &PlanNode, out: &mut Vec<(String, PlanRect, f32, f32, f32)>) {
        match node {
            PlanNode::Leaf { image_id, rect, pan_x, pan_y, face_cut } =>
                out.push((image_id.clone(), *rect, *pan_x, *pan_y, *face_cut)),
            PlanNode::Split { children, .. } | PlanNode::Free { children, .. } =>
                children.iter().for_each(|c| leaves(c, out)),
        }
    }

    fn rect(x: f32, y: f32, w: f32, h: f32) -> PlanRect { PlanRect { x, y, w, h } }

    fn template(id: &str, cells: &[(f32, f32, f32, f32)]) -> PageTemplate {
        PageTemplate { id: id.into(), cells: cells.iter().map(|&(x, y, w, h)| rect(x, y, w, h)).collect() }
    }

    #[cfg(test)]
    pub(super) fn leaf_ids(node: &PlanNode, out: &mut Vec<String>) {
        let mut v = Vec::new();
        leaves(node, &mut v);
        out.extend(v.into_iter().map(|l| l.0));
    }

    fn page_leaves(p: &PlannedPage) -> Vec<(String, PlanRect, f32, f32, f32)> {
        let mut v = Vec::new();
        if let Some(r) = &p.root { leaves(r, &mut v); }
        v
    }

    pub fn shape_counts_match_schroeder_numbers() {
        let counts: Vec<usize> = (1..=6).map(|k| gen_shapes(0, k, None, k).len()).collect();
        assert_eq!(counts, vec![1, 2, 6, 22, 90, 394]);
    }

    pub fn every_image_placed_once_in_capture_order() {
        let images: Vec<PlanImage> = (0..11).rev()
            .map(|i| img(&format!("img{i:02}"), if i % 3 == 0 { 3000 } else { 4000 }, if i % 3 == 0 { 4000 } else { 3000 }, Some(i as f64)))
            .collect();
        let plan = plan(&PlanRequest { images, options: opts(2, 4) }, A4, 2);
        let ids: Vec<String> = plan.pages.iter().flat_map(page_leaves).map(|l| l.0).collect();
        let expected: Vec<String> = (0..11).map(|i| format!("img{i:02}")).collect();
        assert_eq!(ids, expected);
        assert_eq!(plan.pages.len() % 2, 0, "page count must fill whole spreads");
        for p in &plan.pages {
            let n = page_leaves(p).len();
            assert!(n <= 4, "page exceeds max: {n}");
        }
    }

    pub fn cells_tile_content_area_without_overlap() {
        let images: Vec<PlanImage> = (0..5).map(|i| img(&format!("i{i}"), 4000 + 500 * i, 3000, Some(i as f64))).collect();
        let plan = plan(&PlanRequest { images, options: opts(5, 5) }, A4, 1);
        assert_eq!(plan.pages.len(), 1);
        let ls = page_leaves(&plan.pages[0]);
        let content = content_rect(A4, 10.0, true);
        let gap = 4.0;
        // Cells stay inside the content area and are separated by ≥ gap.
        for (i, a) in ls.iter().enumerate() {
            assert!(a.1.x >= content.x - 1e-3 && a.1.right() <= content.right() + 1e-3);
            assert!(a.1.y >= content.y - 1e-3 && a.1.bottom() <= content.bottom() + 1e-3);
            for b in &ls[i + 1..] {
                let ox = overlap(a.1.x, a.1.right(), b.1.x - gap + 1e-2, b.1.right() + gap - 1e-2);
                let oy = overlap(a.1.y, a.1.bottom(), b.1.y - gap + 1e-2, b.1.bottom() + gap - 1e-2);
                assert!(ox * oy <= 1e-3, "cells {} and {} closer than the gap", a.0, b.0);
            }
        }
        // Total cell area + gaps account for the content area (no holes).
        let area: f32 = ls.iter().map(|l| l.1.w * l.1.h).sum();
        assert!(area > content.w * content.h * 0.85);
    }

    pub fn cells_follow_photo_aspect() {
        // Two portraits + one landscape: no cell should crop more than a third.
        let images = vec![
            img("p1", 3000, 4500, Some(0.0)),
            img("l1", 4500, 3000, Some(1.0)),
            img("p2", 3000, 4500, Some(2.0)),
        ];
        let plan = plan(&PlanRequest { images, options: opts(3, 3) }, A4, 1);
        for l in page_leaves(&plan.pages[0]) {
            let iw_ih = if l.0.starts_with('p') { 3000.0 / 4500.0 } else { 1.5 };
            let rc = l.1.w / l.1.h;
            let crop = 1.0 - (rc / iw_ih).min(iw_ih / rc);
            assert!(crop < 0.34, "{} cropped {crop}", l.0);
        }
    }

    pub fn event_gap_starts_new_page() {
        let events = |n: usize, gap_min: f64, max: u32| {
            let mut images: Vec<PlanImage> = (0..n).map(|i| img(&format!("a{i:02}"), 4000, 3000, Some(i as f64))).collect();
            images.extend((0..n).map(|i| img(&format!("b{i:02}"), 4000, 3000, Some(gap_min + i as f64))));
            let mut o = opts(1, max);
            o.event_sensitivity = Some(0.5);
            plan(&PlanRequest { images, options: o }, A4, 1)
        };
        let mixes = |plan: &Plan| plan.pages.iter().any(|p| {
            let ids = page_leaves(p);
            ids.iter().any(|l| l.0.as_bytes()[0] != ids[0].0.as_bytes()[0])
        });

        // Two events of more than a page each, five hours apart: hard break.
        let big = events(9, 300.0, 4);
        assert_eq!(big.event_count, 2);
        assert!(!mixes(&big), "page mixes two big events");

        // A single photo between them, an hour later: both boundaries are
        // soft, and the lone photo shares a page rather than standing alone.
        let mut images: Vec<PlanImage> = (0..8).map(|i| img(&format!("a{i:02}"), 4000, 3000, Some(i as f64))).collect();
        images.push(img("m00", 4000, 3000, Some(70.0)));
        let mut o = opts(1, 4);
        o.event_sensitivity = Some(0.5);
        let p = plan(&PlanRequest { images, options: o }, A4, 1);
        assert_eq!(p.event_count, 2);
        assert!(p.pages.iter().all(|pg| page_leaves(pg).len() > 1), "lone photo got its own page");
    }

    pub fn event_sections_split_only_at_hard_breaks() {
        let ms = |min: f64| Some(min * 60_000.0);
        // Events: 6 photos | 2 photos (5 h later) | 6 photos (5 h later) | 6 photos (20 min later).
        let mut ts: Vec<Option<f64>> = (0..6).map(|i| ms(i as f64)).collect();
        ts.extend((0..2).map(|i| ms(300.0 + i as f64)));
        ts.extend((0..6).map(|i| ms(600.0 + i as f64)));
        ts.extend((0..6).map(|i| ms(626.0 + i as f64)));
        let events = vec![(0, 6), (6, 8), (8, 14), (14, 20)];
        let (sections, soft) = event_sections(&events, &ts, 4);
        // The small event keeps both its boundaries soft; the 20-min pause
        // between two big events is soft too.
        assert_eq!(sections, vec![(0, 20)]);
        assert_eq!(soft, vec![6, 8, 14]);
        // Without the small event in between, two big events 5 h apart split.
        let (sections, soft) = event_sections(&[(0, 6), (6, 12)], &[ts[..6].to_vec(), ts[8..14].to_vec()].concat(), 4);
        assert_eq!((sections, soft), (vec![(0, 6), (6, 12)], vec![]));
    }

    /// Minutes → event ranges, for the clustering tests.
    fn events_of(minutes: &[f64], s: f32) -> Vec<(usize, usize)> {
        let ts: Vec<Option<f64>> = minutes.iter().map(|m| Some(m * 60_000.0)).collect();
        detect_events(&ts, s)
    }

    pub fn clustering_is_relative_to_local_pace() {
        // A burst every 20 s with one 40-minute pause: the pause is ~120× the
        // local gap → two events.
        let mut burst: Vec<f64> = (0..20).map(|i| i as f64 / 3.0).collect();
        burst.extend((0..20).map(|i| 47.0 + i as f64 / 3.0));
        assert_eq!(events_of(&burst, 0.5), vec![(0, 20), (20, 40)]);

        // Sparse snapshots every 1–3 hours: no gap stands out → one event,
        // although every gap is longer than the burst's pause.
        let sparse: Vec<f64> = (0..12).scan(0.0, |t, i| { *t += 60.0 * (1 + i % 3) as f64; Some(*t) }).collect();
        assert_eq!(events_of(&sparse, 0.5).len(), 1);

        // …but a day off between them is still a boundary.
        let mut days = sparse.clone();
        days.extend(sparse.iter().map(|m| m + 3.0 * 24.0 * 60.0));
        assert_eq!(events_of(&days, 0.5), vec![(0, 12), (12, 24)]);
    }

    pub fn clustering_sensitivity_and_floor() {
        // Pauses of 10 min amid 30 s shots: under the 15-min floor → one event
        // even at maximum sensitivity.
        let short: Vec<f64> = (0..30).map(|i| i as f64 * 0.5 + (i / 10) as f64 * 10.0).collect();
        assert_eq!(events_of(&short, 1.0).len(), 1);

        // 30-min pauses amid 2-min shots (15×): split at high sensitivity only.
        let mid: Vec<f64> = (0..30).map(|i| i as f64 * 2.0 + (i / 10) as f64 * 30.0).collect();
        assert_eq!(events_of(&mid, 1.0).len(), 3);
        assert_eq!(events_of(&mid, 0.0).len(), 1);

        // Monotone: more sensitivity never yields fewer events.
        let mixed: Vec<f64> = (0..60).map(|i| (i as f64).powf(1.7) + (i / 7) as f64 * 25.0).collect();
        let counts: Vec<usize> = (0..=10).map(|k| events_of(&mixed, k as f32 / 10.0).len()).collect();
        assert!(counts.windows(2).all(|w| w[0] <= w[1]), "{counts:?}");

        // Edge cases: a lone pair hours apart splits; unknown times never do.
        assert_eq!(events_of(&[0.0, 300.0], 0.5).len(), 2);
        assert_eq!(detect_events(&[Some(0.0), None, Some(1e9)], 1.0).len(), 1);
        assert!(detect_events(&[], 0.5).is_empty());
    }

    pub fn missing_timestamps_sort_last_by_id() {
        let images = vec![img("z", 4000, 3000, None), img("b", 4000, 3000, Some(5.0)), img("a", 4000, 3000, None), img("c", 4000, 3000, Some(1.0))];
        let plan = plan(&PlanRequest { images, options: opts(1, 1) }, A4, 1);
        let ids: Vec<String> = plan.pages.iter().flat_map(page_leaves).map(|l| l.0).collect();
        assert_eq!(ids, vec!["c", "b", "a", "z"]);
    }

    pub fn odd_count_rebalances_to_whole_spreads() {
        // 3 photos, 1–2 per page: natural would be 2 pages; ask for multiple of 4.
        let images: Vec<PlanImage> = (0..3).map(|i| img(&format!("i{i}"), 4000, 3000, Some(i as f64))).collect();
        let plan = plan(&PlanRequest { images, options: opts(1, 2) }, A4, 4);
        assert_eq!(plan.pages.len() % 4, 0);
        let placed: usize = plan.pages.iter().map(|p| page_leaves(p).len()).sum();
        assert_eq!(placed, 3);
    }

    pub fn face_kept_inside_trim_when_panning() {
        // Wide photo in a portrait cell; face near the right edge of the photo.
        let faces = [FaceBox { x: 0.80, y: 0.3, w: 0.1, h: 0.15 }];
        let cell = PlanRect { x: 10.0, y: 10.0, w: 90.0, h: 120.0 };
        let trim = PlanRect { x: 0.0, y: 0.0, w: 210.0, h: 297.0 };
        let c = face_aware_crop(6000.0, 3000.0, &faces, None, cell, trim);
        assert!(c.face_cut < 1e-3, "face cut: {}", c.face_cut);
        assert!(c.pan_x > 0.6, "pan should move towards the face, got {}", c.pan_x);
        // No faces → centred.
        let c0 = face_aware_crop(6000.0, 3000.0, &[], None, cell, trim);
        assert!((c0.pan_x - 0.5).abs() < 1e-6 && c0.face_cut == 0.0);
    }

    pub fn face_in_bleed_counts_as_cut() {
        // Full-bleed cell that extends 3 mm past the trim on the left; a face
        // that sits in the first 2% of a same-aspect photo lands in the bleed.
        let faces = [FaceBox { x: 0.0, y: 0.4, w: 0.02, h: 0.1 }];
        let cell = PlanRect { x: -3.0, y: 0.0, w: 150.0, h: 100.0 };
        let trim = PlanRect { x: 0.0, y: 0.0, w: 210.0, h: 297.0 };
        let c = face_aware_crop(1500.0, 1000.0, &faces, None, cell, trim);
        assert!(c.face_cut > 0.5);
    }

    pub fn layout_adapts_to_keep_group_shot_faces() {
        // A wide group shot with faces spread across, plus two portraits.
        // A narrow cell would cut faces; the solver must give it a wide cell.
        let mut group = img("group", 6000, 2500, Some(0.0));
        group.faces = (0..5).map(|i| FaceBox { x: 0.08 + i as f32 * 0.18, y: 0.3, w: 0.08, h: 0.2 }).collect();
        let images = vec![group, img("p1", 3000, 4500, Some(1.0)), img("p2", 3000, 4500, Some(2.0))];
        let plan = plan(&PlanRequest { images, options: opts(3, 3) }, A4, 1);
        let ls = page_leaves(&plan.pages[0]);
        let g = ls.iter().find(|l| l.0 == "group").unwrap();
        assert!(g.4 < 0.05, "group faces cut: {}", g.4);
        assert_eq!(plan.face_cut_count, 0);
    }

    pub fn seed_varies_but_is_deterministic() {
        let images = || (0..12).map(|i| img(&format!("i{i:02}"), if i % 2 == 0 { 4000 } else { 3000 }, if i % 2 == 0 { 3000 } else { 4000 }, Some(i as f64))).collect::<Vec<_>>();
        let run = |seed| { let mut o = opts(1, 4); o.seed = seed; plan(&PlanRequest { images: images(), options: o }, A4, 2) };
        assert_eq!(run(7), run(7));
        assert!((1..20).any(|s| run(s) != run(0)), "no seed produced a different plan");
    }

    pub fn full_bleed_content_extends_into_bleed() {
        let l = content_rect(A4, 0.0, true);
        let r = content_rect(A4, 0.0, false);
        assert_eq!((l.x, l.right()), (-3.0, 210.0));
        assert_eq!((r.x, r.right()), (0.0, 213.0));
        assert_eq!((l.y, l.bottom()), (-3.0, 300.0));
    }

    pub fn subject_steers_pan_without_faces() {
        // Wide photo in a portrait cell, subject near the right edge.
        let subject = Some(FaceBox { x: 0.75, y: 0.3, w: 0.15, h: 0.3 });
        let cell = rect(10.0, 10.0, 90.0, 120.0);
        let trim = rect(0.0, 0.0, 210.0, 297.0);
        let c = face_aware_crop(6000.0, 3000.0, &[], subject, cell, trim);
        assert!(c.pan_x > 0.6, "pan should follow the subject, got {}", c.pan_x);
        assert!(c.subject_cut < 1e-3, "subject cut: {}", c.subject_cut);
        assert_eq!(c.face_cut, 0.0);
        // Faces win over a conflicting subject.
        let faces = [FaceBox { x: 0.05, y: 0.3, w: 0.1, h: 0.15 }];
        let c = face_aware_crop(6000.0, 3000.0, &faces, subject, cell, trim);
        assert!(c.pan_x < 0.4 && c.face_cut < 1e-3, "{c:?}");
        assert!(c.subject_cut > 0.5);
    }

    pub fn template_cells_keep_equal_fractions_equal() {
        let content = rect(10.0, 10.0, 190.0, 277.0);
        let gap = 6.0;
        let cols: Vec<PlanRect> = (0..3).map(|i| template_cell_rect(rect(i as f32 / 3.0, 0.0, 1.0 / 3.0, 1.0), content, gap)).collect();
        for c in &cols { assert!((c.w - cols[0].w).abs() < 1e-3, "{cols:?}"); }
        assert!((cols[0].x - 10.0).abs() < 1e-4 && (cols[2].right() - 200.0).abs() < 1e-3);
        assert!((cols[1].x - cols[0].right() - gap).abs() < 1e-3);
        assert!((cols[0].h - 277.0).abs() < 1e-3);
        let back = cell_fractions(cols[1], content, gap);
        assert!((back.x - 1.0 / 3.0).abs() < 1e-5 && (back.w - 1.0 / 3.0).abs() < 1e-5 && back.y.abs() < 1e-5 && (back.h - 1.0).abs() < 1e-5);
    }

    pub fn library_templates_compete_and_validate() {
        let photos = || (0..4).map(|i| img(&format!("i{i}"), 4000, 3000, Some(i as f64))).collect::<Vec<_>>();
        let grid = template("grid4", &[(0.0, 0.0, 0.5, 0.5), (0.5, 0.0, 0.5, 0.5), (0.0, 0.5, 0.5, 0.5), (0.5, 0.5, 0.5, 0.5)]);
        let overlapping = template("bad", &[(0.0, 0.0, 0.6, 1.0), (0.5, 0.0, 0.5, 1.0)]);
        let run = |templates: Vec<PageTemplate>, generated: bool, pref: f32| {
            let mut o = opts(4, 4);
            o.templates = templates;
            o.generated = generated;
            o.library_preference = pref;
            plan(&PlanRequest { images: photos(), options: o }, A4, 1)
        };
        // Library only: the template is used, photos in capture order.
        let p = run(vec![grid.clone()], false, 0.0);
        let Some(PlanNode::Free { template, children, .. }) = &p.pages[0].root else { panic!("expected a template page: {:?}", p.pages[0].root) };
        assert_eq!(template, "grid4");
        let ids: Vec<&str> = children.iter().map(|c| match c { PlanNode::Leaf { image_id, .. } => image_id.as_str(), _ => "" }).collect();
        assert_eq!(ids, ["i0", "i1", "i2", "i3"]);
        // Invalid templates are ignored; generation fills in.
        let p = run(vec![overlapping], false, 0.0);
        assert!(matches!(p.pages[0].root, Some(PlanNode::Split { .. })));
        // A strong preference picks the library layout over generated ones.
        let p = run(vec![grid], true, 1.0);
        assert!(matches!(p.pages[0].root, Some(PlanNode::Free { .. })));
    }

    pub fn template_matches_photos_to_cell_shapes() {
        // Narrow left column + wide right cell; the portrait comes second.
        let t = template("hero", &[(0.0, 0.0, 0.3, 1.0), (0.3, 0.0, 0.7, 1.0)]);
        let images = vec![img("wide", 3000, 3300, Some(0.0)), img("tall", 2000, 6000, Some(1.0))];
        let mut o = opts(2, 2);
        o.templates = vec![t];
        o.generated = false;
        let p = plan(&PlanRequest { images, options: o }, A4, 1);
        let ls = page_leaves(&p.pages[0]);
        let tall = ls.iter().find(|l| l.0 == "tall").unwrap();
        assert!(tall.1.w < 70.0, "the tall photo belongs in the narrow cell: {:?}", tall.1);
    }
}

#[cfg(test)]
mod tests {
    use super::test_impls as t;
    #[test] fn shape_counts_match_schroeder_numbers() { t::shape_counts_match_schroeder_numbers(); }
    #[test] fn every_image_placed_once_in_capture_order() { t::every_image_placed_once_in_capture_order(); }
    #[test] fn cells_tile_content_area_without_overlap() { t::cells_tile_content_area_without_overlap(); }
    #[test] fn cells_follow_photo_aspect() { t::cells_follow_photo_aspect(); }
    #[test] fn event_gap_starts_new_page() { t::event_gap_starts_new_page(); }
    #[test] fn clustering_is_relative_to_local_pace() { t::clustering_is_relative_to_local_pace(); }
    #[test] fn clustering_sensitivity_and_floor() { t::clustering_sensitivity_and_floor(); }
    #[test] fn missing_timestamps_sort_last_by_id() { t::missing_timestamps_sort_last_by_id(); }
    #[test] fn odd_count_rebalances_to_whole_spreads() { t::odd_count_rebalances_to_whole_spreads(); }
    #[test] fn face_kept_inside_trim_when_panning() { t::face_kept_inside_trim_when_panning(); }
    #[test] fn face_in_bleed_counts_as_cut() { t::face_in_bleed_counts_as_cut(); }
    #[test] fn layout_adapts_to_keep_group_shot_faces() { t::layout_adapts_to_keep_group_shot_faces(); }
    #[test] fn event_sections_split_only_at_hard_breaks() { t::event_sections_split_only_at_hard_breaks(); }
    #[test] fn seed_varies_but_is_deterministic() { t::seed_varies_but_is_deterministic(); }
    #[test] fn full_bleed_content_extends_into_bleed() { t::full_bleed_content_extends_into_bleed(); }
    #[test] fn subject_steers_pan_without_faces() { t::subject_steers_pan_without_faces(); }
    #[test] fn template_cells_keep_equal_fractions_equal() { t::template_cells_keep_equal_fractions_equal(); }
    #[test] fn library_templates_compete_and_validate() { t::library_templates_compete_and_validate(); }
    #[test] fn template_matches_photos_to_cell_shapes() { t::template_matches_photos_to_cell_shapes(); }
}

#[cfg(test)]
mod bench {
    use super::*;

    /// Equal grids for every count up to 9 — roughly the built-in library's load.
    fn bench_templates() -> Vec<PageTemplate> {
        let mut out = Vec::new();
        for (cols, rows) in [(1, 1), (2, 1), (1, 2), (3, 1), (1, 3), (2, 2), (4, 1), (3, 2), (2, 3), (4, 2), (3, 3)] {
            for variant in 0..3 {
                let cells = (0..cols * rows).map(|i| PlanRect {
                    x: (i % cols) as f32 / cols as f32, y: (i / cols) as f32 / rows as f32,
                    w: 1.0 / cols as f32, h: 1.0 / rows as f32,
                }).collect();
                out.push(PageTemplate { id: format!("g{cols}x{rows}-{variant}"), cells });
            }
        }
        out
    }
    // -----------------------------------------------------------------------
    // Event clustering on a synthetic photo year
    // -----------------------------------------------------------------------

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> f64 {
            self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17;
            (self.0 >> 11) as f64 / (1u64 << 53) as f64
        }
        fn range(&mut self, lo: f64, hi: f64) -> f64 { lo + (hi - lo) * self.next() }
        fn int(&mut self, lo: usize, hi: usize) -> usize { lo + (self.next() * (hi - lo + 1) as f64) as usize }
        /// Log-normal with the given median (s) and log-σ.
        fn lognormal(&mut self, median: f64, sigma: f64) -> f64 {
            let (u1, u2) = (self.next().max(1e-12), self.next());
            median * (sigma * (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()).exp()
        }
    }

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Kind { Snapshot, Birthday, Weekend, Vacation }

    /// One synthetic photo: capture time (s) + ground truth.
    #[derive(Clone, Copy)]
    struct Shot { t: f64, kind: Kind, occasion: usize, day: usize }

    const DAY: f64 = 86_400.0;
    const HOUR: f64 = 3_600.0;

    /// Shoot `n` photos from `t0` at a bursty pace (log-normal gaps).
    fn activity(rng: &mut Rng, out: &mut Vec<Shot>, t0: f64, n: usize, median_gap: f64, sigma: f64, base: Shot) -> f64 {
        let mut t = t0;
        for i in 0..n {
            if i > 0 { t += rng.lognormal(median_gap, sigma).min(40.0 * 60.0); }
            out.push(Shot { t, ..base });
        }
        t
    }

    /// A trip day: 2–4 outings separated by 45 min – 3 h breaks.
    fn trip_day(rng: &mut Rng, out: &mut Vec<Shot>, day_start: f64, outings: (usize, usize), photos: (usize, usize), base: Shot) {
        let mut t = day_start + rng.range(8.5, 10.5) * HOUR;
        for _ in 0..rng.int(outings.0, outings.1) {
            let n = rng.int(photos.0, photos.1);
            t = activity(rng, out, t, n, 45.0, 1.3, base);
            t += rng.range(0.75, 3.0) * HOUR;
            if t > day_start + 22.0 * HOUR { break; }
        }
    }

    /// A year: 2 week-long vacations, 4 weekend trips, 4 birthdays and
    /// snapshot moments on ~50 other days.
    fn synthetic_year(seed: u64) -> Vec<Shot> {
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let mut out = Vec::new();
        let mut busy = vec![false; 365];
        let mut occ = 0usize;
        let claim = |rng: &mut Rng, len: usize, lo: usize, hi: usize, busy: &mut Vec<bool>| -> usize {
            loop {
                let d = rng.int(lo, hi - len);
                if (d.saturating_sub(1)..(d + len + 1).min(365)).all(|x| !busy[x]) {
                    (d..d + len).for_each(|x| busy[x] = true);
                    return d;
                }
            }
        };
        // Vacations: one in summer, one in autumn, 7–9 days.
        for (lo, hi) in [(180, 240), (270, 330)] {
            let len = rng.int(7, 9);
            let d0 = claim(&mut rng, len, lo, hi, &mut busy);
            for d in 0..len {
                let base = Shot { t: 0.0, kind: Kind::Vacation, occasion: occ, day: d };
                // Travel days are sparse; full days have several outings.
                let (outs, photos) = if d == 0 || d == len - 1 { ((1, 1), (2, 8)) } else { ((2, 4), (6, 30)) };
                trip_day(&mut rng, &mut out, (d0 + d) as f64 * DAY, outs, photos, base);
            }
            occ += 1;
        }
        // Weekend trips: Friday evening to Sunday afternoon.
        for _ in 0..4 {
            let d0 = claim(&mut rng, 3, 0, 364, &mut busy);
            for d in 0..3 {
                let base = Shot { t: 0.0, kind: Kind::Weekend, occasion: occ, day: d };
                if d == 0 {
                    let (t0, n) = ((d0 as f64) * DAY + rng.range(17.0, 19.0) * HOUR, rng.int(3, 10));
                    activity(&mut rng, &mut out, t0, n, 40.0, 1.2, base);
                } else {
                    trip_day(&mut rng, &mut out, (d0 + d) as f64 * DAY, (2, 3), (6, 25), base);
                }
            }
            occ += 1;
        }
        // Birthdays: one afternoon party, 30–80 photos over ~3 h, with lulls.
        for _ in 0..4 {
            let d0 = claim(&mut rng, 1, 0, 364, &mut busy);
            let base = Shot { t: 0.0, kind: Kind::Birthday, occasion: occ, day: 0 };
            let (t0, n) = (d0 as f64 * DAY + rng.range(14.0, 16.0) * HOUR, rng.int(30, 80));
            activity(&mut rng, &mut out, t0, n, 90.0, 1.5, base);
            occ += 1;
            // Half the time, an unrelated snapshot moment that morning,
            // 2–5 h before the party: the same-day boundary.
            if rng.next() < 0.5 {
                let b = Shot { t: 0.0, kind: Kind::Snapshot, occasion: occ, day: 0 };
                occ += 1;
                let (t, n) = (t0 - rng.range(2.0, 5.0) * HOUR, rng.int(1, 5));
                activity(&mut rng, &mut out, t, n, 20.0, 1.0, b);
            }
        }
        // Snapshots: ~50 free days, 1–2 moments of 1–5 photos each.
        for _ in 0..50 {
            let d0 = claim(&mut rng, 1, 0, 364, &mut busy);
            let mut t = d0 as f64 * DAY + rng.range(8.0, 15.0) * HOUR;
            for _ in 0..rng.int(1, 2) {
                let base = Shot { t: 0.0, kind: Kind::Snapshot, occasion: occ, day: 0 };
                let n = rng.int(1, 5);
                activity(&mut rng, &mut out, t, n, 20.0, 1.0, base);
                t += rng.range(2.0, 6.0) * HOUR;
            }
            occ += 1;
        }
        out.sort_by(|a, b| a.t.total_cmp(&b.t));
        out
    }

    #[derive(Default)]
    struct Score {
        photos: f64, events: f64,
        /// Boundaries between two different non-snapshot occasions, or a
        /// snapshot and an occasion: found / total.
        must_found: f64, must_total: f64,
        /// …of which on the same calendar day (snapshot → birthday party).
        same_day_found: f64, same_day_total: f64,
        /// Occasions (birthday/weekend/vacation) mixed with anything else in one event.
        merged_occasions: f64, occasions: f64,
        /// Birthdays split into several events.
        split_birthdays: f64, birthdays: f64,
        /// Trip day boundaries (overnight) found / total — optional.
        day_found: f64, day_total: f64,
        /// Splits inside one trip day (between outings or mid-outing).
        intra_day_splits: f64, trip_days: f64,
        /// Events made only of snapshots, and their photos.
        snap_events: f64, snap_photos: f64, snap_days: f64,
    }

    fn score_year(shots: &[Shot], events: &[(usize, usize)], sc: &mut Score) {
        let is_boundary: std::collections::HashSet<usize> = events.iter().skip(1).map(|&(s, _)| s).collect();
        sc.photos += shots.len() as f64;
        sc.events += events.len() as f64;
        for i in 1..shots.len() {
            let (a, b) = (shots[i - 1], shots[i]);
            let split = is_boundary.contains(&i);
            if a.occasion != b.occasion {
                if a.kind != Kind::Snapshot || b.kind != Kind::Snapshot {
                    sc.must_total += 1.0;
                    if split { sc.must_found += 1.0; }
                    if (a.t / DAY).floor() == (b.t / DAY).floor() {
                        sc.same_day_total += 1.0;
                        if split { sc.same_day_found += 1.0; }
                    }
                }
            } else if a.kind != Kind::Snapshot && a.kind != Kind::Birthday {
                if a.day != b.day {
                    sc.day_total += 1.0;
                    if split { sc.day_found += 1.0; }
                } else if split {
                    sc.intra_day_splits += 1.0;
                }
            }
        }
        let mut occasions: std::collections::HashMap<usize, Kind> = Default::default();
        let mut trip_days = std::collections::HashSet::new();
        for s in shots {
            occasions.insert(s.occasion, s.kind);
            if matches!(s.kind, Kind::Weekend | Kind::Vacation) { trip_days.insert((s.occasion, s.day)); }
        }
        sc.trip_days += trip_days.len() as f64;
        sc.snap_days += occasions.values().filter(|k| **k == Kind::Snapshot).count() as f64;
        let mut events_of_occasion: std::collections::HashMap<usize, usize> = Default::default();
        let mut mixed = std::collections::HashSet::new();
        for &(s, e) in events {
            let occ: std::collections::HashSet<usize> = shots[s..e].iter().map(|x| x.occasion).collect();
            for &o in &occ { *events_of_occasion.entry(o).or_default() += 1; }
            if occ.len() > 1 {
                for &o in &occ { if occasions[&o] != Kind::Snapshot { mixed.insert(o); } }
            }
            if shots[s..e].iter().all(|x| x.kind == Kind::Snapshot) {
                sc.snap_events += 1.0;
                sc.snap_photos += (e - s) as f64;
            }
        }
        for (&o, &k) in &occasions {
            if k == Kind::Snapshot { continue; }
            sc.occasions += 1.0;
            if mixed.contains(&o) { sc.merged_occasions += 1.0; }
            if k == Kind::Birthday {
                sc.birthdays += 1.0;
                if events_of_occasion[&o] > 1 { sc.split_birthdays += 1.0; }
            }
        }
    }

    fn year_images(shots: &[Shot], seed: u64) -> Vec<PlanImage> {
        let mut rng = Rng(seed | 1);
        shots.iter().enumerate().map(|(i, s)| {
            let portrait = rng.next() < 0.3;
            PlanImage {
                id: format!("p{i:05}"), width: if portrait { 3000 } else { 4000 }, height: if portrait { 4000 } else { 3000 },
                timestamp_ms: Some(s.t * 1000.0), faces: vec![], subject: None,
            }
        }).collect()
    }

    /// Run with `cargo test --release eval_event_clustering -- --ignored --nocapture`.
    #[test] #[ignore]
    fn eval_event_clustering() {
        const YEARS: u64 = 20;
        let years: Vec<Vec<Shot>> = (1..=YEARS).map(synthetic_year).collect();
        let pct = |a: f64, b: f64| if b > 0.0 { 100.0 * a / b } else { 0.0 };
        println!("{YEARS} synthetic years, avg {:.0} photos each\n", years.iter().map(|y| y.len()).sum::<usize>() as f64 / YEARS as f64);
        println!("{:>5} {:>7} {:>9} {:>9} {:>9} {:>10} {:>9} {:>10} {:>12}",
                 "sens", "events", "must-hit", "same-day", "occ-mixed", "bday-split", "day-hit", "intra/day", "snap ev/day");
        for k in 0..=8 {
            let s = k as f32 / 8.0;
            let mut sc = Score::default();
            for y in &years {
                let ts: Vec<Option<f64>> = y.iter().map(|x| Some(x.t * 1000.0)).collect();
                score_year(y, &detect_events(&ts, s), &mut sc);
            }
            println!("{:>5.2} {:>7.1} {:>8.1}% {:>8.1}% {:>8.1}% {:>9.1}% {:>8.1}% {:>10.2} {:>12.2}",
                     s, sc.events / YEARS as f64, pct(sc.must_found, sc.must_total), pct(sc.same_day_found, sc.same_day_total),
                     pct(sc.merged_occasions, sc.occasions),
                     pct(sc.split_birthdays, sc.birthdays), pct(sc.day_found, sc.day_total),
                     sc.intra_day_splits / sc.trip_days, sc.snap_events / sc.snap_days);
        }

        // What event splitting costs in pages (min 1, max 4 photos per page).
        let geom = PageGeom { page_w_mm: 210.0, page_h_mm: 297.0, bleed_mm: 3.0 };
        println!("\npages for one year (min 1 / max 4 per page), averaged over 5 years:");
        for sens in [None, Some(0.0), Some(0.25), Some(0.5), Some(1.0)] {
            let (mut pages, mut photos, mut singles) = (0usize, 0usize, 0usize);
            // Pages mixing occasions: snapshot days only / a snapshot with an
            // occasion / two occasions (birthday, trip).
            let (mut mix_snap, mut mix_one, mut mix_two) = (0usize, 0usize, 0usize);
            for (i, y) in years.iter().take(5).enumerate() {
                let images = year_images(y, i as u64 + 7);
                photos += images.len();
                let opts = PlanOptions {
                    min_per_page: 1, max_per_page: 4, event_sensitivity: sens, gap_mm: 4.0, margin_mm: 10.0, seed: 0,
                    templates: vec![], generated: true, library_preference: 0.0,
                };
                let p = plan(&PlanRequest { images, options: opts }, geom, 2);
                pages += p.pages.len();
                for pg in &p.pages {
                    let mut ls = Vec::new();
                    if let Some(r) = &pg.root { super::test_impls::leaf_ids(r, &mut ls); }
                    let occ: std::collections::HashSet<usize> = ls.iter()
                        .map(|id| y[id[1..].parse::<usize>().unwrap()].occasion).collect();
                    if occ.len() < 2 { continue; }
                    let big = occ.iter().filter(|o| y.iter().any(|x| x.occasion == **o && x.kind != Kind::Snapshot)).count();
                    match big { 0 => mix_snap += 1, 1 => mix_one += 1, _ => mix_two += 1 }
                }
                singles += p.pages.iter().filter(|pg| pg.root.as_ref().is_some_and(|r| matches!(r, PlanNode::Leaf { .. }))).count();
            }
            println!("  events {:<5} {:>5.0} pages, {:.2} photos/page, {:>3.0} single-photo pages, mixed pages: {:.1} snapshots-only, {:.1} snapshot+occasion, {:.1} two occasions",
                     sens.map_or("off".to_string(), |s| format!("{s:.2}")), pages as f64 / 5.0, photos as f64 / pages as f64, singles as f64 / 5.0,
                     mix_snap as f64 / 5.0, mix_one as f64 / 5.0, mix_two as f64 / 5.0);
        }
    }

    #[test] #[ignore]
    fn bench_plan_sizes() {
        let geom = PageGeom { page_w_mm: 210.0, page_h_mm: 297.0, bleed_mm: 3.0 };
        for (n, max) in [(50, 4), (300, 4), (300, 6), (300, 9), (1000, 6)] {
            let images: Vec<PlanImage> = (0..n).map(|i| PlanImage {
                id: format!("i{i:04}"), width: if i % 3 == 0 { 3000 } else { 4500 }, height: if i % 3 == 0 { 4500 } else { 3000 },
                timestamp_ms: Some(i as f64 * 60_000.0 * if i % 40 == 0 { 300.0 } else { 1.0 }),
                faces: if i % 2 == 0 { vec![FaceBox { x: 0.4, y: 0.3, w: 0.1, h: 0.15 }] } else { vec![] },
                subject: if i % 3 == 0 { Some(FaceBox { x: 0.3, y: 0.2, w: 0.4, h: 0.5 }) } else { None },
            }).collect();
            let templates = bench_templates();
            let opts = PlanOptions {
                min_per_page: 1, max_per_page: max, event_sensitivity: Some(0.5), gap_mm: 4.0, margin_mm: 10.0, seed: 3,
                templates, generated: true, library_preference: 0.5,
            };
            let t = std::time::Instant::now();
            let p = plan(&PlanRequest { images, options: opts }, geom, 2);
            let library = p.pages.iter().filter(|pg| matches!(pg.root, Some(PlanNode::Free { .. }))).count();
            println!("n={n} max={max}: {:?}, {} pages ({library} from the library), {} events", t.elapsed(), p.pages.len(), p.event_count);
        }
    }
}
