use serde::{Deserialize, Serialize};
use crate::grid_layout::{GridLayout, ImageContent};
use crate::layout::{Rect, SplitAxis};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub enum SpreadKind {
    /// Front cover + spine + back cover as one unified layout.
    Cover,
    /// Front cover as a standalone single page (cover-as-pages export mode).
    CoverFront,
    /// Back cover as a standalone single page (cover-as-pages export mode).
    CoverBack,
    /// Two interior pages side by side.
    Content,
}

impl SpreadKind {
    /// Any cover variant (wraparound or standalone front/back page).
    pub fn is_cover(self) -> bool {
        matches!(self, SpreadKind::Cover | SpreadKind::CoverFront | SpreadKind::CoverBack)
    }

    /// Spread is a single page wide (no fold, no spine).
    pub fn is_single_page(self) -> bool {
        matches!(self, SpreadKind::CoverFront | SpreadKind::CoverBack)
    }
}

// ---------------------------------------------------------------------------
// Text elements — freely positioned, not part of the layout
// ---------------------------------------------------------------------------

/// How text looks: typeface, size, colour and style. Shared by text elements
/// (flattened into `TextElement`, so their stored JSON stays flat) and the
/// document's page numbers, so both are styled and laid out the same way.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TextStyle {
    /// Font family name as chosen by the user (default "Noto Sans"). Stored
    /// verbatim; a family without registered bytes is drawn in Noto Sans.
    pub font_family: String,
    /// Font size in typographic points (1 pt = 1/72 inch).
    pub font_size_pt: f32,
    /// Text colour as "#RRGGBB".
    pub color: String,
    pub bold: bool,
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
}

impl TextStyle {
    pub fn with_size(font_size_pt: f32) -> Self {
        TextStyle {
            font_family: crate::font_registry::DEFAULT_FAMILY.into(),
            font_size_pt,
            color: "#000000".into(),
            bold: false,
            italic: false,
            underline: false,
        }
    }
}

/// A free-floating text element on a spread.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TextElement {
    /// Globally unique ID (assigned from PhotobookDocument::next_text_id).
    pub id: u32,
    /// Text content; `\n` separates lines.
    pub content: String,
    /// X position of the bounding-box top-left corner in mm (from spread left).
    pub x_mm: f32,
    /// Y position of the bounding-box top-left corner in mm (from spread top).
    pub y_mm: f32,
    #[serde(flatten)]
    pub style: TextStyle,
    /// Rotation in degrees counter-clockwise.
    pub rotation_deg: f32,
    /// Text alignment: "left" | "center" | "right".
    pub align: String,
    /// Box width in mm: lines wrap at it and align within it. 0 = auto width
    /// (point text: the box is as wide as the longest line, no wrapping).
    #[serde(default)]
    pub width_mm: f32,
    /// Line height as a multiple of the font size.
    #[serde(default = "default_line_height")]
    pub line_height: f32,
}

fn default_line_height() -> f32 { crate::text_layout::DEFAULT_LINE_HEIGHT }

impl TextElement {
    pub fn new(id: u32, x_mm: f32, y_mm: f32) -> Self {
        TextElement {
            id,
            content: "Text".into(),
            x_mm,
            y_mm,
            style: TextStyle::with_size(24.0),
            rotation_deg: 0.0,
            align: "left".into(),
            width_mm: 0.0,
            line_height: default_line_height(),
        }
    }
}

// ---------------------------------------------------------------------------
// Background photos — behind the frames, covering whole pages incl. bleed
// ---------------------------------------------------------------------------

/// Which page(s) of a spread a background photo covers. On the wraparound
/// cover Left = back cover, Right = front cover and Spread = back + spine +
/// front. Single-page spreads only use Spread (= the whole page).
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BgSpan { Left, Right, Spread }

impl BgSpan {
    pub fn parse(s: &str) -> Option<BgSpan> {
        match s {
            "left"   => Some(BgSpan::Left),
            "right"  => Some(BgSpan::Right),
            "spread" => Some(BgSpan::Spread),
            _        => None,
        }
    }

    /// True when the two spans cover a common page.
    fn overlaps(self, other: BgSpan) -> bool {
        self == other || self == BgSpan::Spread || other == BgSpan::Spread
    }
}

