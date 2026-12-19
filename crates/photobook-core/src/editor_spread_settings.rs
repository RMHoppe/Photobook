use wasm_bindgen::prelude::*;
use crate::page::{BackgroundImage, BgSpan, SpreadKind};
use crate::layout::{Rect, ResolvedBackground, SplitAxis};
use crate::grid_layout::{GridLayout, ImageContent};
use crate::PhotobookEditor;

/// Kind string crossing the WASM boundary (mirrored in web/types.ts).
fn kind_str(kind: SpreadKind) -> &'static str {
    match kind {
        SpreadKind::Cover      => "cover",
        SpreadKind::CoverFront => "cover-front",
        SpreadKind::CoverBack  => "cover-back",
        SpreadKind::Content    => "content",
    }
}

impl PhotobookEditor {
    /// When `endpapers` is on, normalise the first and last content spread layouts
    /// after any structural change (add/remove spread). Rules for spreads with no images:
    /// - endpaper (first or last content, single printable page) → 1 frame
    /// - regular content spread → 2 frames (fold split)
    pub(crate) fn adjust_endpaper_layouts(&mut self) {
        if !self.doc.endpapers { return; }
        let content_idxs: Vec<usize> = self.doc.spreads.iter()
            .enumerate()
            .filter(|(_, s)| s.kind == SpreadKind::Content)
            .map(|(i, _)| i)
            .collect();
        let n = content_idxs.len();
        for (pos, &spread_idx) in content_idxs.iter().enumerate() {
            let is_endpaper = pos == 0 || pos == n - 1;
            let spread = &mut self.doc.spreads[spread_idx];
            let all_empty = spread.layout.faces.values().all(|f| f.image.image_id.is_none());
            if !all_empty { continue; }
            if is_endpaper && spread.layout.faces.len() == 2 {
                spread.layout = GridLayout::new();
            } else if !is_endpaper && spread.layout.faces.len() == 1 {
                let face_id = *spread.layout.faces.keys().next().unwrap();
                spread.layout.split_face(face_id, 0.5, SplitAxis::Vertical);
            } else {
                continue;
            }
            let id = spread.id;
            self.mark_thumb_dirty(id);
        }
    }

    /// The one follow-up to any change of the spread list (insert, remove,
    /// reorder, import, auto-layout): make `current` the current spread,
    /// drop the frame and divider selection (their ids belonged to another
    /// layout), re-normalise the endpaper layouts (which spreads are the
    /// endpapers may have changed) and mark the strip and canvas dirty.
    pub(crate) fn after_spread_list_change(&mut self, current: usize) {
        self.doc.current_spread = current.min(self.doc.spreads.len().saturating_sub(1));
        self.clear_selections();
        self.adjust_endpaper_layouts();
        self.mark_strip_changed();
        self.mark_structure_dirty();
    }

    /// Drop the frame and divider selection.
    pub(crate) fn clear_selections(&mut self) {
        self.selection.clear();
        self.selected_segments.clear();
    }
}

impl PhotobookEditor {
    /// Background photos of spread `spread_idx` in canvas px: spread mm
    /// shifted by `origin_mm` (where the canvas origin sits in spread mm) and
    /// scaled by `mm_to_px`, each covering its page(s) plus `bleed_mm`.
    pub(crate) fn resolve_backgrounds(
        &self, spread_idx: usize, mm_to_px: f32, origin_mm: f32, bleed_mm: f32,
    ) -> Vec<ResolvedBackground> {
        let Some(spread) = self.doc.spreads.get(spread_idx) else { return Vec::new() };
        spread.bg_images.iter().filter_map(|bg| {
            let image_id = bg.image.image_id.clone()?;
            let to_px = |r: Rect| Rect::new((r.x - origin_mm) * mm_to_px, r.y * mm_to_px, r.w * mm_to_px, r.h * mm_to_px);
            Some(ResolvedBackground {
                span: bg.span,
                rect: to_px(self.doc.bg_rect_mm(spread, bg.span, bleed_mm)),
                clip: to_px(self.doc.bg_clip_mm(spread, bg.span, bleed_mm)),
                image_id,
                pan_x: bg.image.pan_x,
                pan_y: bg.image.pan_y,
                scale: bg.image.scale,
                rotation_deg: bg.image.rotation_deg,
                flip_h: bg.image.flip_h,
                flip_v: bg.image.flip_v,
                opacity: bg.opacity,
            })
        }).collect()
    }

