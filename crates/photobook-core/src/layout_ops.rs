//! Frame operations as data — the editor's frame tools (box-model fields,
//! the Randomize dialog, the Randomize Layout tool, layer shuffling, z-order)
//! expressed as `LayoutOp`s over a `GridLayout`.
//!
//! The tools and the page-layout presets run through this one executor: a
//! tool applies ops to the selection (`PhotobookEditor::apply_frame_ops`), a
//! preset applies its recipe to the frames it has just placed
//! (editor_page_layouts.rs). Ops only ever write what the tools write — edge
//! half-gaps, box models and z-indices — so every result is a plain
//! Coincident-Edge Grid.

use std::collections::HashSet;
use serde::{Deserialize, Serialize};
use crate::grid_layout::{EdgeId, FaceId, GridLayout, EPS};
use crate::layout::BorderPosition;

/// A length in an op: millimetres, or a percentage of the page's content box
/// — `"12%"` of its shorter side, `"12%w"` of its width, `"12%h"` of its height.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Len {
    Mm(f32),
    Rel(String),
}

impl Len {
    pub fn mm(&self, ctx: &OpContext) -> f32 {
        match self {
            Len::Mm(v) => if v.is_finite() { *v } else { 0.0 },
            Len::Rel(s) => {
                let s = s.trim();
                let (num, base) = if let Some(n) = s.strip_suffix("%w") {
                    (n, Some(ctx.content_w))
                } else if let Some(n) = s.strip_suffix("%h") {
                    (n, Some(ctx.content_h))
                } else if let Some(n) = s.strip_suffix('%') {
                    (n, Some(ctx.content_w.min(ctx.content_h)))
                } else {
                    (s, None) // a number sent as a string: mm
                };
                let v = num.trim().parse::<f32>().ok().filter(|v| v.is_finite()).unwrap_or(0.0);
                base.map_or(v, |b| v * b / 100.0)
            }
        }
    }
}

/// The page the ops act on: its content box (inside the margins), in mm,
/// for percentage lengths.
#[derive(Clone, Copy, Debug)]
pub struct OpContext {
    pub content_w: f32,
    pub content_h: f32,
}

/// One frame operation. `cells` picks frames by index (a preset's cell order,
/// or the selection order for tools); omitted = all frames.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum LayoutOp {
    /// A box-model field, as typed into the frame panel: `margin-*`, `bw-*`,
    /// `radius-*` (all/v/h/top/right/bottom/left), `rotation`, `opacity`
    /// (0..1) or `shadow-distance` / `shadow-blur` (mm) / `shadow-opacity`
    /// (0..1). `value` replaces the field; `add` offsets each side's current
    /// value.
    Set {
        field: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Len>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        add: Option<Len>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cells: Option<Vec<usize>>,
    },
    /// The Randomize dialog: every frame gets its own value in [min, max].
    /// With `add`, the value offsets the current one instead of replacing it.
    Randomize {
        field: String,
        min: Len,
        max: Len,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        add: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cells: Option<Vec<usize>>,
    },
    /// Border colour and position, as in the frame panel.
    BorderStyle {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        position: Option<BorderPosition>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cells: Option<Vec<usize>>,
    },
    /// Shadow colour and light angle (degrees, see `layout::Shadow`), as in
    /// the frame panel. The shadow shows once `shadow-opacity` is set.
    ShadowStyle {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        angle: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cells: Option<Vec<usize>>,
    },
    /// The Randomize Layout tool: a random gap on every divider chain inside
    /// the frames (total gap in [gap_min, gap_max] mm), a random rotation per
    /// frame, then shuffled layers.
    RandomizeLayout {
        gap_min: f32,
        gap_max: f32,
        rot_min: f32,
        rot_max: f32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cells: Option<Vec<usize>>,
    },
    /// The "randomize layering" button: the frames' stacking order shuffled.
    ShuffleLayers {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cells: Option<Vec<usize>>,
    },
    /// The z-order "bring to front" button applied to `cells` in turn: the
    /// last one ends up on top.
    Order { cells: Vec<usize> },
}

/// Small deterministic PRNG (SplitMix64) so a seeded recipe always gives the
/// same result — the drop preview and the drop must match.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self { Rng(seed) }

    /// A seed from the platform's randomness (the tools' "roll the dice").
    pub fn entropy() -> Self {
        #[cfg(target_arch = "wasm32")]
        let seed = (js_sys::Math::random() * 9.007_199_254_740_991e15) as u64;
        #[cfg(not(target_arch = "wasm32"))]
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64).unwrap_or(0x5eed);
        Rng(seed)
    }

    /// Uniform in [0, 1).
    pub fn next_f32(&mut self) -> f32 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        (z >> 40) as f32 / (1u64 << 24) as f32
    }

    fn range(&mut self, min: f32, max: f32) -> f32 { min + (max - min) * self.next_f32() }

    fn shuffle<T>(&mut self, v: &mut [T]) {
        for i in (1..v.len()).rev() {
            let j = ((self.next_f32() * (i + 1) as f32) as usize).min(i);
            v.swap(i, j);
        }
    }
}

