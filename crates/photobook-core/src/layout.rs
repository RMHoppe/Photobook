use serde::{Deserialize, Serialize};


#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ObjectFit {
    #[default]
    Cover,
    Contain,
    Fill,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Copy)]
pub enum SplitAxis {
    #[serde(rename = "h")]
    Horizontal,
    #[serde(rename = "v")]
    Vertical,
}

// ---------------------------------------------------------------------------
// Box model types
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum BorderPosition {
    #[default]
    Centered,
    Inner,
    Outer,
}

/// Stored border styling — always concrete per-side / per-corner values.
/// Multi-selection "mixed" states live only in the box-model editor DTO
/// (`editor_box_model.rs`), never in the document.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Border {
    /// Per-side widths in mm (0 = no border on that side).
    #[serde(default)]
    pub width_top: f32,
    #[serde(default)]
    pub width_right: f32,
    #[serde(default)]
    pub width_bottom: f32,
    #[serde(default)]
    pub width_left: f32,
    #[serde(default = "default_border_color")]
    pub color: String,
    #[serde(default)]
    pub position: BorderPosition,
    /// Per-corner radii in mm (0 = sharp corner).
    #[serde(default)]
    pub radius_tl: f32,
    #[serde(default)]
    pub radius_tr: f32,
    #[serde(default)]
    pub radius_br: f32,
    #[serde(default)]
    pub radius_bl: f32,
    /// The ring shows the page under it (paper, page colours, background
    /// photos) instead of `color`: a gap cut into the frames below, e.g.
    /// around a frame that reaches over its neighbours (the margin edit
    /// tool's automatic background border). Not written when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
}

fn default_border_color() -> String { "#000000".to_string() }

impl Default for Border {
    fn default() -> Self {
        Border {
            width_top: 0.0, width_right: 0.0, width_bottom: 0.0, width_left: 0.0,
            color: default_border_color(),
            position: BorderPosition::Centered,
            radius_tl: 0.0, radius_tr: 0.0, radius_br: 0.0, radius_bl: 0.0,
            background: false,
        }
    }
}

impl Border {
    /// Returns (top, right, bottom, left) widths in mm.
    pub fn side_widths(&self) -> (f32, f32, f32, f32) {
        (self.width_top, self.width_right, self.width_bottom, self.width_left)
    }

    pub fn any_nonzero(&self) -> bool {
        self.width_top > 0.0 || self.width_right > 0.0
            || self.width_bottom > 0.0 || self.width_left > 0.0
    }

    /// Returns (TL, TR, BR, BL) corner radii in mm.
    pub fn corner_radii(&self) -> (f32, f32, f32, f32) {
        (self.radius_tl, self.radius_tr, self.radius_br, self.radius_bl)
    }
}

/// Drop shadow cast by a frame's outer outline (image plus any border that
/// reaches outside it). Opacity 0 = no shadow, as zero widths mean no border;
/// there is no separate on/off flag.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Shadow {
    /// Offset of the shadow from the frame, in mm.
    #[serde(default)]
    pub distance: f32,
    /// Direction the light comes from, in degrees counter-clockwise from
    /// 3 o'clock (the image-editor convention); the shadow falls the opposite
    /// way. 135° = light from the top left, shadow toward the bottom right.
    /// Fixed to the page: rotating the frame does not turn its shadow.
    #[serde(default = "default_shadow_angle")]
    pub angle: f32,
    /// Blur radius in mm (Gaussian with σ = blur / 2, as CSS and canvas use).
    #[serde(default)]
    pub blur: f32,
    #[serde(default = "default_border_color")]
    pub color: String,
    /// 0..1; 0 = no shadow.
    #[serde(default)]
    pub opacity: f32,
}

fn default_shadow_angle() -> f32 { 135.0 }

impl Default for Shadow {
    fn default() -> Self {
        Shadow { distance: 0.0, angle: default_shadow_angle(), blur: 0.0, color: default_border_color(), opacity: 0.0 }
    }
}

impl Shadow {
    pub fn is_visible(&self) -> bool { self.opacity > 0.0 }