    /// Page colour fills of spread `spread_idx` in canvas px, mapped like
    /// `resolve_backgrounds` (endpaper blanks included; the canvas covers them
    /// with its "Not printed" overlay). Colour edits mark structure dirty, so
    /// the fills travel in the full payload with the background photos.
    pub(crate) fn resolve_fills(
        &self, spread_idx: usize, mm_to_px: f32, origin_mm: f32, bleed_mm: f32,
    ) -> Vec<crate::page::BgFill> {
        self.doc.bg_fills_mm(spread_idx, bleed_mm).into_iter().map(|mut f| {
            let r = f.rect;
            f.rect = Rect::new((r.x - origin_mm) * mm_to_px, r.y * mm_to_px, r.w * mm_to_px, r.h * mm_to_px);
            f
        }).collect()
    }

    /// Run `f` on the current spread's background for `span` (if any) and
    /// mark the canvas for a full resend (backgrounds travel in the full
    /// payload). Returns whether a background was found.
    fn edit_bg(&mut self, span: &str, f: impl FnOnce(&mut BackgroundImage)) -> bool {
        let Some(span) = BgSpan::parse(span) else { return false };
        let Some(bg) = self.doc.current_spread_mut().bg_image_mut(span) else { return false };
        f(bg);
        self.mark_structure_dirty();
        true
    }
}

#[wasm_bindgen]
impl PhotobookEditor {
    // -----------------------------------------------------------------------
    // Spreads
    // -----------------------------------------------------------------------

    /// Add content spreads (one, or up to the next page count on the print
    /// spec's multiple). The spec's maximum never blocks it (see
    /// `over_page_max`). Returns whether spreads were added (always true).
    pub fn add_page(&mut self) -> bool {
        let step = self.doc.spreads_to_add();
        // Insert right after the current spread (kept inside the content
        // range) and navigate to the first new one.
        let at = self.doc.current_spread + 1;
        let first_new = self.doc.insert_blank_spreads(at, step);
        self.after_spread_list_change(first_new);
        true
    }

    /// Whether the spread at `spread_idx` can be removed without violating any
    /// structural or spec-defined minimum. Mirrors the check inside `remove_page`.
    pub fn can_remove_page(&self, spread_idx: u32) -> bool {
        self.can_remove_pages(vec![spread_idx])
    }

    /// Remove the given spread (plus trailing spreads, down to the previous
    /// page count on the print spec's multiple). Returns false when the spec's
    /// minimum page count or the structural minimum blocks it.
    pub fn remove_page(&mut self, spread_idx: u32) -> bool {
        self.remove_pages(vec![spread_idx])
    }

    /// Whether `remove_pages(indices)` would remove them: every index is a
    /// content spread and the book keeps its minimum page count.
    pub fn can_remove_pages(&self, indices: Vec<u32>) -> bool {
        self.pages_removal(&indices, true).is_some()
    }

    /// Whether `cut_pages(indices)` would remove them.
    pub fn can_cut_pages(&self, indices: Vec<u32>) -> bool {
        self.pages_removal(&indices, false).is_some()
    }

    /// Remove exactly the content spreads at `indices` (the cut half of cut
    /// and paste): like `remove_pages`, but without dropping more spreads to
    /// keep the page count on the spec's multiple, since the paste brings
    /// them back. Returns false (and changes nothing) when refused.
    pub fn cut_pages(&mut self, indices: Vec<u32>) -> bool {
        let Some(removal) = self.pages_removal(&indices, false) else { return false };
        self.apply_pages_removal(removal);
        true
    }

    /// Remove the content spreads at `indices` together, plus trailing
    /// spreads down to the next interior page count on the spec's multiple
    /// below what is left. All or nothing: returns false (and changes
    /// nothing) when an index is not a content spread or the spec's minimum
    /// page count or the structural minimum blocks it.
    pub fn remove_pages(&mut self, indices: Vec<u32>) -> bool {
        let Some(removal) = self.pages_removal(&indices, true) else { return false };
        self.apply_pages_removal(removal);
        true
    }