/// One page colour fill (`PhotobookDocument::bg_fills_mm`): `rect` in spread
/// mm (canvas px once resolved for the canvas), `span` = the page it paints
/// (`Spread` on a single-page spread), `printed` false on an endpaper blank.
/// Mirrored by `BgFill` in web/types.ts.
#[derive(Clone, Debug, Serialize)]
pub struct BgFill {
    pub span: BgSpan,
    pub rect: Rect,
    pub color: String,
    pub printed: bool,
}

/// A photo filling a page (or the whole spread) behind the frames. `image`
/// carries the same pan/zoom/rotation/flip semantics as a frame's photo, with
/// the page rect incl. bleed as its frame. `opacity` fades it into the page's
/// background colour (0 = invisible, but the entry stays until removed).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct BackgroundImage {
    pub span: BgSpan,
    pub image: ImageContent,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
}

fn default_opacity() -> f32 { 1.0 }

// ---------------------------------------------------------------------------
// Spread
// ---------------------------------------------------------------------------

/// A single spread (cover or content pair) with its grid layout.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Spread {
    pub id: u32,
    #[serde(rename = "grid_layout")]
    pub layout: GridLayout,
    pub kind: SpreadKind,
    pub label: String,
    #[serde(default)]
    pub text_elements: Vec<TextElement>,
    /// Face IDs of pinwheel center panels on this spread.
    #[serde(default)]
    pub pinwheel_centers: Vec<u32>,
    /// Background fill colour for the left page (back cover for cover spreads). Empty = transparent.
    #[serde(default)]
    pub left_bg: String,
    /// Background fill colour for the right page (front cover for cover spreads). Empty = transparent.
    #[serde(default)]
    pub right_bg: String,
    /// Background photos, at most one per page (see `set_bg_image`).
    #[serde(default)]
    pub bg_images: Vec<BackgroundImage>,
}

impl Spread {
    /// Every photo slot on the spread: the frames' (in map order), then the
    /// background photos'.
    pub fn images(&self) -> impl Iterator<Item = &ImageContent> {
        self.layout.faces.values().map(|f| &f.image).chain(self.bg_images.iter().map(|b| &b.image))
    }

    /// `images`, mutable.
    pub fn images_mut(&mut self) -> impl Iterator<Item = &mut ImageContent> {
        self.layout.faces.values_mut().map(|f| &mut f.image).chain(self.bg_images.iter_mut().map(|b| &mut b.image))
    }

    pub fn new(id: u32, kind: SpreadKind) -> Self {
        let label = match kind {
            SpreadKind::Cover      => "Cover".into(),
            SpreadKind::CoverFront => "Front Cover".into(),
            SpreadKind::CoverBack  => "Back Cover".into(),
            SpreadKind::Content    => format!("Spread {}", id),
        };
        let mut layout = GridLayout::new();
        // Two-page spreads start pre-split at the fold; single pages keep one face.
        if !kind.is_single_page() {
            let face_id = *layout.faces.keys().next().unwrap();
            layout.split_face(face_id, 0.5, SplitAxis::Vertical);
        }

        Spread {
            id,
            layout,
            kind,
            label,
            text_elements: Vec::new(),
            pinwheel_centers: Vec::new(),
            left_bg: String::new(),
            right_bg: String::new(),
            bg_images: Vec::new(),
        }
    }

    /// The span a background on this spread actually takes: single pages
    /// have one page, so every span means the whole page.
    pub fn normalize_bg_span(&self, span: BgSpan) -> BgSpan {
        if self.kind.is_single_page() { BgSpan::Spread } else { span }
    }

    pub fn bg_image(&self, span: BgSpan) -> Option<&BackgroundImage> {
        let span = self.normalize_bg_span(span);
        self.bg_images.iter().find(|b| b.span == span)
    }

    pub fn bg_image_mut(&mut self, span: BgSpan) -> Option<&mut BackgroundImage> {
        let span = self.normalize_bg_span(span);
        self.bg_images.iter_mut().find(|b| b.span == span)
    }

