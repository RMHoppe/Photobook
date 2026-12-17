//! A page layout's tiling as the editor's own steps: cuts and pinwheel drags.
//!
//! A tiling is the set of cells (content-box fractions) a layout places.
//! Every tiling the browser offers can be drawn by hand with two tools, and
//! this module speaks their language:
//!
//! - **Cut** (`TilingStep::Cut`) — the cut tool on one frame: `parts` equal
//!   pieces at once (the tool's multi-cut, mouse wheel / digit keys), or one
//!   cut `at` a ratio of the frame; `axis: "grid"` is the quadrant mode
//!   (`parts × parts`).
//! - **Pinwheel** (`TilingStep::Pinwheel`) — the drag from an X-junction: the
//!   four frames meeting there turn around a new centre frame, `drag` away
//!   from the junction (its signs pick the turn, as the mouse's do).
//!
//! Frames are numbered in creation order: one frame (0) to start; a cut keeps
//! the frame's number for its first (left / top) piece and numbers the rest
//! after the existing frames; a grid cut numbers the columns first, then each
//! column's lower pieces; a pinwheel numbers its centre last. That order is
//! the layout's cell order, which a recipe's `cells` indices refer to.
//!
//! `run_steps` turns steps into cells; `decompose` turns any cell tiling that
//! can be built this way (guillotine cuts, nested pinwheels) into steps.
//! Pure geometry in content-box fractions — no editor state.

use serde::{Deserialize, Serialize};
use crate::auto_layout::PlanRect;

