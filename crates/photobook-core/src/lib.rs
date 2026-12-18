mod auto_layout;
mod face_detect;
mod saliency;
mod similarity;
mod interaction;
mod layout;
mod page;
mod pdf;
mod utils;
mod font_registry;
mod text_layout;
mod page_numbers;
mod cewe_export;

pub mod grid_layout;
pub mod grid_resolver;

mod editor_layout;
mod editor_layout_transform;
mod editor_selection;
mod editor_box_model;
mod editor_image_ops;
mod editor_text_ops;
mod editor_spread_settings;
mod editor_pinwheel;
mod editor_preflight;
mod editor_clipboard;
mod editor_auto_layout;
mod editor_import;
mod editor_page_layouts;
mod layout_ops;
mod tiling;
pub(crate) mod editor_tests;

#[cfg(feature = "wasm-test")]
mod wasm_test_runner;

use editor_pinwheel::DragPinwheelSpawn;
use interaction::DragState;
use layout::{Rect, ResolvedDivider, ResolvedFrame};
use page::PhotobookDocument;
use grid_layout::{EdgeId, FaceId};
use grid_resolver::GridResolver;
use wasm_bindgen::prelude::*;
use std::collections::{HashMap, HashSet};

// ---------------------------------------------------------------------------
// Low-DPI frame cache
// ---------------------------------------------------------------------------

pub(crate) struct LowDpiCache {
    /// Editor revision the report was computed at — stale when it differs.
    pub revision: u64,
    pub canvas_w_bits: u32,
    pub canvas_h_bits: u32,
    pub spread_idx: usize,
    pub json: String,
}

/// Which spread thumbnails need repainting. Keyed by spread *id*, not index,
/// so structural edits (insert / remove / reorder) cannot desynchronise the
/// bookkeeping — there is nothing to resize or shift. The footer keys its
/// thumbnails by id too: a structural edit only sets `strip_changed`, and the
/// footer keeps every thumbnail whose spread is unchanged.
pub(crate) enum ThumbsDirty {
    /// Every thumbnail (document-wide settings changed).
    All,
    Ids(HashSet<u32>),
}

#[cfg(feature = "console_error_panic_hook")]
#[wasm_bindgen]
pub fn init_panic_hook() {
    console_error_panic_hook::set_once();
}

#[cfg(not(feature = "console_error_panic_hook"))]
#[wasm_bindgen]
pub fn init_panic_hook() {}

// ---------------------------------------------------------------------------
// Main editor struct
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub struct PhotobookEditor {
    pub(crate) doc: PhotobookDocument,
    pub(crate) selection: Vec<FaceId>,
    pub(crate) selected_segments: Vec<EdgeId>,
    pub(crate) drag: Option<DragState>,
    pub(crate) drag_pinwheel: Option<DragPinwheelSpawn>,
    pub(crate) mouse_x: f32,
    pub(crate) mouse_y: f32,
    pub(crate) image_sizes: HashMap<String, (u32, u32)>,

    // Dirty tracking for incremental rendering.
    // `revision` is the single "document changed" signal: every mutation entry
    // point bumps it, and revision-tagged caches (low-DPI report) compare
    // against it instead of carrying their own dirty flag. `structure_dirty` /
    // `leaf_dirty` survive because they are the *payload selectors* of the
    // canvas delta protocol (full resend vs. per-face updates).
    pub(crate) revision: u64,
    pub(crate) structure_dirty: bool,
    pub(crate) leaf_dirty: HashSet<FaceId>,
    pub(crate) dirty_thumbs: ThumbsDirty,
    /// The spread list changed shape (spreads added, removed, reordered, or
    /// their kind, size or endpaper side changed): the footer re-reads it.
    pub(crate) strip_changed: bool,
    pub(crate) low_dpi_cache: Option<LowDpiCache>,
    pub(crate) last_delta_canvas_w_bits: u32,
    pub(crate) last_delta_canvas_h_bits: u32,
    pub(crate) snap_disabled: bool,
    pub(crate) bleed_visible: bool,
    pub(crate) pdf_state: Option<Box<crate::pdf::PdfExportState>>,
    pub(crate) pdf_staged_images: HashMap<String, Vec<u8>>,
    /// Fonts registered by the frontend; text layout and PDF export share it.
    pub(crate) fonts: font_registry::FontRegistry,

    // Undo/redo
    pub(crate) undo_stack: Vec<PhotobookDocument>,
    pub(crate) redo_stack: Vec<PhotobookDocument>,
}

pub(crate) const UNDO_MAX: usize = 50;

/// Memory budget for the undo history. Snapshots are evicted oldest-first once
/// the estimated retained bytes exceed this (`UNDO_MAX` remains a hard backstop).
pub(crate) const UNDO_BUDGET_BYTES: usize = 256 * 1024 * 1024;