    fn apply_pages_removal(&mut self, (picked, extra): (Vec<usize>, usize)) {
        for &i in picked.iter().rev() { self.doc.spreads.remove(i); }
        // Keep the interior page count on the spec's multiple by also
        // dropping content spreads from the end of the book.
        for _ in 0..extra {
            let last = self.doc.last_content_idx();
            self.doc.remove_spread(last);
        }
        // The spread that slid into the first removed one's place is current.
        let cur = picked[0].min(self.doc.last_content_idx());
        self.after_spread_list_change(cur);
    }

    /// The sorted content-spread indices `remove_pages` takes out, and how
    /// many more spreads it drops from the end (only with `round`: down to
    /// the spec's multiple); None when it is refused.
    fn pages_removal(&self, indices: &[u32], round: bool) -> Option<(Vec<usize>, usize)> {
        let mut picked: Vec<usize> = indices.iter().map(|&i| i as usize).collect();
        picked.sort_unstable();
        picked.dedup();
        // Cover spreads (wraparound or standalone front/back page) are fixed.
        if picked.is_empty() || picked.iter().any(|&i| self.doc.spreads.get(i)
            .is_none_or(|s| s.kind != SpreadKind::Content)) { return None; }
        let k = picked.len();
        let m = self.doc.page_rule_multiple;
        let left = self.doc.interior_page_count().checked_sub(2 * k as u32)?;
        let extra = if round && m > 2 { (left % m / 2) as usize } else { 0 };
        self.doc.can_remove_spreads(k + extra).then_some((picked, extra))
    }

    /// Store the page-count rules of the selected print-shop spec
    /// (0 disables a rule) and append blank spreads until the document
    /// satisfies the minimum and multiple.
    pub fn set_page_count_rules(&mut self, min_pages: u32, max_pages: u32, multiple_of: u32) {
        self.update_page_count_rules(min_pages, max_pages, multiple_of);
        if self.doc.enforce_page_count_rules() > 0 {
            self.after_spread_list_change(self.doc.current_spread);
        }
    }

    /// Store the page-count rules without adding spreads: brings the rules a
    /// loaded project carries up to date with its preset, leaving its pages
    /// as they are (preflight reports a count the rules don't allow).
    pub fn update_page_count_rules(&mut self, min_pages: u32, max_pages: u32, multiple_of: u32) {
        self.doc.page_rule_min      = min_pages;
        self.doc.page_rule_max      = max_pages;
        self.doc.page_rule_multiple = multiple_of;
    }

    pub fn move_spread(&mut self, from_idx: u32, to_idx: u32) {
        if from_idx == to_idx || to_idx as usize >= self.doc.spreads.len() { return; }
        // Index after the move → gap before the move.
        let gap = if to_idx > from_idx { to_idx + 1 } else { to_idx };
        self.move_spreads(vec![from_idx], gap);
    }

    /// Move the spreads at `indices` together to the gap `gap` (0..=count,
    /// the position before which they land, counted before the move), in
    /// their book order. Only content spreads move, and never in front of the
    /// cover or past the back cover; otherwise nothing changes. Returns
    /// whether the order changed. The current spread stays the same spread.
    pub fn move_spreads(&mut self, indices: Vec<u32>, gap: u32) -> bool {
        let n = self.doc.spreads.len();
        let mut picked: Vec<usize> = indices.iter().map(|&i| i as usize).collect();
        picked.sort_unstable();
        picked.dedup();
        let gap = gap as usize;
        let last_content = self.doc.last_content_idx();
        if picked.is_empty() || gap == 0 || gap > last_content + 1 { return false; }
        if picked.iter().any(|&i| i == 0 || i >= n || i > last_content
            || self.doc.spreads[i].kind != SpreadKind::Content) { return false; }

        let current_id = self.doc.spreads.get(self.doc.current_spread).map(|s| s.id);
        let before: Vec<u32> = self.doc.spreads.iter().map(|s| s.id).collect();
        let at = gap - picked.iter().filter(|&&i| i < gap).count();
        let mut block = Vec::with_capacity(picked.len());
        for &i in picked.iter().rev() { block.push(self.doc.spreads.remove(i)); }
        block.reverse();
        self.doc.spreads.splice(at..at, block);
        if self.doc.spreads.iter().map(|s| s.id).eq(before.iter().copied()) { return false; }

        // Keep current_spread pointing at the same spread after the move.
        let cur = current_id
            .and_then(|id| self.doc.spreads.iter().position(|s| s.id == id))
            .unwrap_or(self.doc.current_spread);
        // Thumbnails are keyed by spread id: reordering only reshapes the
        // strip. Moving a spread to or from either end of the interior
        // changes which spreads are the endpapers.
        self.after_spread_list_change(cur);
        true
    }