/// Coordinates closer than this are the same line.
const TOL: f32 = 1e-4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CutAxis {
    /// Vertical cut lines: pieces side by side.
    V,
    /// Horizontal cut lines: pieces stacked.
    H,
    /// Both (quadrant mode): `parts × parts` pieces.
    Grid,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum TilingStep {
    /// The cut tool on frame `cell`: `parts` equal pieces (default 2), or one
    /// cut `at` a ratio (0..1) of the frame.
    Cut {
        cell: usize,
        axis: CutAxis,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parts: Option<u32>,
        /// f64 so ratios read back as written (`0.6667`, not f32 noise).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<f64>,
    },
    /// A pinwheel drag from the X-junction of frames `[tl, tr, bl, br]`: the
    /// centre frame reaches `|drag|` from the junction on each axis; a drag
    /// up-right or down-left (`dx > 0 == dy < 0`) turns clockwise.
    Pinwheel { cells: [usize; 4], drag: [f64; 2] },
}

/// A realised tiling: cells in creation order, and which are pinwheel centres.
#[derive(Clone, Debug, PartialEq)]
pub struct Tiling {
    pub cells: Vec<PlanRect>,
    pub pinwheel_centers: Vec<usize>,
}

/// Cell edges, (x0, y0, x1, y1).
type Box4 = [f32; 4];

fn to_rect(b: Box4) -> PlanRect {
    let r = |v: f32| (v * 1e6).round() / 1e6;
    let (x0, y0, x1, y1) = (r(b[0]), r(b[1]), r(b[2]), r(b[3]));
    PlanRect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

fn to_box(c: &PlanRect) -> Box4 { [c.x, c.y, c.x + c.w, c.y + c.h] }

/// Split `b` into `n` equal pieces (vertical = side by side).
fn split_equal(b: Box4, vertical: bool, n: u32) -> Vec<Box4> {
    (0..n).map(|k| {
        let (a, z) = (k as f32 / n as f32, (k + 1) as f32 / n as f32);
        if vertical {
            let w = b[2] - b[0];
            [b[0] + a * w, b[1], if k + 1 == n { b[2] } else { b[0] + z * w }, b[3]]
        } else {
            let h = b[3] - b[1];
            [b[0], b[1] + a * h, b[2], if k + 1 == n { b[3] } else { b[1] + z * h }]
        }
    }).collect()
}

/// The smallest piece a dragged multi-cut leaves, as a fraction of the frame
/// (or the equal piece, when that is smaller).
pub const MIN_CUT_PIECE: f32 = 0.03;

/// How strongly a squeeze drag grades the pieces: a drag across the whole
/// frame makes the largest piece e^SQUEEZE_STRENGTH times the smallest.
const SQUEEZE_STRENGTH: f32 = 4.0;

/// Where the cut tool's `cuts` cuts fall on one axis (ascending fractions of
/// the frame) after the mouse was dragged `drag` frame lengths along it with
/// the button held. Without a drag they are equally spaced.
///
/// - **Shift** (`squeeze == false`): every cut moves by the drag, so the
///   pieces between cuts stay equal and the two outer pieces trade size.
/// - **Squeeze** (`squeeze == true`): the piece sizes form a geometric series
///   that shrinks in the drag direction, so the cuts crowd toward it.
///
/// Either way no piece gets smaller than `MIN_CUT_PIECE`.
pub fn cut_ratios(cuts: u32, drag: f32, squeeze: bool) -> Vec<f32> {
    let n = cuts as usize;
    if n == 0 { return Vec::new(); }
    let parts = n + 1;
    let pitch = 1.0 / parts as f32;
    let min = MIN_CUT_PIECE.min(pitch);
    let drag = if drag.is_finite() { drag } else { 0.0 };
    if !squeeze {
        let shift = drag.clamp(min - pitch, pitch - min);
        return (1..=n).map(|i| i as f32 * pitch + shift).collect();
    }
    // Piece k ∝ e^(−a·k): a > 0 shrinks the pieces toward the end.
    let pieces = |a: f32| -> Vec<f32> {
        let w: Vec<f32> = (0..parts).map(|k| (-a * k as f32).exp()).collect();
        let total: f32 = w.iter().sum();
        w.into_iter().map(|x| x / total).collect()
    };
    let smallest = |a: f32| pieces(a).into_iter().fold(f32::INFINITY, f32::min);
    let mut a = SQUEEZE_STRENGTH * drag / n as f32;
    if smallest(a) < min {
        // The smallest piece shrinks monotonically with |a|.
        let (mut lo, mut hi) = (0.0f32, a.abs());
        for _ in 0..32 {
            let mid = 0.5 * (lo + hi);
            if smallest(mid) >= min { lo = mid } else { hi = mid }
        }
        a = lo.copysign(a);
    }
    pieces(a)[..n].iter()
        .scan(0.0f32, |acc, &p| { *acc += p; Some(*acc) })
        .collect()
}

/// The five regions of a pinwheel in `r` around `c` (tl, tr, bl, br arms,
/// as the four junction frames become them, then the centre), exactly as
/// the pinwheel drag moves the junction's dividers.
fn pinwheel_regions(r: Box4, c: Box4, cw: bool) -> [Box4; 5] {
    let [x0, y0, x1, y1] = r;
    let [cx1, cy1, cx2, cy2] = c;
    if cw {
        [[x0, y0, cx1, cy2], [cx1, y0, x1, cy1], [x0, cy2, cx2, y1], [cx2, cy1, x1, y1], c]
    } else {
        [[x0, y0, cx2, cy1], [cx2, y0, x1, cy2], [x0, cy1, cx1, y1], [cx1, cy2, x1, y1], c]
    }
}

/// Run `steps` from one full frame. Errors name the first step that the
/// tools could not perform.
pub fn run_steps(steps: &[TilingStep]) -> Result<Tiling, String> {
    let mut cells: Vec<Box4> = vec![[0.0, 0.0, 1.0, 1.0]];
    let mut pinwheel_centers = Vec::new();
    for (n, step) in steps.iter().enumerate() {
        let bad = |why: &str| format!("Step {}: {why}", n + 1);
        match *step {
            TilingStep::Cut { cell, axis, parts, at } => {
                let at = at.map(|v| v as f32);
                let b = *cells.get(cell).ok_or_else(|| bad("no such frame"))?;
                // Neither given: the cut tool's default, two pieces.
                let parts = if parts.is_none() && at.is_none() { Some(2) } else { parts };
                let pieces = match (axis, parts, at) {
                    (CutAxis::Grid, Some(p), None) if p >= 1 => {
                        let cols = split_equal(b, true, p);
                        let mut out = cols.clone();
                        let mut tails = Vec::new();
                        for (i, col) in cols.into_iter().enumerate() {
                            let rows = split_equal(col, false, p);
                            out[i] = rows[0];
                            tails.extend_from_slice(&rows[1..]);
                        }
                        out.extend(tails);
                        out
                    }
                    (CutAxis::V | CutAxis::H, Some(p), None) if p >= 1 => split_equal(b, axis == CutAxis::V, p),
                    (CutAxis::V | CutAxis::H, None, Some(t)) if t > TOL && t < 1.0 - TOL => {
                        if axis == CutAxis::V {
                            let x = b[0] + t * (b[2] - b[0]);
                            vec![[b[0], b[1], x, b[3]], [x, b[1], b[2], b[3]]]
                        } else {
                            let y = b[1] + t * (b[3] - b[1]);
                            vec![[b[0], b[1], b[2], y], [b[0], y, b[2], b[3]]]
                        }
                    }
                    _ => return Err(bad("a cut needs `parts` (≥ 1) or one `at` between 0 and 1, not both")),
                };
                cells[cell] = pieces[0];
                cells.extend_from_slice(&pieces[1..]);
            }
            TilingStep::Pinwheel { cells: [tl, tr, bl, br], drag } => {
                let (dx, dy) = (drag[0] as f32, drag[1] as f32);
                let get = |i: usize| cells.get(i).copied().ok_or_else(|| bad("no such frame"));
                let (a, b, c, d) = (get(tl)?, get(tr)?, get(bl)?, get(br)?);
                // The four frames must meet at one point, like an X-junction.
                let (jx, jy) = (a[2], a[3]);
                let meets = (b[0] - jx).abs() < TOL && (b[3] - jy).abs() < TOL
                    && (c[2] - jx).abs() < TOL && (c[1] - jy).abs() < TOL
                    && (d[0] - jx).abs() < TOL && (d[1] - jy).abs() < TOL
                    && (a[0] - c[0]).abs() < TOL && (b[2] - d[2]).abs() < TOL
                    && (a[1] - b[1]).abs() < TOL && (c[3] - d[3]).abs() < TOL;
                if !meets { return Err(bad("the four frames don’t meet at an X-junction")); }
                let centre = [jx - dx.abs(), jy - dy.abs(), jx + dx.abs(), jy + dy.abs()];
                let region = [a[0], a[1], b[2], c[3]];
                if dx.abs() < TOL || dy.abs() < TOL
                    || centre[0] <= region[0] + TOL || centre[2] >= region[2] - TOL
                    || centre[1] <= region[1] + TOL || centre[3] >= region[3] - TOL {
                    return Err(bad("the pinwheel drag must stay inside the four frames"));
                }
                let cw = (dx > 0.0) == (dy < 0.0);
                let [ra, rb, rc, rd, rcentre] = pinwheel_regions(region, centre, cw);
                cells[tl] = ra;
                cells[tr] = rb;
                cells[bl] = rc;
                cells[br] = rd;
                pinwheel_centers.push(cells.len());
                cells.push(rcentre);
            }
        }
    }
    Ok(Tiling { cells: cells.into_iter().map(to_rect).collect(), pinwheel_centers })
}

/// Steps that build `cells`, and the cell order they create: `order[k]` is
/// the index in `cells` of step-built frame `k`. `None` if the tiling can't
/// be built from cuts and pinwheels (or the cells don't tile the square).
pub fn decompose(cells: &[PlanRect]) -> Option<(Vec<TilingStep>, Vec<usize>)> {
    if cells.is_empty() { return None; }
    let boxes: Vec<Box4> = cells.iter().map(to_box).collect();
    let mut d = Decomposer { boxes: &boxes, steps: Vec::new(), order: vec![usize::MAX; cells.len()], next: 1 };
    let all: Vec<usize> = (0..cells.len()).collect();
    d.region(0, [0.0, 0.0, 1.0, 1.0], &all)?;
    if d.next != cells.len() || d.order.contains(&usize::MAX) { return None; }
    Some((d.steps, d.order))
}

/// The cells of `cells` that are pinwheel centres (as `decompose` draws it).
pub fn pinwheel_centers(cells: &[PlanRect]) -> Vec<usize> {
    let Some((steps, order)) = decompose(cells) else { return Vec::new() };
    if !steps.iter().any(|s| matches!(s, TilingStep::Pinwheel { .. })) { return Vec::new(); }
    run_steps(&steps).map(|t| t.pinwheel_centers.iter().map(|&k| order[k]).collect()).unwrap_or_default()
}

struct Decomposer<'a> {
    boxes: &'a [Box4],
    steps: Vec<TilingStep>,
    /// Step-built frame → input cell.
    order: Vec<usize>,
    /// Number the next new frame gets.
    next: usize,
}

fn inside(b: Box4, r: Box4) -> bool {
    b[0] >= r[0] - TOL && b[1] >= r[1] - TOL && b[2] <= r[2] + TOL && b[3] <= r[3] + TOL
}

/// Sorted distinct values, merged within `TOL`.
fn distinct(mut v: Vec<f32>) -> Vec<f32> {
    v.sort_by(f32::total_cmp);
    v.dedup_by(|a, b| (*a - *b).abs() < TOL);
    v
}

/// A ratio as a step writes it: 4 decimals (within `TOL` of the line).
fn ratio(v: f32) -> f64 { (v as f64 * 1e4).round() / 1e4 }

/// Whether `lines` cut `lo..hi` into equal parts.
fn equal_spaced(lines: &[f32], lo: f32, hi: f32) -> bool {
    let n = lines.len() + 1;
    lines.iter().enumerate().all(|(k, &x)| (x - (lo + (k + 1) as f32 * (hi - lo) / n as f32)).abs() < TOL)
}

impl Decomposer<'_> {
    fn new_frame(&mut self) -> usize {
        self.next += 1;
        self.next - 1
    }

    /// Lines across the whole region `r` that no cell of `set` crosses
    /// (`vertical`: x positions).
    fn guillotine_lines(&self, r: Box4, set: &[usize], vertical: bool) -> Vec<f32> {
        let (a, z) = if vertical { (0, 2) } else { (1, 3) };
        let candidates = distinct(set.iter().map(|&i| self.boxes[i][a])
            .filter(|&x| x > r[a] + TOL && x < r[z] - TOL).collect());
        candidates.into_iter()
            .filter(|&x| set.iter().all(|&i| !(self.boxes[i][a] < x - TOL && self.boxes[i][z] > x + TOL)))
            .collect()
    }

    fn subset(&self, set: &[usize], r: Box4) -> Vec<usize> {
        set.iter().copied().filter(|&i| inside(self.boxes[i], r)).collect()
    }

    /// Build frame `frame` (covering `r`) into the cells `set`.
    fn region(&mut self, frame: usize, r: Box4, set: &[usize]) -> Option<()> {
        match set {
            [] => return None,
            [only] => {
                let b = self.boxes[*only];
                let same = (0..4).all(|k| (b[k] - r[k]).abs() < TOL);
                if !same { return None; }
                self.order[frame] = *only;
                return Some(());
            }
            _ => {}
        }
        let vs = self.guillotine_lines(r, set, true);
        let hs = self.guillotine_lines(r, set, false);
        let v_eq = !vs.is_empty() && equal_spaced(&vs, r[0], r[2]);
        let h_eq = !hs.is_empty() && equal_spaced(&hs, r[1], r[3]);

        // Quadrant mode: the same number of equal parts both ways.
        if v_eq && h_eq && vs.len() == hs.len() {
            let p = vs.len() as u32 + 1;
            self.steps.push(TilingStep::Cut { cell: frame, axis: CutAxis::Grid, parts: Some(p), at: None });
            let cols = split_equal(r, true, p);
            let mut ids: Vec<(usize, Box4)> = Vec::new();
            let mut tails = Vec::new();
            for (i, col) in cols.into_iter().enumerate() {
                let rows = split_equal(col, false, p);
                let id = if i == 0 { frame } else { self.new_frame() };
                ids.push((id, rows[0]));
                tails.extend(rows.into_iter().skip(1));
            }
            for t in tails { let id = self.new_frame(); ids.push((id, t)); }
            for (id, b) in ids { let sub = self.subset(set, b); self.region(id, b, &sub)?; }
            return Some(());
        }
        // Equal multi-cut, else one cut at the first line (the rest follow
        // inside the pieces).
        let (vertical, equal) = if v_eq { (true, true) } else if h_eq { (false, true) }
            else if !vs.is_empty() { (true, false) } else if !hs.is_empty() { (false, false) }
            else { return self.pinwheel(frame, r, set) };
        let lines = if vertical { &vs } else { &hs };
        let (lo, hi) = if vertical { (r[0], r[2]) } else { (r[1], r[3]) };
        let (pieces, step) = if equal {
            let p = lines.len() as u32 + 1;
            (split_equal(r, vertical, p), TilingStep::Cut { cell: frame, axis: if vertical { CutAxis::V } else { CutAxis::H }, parts: Some(p), at: None })
        } else {
            let at = ratio((lines[0] - lo) / (hi - lo));
            let (a, b) = if vertical {
                ([r[0], r[1], lines[0], r[3]], [lines[0], r[1], r[2], r[3]])
            } else {
                ([r[0], r[1], r[2], lines[0]], [r[0], lines[0], r[2], r[3]])
            };
            (vec![a, b], TilingStep::Cut { cell: frame, axis: if vertical { CutAxis::V } else { CutAxis::H }, parts: None, at: Some(at) })
        };
        self.steps.push(step);
        let ids: Vec<usize> = (0..pieces.len()).map(|k| if k == 0 { frame } else { self.new_frame() }).collect();
        for (id, b) in ids.into_iter().zip(pieces) { let sub = self.subset(set, b); self.region(id, b, &sub)?; }
        Some(())
    }

    /// No guillotine line: a pinwheel whose five regions each hold whole cells.
    fn pinwheel(&mut self, frame: usize, r: Box4, set: &[usize]) -> Option<()> {
        let xs = distinct(set.iter().flat_map(|&i| [self.boxes[i][0], self.boxes[i][2]])
            .filter(|&x| x > r[0] + TOL && x < r[2] - TOL).collect());
        let ys = distinct(set.iter().flat_map(|&i| [self.boxes[i][1], self.boxes[i][3]])
            .filter(|&y| y > r[1] + TOL && y < r[3] - TOL).collect());
        for (a, &cx1) in xs.iter().enumerate() {
            for &cx2 in &xs[a + 1..] {
                for (b, &cy1) in ys.iter().enumerate() {
                    for &cy2 in &ys[b + 1..] {
                        for cw in [true, false] {
                            let regions = pinwheel_regions(r, [cx1, cy1, cx2, cy2], cw);
                            let subs: Vec<Vec<usize>> = regions.iter().map(|&g| self.subset(set, g)).collect();
                            if subs.iter().any(|s| s.is_empty()) || subs.iter().map(Vec::len).sum::<usize>() != set.len() {
                                continue;
                            }
                            return self.emit_pinwheel(frame, r, [cx1, cy1, cx2, cy2], cw, regions, subs);
                        }
                    }
                }
            }
        }
        None
    }

    fn emit_pinwheel(&mut self, frame: usize, r: Box4, c: Box4, cw: bool, regions: [Box4; 5], subs: Vec<Vec<usize>>) -> Option<()> {
        let (jx, jy) = ((c[0] + c[2]) / 2.0, (c[1] + c[3]) / 2.0);
        // Cut the four junction frames: quadrant mode when the junction is
        // the frame's centre, else three single cuts.
        let mid = (jx - (r[0] + r[2]) / 2.0).abs() < TOL && (jy - (r[1] + r[3]) / 2.0).abs() < TOL;
        let (tl, tr, bl, br);
        if mid {
            self.steps.push(TilingStep::Cut { cell: frame, axis: CutAxis::Grid, parts: Some(2), at: None });
            tl = frame; tr = self.new_frame(); bl = self.new_frame(); br = self.new_frame();
        } else {
            self.steps.push(TilingStep::Cut { cell: frame, axis: CutAxis::V, parts: None, at: Some(ratio((jx - r[0]) / (r[2] - r[0]))) });
            tl = frame; tr = self.new_frame();
            let at_y = Some(ratio((jy - r[1]) / (r[3] - r[1])));
            self.steps.push(TilingStep::Cut { cell: tl, axis: CutAxis::H, parts: None, at: at_y });
            bl = self.new_frame();
            self.steps.push(TilingStep::Cut { cell: tr, axis: CutAxis::H, parts: None, at: at_y });
            br = self.new_frame();
        }
        let (dx, dy) = (ratio((c[2] - c[0]) / 2.0), ratio((c[3] - c[1]) / 2.0));
        self.steps.push(TilingStep::Pinwheel { cells: [tl, tr, bl, br], drag: [dx, if cw { -dy } else { dy }] });
        let centre = self.new_frame();
        for ((id, g), sub) in [tl, tr, bl, br, centre].into_iter().zip(regions).zip(subs) {
            self.region(id, g, &sub)?;
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f32, y: f32, w: f32, h: f32) -> PlanRect { PlanRect { x, y, w, h } }

    fn units(cols: f32, rows: f32, cells: &[[f32; 4]]) -> Vec<PlanRect> {
        cells.iter().map(|c| rect(c[0] / cols, c[1] / rows, c[2] / cols, c[3] / rows)).collect()
    }

    fn same_cells(a: &[PlanRect], b: &[PlanRect]) -> bool {
        a.len() == b.len() && a.iter().zip(b).all(|(p, q)| {
            (p.x - q.x).abs() < 1e-4 && (p.y - q.y).abs() < 1e-4 && (p.w - q.w).abs() < 1e-4 && (p.h - q.h).abs() < 1e-4
        })
    }

    fn close(a: &[f32], b: &[f32]) -> bool {
        a.len() == b.len() && a.iter().zip(b).all(|(p, q)| (p - q).abs() < 1e-5)
    }

    #[test]
    fn cut_ratios_without_drag_are_equal() {
        assert!(close(&cut_ratios(3, 0.0, false), &[0.25, 0.5, 0.75]));
        assert!(close(&cut_ratios(3, 0.0, true), &[0.25, 0.5, 0.75]));
        assert!(cut_ratios(0, 0.3, true).is_empty());
    }

    #[test]
    fn shifted_cuts_keep_their_spacing_and_a_minimum_piece() {
        assert!(close(&cut_ratios(3, 0.1, false), &[0.35, 0.6, 0.85]));
        assert!(close(&cut_ratios(3, -0.1, false), &[0.15, 0.4, 0.65]));
        // Clamped so the outer piece keeps MIN_CUT_PIECE.
        let r = cut_ratios(3, 0.9, false);
        assert!((1.0 - r[2] - MIN_CUT_PIECE).abs() < 1e-5, "{r:?}");
        assert!((r[1] - r[0] - 0.25).abs() < 1e-5);
    }

    #[test]
    fn squeezed_cuts_crowd_toward_the_drag() {
        let r = cut_ratios(3, 0.4, true);
        let pieces: Vec<f32> = [0.0].iter().chain(&r).zip(r.iter().chain(&[1.0]))
            .map(|(a, b)| b - a).collect();
        assert!(pieces.windows(2).all(|w| w[1] < w[0]), "{pieces:?}");
        let mirrored = cut_ratios(3, -0.4, true);
        for (a, b) in r.iter().zip(mirrored.iter().rev()) {
            assert!((a + b - 1.0).abs() < 1e-5, "{r:?} {mirrored:?}");
        }
        // A huge drag stops at the minimum piece.
        let r = cut_ratios(6, 5.0, true);
        assert!(1.0 - r[5] >= MIN_CUT_PIECE - 1e-4, "{r:?}");
        assert!(r.windows(2).all(|w| w[1] > w[0]));
    }

    /// Steps rebuild the cells, in the order they report.
    fn round_trip(cells: &[PlanRect]) -> Vec<TilingStep> {
        let (steps, order) = decompose(cells).expect("decomposes");
        let built = run_steps(&steps).expect("runs");
        let expected: Vec<PlanRect> = order.iter().map(|&i| cells[i]).collect();
        assert!(same_cells(&built.cells, &expected), "{steps:?}\n{:?}\n{expected:?}", built.cells);
        steps
    }

    #[test]
    pub fn tiling_steps_multi_cut_and_grid() {
        // Three columns: one multi-cut, like the cut tool with two cuts.
        let steps = round_trip(&units(3.0, 1.0, &[[0.0, 0.0, 1.0, 1.0], [1.0, 0.0, 1.0, 1.0], [2.0, 0.0, 1.0, 1.0]]));
        assert_eq!(steps, vec![TilingStep::Cut { cell: 0, axis: CutAxis::V, parts: Some(3), at: None }]);
        // A 3 × 3 grid: one quadrant-mode cut.
        let g: Vec<[f32; 4]> = (0..9).map(|i| [(i % 3) as f32, (i / 3) as f32, 1.0, 1.0]).collect();
        assert_eq!(round_trip(&units(3.0, 3.0, &g)).len(), 1);
        // Hero + strip of three: a cut at 2/3, then a multi-cut.
        let steps = round_trip(&units(3.0, 3.0, &[[0.0, 0.0, 3.0, 2.0], [0.0, 2.0, 1.0, 1.0], [1.0, 2.0, 1.0, 1.0], [2.0, 2.0, 1.0, 1.0]]));
        assert_eq!(steps.len(), 2);
    }

    #[test]
    pub fn tiling_steps_pinwheel() {
        // The classic five-frame pinwheel: quadrant cut + one drag.
        let cells = units(3.0, 3.0, &[[0.0, 0.0, 2.0, 1.0], [2.0, 0.0, 1.0, 2.0], [1.0, 1.0, 1.0, 1.0], [0.0, 1.0, 1.0, 2.0], [1.0, 2.0, 2.0, 1.0]]);
        let steps = round_trip(&cells);
        assert_eq!(steps.len(), 2, "{steps:?}");
        assert!(matches!(steps[1], TilingStep::Pinwheel { .. }));
        let built = run_steps(&steps).unwrap();
        assert_eq!(built.pinwheel_centers, vec![4]);
        // Off-centre, with a split arm: three single cuts make the junction.
        let cw = vec![
            rect(0.0, 0.0, 0.3, 0.7), rect(0.3, 0.0, 0.7, 0.3), rect(0.0, 0.7, 0.35, 0.3), rect(0.35, 0.7, 0.25, 0.3),
            rect(0.6, 0.3, 0.4, 0.7), rect(0.3, 0.3, 0.3, 0.4),
        ];
        let steps = round_trip(&cw);
        assert!(steps.iter().any(|s| matches!(s, TilingStep::Pinwheel { .. })));
    }

    #[test]
    pub fn tiling_steps_reject_bad_steps() {
        assert!(run_steps(&[TilingStep::Cut { cell: 1, axis: CutAxis::V, parts: Some(2), at: None }]).is_err());
        assert_eq!(run_steps(&[TilingStep::Cut { cell: 0, axis: CutAxis::V, parts: None, at: None }]).unwrap().cells.len(), 2);
        assert!(run_steps(&[TilingStep::Cut { cell: 0, axis: CutAxis::V, parts: Some(2), at: Some(0.5) }]).is_err());
        assert!(run_steps(&[TilingStep::Cut { cell: 0, axis: CutAxis::V, parts: Some(0), at: None }]).is_err());
        let not_junction = [TilingStep::Cut { cell: 0, axis: CutAxis::V, parts: Some(4), at: None },
            TilingStep::Pinwheel { cells: [0, 1, 2, 3], drag: [0.05, 0.05] }];
        assert!(run_steps(&not_junction).is_err());
        // JSON as the presets write it.
        let s: Vec<TilingStep> = serde_json::from_str(r#"[{"op":"cut","cell":0,"axis":"grid","parts":2},{"op":"pinwheel","cells":[0,1,2,3],"drag":[0.1,-0.1]}]"#).unwrap();
        assert_eq!(run_steps(&s).unwrap().cells.len(), 5);
    }
}