#[wasm_bindgen]
impl PhotobookEditor {
    #[wasm_bindgen(constructor)]
    pub fn new(page_width_mm: f32, page_height_mm: f32, bleed_mm: f32) -> PhotobookEditor {
        PhotobookEditor {
            doc: PhotobookDocument::new(page_width_mm, page_height_mm, bleed_mm),
            selection: vec![],
            selected_segments: vec![],
            drag: None,
            drag_pinwheel: None,
            mouse_x: 0.0,
            mouse_y: 0.0,
            image_sizes: HashMap::new(),
            revision: 0,
            structure_dirty: true,
            leaf_dirty: HashSet::new(),
            dirty_thumbs: ThumbsDirty::All,
            strip_changed: true,
            low_dpi_cache: None,
            last_delta_canvas_w_bits: 0,
            last_delta_canvas_h_bits: 0,
            snap_disabled: false,
            bleed_visible: true,
            pdf_state: None,
            pdf_staged_images: HashMap::new(),
            fonts: font_registry::FontRegistry::new(),
            undo_stack: Vec::with_capacity(UNDO_MAX),
            redo_stack: Vec::with_capacity(UNDO_MAX),
        }
    }

    pub fn set_snap_disabled(&mut self, disabled: bool) {
        self.snap_disabled = disabled;
    }

    pub fn set_bleed_visible(&mut self, visible: bool) {
        self.bleed_visible = visible;
        self.mark_structure_dirty();
    }

    /// The editor revision (bumped by every mutation, and by some view changes
    /// such as selection). The frontend compares it to tell that the document
    /// may have changed without serialising it. f64 so JS gets a number, not
    /// a BigInt; exact up to 2^53.
    pub fn revision(&self) -> f64 {
        self.revision as f64
    }

}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

impl PhotobookEditor {
    pub(crate) fn selected_one(&self) -> Option<FaceId> {
        if self.selection.len() == 1 { Some(self.selection[0]) } else { None }
    }

    pub(crate) fn mm_to_px(&self, canvas_w: f32) -> f32 {
        // TypeScript passes the width of the layout window (one page on an
        // endpaper spread), so divide by the same window width.
        let (_, window_w_mm) = self.doc.layout_window_mm(self.doc.current_spread);
        if window_w_mm > 0.0 { canvas_w / window_w_mm } else { 1.0 }
    }

    /// Single "the document changed" entry point — bumps the revision that
    /// revision-tagged caches compare against.
    pub(crate) fn touch(&mut self) {
        self.revision += 1;
    }

    pub(crate) fn mark_thumb_dirty(&mut self, spread_id: u32) {
        if let ThumbsDirty::Ids(set) = &mut self.dirty_thumbs {
            set.insert(spread_id);
        }
    }

    pub(crate) fn mark_current_thumb_dirty(&mut self) {
        self.mark_thumb_dirty(self.doc.current_spread().id);
    }

    pub(crate) fn mark_all_thumbs_dirty(&mut self) {
        self.dirty_thumbs = ThumbsDirty::All;
        self.strip_changed = true;
    }

    /// Spreads were added, removed or reordered. Thumbnails of spreads whose
    /// content is unchanged stay as they are (new spreads have none yet).
    pub(crate) fn mark_strip_changed(&mut self) {
        self.strip_changed = true;
    }

    pub(crate) fn mark_structure_dirty(&mut self) {
        self.touch();
        self.structure_dirty = true;
        self.mark_current_thumb_dirty();
    }

    pub(crate) fn mark_leaf_dirty(&mut self, id: FaceId) {
        self.touch();
        self.leaf_dirty.insert(id);
        self.mark_current_thumb_dirty();
    }

    /// Mark every render cache dirty. Called by `install_doc_full` and by
    /// doc-wide settings changes whose effect is hard to bound to a subset.
    pub(crate) fn full_invalidate(&mut self) {
        self.touch();
        self.selection.clear();
        self.structure_dirty = true;
        self.leaf_dirty.clear();
        self.low_dpi_cache = None;
        self.mark_all_thumbs_dirty();
    }

    /// Install `new_doc` as the live document and full-invalidate. Used by
    /// project loads where there's no useful diff against the prior state.
    pub(crate) fn install_doc_full(&mut self, new_doc: PhotobookDocument) {
        self.doc = new_doc;
        self.full_invalidate();
    }