    /// Install a background, keeping at most one per page: it replaces every
    /// background that shares a page with it (Spread replaces Left and Right,
    /// and vice versa).
    pub fn set_bg_image(&mut self, mut bg: BackgroundImage) {
        bg.span = self.normalize_bg_span(bg.span);
        self.bg_images.retain(|b| !b.span.overlaps(bg.span));
        self.bg_images.push(bg);
    }

    /// Returns true when a background was removed.
    pub fn remove_bg_image(&mut self, span: BgSpan) -> bool {
        let span = self.normalize_bg_span(span);
        let before = self.bg_images.len();
        self.bg_images.retain(|b| b.span != span);
        self.bg_images.len() != before
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PageSize {
    pub width_mm: f32,
    pub height_mm: f32,
}

impl Default for PageSize {
    fn default() -> Self {
        PageSize { width_mm: 210.0, height_mm: 297.0 }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PhotobookDocument {
    /// File format version. Used to reject files saved by newer application versions.
    #[serde(default = "PhotobookDocument::schema_v1")]
    pub schema_version: u32,
    pub spreads: Vec<Spread>,
    pub current_spread: usize,
    pub page_size: PageSize,
    pub bleed_mm: f32,
    pub safe_zone_mm: f32,
    /// Paper thickness per interior page in mm (spine = max(min, this × interior_page_count)).
    pub spine_mm_per_page: f32,
    /// Minimum spine width in mm regardless of page count.
    pub spine_min_mm: f32,
    /// Target print resolution in pixels per inch (used when exporting PDF).
    #[serde(default = "default_print_dpi")]
    pub print_dpi: f32,
    next_spread_id: u32,
    /// Counter used to assign globally unique IDs to text elements.
    #[serde(default = "default_next_text_id")]
    pub next_text_id: u32,
    /// When true, the first and last content spread each have one non-printable inner page.
    #[serde(default)]
    pub endpapers: bool,
    /// Draw printer's crop marks at the trim corners on export. Off by default —
    /// automated print workflows read the TrimBox instead.
    #[serde(default)]
    pub export_crop_marks: bool,
    /// Export the cover as a separate PDF from the interior pages.
    #[serde(default)]
    pub export_split_cover: bool,
    /// Export interior spreads as two single pages each (perfect binding)
    /// instead of one full-spread page (layflat binding).
    #[serde(default)]
    pub export_body_pages: bool,
    /// Extra wrap/turn-in allowance beyond the bleed on every cover edge, in mm
    /// (hardcover case wrap). Applied to cover spreads only.
    #[serde(default)]
    pub cover_wrap_mm: f32,
    /// Id of the print-shop spec preset selected in project settings (TS-side
    /// catalog); empty = custom settings. Drives preflight rules.
    #[serde(default)]
    pub print_spec_id: String,
    /// CEWE product (`CeweProduct::product`, e.g. "ALB15") chosen for a CEWE
    /// preset: its page limits become the page-count rules and the CEWE
    /// export preselects it. Empty = the format's default book.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub cewe_product: String,
    /// Export the cover as two single pages — front cover first, back cover
    /// last — instead of one wraparound spread. For shops (e.g. Peecho) that
    /// compute the spine themselves and want one PDF of single pages.
    #[serde(default)]
    pub export_cover_pages: bool,
    /// Page-count rules from the selected print-shop spec. The minimum is
    /// enforced when removing spreads; the maximum and the multiple are only
    /// flagged (footer, preflight). 0 disables a rule. Counts are
    /// interior pages (2 per content spread).
    #[serde(default)]
    pub page_rule_min: u32,
    #[serde(default)]
    pub page_rule_max: u32,
    #[serde(default)]
    pub page_rule_multiple: u32,
    /// Page numbers on the interior pages; None = off. Only the settings are
    /// stored — the numbers themselves are derived (`page_numbers.rs`).
    #[serde(default)]
    pub page_numbers: Option<crate::page_numbers::PageNumbering>,
}

fn default_print_dpi() -> f32 { 300.0 }
fn default_next_text_id() -> u32 { 500_000_000 }

impl PhotobookDocument {
    fn schema_v1() -> u32 { 1 }

    pub fn new(width_mm: f32, height_mm: f32, bleed_mm: f32) -> Self {
        PhotobookDocument {
            schema_version: 1,
            spreads: vec![
                Spread::new(0, SpreadKind::Cover),
                Spread::new(1, SpreadKind::Content),
            ],
            current_spread: 1,
            page_size: PageSize { width_mm, height_mm },
            bleed_mm,
            safe_zone_mm: 5.0,
            spine_mm_per_page: 0.12,
            spine_min_mm: 5.0,
            print_dpi: 300.0,
            next_spread_id: 2,
            next_text_id: 500_000_000,
            endpapers: false,
            export_crop_marks: false,
            export_split_cover: false,
            export_body_pages: false,
            cover_wrap_mm: 0.0,
            print_spec_id: String::new(),
            cewe_product: String::new(),
            export_cover_pages: false,
            page_rule_min: 0,
            page_rule_max: 0,
            page_rule_multiple: 0,
            page_numbers: None,
        }
    }

    /// Reserve a fresh spread id.
    pub fn alloc_spread_id(&mut self) -> u32 {
        let id = self.next_spread_id;
        self.next_spread_id += 1;
        id
    }

    pub fn add_spread(&mut self) {
        let id = self.alloc_spread_id();
        // The back cover (cover-as-pages mode) stays the last spread.
        let pos = if self.spreads.last().is_some_and(|s| s.kind == SpreadKind::CoverBack) {
            self.spreads.len() - 1
        } else {
            self.spreads.len()
        };
        self.spreads.insert(pos, Spread::new(id, SpreadKind::Content));
    }

    /// Indices where new content spreads may be inserted (inclusive): after
    /// the cover, before the back cover, and inside the endpaper spreads
    /// when endpapers are on.
    pub fn content_insert_range(&self) -> (usize, usize) {
        let first = self.spreads.iter().position(|s| s.kind == SpreadKind::Content)
            .unwrap_or(self.spreads.len());
        let last = self.last_content_idx();
        let (lo, hi) = if self.endpapers { (first + 1, last) } else { (first, last + 1) };
        (lo, hi.max(lo))
    }

    /// Insert `count` blank content spreads at `at` (clamped to
    /// `content_insert_range`), with the page backgrounds of the nearest
    /// content spread before it (after it, at the start of the book).
    /// Returns the index of the first new spread.
    pub fn insert_blank_spreads(&mut self, at: usize, count: usize) -> usize {
        let (lo, hi) = self.content_insert_range();
        let at = at.clamp(lo, hi);
        let bg = self.spreads[..at].iter().rev()
            .chain(self.spreads[at..].iter())
            .find(|s| s.kind == SpreadKind::Content)
            .map(|s| (s.left_bg.clone(), s.right_bg.clone()));
        for i in 0..count {
            let mut spread = Spread::new(self.alloc_spread_id(), SpreadKind::Content);
            if let Some((l, r)) = &bg {
                spread.left_bg = l.clone();
                spread.right_bg = r.clone();
            }
            self.spreads.insert(at + i, spread);
        }
        at
    }

    /// How many content spreads each add/remove must step by to keep the
    /// interior page count on the spec's multiple (1 when unconstrained —
    /// a spread is always 2 pages, so "multiple of 2" needs no stepping).
    pub fn spread_step(&self) -> usize {
        if self.page_rule_multiple > 2 {
            (self.page_rule_multiple as usize / 2).max(1)
        } else {
            1
        }
    }

    /// True when the interior page count is off the spec's multiple. Advisory
    /// like the maximum: spreads are added and removed one at a time, the
    /// footer and preflight flag the book instead.
    pub fn off_page_multiple(&self) -> bool {
        self.page_rule_multiple > 1 && self.interior_page_count() % self.page_rule_multiple != 0
    }

    /// True if `step` more content spreads would stay within the spec's
    /// maximum interior page count. The maximum is advisory: adding past it
    /// is allowed, the footer and preflight flag the book instead.
    pub fn fits_page_max(&self, step: usize) -> bool {
        self.page_rule_max == 0
            || self.interior_page_count() + 2 * step as u32 <= self.page_rule_max
    }

    /// True when the book has more interior pages than the spec allows.
    pub fn over_page_max(&self) -> bool {
        !self.fits_page_max(0)
    }

    /// True if `step` fewer content spreads would stay above both the spec's
    /// minimum page count and the structural minimum (cover + endpapers).
    pub fn can_remove_spreads(&self, step: usize) -> bool {
        let structural_min = if self.endpapers { 2 } else { 1 };
        let remaining = self.content_spread_count().saturating_sub(step);
        remaining >= structural_min && remaining as u32 * 2 >= self.page_rule_min
    }

    /// Append content spreads until the interior page count satisfies the
    /// spec's minimum and multiple. Returns how many spreads were added.
    pub fn enforce_page_count_rules(&mut self) -> usize {
        let mut added = 0;
        loop {
            let pages = self.interior_page_count();
            let below_min = self.page_rule_min > 0 && pages < self.page_rule_min;
            let off_multiple = self.page_rule_multiple > 1 && pages % self.page_rule_multiple != 0;
            let within_max = self.page_rule_max == 0 || pages + 2 <= self.page_rule_max;
            if !(below_min || off_multiple) || !within_max || added > 512 { break; }
            self.add_spread();
            added += 1;
        }
        added
    }

    pub fn remove_spread(&mut self, spread_idx: usize) {
        // Only content spreads are removable (never any cover variant).
        if self.spreads.get(spread_idx).is_none_or(|s| s.kind != SpreadKind::Content) { return; }
        let min = if self.endpapers { 2 } else { 1 };
        if self.content_spread_count() <= min { return; }
        self.spreads.remove(spread_idx);
        if self.current_spread >= self.spreads.len() {
            self.current_spread = self.spreads.len().saturating_sub(1);
        }
    }

    pub fn current_spread(&self) -> &Spread {
        &self.spreads[self.current_spread]
    }

    pub fn current_spread_mut(&mut self) -> &mut Spread {
        &mut self.spreads[self.current_spread]
    }

    pub fn content_spread_count(&self) -> usize {
        self.spreads.iter().filter(|s| s.kind == SpreadKind::Content).count()
    }

    /// Total interior page count (each content spread = 2 pages).
    pub fn interior_page_count(&self) -> u32 {
        self.content_spread_count() as u32 * 2
    }

    /// The name of spread `spread_idx` shown to the user (footer, import
    /// dialog, preflight): the cover's kind, or "Spread N" by its position, so
    /// it follows inserts and moves. The stored `Spread::label` does not (it
    /// holds the id it was created with) and is not shown.
    pub fn spread_label(&self, spread_idx: usize) -> String {
        match self.spreads.get(spread_idx).map(|s| s.kind) {
            Some(SpreadKind::Cover)      => "Cover".into(),
            Some(SpreadKind::CoverFront) => "Front Cover".into(),
            Some(SpreadKind::CoverBack)  => "Back Cover".into(),
            _                            => format!("Spread {}", spread_idx),
        }
    }

    /// Returns "left", "right", or None for the given spread index.
    /// "left"  → left page is non-printable (first content spread with endpapers enabled).
    /// "right" → right page is non-printable (last content spread with endpapers enabled).
    pub fn endpaper_side(&self, spread_idx: usize) -> Option<&'static str> {
        if !self.endpapers { return None; }
        if self.spreads.get(spread_idx).is_none_or(|s| s.kind != SpreadKind::Content) { return None; }
        let first = self.spreads.iter().position(|s| s.kind == SpreadKind::Content)?;
        let last  = self.spreads.iter().rposition(|s| s.kind == SpreadKind::Content)?;
        match (spread_idx == first, spread_idx == last) {
            (true, false)  => Some("left"),
            (false, true)  => Some("right"),
            (true, true)   => None, // only one content spread — shouldn't happen when endpapers are on
            (false, false) => None,
        }
    }

    /// Index of the last content spread (the highest index a spread may be
    /// moved to / removed from). Falls back to 0 for degenerate documents.
    pub fn last_content_idx(&self) -> usize {
        self.spreads.iter().rposition(|s| s.kind == SpreadKind::Content).unwrap_or(0)
    }

    /// Computed spine thickness in mm.
    pub fn spine_mm(&self) -> f32 {
        let linear = self.spine_mm_per_page * self.interior_page_count() as f32;
        linear.max(self.spine_min_mm)
    }

    /// Width of the given spread in mm.
    /// The editable layout window of a spread, `(x_mm, w_mm)` in spread mm:
    /// the printable page of an endpaper spread (the right page when the left
    /// is the blank endpaper, the left page when the right is), else the whole
    /// spread. The canvas lays the grid out in this window, so frames resolve
    /// in window-local coordinates.
    pub fn layout_window_mm(&self, spread_idx: usize) -> (f32, f32) {
        let page_w = self.page_size.width_mm;
        match self.endpaper_side(spread_idx) {
            Some("left")  => (page_w, page_w),
            Some(_)       => (0.0, page_w),
            None => (0.0, self.spreads.get(spread_idx).map_or(0.0, |s| self.spread_width_mm(s))),
        }
    }

    pub fn spread_width_mm(&self, spread: &Spread) -> f32 {
        match spread.kind {
            SpreadKind::Cover      => self.page_size.width_mm * 2.0 + self.spine_mm(),
            SpreadKind::CoverFront |
            SpreadKind::CoverBack  => self.page_size.width_mm,
            SpreadKind::Content    => self.page_size.width_mm * 2.0,
        }
    }

    /// Rect a background photo is cover-fitted to, in spread mm (top-left
    /// origin at the trim corner): its page(s) plus `bleed` on every side. On
    /// a two-page spread a Left/Right photo's rect also takes the fold-side
    /// bleed, so a single-page export continues the same crop into its gutter
    /// bleed; in the spread view it is clipped at the fold (`bg_clip_mm`). The
    /// cover's Left/Right stop at the spine.
    pub fn bg_rect_mm(&self, spread: &Spread, span: BgSpan, bleed: f32) -> Rect {
        let page_w = self.page_size.width_mm;
        let spread_w = self.spread_width_mm(spread);
        let fold = if spread.kind == SpreadKind::Content { bleed } else { 0.0 };
        let (x0, x1) = match spread.normalize_bg_span(span) {
            BgSpan::Left   => (-bleed, page_w + fold),
            BgSpan::Right  => (spread_w - page_w - fold, spread_w + bleed),
            BgSpan::Spread => (-bleed, spread_w + bleed),
        };
        Rect::new(x0, -bleed, x1 - x0, self.page_size.height_mm + 2.0 * bleed)
    }

    /// Part of `bg_rect_mm` shown when the whole spread is drawn (canvas,
    /// spread-page export): a Left/Right photo stops at the fold, like the
    /// colour fills.
    pub fn bg_clip_mm(&self, spread: &Spread, span: BgSpan, bleed: f32) -> Rect {
        let page_w = self.page_size.width_mm;
        let spread_w = self.spread_width_mm(spread);
        let r = self.bg_rect_mm(spread, span, bleed);
        let (x0, x1) = match spread.normalize_bg_span(span) {
            BgSpan::Left   => (r.x, page_w),
            BgSpan::Right  => (spread_w - page_w, r.x + r.w),
            BgSpan::Spread => (r.x, r.x + r.w),
        };
        Rect::new(x0, r.y, x1 - x0, r.h)
    }

    /// The page colour fills of spread `spread_idx`, in spread mm, in paint
    /// order: one per non-empty page colour. A two-page spread fills each page
    /// over its outer bleed up to the fold (`bg_clip_mm`, so the cover's spine
    /// stays unfilled); a single-page spread fills the whole page plus bleed
    /// with its one colour (`left_bg`, else `right_bg`). Fills on an endpaper
    /// blank are listed with `printed: false` (the editor shows them, exports
    /// skip them). The canvas, PDF and CEWE export all read this.
    pub fn bg_fills_mm(&self, spread_idx: usize, bleed: f32) -> Vec<BgFill> {
        let Some(spread) = self.spreads.get(spread_idx) else { return Vec::new() };
        let pages: Vec<(BgSpan, &str)> = if spread.kind.is_single_page() {
            let c = if spread.left_bg.is_empty() { &spread.right_bg } else { &spread.left_bg };
            vec![(BgSpan::Spread, c)]
        } else {
            vec![(BgSpan::Left, &spread.left_bg), (BgSpan::Right, &spread.right_bg)]
        };
        pages.into_iter().filter(|(_, c)| !c.is_empty()).map(|(span, color)| BgFill {
            span,
            rect: self.bg_clip_mm(spread, span, bleed),
            color: color.to_string(),
            printed: !self.bg_on_endpaper(spread_idx, span),
        }).collect()
    }

    /// True when `span` lies entirely on the non-printable page of an
    /// endpaper spread (drawn in the editor, never exported).
    pub fn bg_on_endpaper(&self, spread_idx: usize, span: BgSpan) -> bool {
        matches!((self.endpaper_side(spread_idx), span),
            (Some("left"), BgSpan::Left) | (Some("right"), BgSpan::Right))
    }

    /// Restructure the cover to match the cover-as-pages export mode:
    /// `true`  → split the wraparound cover into a standalone front-cover page
    ///           (first spread) and back-cover page (last spread),
    /// `false` → merge the two cover pages back into one wraparound spread.
    ///
    /// Background colours, background photos and text elements are carried
    /// over; the cover's frame layout is reset (a wraparound layout cannot be
    /// split losslessly). Back- and front-cover photos move to their page; a
    /// photo across the whole wraparound cover is dropped like the frames.
    /// Returns true when the structure changed.
    pub fn set_cover_pages_mode(&mut self, pages: bool) -> bool {
        let page_w = self.page_size.width_mm;
        if pages {
            if self.spreads.first().is_none_or(|s| s.kind != SpreadKind::Cover) { return false; }
            let spine = self.spine_mm();
            let old = self.spreads.remove(0);

            let mut front = Spread::new(self.next_spread_id, SpreadKind::CoverFront);
            let mut back  = Spread::new(self.next_spread_id + 1, SpreadKind::CoverBack);
            self.next_spread_id += 2;

            // Single-page spreads keep left_bg == right_bg (renderers fill both halves).
            front.left_bg = old.right_bg.clone();
            front.right_bg = old.right_bg;
            back.left_bg = old.left_bg.clone();
            back.right_bg = old.left_bg;
            for bg in old.bg_images {
                match bg.span {
                    BgSpan::Right  => front.set_bg_image(bg),
                    BgSpan::Left   => back.set_bg_image(bg),
                    BgSpan::Spread => {}
                }
            }

            // Texts right of the spine centre belong to the front cover.
            for mut t in old.text_elements {
                if t.x_mm >= page_w + spine / 2.0 {
                    t.x_mm -= page_w + spine;
                    front.text_elements.push(t);
                } else {
                    back.text_elements.push(t);
                }
            }

            self.spreads.insert(0, front);
            self.spreads.push(back);
            self.current_spread = self.current_spread.min(self.spreads.len() - 1);
            true
        } else {
            if self.spreads.first().is_none_or(|s| s.kind != SpreadKind::CoverFront) { return false; }
            let front = self.spreads.remove(0);
            let back_idx = self.spreads.iter().position(|s| s.kind == SpreadKind::CoverBack);
            let back = back_idx.map(|i| self.spreads.remove(i));

            let mut cover = Spread::new(self.next_spread_id, SpreadKind::Cover);
            self.next_spread_id += 1;
            cover.right_bg = front.right_bg;
            for bg in front.bg_images {
                cover.set_bg_image(BackgroundImage { span: BgSpan::Right, ..bg });
            }
            let spine = self.spine_mm();
            for mut t in front.text_elements {
                t.x_mm += page_w + spine;
                cover.text_elements.push(t);
            }
            if let Some(back) = back {
                cover.left_bg = back.left_bg;
                for bg in back.bg_images {
                    cover.set_bg_image(BackgroundImage { span: BgSpan::Left, ..bg });
                }
                cover.text_elements.extend(back.text_elements);
            }

            self.spreads.insert(0, cover);
            self.current_spread = self.current_spread.min(self.spreads.len() - 1);
            true
        }
    }

    /// Bring the cover structure in line with `export_cover_pages` — used when
    /// loading projects saved before the mode became structural (or saved with
    /// the flag but a wraparound cover).
    pub fn normalize_cover_structure(&mut self) -> bool {
        self.set_cover_pages_mode(self.export_cover_pages)
    }
}