    /// Shadow offset `(dx, dy)` in mm, page axes with y pointing down.
    pub fn offset_mm(&self) -> (f32, f32) {
        let a = self.angle.to_radians();
        (-self.distance * a.cos(), self.distance * a.sin())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct BoxModel {
    #[serde(default)]
    pub border: Border,
    /// Visual rotation of this face in degrees counter-clockwise.
    #[serde(default)]
    pub face_rotation_deg: f32,
    #[serde(default)]
    pub shadow: Shadow,
    /// Frame opacity 0..1, applied to image, border and shadow alike.
    #[serde(default = "default_opacity")]
    pub opacity: f32,
}

fn default_opacity() -> f32 { 1.0 }

impl Default for BoxModel {
    fn default() -> Self {
        BoxModel { border: Border::default(), face_rotation_deg: 0.0, shadow: Shadow::default(), opacity: 1.0 }
    }
}

impl BoxModel {
    /// The shapes of this frame drawn on `rect` (the frame's inner rect in
    /// any unit; `scale` converts the stored mm into that unit). Every
    /// renderer draws these, so the corner, border-position and radius-fitting
    /// rules live only here.
    ///
    /// The border is a ring between two rounded rects: it reaches `w` outside
    /// the frame edge (outer position), `w` inside (inner) or half each way
    /// (centered). Per corner, with `w` the wider of its two sides, a sharp
    /// corner stays sharp; a rounded one grows by the outward reach on the
    /// outside and shrinks by the inward reach (not below 0) on the inside.
    /// For an even border this is exactly the stroke of the frame's centre
    /// line, and an uneven one keeps its rounded corners.
    pub fn shapes(&self, rect: Rect, scale: f32) -> FrameShapes {
        let b = &self.border;
        let (tl, tr, br, bl) = b.corner_radii();
        let clip = RRect::new(rect.x, rect.y, rect.w, rect.h, [tl, tr, br, bl].map(|r| r * scale));
        if !b.any_nonzero() {
            return FrameShapes { clip, border: None, outline: clip };
        }
        let (out, inn) = match b.position {
            BorderPosition::Outer => (1.0, 0.0),
            BorderPosition::Inner => (0.0, 1.0),
            BorderPosition::Centered => (0.5, 0.5),
        };
        let (wt, wr, wb, wl) = b.side_widths();
        let [wt, wr, wb, wl] = [wt, wr, wb, wl].map(|w| w.max(0.0) * scale);
        let corner_w = [wt.max(wl), wt.max(wr), wb.max(wr), wb.max(wl)];
        let r = clip.radii;
        let outer = RRect::new(
            rect.x - wl * out, rect.y - wt * out,
            rect.w + (wl + wr) * out, rect.h + (wt + wb) * out,
            std::array::from_fn(|i| if r[i] > 0.0 { r[i] + corner_w[i] * out } else { 0.0 }),
        );
        let inner = RRect::new(
            rect.x + wl * inn, rect.y + wt * inn,
            rect.w - (wl + wr) * inn, rect.h - (wt + wb) * inn,
            std::array::from_fn(|i| r[i] - corner_w[i] * inn),
        );
        // The outline casts the shadow: the image plus any border outside it.
        let outline = if out > 0.0 { outer } else { clip };
        FrameShapes { clip, border: Some(Ring { outer, inner }), outline }
    }
}

/// A rounded rectangle: `x, y, w, h` (y down) and corner radii in the order
/// TL, TR, BR, BL, as the canvas's `roundRect` takes them. Built by `new`,
/// so the radii always fit.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct RRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub radii: [f32; 4],
}

impl RRect {
    /// Negative sizes and radii become 0, and if two corners on one side need
    /// more than the side's length, all radii shrink by one common factor.
    /// This is the CSS and canvas `roundRect` rule, so every renderer gets
    /// the same corners without scaling them again.
    pub fn new(x: f32, y: f32, w: f32, h: f32, radii: [f32; 4]) -> Self {
        let (w, h) = (w.max(0.0), h.max(0.0));
        let [tl, tr, br, bl] = radii.map(|r| r.max(0.0));
        let fit = |len: f32, a: f32, b: f32| if a + b > len { len / (a + b) } else { 1.0 };
        let f = fit(w, tl, tr).min(fit(w, bl, br)).min(fit(h, tl, bl)).min(fit(h, tr, br));
        RRect { x, y, w, h, radii: [tl, tr, br, bl].map(|r| r * f) }
    }

    pub fn rect(&self) -> Rect { Rect::new(self.x, self.y, self.w, self.h) }