/// Apply `ops` to `faces` (indexed by the ops' `cells`).
pub fn apply_ops(layout: &mut GridLayout, faces: &[FaceId], ops: &[LayoutOp], ctx: &OpContext, rng: &mut Rng) {
    let pick = |cells: &Option<Vec<usize>>| -> Vec<FaceId> {
        match cells {
            None => faces.to_vec(),
            Some(idx) => idx.iter().filter_map(|&i| faces.get(i).copied()).collect(),
        }
    };
    for op in ops {
        match op {
            LayoutOp::Set { field, value, add, cells } => {
                for id in pick(cells) {
                    if let Some(v) = value { set_face_field(layout, id, field, v.mm(ctx)); }
                    if let Some(d) = add {
                        let d = d.mm(ctx);
                        adjust_face_field(layout, id, field, |cur| cur + d);
                    }
                }
            }
            LayoutOp::Randomize { field, min, max, add, cells } => {
                let (lo, hi) = (min.mm(ctx), max.mm(ctx));
                let (lo, hi) = (lo.min(hi), lo.max(hi));
                for id in pick(cells) {
                    let v = rng.range(lo, hi);
                    if *add { adjust_face_field(layout, id, field, |cur| cur + v); } else { set_face_field(layout, id, field, v); }
                }
            }
            LayoutOp::BorderStyle { color, position, cells } => {
                for id in pick(cells) {
                    if let Some(f) = layout.faces.get_mut(&id) {
                        if let Some(c) = color { f.box_model.border.color = c.clone(); }
                        if let Some(p) = position { f.box_model.border.position = *p; }
                    }
                }
            }
            LayoutOp::ShadowStyle { color, angle, cells } => {
                for id in pick(cells) {
                    if let Some(f) = layout.faces.get_mut(&id) {
                        if let Some(c) = color { f.box_model.shadow.color = c.clone(); }
                        if let Some(a) = angle.filter(|a| a.is_finite()) { f.box_model.shadow.angle = a.rem_euclid(360.0); }
                    }
                }
            }
            LayoutOp::RandomizeLayout { gap_min, gap_max, rot_min, rot_max, cells } => {
                let ids = pick(cells);
                let set: HashSet<FaceId> = ids.iter().copied().collect();
                randomize_inner_gaps(layout, &set, gap_min / 2.0, gap_max / 2.0, rng);
                for &id in &ids {
                    let r = rng.range(*rot_min, *rot_max);
                    if let Some(f) = layout.faces.get_mut(&id) { f.box_model.face_rotation_deg = r; }
                }
                shuffle_layers(layout, &ids, rng);
            }
            LayoutOp::ShuffleLayers { cells } => shuffle_layers(layout, &pick(cells), rng),
            LayoutOp::Order { cells } => {
                for id in pick(&Some(cells.clone())) { move_face_z(layout, id, "front"); }
            }
        }
    }
}