    /// `self.doc` has just been replaced; mark dirty bits by diffing it against
    /// `old`. Preserves clean thumbnail state where possible.
    pub(crate) fn diff_invalidate(&mut self, old: &PhotobookDocument) {
        self.touch();
        let doc_settings_changed = old.page_size         != self.doc.page_size
            || old.bleed_mm          != self.doc.bleed_mm
            || old.spine_mm_per_page != self.doc.spine_mm_per_page
            || old.spine_min_mm      != self.doc.spine_min_mm
            || old.endpapers         != self.doc.endpapers;

        if doc_settings_changed {
            self.full_invalidate();
            return;
        }

        // Thumbnails are keyed by spread id: an order or count change only
        // reshapes the strip, and exactly the spreads whose content differs
        // (matched by id) repaint.
        let order_changed = old.spreads.len() != self.doc.spreads.len()
            || old.spreads.iter().zip(&self.doc.spreads).any(|(a, b)| a.id != b.id);
        if order_changed {
            self.mark_strip_changed();
        }
        let old_by_id: HashMap<u32, &page::Spread> = old.spreads.iter().map(|s| (s.id, s)).collect();
        let changed: Vec<u32> = self.doc.spreads.iter()
            .filter(|s| old_by_id.get(&s.id).is_some_and(|o| *o != *s))
            .map(|s| s.id)
            .collect();
        for id in changed { self.mark_thumb_dirty(id); }

        let cur = self.doc.current_spread;
        let current_changed = old.current_spread != cur
            || old.spreads.len() != self.doc.spreads.len()
            || old.spreads.get(cur) != self.doc.spreads.get(cur);

        if current_changed {
            self.structure_dirty = true;
            self.leaf_dirty.clear();
        }
        self.selection.clear();
    }

    pub(crate) fn root_rect_with_bleed(&self, canvas_w: f32, canvas_h: f32) -> Rect {
        let window = Rect::new(0.0, 0.0, canvas_w, canvas_h);
        self.layout_root_rect(self.doc.current_spread, self.mm_to_px(canvas_w), window)
    }

    /// Rect the grid of spread `idx` resolves in: its layout window `window`
    /// (px) grown by the bleed on every side except the fold side of an
    /// endpaper's printable page. Shared by the canvas and the thumbnails.
    pub(crate) fn layout_root_rect(&self, idx: usize, mm_to_px: f32, window: Rect) -> Rect {
        let bleed_px = self.doc.bleed_mm * mm_to_px;
        let (left_bleed, right_bleed) = match self.doc.endpaper_side(idx) {
            Some("left")  => (0.0, bleed_px),  // fold is left edge of printable page
            Some("right") => (bleed_px, 0.0),  // fold is right edge of printable page
            _             => (bleed_px, bleed_px),
        };
        Rect::new(
            window.x - left_bleed,
            window.y - bleed_px,
            window.w + left_bleed + right_bleed,
            window.h + 2.0 * bleed_px,
        )
    }

    pub(crate) fn current_resolved(
        &self,
        canvas_w: f32,
        canvas_h: f32,
    ) -> (Vec<ResolvedFrame>, Vec<ResolvedDivider>) {
        let spread = self.doc.current_spread();
        let mm_to_px = self.mm_to_px(canvas_w);
        let rect = self.root_rect_with_bleed(canvas_w, canvas_h);
        let visible_bleed_px = if self.bleed_visible { self.doc.bleed_mm * mm_to_px } else { 0.0 };
        let resolver = GridResolver::new(&spread.layout, &self.selection, mm_to_px)
            .with_visible_bleed(visible_bleed_px);
        let frames   = resolver.resolve_frames(rect);
        let dividers = resolver.resolve_divider_hits(rect);
        (frames, dividers)
    }
}

// ---------------------------------------------------------------------------
// Stateless geometry export
// ---------------------------------------------------------------------------

#[wasm_bindgen]
pub fn compute_image_cover(
    frame_w: f32, frame_h: f32,
    img_w: f32, img_h: f32,
    pan_x: f32, pan_y: f32,
    user_scale: f32,
    rotation_deg: f32,
) -> String {
    let (cover_scale, _, total_scale) = utils::image_cover_factors(
        frame_w, frame_h, img_w, img_h, rotation_deg, user_scale,
    );
    if cover_scale <= 0.0 { return "null".into(); }
    let sw = img_w * total_scale;
    let sh = img_h * total_scale;
    let pan = utils::image_pan(frame_w, frame_h, sw, sh, rotation_deg, pan_x, pan_y);
    serde_json::json!({
        "sw": sw,
        "sh": sh,
        "off_x": pan.off_x,
        "off_y": pan.off_y,
    }).to_string()
}

/// The pan (`[pan_x, pan_y]`) after dragging a cover-fitted photo by
/// (`dx`, `dy`) in page axes from (`pan_x`, `pan_y`): `utils::pan_after_drag`.
/// Frame and photo sizes in any one unit, the drag in the frame's unit.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn image_pan_after_drag(
    frame_w: f32, frame_h: f32,
    img_w: f32, img_h: f32,
    pan_x: f32, pan_y: f32,
    user_scale: f32,
    rotation_deg: f32,
    flip_h: bool, flip_v: bool,
    frame_rotation_deg: f32,
    dx: f32, dy: f32,
) -> Vec<f32> {
    let total = utils::image_cover_factors(frame_w, frame_h, img_w, img_h, rotation_deg, user_scale).2;
    let (x, y) = utils::pan_after_drag(frame_w, frame_h, img_w * total, img_h * total, rotation_deg,
        flip_h, flip_v, frame_rotation_deg, (pan_x, pan_y), (dx, dy));
    vec![x, y]
}