    pub fn is_empty(&self) -> bool { self.w <= 0.0 || self.h <= 0.0 }
}

/// The area between two rounded rects, filled with the even-odd rule.
/// `inner` may be empty (a border wider than the frame fills it all).
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Ring {
    pub outer: RRect,
    pub inner: RRect,
}

/// What a frame draws, from `BoxModel::shapes`.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct FrameShapes {
    /// The photo's clip: the frame rect with the border's corner radii.
    pub clip: RRect,
    /// The border ring, if any side has a width.
    pub border: Option<Ring>,
    /// The outer shape, which casts the shadow.
    pub outline: RRect,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct EdgeInsets {
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
    pub left: f32,
}

impl EdgeInsets {
    /// Scale every side by `factor` (used to convert mm → canvas px).
    pub fn scale(&self, factor: f32) -> EdgeInsets {
        EdgeInsets {
            top:    self.top    * factor,
            right:  self.right  * factor,
            bottom: self.bottom * factor,
            left:   self.left   * factor,
        }
    }
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/// An axis-aligned rectangle `{x, y, w, h}`, top-left origin. One type for
/// every unit: canvas px, page mm, page-content fractions (`PlanRect`) and
/// normalised photo boxes (`FaceBox`, `SubjectBox`) are aliases of it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Rect { x, y, w, h }
    }

    /// Shrink rect by edge insets (already in the same coordinate unit as the rect).
    pub fn inset(&self, e: &EdgeInsets) -> Rect {
        Rect {
            x: self.x + e.left,
            y: self.y + e.top,
            w: (self.w - e.left - e.right).max(0.0),
            h: (self.h - e.top - e.bottom).max(0.0),
        }
    }

    pub fn right(&self) -> f32 { self.x + self.w }
    pub fn bottom(&self) -> f32 { self.y + self.h }

    pub fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.x && px <= self.right() && py >= self.y && py <= self.bottom()
    }

    /// The overlap of two rects, `None` when they do not overlap (touching
    /// edges included).
    pub fn intersect(&self, o: &Rect) -> Option<Rect> {
        let x1 = self.x.max(o.x);
        let y1 = self.y.max(o.y);
        let x2 = self.right().min(o.right());
        let y2 = self.bottom().min(o.bottom());
        if x2 > x1 && y2 > y1 { Some(Rect::new(x1, y1, x2 - x1, y2 - y1)) } else { None }
    }
}

// ---------------------------------------------------------------------------
// Resolved output types
// ---------------------------------------------------------------------------

/// A face fully resolved into canvas pixel coordinates, ready for drawing.
#[derive(Clone, Debug, Serialize)]
pub struct ResolvedFrame {
    pub id: u32,
    /// Inner content rect — after gap and margin insets. Used for image/border rendering.
    pub rect: Rect,
    /// Raw face boundary in canvas px (before gap and margin insets). Used for selection highlight.
    pub face_rect: Rect,
    pub image_id: Option<String>,
    pub object_fit: ObjectFit,
    pub pan_x: f32,
    pub pan_y: f32,
    pub scale: f32,
    pub rotation_deg: f32,
    pub flip_h: bool,
    pub flip_v: bool,
    pub is_selected: bool,
    pub border_color: String,
    /// The frame's shapes in canvas px (`BoxModel::shapes`): photo clip,
    /// border ring and the outline that casts the shadow.
    pub clip: RRect,
    pub border: Option<Ring>,
    pub outline: RRect,
    /// The border ring shows the page background (`Border::background`).
    pub border_background: bool,
    /// Face-level visual rotation in degrees (counter-clockwise). Always resolved; never None.
    pub face_rotation_deg: f32,
    /// Drop shadow of `outline`, resolved in canvas px: offset (page axes,
    /// y down), blur radius; opacity 0..1 (0 = none).
    pub shadow_dx: f32,
    pub shadow_dy: f32,
    pub shadow_blur: f32,
    pub shadow_color: String,
    pub shadow_opacity: f32,
    /// Frame opacity 0..1.
    pub opacity: f32,
}

/// A resolved divider line for drag-resize.
#[derive(Clone, Debug, Serialize)]
pub struct ResolvedDivider {
    pub segment_id: u32,
    pub x: f32,
    pub y: f32,
    pub length: f32,
    pub axis: SplitAxis,
    /// Half the gap in canvas px — used to widen the hit zone to cover the full gap.
    pub half_gap: f32,
    /// True for the four outer spread edges (not draggable, gap-only).
    pub is_boundary: bool,
}

/// A page background photo resolved into canvas px: `rect` is the page(s)
/// incl. bleed — the rect the photo is cover-fitted into and clipped to.
#[derive(Clone, Debug, Serialize)]
pub struct ResolvedBackground {
    pub span: crate::page::BgSpan,
    /// Rect the photo is cover-fitted to (pan/zoom maths).
    pub rect: Rect,
    /// Part of `rect` that is drawn (a Left/Right photo stops at the fold).
    pub clip: Rect,
    pub image_id: String,
    pub pan_x: f32,
    pub pan_y: f32,
    pub scale: f32,
    pub rotation_deg: f32,
    pub flip_h: bool,
    pub flip_v: bool,
    /// 0..1 — fades the photo into the page's background colour.
    pub opacity: f32,
}