/// The current value of each component of `field` on `face`, replaced by
/// `f(current)`. Margins are edge half-gaps (may go negative, as in the
/// panel); border widths, radii and shadow lengths stay ≥ 0, opacities in 0..1.
pub fn adjust_face_field(layout: &mut GridLayout, face: FaceId, field: &str, f: impl Fn(f32) -> f32) {
    // Single-valued fields: no sides.
    let scalar: Option<fn(&mut crate::layout::BoxModel) -> (&mut f32, f32, f32)> = match field {
        "opacity" => Some(|bm| (&mut bm.opacity, 0.0, 1.0)),
        "shadow-distance" => Some(|bm| (&mut bm.shadow.distance, 0.0, f32::MAX)),
        "shadow-blur" => Some(|bm| (&mut bm.shadow.blur, 0.0, f32::MAX)),
        "shadow-opacity" => Some(|bm| (&mut bm.shadow.opacity, 0.0, 1.0)),
        _ => None,
    };
    if let Some(slot) = scalar {
        if let Some(fc) = layout.faces.get_mut(&face) {
            let (v, lo, hi) = slot(&mut fc.box_model);
            let new = f(*v);
            if new.is_finite() { *v = new.clamp(lo, hi); }
        }
        return;
    }
    let Some(fc) = layout.faces.get(&face) else { return };
    let (top, right, bottom, left) = (fc.top_edge_id, fc.right_edge_id, fc.bottom_edge_id, fc.left_edge_id);
    let Some((kind, side)) = field.split_once('-').or(if field == "rotation" { Some(("rotation", "")) } else { None }) else { return };
    // Components as (top, right, bottom, left) / (tl, tr, br, bl) for radii.
    let mask: [bool; 4] = match side {
        "all" | "" => [true; 4],
        "v" => [true, false, true, false],
        "h" => [false, true, false, true],
        "top" => [true, false, false, false],
        "right" => [false, true, false, false],
        "bottom" => [false, false, true, false],
        "left" => [false, false, false, true],
        _ => return,
    };
    match kind {
        "margin" => {
            let edges: [EdgeId; 4] = [top, right, bottom, left];
            for (i, eid) in edges.into_iter().enumerate() {
                if !mask[i] { continue; }
                if let Some(cur) = layout.edges.get(&eid).map(|e| e.half_gap) { layout.set_half_gap(eid, f(cur)); }
            }
        }
        "rotation" => {
            if let Some(fc) = layout.faces.get_mut(&face) {
                let r = f(fc.box_model.face_rotation_deg);
                fc.box_model.face_rotation_deg = if r.is_finite() { r } else { 0.0 };
            }
        }
        "bw" | "radius" => {
            let Some(fc) = layout.faces.get_mut(&face) else { return };
            let b = &mut fc.box_model.border;
            let slots: [&mut f32; 4] = if kind == "bw" {
                [&mut b.width_top, &mut b.width_right, &mut b.width_bottom, &mut b.width_left]
            } else {
                // The panel's radius sides: top = TL, right = TR, bottom = BR, left = BL;
                // v = TL + BR, h = TR + BL.
                [&mut b.radius_tl, &mut b.radius_tr, &mut b.radius_br, &mut b.radius_bl]
            };
            for (i, slot) in slots.into_iter().enumerate() {
                if mask[i] { *slot = f(*slot).max(0.0); }
            }
        }
        _ => {}
    }
}

/// Set `field` of `face` to `value` (the frame panel / Randomize dialog write).
pub fn set_face_field(layout: &mut GridLayout, face: FaceId, field: &str, value: f32) {
    adjust_face_field(layout, face, field, |_| value);
}

/// Move `id` in the spread's stacking order: "up" | "down" | "front" | "back".
/// Renumbers every face's z-index 0..n.
pub fn move_face_z(layout: &mut GridLayout, id: FaceId, direction: &str) -> bool {
    let mut entries: Vec<(i32, FaceId)> = layout.faces.values().map(|f| (f.z_index, f.id)).collect();
    entries.sort_by_key(|(z, fid)| (*z, *fid));
    let Some(cur) = entries.iter().position(|(_, fid)| *fid == id) else { return false };
    match direction {
        "up" if cur + 1 < entries.len() => entries.swap(cur, cur + 1),
        "down" if cur > 0 => entries.swap(cur, cur - 1),
        "front" if cur + 1 < entries.len() => { let e = entries.remove(cur); entries.push(e); }
        "back" if cur > 0 => { let e = entries.remove(cur); entries.insert(0, e); }
        _ => return false,
    }
    for (z, (_, fid)) in entries.iter().enumerate() {
        if let Some(f) = layout.faces.get_mut(fid) { f.z_index = z as i32; }
    }
    true
}

/// Shuffle `ids`, then bring each to the front in turn — their relative
/// stacking ends up random (the "randomize layering" button).
pub fn shuffle_layers(layout: &mut GridLayout, ids: &[FaceId], rng: &mut Rng) {
    if ids.len() < 2 { return; }
    let mut ids = ids.to_vec();
    rng.shuffle(&mut ids);
    for id in ids { move_face_z(layout, id, "front"); }
}