    pub fn set_current_spread(&mut self, spread_idx: u32) {
        let idx = spread_idx as usize;
        if idx < self.doc.spreads.len() {
            self.doc.current_spread = idx;
            self.clear_selections();
            self.mark_structure_dirty();
        }
    }

    pub fn get_spread_count(&self) -> u32 {
        self.doc.spreads.len() as u32
    }

    pub fn get_current_spread_index(&self) -> u32 {
        self.doc.current_spread as u32
    }

    pub fn get_spreads_info(&self) -> String {
        #[derive(serde::Serialize)]
        struct SpreadInfo<'a> { id: u32, label: &'a str, kind: &'static str, width_mm: f32, height_mm: f32, endpaper_side: Option<&'static str> }
        let h = self.doc.page_size.height_mm;
        let info: Vec<_> = self.doc.spreads.iter().enumerate().map(|(i, s)| SpreadInfo {
            id: s.id,
            label: &s.label,
            kind: kind_str(s.kind),
            width_mm: self.doc.spread_width_mm(s),
            height_mm: h,
            endpaper_side: self.doc.endpaper_side(i),
        }).collect();
        serde_json::to_string(&info).unwrap_or_default()
    }

    pub fn get_current_spread_info(&self) -> String {
        let idx    = self.doc.current_spread;
        let spread = self.doc.current_spread();
        let w = self.doc.spread_width_mm(spread);
        let h = self.doc.page_size.height_mm;
        let spine = if spread.kind == SpreadKind::Cover { self.doc.spine_mm() } else { 0.0 };
        #[derive(serde::Serialize)]
        struct Info<'a> { kind: &'static str, width_mm: f32, height_mm: f32, spine_mm: f32, page_width_mm: f32, left_bg: &'a str, right_bg: &'a str, endpaper_side: Option<&'static str>, layout_x_mm: f32, layout_w_mm: f32 }
        let (layout_x_mm, layout_w_mm) = self.doc.layout_window_mm(idx);
        let info = Info {
            kind: kind_str(spread.kind),
            width_mm: w,
            height_mm: h,
            spine_mm: spine,
            page_width_mm: self.doc.page_size.width_mm,
            left_bg: &spread.left_bg,
            right_bg: &spread.right_bg,
            endpaper_side: self.doc.endpaper_side(idx),
            layout_x_mm,
            layout_w_mm,
        };
        serde_json::to_string(&info).unwrap_or_default()
    }

    pub fn get_endpapers(&self) -> bool {
        self.doc.endpapers
    }

    pub fn set_endpapers(&mut self, enabled: bool) {
        self.doc.endpapers = enabled;
        if enabled {
            if self.doc.content_spread_count() < 2 {
                self.doc.add_spread();
            }
            // When endpapers are first enabled, reset the layout of the first and
            // last content spreads to a single frame if they're still in the default
            // two-frame (fold-split) state with no images placed. The endpaper overlay
            // renders one page at a time, so a two-frame split looks wrong.
            let content_idxs: Vec<usize> = self.doc.spreads.iter()
                .enumerate()
                .filter(|(_, s)| s.kind == SpreadKind::Content)
                .map(|(i, _)| i)
                .collect();
            let endpaper_idxs: Vec<usize> = content_idxs.first().copied().into_iter()
                .chain(content_idxs.last().copied())
                .collect::<std::collections::HashSet<_>>()
                .into_iter()
                .collect();
            for idx in endpaper_idxs {
                let spread = &mut self.doc.spreads[idx];
                let is_default = spread.layout.faces.len() == 2
                    && spread.layout.faces.values().all(|f| f.image.image_id.is_none());
                if is_default {
                    spread.layout = crate::grid_layout::GridLayout::new();
                }
            }
        }
        // Endpaper overlays appear on the first and last content spreads.
        self.mark_all_thumbs_dirty();
        self.mark_structure_dirty();
    }

    pub fn get_spread_left_bg(&self) -> String {
        self.doc.current_spread().left_bg.clone()
    }

    pub fn get_spread_right_bg(&self) -> String {
        self.doc.current_spread().right_bg.clone()
    }

    pub fn set_spread_left_bg(&mut self, color: &str) {
        self.doc.current_spread_mut().left_bg = color.to_string();
        self.mark_structure_dirty();
    }

    pub fn set_spread_right_bg(&mut self, color: &str) {
        self.doc.current_spread_mut().right_bg = color.to_string();
        self.mark_structure_dirty();
    }

    // -----------------------------------------------------------------------
    // Background photos (current spread). Callers snapshot undo first.
    // `span` is "left" | "right" | "spread"; on single-page spreads every
    // span means the whole page.
    // -----------------------------------------------------------------------

    /// The current spread's background photos as JSON (`BackgroundImage[]`
    /// in types.ts), with spans as stored.
    pub fn get_bg_images(&self) -> String {
        serde_json::to_string(&self.doc.current_spread().bg_images).unwrap_or_else(|_| "[]".into())
    }

    /// Put `image_id` behind the page(s) of `span`, centred at cover-fit.
    /// Replaces any background sharing a page with it; replacing the photo
    /// of the same span keeps its opacity and flips.
    pub fn set_bg_image(&mut self, span: &str, image_id: &str) -> bool {
        let Some(span) = BgSpan::parse(span) else { return false };
        let spread = self.doc.current_spread_mut();
        let mut bg = spread.bg_image(span).cloned().unwrap_or(BackgroundImage {
            span,
            image: ImageContent::default(),
            opacity: 1.0,
        });
        bg.span = span;
        bg.image.place(image_id);
        spread.set_bg_image(bg);
        self.mark_structure_dirty();
        true
    }

    /// Move the background of `from` to `to`, keeping photo, pan and opacity
    /// (backgrounds already on the pages of `to` are replaced).
    pub fn set_bg_span(&mut self, from: &str, to: &str) -> bool {
        let (Some(from), Some(to)) = (BgSpan::parse(from), BgSpan::parse(to)) else { return false };
        let spread = self.doc.current_spread_mut();
        let Some(mut bg) = spread.bg_image(from).cloned() else { return false };
        spread.remove_bg_image(from);
        bg.span = to;
        spread.set_bg_image(bg);
        self.mark_structure_dirty();
        true
    }

    pub fn remove_bg_image(&mut self, span: &str) -> bool {
        let Some(span) = BgSpan::parse(span) else { return false };
        if !self.doc.current_spread_mut().remove_bg_image(span) { return false; }
        self.mark_structure_dirty();
        true
    }

    pub fn set_bg_opacity(&mut self, span: &str, opacity: f32) -> bool {
        self.edit_bg(span, |bg| bg.opacity = opacity.clamp(0.0, 1.0))
    }

    /// Pan/zoom/rotation/flips of the background of `span` (`FrameTransform`
    /// JSON), or "null" when there is none.
    pub fn get_bg_transform(&self, span: &str) -> String {
        BgSpan::parse(span)
            .and_then(|s| self.doc.current_spread().bg_image(s))
            .map(|bg| serde_json::to_string(&bg.image.transform()).unwrap_or_default())
            .unwrap_or_else(|| "null".into())
    }

    /// Same clamping as a frame's `set_image_transform`.
    pub fn set_bg_transform(
        &mut self, span: &str,
        pan_x: f32, pan_y: f32, scale: f32, rotation_deg: f32, flip_h: bool, flip_v: bool,
    ) -> bool {
        self.edit_bg(span, |bg| bg.image.set_transform(pan_x, pan_y, scale, rotation_deg, flip_h, flip_v))
    }

    // -----------------------------------------------------------------------
    // PDF export + state serialization
    // -----------------------------------------------------------------------

    /// Stage raw image bytes: before `pdf_export_begin_target` for the whole
    /// export, or during it for the next page (see `pdf_export_pending_images`).
    /// The bytes are the original encoded file (JPEG, PNG, …).
    pub fn pdf_stage_image(&mut self, id: &str, bytes: Vec<u8>) {
        match self.pdf_state.as_mut() {
            Some(state) => { state.image_src.insert(id.to_string(), bytes); }
            None => { self.pdf_staged_images.insert(id.to_string(), bytes); }
        }
    }

    /// JSON `PrepTask[][]`: the photo placements of every page of the
    /// running export (one pass), by page. Preparation workers turn each into
    /// a ready image object with `pdf_prepare_task`; `[]` when no export runs.
    pub fn pdf_export_tasks(&self) -> String {
        let tasks = self.pdf_state.as_ref().map(|s| s.all_tasks(&self.doc)).unwrap_or_default();
        serde_json::to_string(&tasks).unwrap_or_else(|_| "[]".into())
    }

    /// Hand over the `pdf_prepare_task` result for task `task` of page `page`
    /// before that page is rendered. An empty or malformed result is ignored
    /// (the page then prepares that photo itself).
    pub fn pdf_stage_prepared(&mut self, page: u32, task: u32, bytes: Vec<u8>) {
        if let Some(state) = self.pdf_state.as_mut() {
            state.stage_prepared(page as usize, task as usize, bytes);
        }
    }

    /// JSON array of the image ids the next `pdf_export_spread` draws that are
    /// not staged yet. Staging page by page keeps only the photos in flight in
    /// memory; each is freed after its last page.
    pub fn pdf_export_pending_images(&self) -> String {
        let ids = self.pdf_state.as_ref()
            .map(|s| s.pending_images(&self.doc))
            .unwrap_or_default();
        serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into())
    }

    /// Page count of the full PDF export with the current settings (cover
    /// and body files together when split), from the same page jobs the
    /// export runs. Print-on-demand quotes use it.
    pub fn pdf_page_count(&self) -> u32 {
        crate::pdf::pdf_page_count(&self.doc)
    }

    /// Interior page count as the page-count rules see it (two per content
    /// spread, endpaper blanks included; covers not counted).
    pub fn interior_page_count(&self) -> u32 {
        self.doc.interior_page_count()
    }

    /// The spec's maximum interior page count (0 = none). Advisory: the
    /// footer shows the counts in red past it, preflight reports it.
    pub fn page_rule_max(&self) -> u32 {
        self.doc.page_rule_max
    }

    /// Phase 1 of the staged export for one output file. `target` selects which
    /// spreads are included: "all" (single PDF), "cover", or "body". Consumes the
    /// staged images; `pdf_export_finish` hands them back so a second target
    /// can be exported without re-staging. Fonts come from the registry
    /// (`register_font`). Returns the output page count, 0 on failure.
    pub fn pdf_export_begin_target(&mut self, target: &str) -> u32 {
        let target = match target {
            "cover" => crate::pdf::ExportTarget::Cover,
            "body"  => crate::pdf::ExportTarget::Body,
            _       => crate::pdf::ExportTarget::All,
        };
        let images = std::mem::take(&mut self.pdf_staged_images);
        let state  = crate::pdf::pdf_export_begin_with_bytes(&self.doc, images, self.fonts.clone(), target);
        let total  = state.as_ref().map_or(0, |s| s.jobs.len() as u32);
        self.pdf_state = state.map(Box::new);
        total
    }

    /// Phase 2 of the staged export. Renders one spread into the PDF.
    /// Call this `total` times (the value returned by `pdf_export_begin_target`).
    /// Returns a JSON string with per-phase timing data for profiling.
    pub fn pdf_export_spread(&mut self) -> String {
        if let Some(state) = self.pdf_state.as_mut() {
            let times = crate::pdf::pdf_export_spread_one(state, &self.doc);
            serde_json::to_string(&times).unwrap_or_default()
        } else {
            "{}".to_string()
        }
    }

    /// Phase 3 of the staged export. Serialises and returns the finished PDF,
    /// then clears the internal state. The staged image source bytes are
    /// returned to the staging buffers so a follow-up `pdf_export_begin_target`
    /// (cover/body split) can run without the caller re-staging them.
    pub fn pdf_export_finish(&mut self) -> Vec<u8> {
        match self.pdf_state.take() {
            Some(mut state) => {
                self.pdf_staged_images = std::mem::take(&mut state.image_src);
                crate::pdf::pdf_export_finish(*state)
            }
            None => Vec::new(),
        }
    }

    /// Export-related document settings as JSON (consumed by the export worker
    /// and the project settings panel).
    pub fn get_export_settings(&self) -> String {
        #[derive(serde::Serialize)]
        struct ExportSettings {
            crop_marks: bool,
            split_cover: bool,
            body_pages: bool,
            cover_pages: bool,
            cover_wrap_mm: f32,
        }
        serde_json::to_string(&ExportSettings {
            crop_marks:    self.doc.export_crop_marks,
            split_cover:   self.doc.export_split_cover,
            body_pages:    self.doc.export_body_pages,
            cover_pages:   self.doc.export_cover_pages,
            cover_wrap_mm: self.doc.cover_wrap_mm,
        }).unwrap_or_default()
    }

    pub fn set_export_settings(
        &mut self,
        crop_marks: bool,
        split_cover: bool,
        body_pages: bool,
        cover_pages: bool,
        cover_wrap_mm: f32,
    ) {
        self.doc.export_crop_marks  = crop_marks;
        self.doc.export_split_cover = split_cover;
        self.doc.export_body_pages  = body_pages;
        self.doc.export_cover_pages = cover_pages;
        self.doc.cover_wrap_mm      = cover_wrap_mm.clamp(0.0, 50.0);
        // Cover-as-pages is structural: split the wraparound cover into front/back
        // pages (or merge them back) when the toggle changes.
        if self.doc.normalize_cover_structure() {
            self.full_invalidate();
        }
    }

    pub fn save_state(&self) -> String {
        serde_json::to_string(&self.doc).unwrap_or_default()
    }

    pub fn load_state(&mut self, json: &str) -> bool {
        let mut doc: crate::page::PhotobookDocument = match serde_json::from_str(json) {
            Ok(d) => d,
            Err(_) => return false,
        };
        if doc.schema_version > 1 { return false; }
        // Projects saved before cover-as-pages became structural carry the flag
        // but still have a wraparound cover — convert on load.
        doc.normalize_cover_structure();
        // Project loads start fresh — drop history and full-invalidate.
        self.undo_stack.clear();
        self.redo_stack.clear();
        self.install_doc_full(doc);
        true
    }

    /// Replace the document with `json` (a project document, as `load_state`
    /// reads it) as one undo step, keeping the history: "Revert to Last
    /// Opened" goes back to the project as it was opened and can be undone.
    /// The current spread stays where it was when the document has it.
    /// Returns false (nothing changed) for a document that doesn't load.
    pub fn replace_state(&mut self, json: &str) -> bool {
        let mut doc: crate::page::PhotobookDocument = match serde_json::from_str(json) {
            Ok(d) => d,
            Err(_) => return false,
        };
        if doc.schema_version > 1 || doc.spreads.is_empty() { return false; }
        doc.normalize_cover_structure();
        doc.current_spread = self.doc.current_spread.min(doc.spreads.len() - 1);
        self.snapshot_undo();
        let old = std::mem::replace(&mut self.doc, doc);
        self.selection.clear();
        self.diff_invalidate(&old);
        self.low_dpi_cache = None;
        true
    }

    // -----------------------------------------------------------------------
    // Undo / redo (history lives in Rust to avoid JSON round-trips)
    // -----------------------------------------------------------------------

    /// Push the current document onto the undo stack and clear redo.
    pub fn snapshot_undo(&mut self) {
        self.undo_stack.push(self.doc.clone());
        // Bound history by approximate memory, not just a fixed count: a snapshot
        // of a 200-page book is far larger than one of a 2-page book.
        let mut total: usize = self.undo_stack.iter().map(estimate_doc_bytes).sum();
        while self.undo_stack.len() > 1
            && (total > crate::UNDO_BUDGET_BYTES || self.undo_stack.len() > crate::UNDO_MAX) {
            let removed = self.undo_stack.remove(0);
            total = total.saturating_sub(estimate_doc_bytes(&removed));
        }
        self.redo_stack.clear();
    }

    pub fn undo(&mut self) -> bool {
        let Some(prev) = self.undo_stack.pop() else { return false; };
        let current = std::mem::replace(&mut self.doc, prev);
        self.diff_invalidate(&current);
        self.redo_stack.push(current);
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(next) = self.redo_stack.pop() else { return false; };
        let current = std::mem::replace(&mut self.doc, next);
        self.diff_invalidate(&current);
        self.undo_stack.push(current);
        true
    }

    pub fn can_undo(&self) -> bool { !self.undo_stack.is_empty() }
    pub fn can_redo(&self) -> bool { !self.redo_stack.is_empty() }

    pub fn reset_undo(&mut self) {
        self.undo_stack.clear();
        self.redo_stack.clear();
    }

    // -----------------------------------------------------------------------
    // Page settings
    // -----------------------------------------------------------------------

    pub fn get_page_size_mm(&self) -> String {
        serde_json::to_string(&self.doc.page_size).unwrap_or_default()
    }

    pub fn get_bleed_mm(&self) -> f32 { self.doc.bleed_mm }
    pub fn get_safe_zone_mm(&self) -> f32 { self.doc.safe_zone_mm }
    pub fn get_spine_mm_per_page(&self) -> f32 { self.doc.spine_mm_per_page }
    pub fn get_spine_min_mm(&self) -> f32 { self.doc.spine_min_mm }
    pub fn get_print_dpi(&self) -> f32 { self.doc.print_dpi }

    pub fn set_page_settings(
        &mut self,
        width_mm: f32,
        height_mm: f32,
        bleed_mm: f32,
        safe_zone_mm: f32,
        spine_mm_per_page: f32,
        spine_min_mm: f32,
        print_dpi: f32,
    ) {
        self.doc.page_size.width_mm  = width_mm.max(1.0);
        self.doc.page_size.height_mm = height_mm.max(1.0);
        self.doc.bleed_mm            = bleed_mm.max(0.0);
        self.doc.safe_zone_mm        = safe_zone_mm.max(0.0);
        self.doc.spine_mm_per_page   = spine_mm_per_page.max(0.0);
        self.doc.spine_min_mm        = spine_min_mm.max(0.0);
        self.doc.print_dpi           = print_dpi.clamp(72.0, 1200.0);
        self.full_invalidate();
    }
}

/// Cheap upper-bound estimate of a document's retained memory, used to bound the
/// undo history by bytes instead of a fixed snapshot count. Counts collection
/// sizes rather than serializing — undo snapshots happen per edit, not per frame.
fn estimate_doc_bytes(doc: &crate::page::PhotobookDocument) -> usize {
    let mut bytes = 4096usize;
    for s in &doc.spreads {
        bytes += 512;
        bytes += s.layout.faces.len() * 512;
        bytes += s.layout.edges.len() * 128;
        bytes += s.text_elements.len() * 256;
        bytes += s.bg_images.len() * 256;
    }
    bytes
}

/// Prepare one photo placement of a PDF export (a `PrepTask` from
/// `pdf_export_tasks`, as JSON) from the photo's encoded bytes: decode at the
/// needed scale, crop, resample, convert to sRGB and encode. Runs in
/// preparation workers in parallel; the result goes to `pdf_stage_prepared`.
/// Empty when this photo has to be prepared by the exporting worker itself.
#[wasm_bindgen]
pub fn pdf_prepare_task(task_json: &str, bytes: &[u8]) -> Vec<u8> {
    crate::pdf::prepare_task(task_json, bytes)
}