/// All resolved geometry for one spread.
#[derive(Serialize)]
pub struct ResolvedSpread {
    pub frames:       Vec<ResolvedFrame>,
    pub dividers:     Vec<ResolvedDivider>,
    pub twin_handles: Vec<ResolvedTwinHandle>,
    /// Filled by the editor (backgrounds live on the spread, not the layout).
    pub backgrounds:  Vec<ResolvedBackground>,
    /// Page colour fills in canvas px (`bg_fills_mm`), endpaper blanks included.
    pub fills:        Vec<crate::page::BgFill>,
}

/// A twin handle shown at the midpoint of a divider segment in a multi-pair chain.
#[derive(Clone, Debug, Serialize)]
pub struct ResolvedTwinHandle {
    pub edge_id: u32,
    /// Midpoint of the segment in canvas px (diamond hit-test position).
    pub x: f32,
    pub y: f32,
    /// Segment length in canvas px (for drawing the selection highlight).
    pub length: f32,
    pub axis: SplitAxis,
}

/// Image pan/scale/rotation state for a frame (face).
#[derive(Serialize)]
pub struct FrameTransform {
    pub pan_x: f32,
    pub pan_y: f32,
    pub scale: f32,
    pub rotation_deg: f32,
    pub flip_h: bool,
    pub flip_v: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn box_model_shadow_round_trips_and_old_json_defaults() {
        // A project saved before shadows: no shadow, fully opaque.
        let old: BoxModel = serde_json::from_str(r#"{"border":{"width_top":1},"face_rotation_deg":3}"#).unwrap();
        assert_eq!(old.shadow, Shadow::default());
        assert!(!old.shadow.is_visible());
        assert_eq!(old.shadow.angle, 135.0);
        assert_eq!(old.opacity, 1.0);
        assert_eq!(serde_json::from_str::<BoxModel>("{}").unwrap(), BoxModel::default());

        let bm = BoxModel {
            shadow: Shadow { distance: 1.5, angle: 90.0, blur: 2.0, color: "#336699".into(), opacity: 0.4 },
            opacity: 0.6,
            ..BoxModel::default()
        };
        let back: BoxModel = serde_json::from_str(&serde_json::to_string(&bm).unwrap()).unwrap();
        assert_eq!(back, bm);
    }

    #[test]
    fn shadow_offset_follows_light_angle() {
        let s = Shadow { distance: 2.0, ..Shadow::default() };
        let (dx, dy) = s.offset_mm();
        // Light from the top left → shadow toward the bottom right (y down).
        assert!((dx - 2.0f32.sqrt()).abs() < 1e-5 && (dy - 2.0f32.sqrt()).abs() < 1e-5, "{dx} {dy}");
        let (dx, dy) = Shadow { distance: 2.0, angle: 90.0, ..Shadow::default() }.offset_mm();
        assert!(dx.abs() < 1e-5 && (dy - 2.0).abs() < 1e-5, "light from above → shadow below: {dx} {dy}");
    }

    fn bordered(w: [f32; 4], position: BorderPosition, radii: [f32; 4]) -> BoxModel {
        BoxModel { border: Border {
            width_top: w[0], width_right: w[1], width_bottom: w[2], width_left: w[3], position,
            radius_tl: radii[0], radius_tr: radii[1], radius_br: radii[2], radius_bl: radii[3],
            ..Border::default()
        }, ..BoxModel::default() }
    }

    const FRAME: Rect = Rect { x: 10.0, y: 20.0, w: 40.0, h: 30.0 };

    #[test]
    fn rrect_fits_radii_like_round_rect() {
        assert_eq!(RRect::new(0.0, 0.0, 20.0, 10.0, [3.0, 0.0, 2.0, -1.0]).radii, [3.0, 0.0, 2.0, 0.0]);
        // TL + BL = 20 on a 10-high side: everything shrinks by 1/2.
        assert_eq!(RRect::new(0.0, 0.0, 20.0, 10.0, [12.0, 4.0, 0.0, 8.0]).radii, [6.0, 2.0, 0.0, 4.0]);
        let empty = RRect::new(0.0, 0.0, -5.0, 10.0, [2.0; 4]);
        assert!(empty.is_empty() && empty.radii == [0.0; 4]);
    }

    #[test]
    fn shapes_without_border_are_the_clip() {
        let mut bm = BoxModel::default();
        bm.border.radius_tl = 2.0;
        let s = bm.shapes(FRAME, 2.0);
        assert_eq!(s.clip, RRect::new(10.0, 20.0, 40.0, 30.0, [4.0, 0.0, 0.0, 0.0]), "radii scale with the unit");
        assert_eq!((s.border, s.outline), (None, s.clip));
    }

    #[test]
    fn even_border_radii_per_position() {
        let r = [6.0, 0.0, 1.0, 3.0];
        let ring = |p| bordered([4.0; 4], p, r).shapes(FRAME, 1.0);
        let s = ring(BorderPosition::Centered);
        let b = s.border.unwrap();
        assert_eq!(b.outer, RRect::new(8.0, 18.0, 44.0, 34.0, [8.0, 0.0, 3.0, 5.0]), "sharp TR stays sharp");
        assert_eq!(b.inner, RRect::new(12.0, 22.0, 36.0, 26.0, [4.0, 0.0, 0.0, 1.0]), "BR clamps at 0");
        assert_eq!(s.outline, b.outer);

        let s = ring(BorderPosition::Inner);
        let b = s.border.unwrap();
        assert_eq!(b.outer, s.clip, "an inner border starts at the photo's edge");
        assert_eq!(b.inner, RRect::new(14.0, 24.0, 32.0, 22.0, [2.0, 0.0, 0.0, 0.0]));
        assert_eq!(s.outline, s.clip, "an inner border casts no wider shadow");

        let s = ring(BorderPosition::Outer);
        let b = s.border.unwrap();
        assert_eq!(b.outer, RRect::new(6.0, 16.0, 48.0, 38.0, [10.0, 0.0, 5.0, 7.0]));
        assert_eq!(b.inner, s.clip);
        assert_eq!(s.outline, b.outer);
    }

    #[test]
    fn uneven_border_keeps_rounded_corners() {
        // top, right, bottom, left
        let s = bordered([2.0, 4.0, 8.0, 0.0], BorderPosition::Centered, [10.0, 10.0, 10.0, 0.0]).shapes(FRAME, 1.0);
        let b = s.border.unwrap();
        assert_eq!((b.outer.x, b.outer.y, b.outer.w, b.outer.h), (10.0, 19.0, 42.0, 35.0));
        assert_eq!((b.inner.x, b.inner.y, b.inner.w, b.inner.h), (10.0, 21.0, 38.0, 25.0));
        // Each corner moves by half its wider side: TL 2, TR 4, BR 8; BL sharp.
        assert_eq!(b.outer.radii, [11.0, 12.0, 14.0, 0.0]);
        assert_eq!(b.inner.radii, [9.0, 8.0, 6.0, 0.0]);
        assert_eq!(s.outline, b.outer);
    }

    /// An even border used to be stroked along a centre line: a path through
    /// the border's middle with per-corner radii, widened by half the width
    /// each way. The ring must cover exactly the same area.
    #[test]
    fn even_ring_equals_the_old_stroke() {
        let w = 3.0;
        let hw = w / 2.0;
        for position in [BorderPosition::Inner, BorderPosition::Centered, BorderPosition::Outer] {
            // Radii above w / 2, or 0: the old inner stroke squared off rounded
            // corners below that (its mitred outer edge poked past the photo).
            for r in [[0.0; 4], [5.0, 0.0, 2.0, 8.0], [4.0; 4]] {
                // Old centre line and its stroke radii (pdf.rs / canvas.ts).
                let (d, stroke) = match position {
                    BorderPosition::Inner => (-hw, r.map(|r: f32| (r - hw).max(0.0))),
                    BorderPosition::Outer => (hw, r.map(|r: f32| if r > 0.0 { r + hw } else { 0.0 })),
                    BorderPosition::Centered => (0.0, r),
                };
                let path = (FRAME.x - d, FRAME.y - d, FRAME.w + 2.0 * d, FRAME.h + 2.0 * d);
                // A stroke's outer edge rounds by s + hw (sharp stays mitred),
                // its inner edge by max(s - hw, 0).
                let old_outer = RRect::new(path.0 - hw, path.1 - hw, path.2 + w, path.3 + w,
                    stroke.map(|s| if s > 0.0 { s + hw } else { 0.0 }));
                let old_inner = RRect::new(path.0 + hw, path.1 + hw, path.2 - w, path.3 - w,
                    stroke.map(|s| s - hw));
                let ring = bordered([w; 4], position, r).shapes(FRAME, 1.0).border.unwrap();
                assert_eq!((ring.outer, ring.inner), (old_outer, old_inner), "{position:?} {r:?}");
            }
        }
    }
}