/// A random symmetric half-gap in [min, max] (≥ 0) on every divider chain
/// that lies between two of `faces`, one value per chain.
pub fn randomize_inner_gaps(layout: &mut GridLayout, faces: &HashSet<FaceId>, min: f32, max: f32, rng: &mut Rng) {
    if faces.is_empty() { return; }
    let is_inner = |layout: &GridLayout, eid: EdgeId| -> bool {
        let Some(e) = layout.edges.get(&eid) else { return false };
        if e.is_boundary || !faces.contains(&e.face_id) { return false; }
        let opp = e.facing.opposite();
        let Some((elo, ehi)) = layout.edge_extent(eid) else { return false };
        layout.edges.values().any(|nb| {
            nb.id != eid
                && nb.orientation == e.orientation
                && (nb.offset - e.offset).abs() < EPS
                && nb.facing == opp
                && faces.contains(&nb.face_id)
                && layout.edge_extent(nb.id)
                    .map(|(nlo, nhi)| nlo < ehi - EPS && nhi > elo + EPS)
                    .unwrap_or(false)
        })
    };
    let mut seen = HashSet::<EdgeId>::new();
    let mut ids: Vec<EdgeId> = layout.edges.keys().copied().collect();
    ids.sort_unstable(); // deterministic for a seeded rng
    let mut assignments: Vec<(Vec<EdgeId>, f32)> = Vec::new();
    for eid in ids {
        if seen.contains(&eid) { continue; }
        if !is_inner(layout, eid) { seen.insert(eid); continue; }
        let chain = layout.chain_for_edge(eid);
        for &id in &chain { seen.insert(id); }
        assignments.push((chain, rng.range(min, max).max(0.0)));
    }
    for (chain, v) in assignments {
        for eid in chain {
            if layout.edges.get(&eid).is_some_and(|e| faces.contains(&e.face_id)) {
                layout.set_half_gap(eid, v);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lengths_resolve_against_the_content_box() {
        let ctx = OpContext { content_w: 200.0, content_h: 300.0 };
        assert_eq!(Len::Mm(4.0).mm(&ctx), 4.0);
        assert_eq!(Len::Rel("10%".into()).mm(&ctx), 20.0);
        assert_eq!(Len::Rel("10%w".into()).mm(&ctx), 20.0);
        assert_eq!(Len::Rel("10%h".into()).mm(&ctx), 30.0);
        assert_eq!(Len::Rel("bogus".into()).mm(&ctx), 0.0);
    }

    #[test]
    fn ops_parse_from_json() {
        let ops: Vec<LayoutOp> = serde_json::from_str(r##"[
            {"op":"set","field":"margin-left","add":"30%"},
            {"op":"randomize","field":"rotation","min":-5,"max":5},
            {"op":"border-style","color":"#fff","position":"outer","cells":[0]},
            {"op":"shadow-style","color":"#202020","angle":120},
            {"op":"set","field":"shadow-opacity","value":0.35},
            {"op":"randomize-layout","gap_min":0,"gap_max":6,"rot_min":-4,"rot_max":4},
            {"op":"shuffle-layers"},
            {"op":"order","cells":[1,0]}
        ]"##).unwrap();
        assert_eq!(ops.len(), 8);
        assert!(matches!(&ops[0], LayoutOp::Set { add: Some(Len::Rel(s)), .. } if s == "30%"));
    }

    fn two_frames() -> (GridLayout, Vec<FaceId>) {
        let mut layout = GridLayout::new();
        let first = *layout.faces.keys().next().unwrap();
        layout.split_face(first, 0.5, crate::layout::SplitAxis::Vertical).unwrap();
        let mut ids: Vec<FaceId> = layout.faces.keys().copied().collect();
        ids.sort_unstable();
        (layout, ids)
    }

    #[test]
    fn shadow_and_opacity_ops_write_the_box_model() {
        let (mut layout, ids) = two_frames();
        let ctx = OpContext { content_w: 200.0, content_h: 300.0 };
        let ops: Vec<LayoutOp> = serde_json::from_str(r##"[
            {"op":"set","field":"shadow-distance","value":"1%"},
            {"op":"set","field":"shadow-blur","value":2.5},
            {"op":"set","field":"shadow-opacity","value":0.35},
            {"op":"set","field":"shadow-opacity","add":5,"cells":[1]},
            {"op":"set","field":"opacity","value":-1,"cells":[0]},
            {"op":"shadow-style","color":"#123456","angle":-30,"cells":[1]},
            {"op":"randomize","field":"shadow-blur","min":1,"max":3,"add":true,"cells":[1]}
        ]"##).unwrap();
        apply_ops(&mut layout, &ids, &ops, &ctx, &mut Rng::new(3));
        let (a, b) = (&layout.faces[&ids[0]].box_model, &layout.faces[&ids[1]].box_model);
        assert_eq!(a.shadow.distance, 2.0, "1 % of the 200 mm shorter side");
        assert_eq!((a.shadow.blur, a.shadow.opacity, a.opacity), (2.5, 0.35, 0.0), "opacity clamps at 0");
        assert_eq!(a.shadow.color, "#000000");
        assert_eq!(b.shadow.opacity, 1.0, "shadow opacity clamps at 1");
        assert_eq!((b.shadow.color.as_str(), b.shadow.angle), ("#123456", 330.0));
        assert!((3.5..=5.5).contains(&b.shadow.blur), "randomized offset: {}", b.shadow.blur);
        assert_eq!(b.opacity, 1.0);
    }

    #[test]
    fn seeded_rng_is_repeatable_and_in_range() {
        let (mut a, mut b) = (Rng::new(7), Rng::new(7));
        for _ in 0..1000 {
            let v = a.next_f32();
            assert_eq!(v, b.next_f32());
            assert!((0.0..1.0).contains(&v));
        }
    }
}
