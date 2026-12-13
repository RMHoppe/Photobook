//! WASM export: frontal face detection for auto-layout (rustface / SeetaFace).
//!
//! Runs inside `face-worker.ts`; the ~1.2 MB model is fetched lazily from
//! `web/models/` and handed to the constructor, so it never bloats the main
//! WASM binary. Results are normalised to the input image (0..1) so they stay
//! valid for any resolution of the same photo.

use rustface::{Detector, ImageData};
use serde::Serialize;
use crate::auto_layout::FaceBox;
use std::io::Cursor;
use wasm_bindgen::prelude::*;

/// Smallest face searched for, in pixels of the image passed to `detect`.
const MIN_FACE_PX: u32 = 20;
/// SeetaFace classifier score cut-off (the upstream example's value).
const SCORE_THRESH: f64 = 2.0;
const PYRAMID_SCALE: f32 = 0.8;
const WINDOW_STEP: u32 = 4;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct DetectedFace {
    /// Normalised to the image (0..1); serialised flat as `{x, y, w, h, score}`.
    #[serde(flatten)]
    pub rect: FaceBox,
    pub score: f32,
}

#[wasm_bindgen]
pub struct FaceDetector {
    inner: Box<dyn Detector>,
}

#[wasm_bindgen]
impl FaceDetector {
    /// Build a detector from the raw SeetaFace model bytes.
    #[wasm_bindgen(constructor)]
    pub fn new(model: &[u8]) -> Result<FaceDetector, JsError> {
        FaceDetector::from_model(model).map_err(|e| JsError::new(&e))
    }

    /// Detect faces in an RGBA buffer (as returned by `getImageData`).
    /// Returns JSON `[{x,y,w,h,score}]`, coordinates normalised to the image.
    pub fn detect_rgba(&mut self, rgba: &[u8], width: u32, height: u32) -> String {
        let faces = self.detect_rgba_impl(rgba, width, height);
        serde_json::to_string(&faces).unwrap_or_else(|_| "[]".into())
    }
}

impl FaceDetector {
    pub(crate) fn from_model(model: &[u8]) -> Result<FaceDetector, String> {
        let model = rustface::read_model(Cursor::new(model))
            .map_err(|e| format!("invalid face model: {e}"))?;
        let mut inner = rustface::create_detector_with_model(model);
        inner.set_min_face_size(MIN_FACE_PX);
        inner.set_score_thresh(SCORE_THRESH);
        inner.set_pyramid_scale_factor(PYRAMID_SCALE);
        inner.set_slide_window_step(WINDOW_STEP, WINDOW_STEP);
        Ok(FaceDetector { inner })
    }

    pub(crate) fn detect_rgba_impl(&mut self, rgba: &[u8], width: u32, height: u32) -> Vec<DetectedFace> {
        let n = width as usize * height as usize;
        if width < MIN_FACE_PX || height < MIN_FACE_PX || rgba.len() < n * 4 {
            return Vec::new();
        }
        // BT.601 luma in fixed point.
        let gray: Vec<u8> = rgba
            .chunks_exact(4)
            .take(n)
            .map(|p| ((77 * p[0] as u32 + 150 * p[1] as u32 + 29 * p[2] as u32) >> 8) as u8)
            .collect();
        self.detect_gray(&gray, width, height)
    }

    pub(crate) fn detect_gray(&mut self, gray: &[u8], width: u32, height: u32) -> Vec<DetectedFace> {
        let (fw, fh) = (width as f32, height as f32);
        let mut faces: Vec<DetectedFace> = self
            .inner
            .detect(&ImageData::new(gray, width, height))
            .into_iter()
            .map(|f| {
                let b = f.bbox();
                // Clamp to the image — boxes near the border can overhang.
                let x0 = (b.x() as f32).max(0.0);
                let y0 = (b.y() as f32).max(0.0);
                let x1 = (b.x() as f32 + b.width() as f32).min(fw);
                let y1 = (b.y() as f32 + b.height() as f32).min(fh);
                DetectedFace {
                    rect: FaceBox::new(x0 / fw, y0 / fh, (x1 - x0).max(0.0) / fw, (y1 - y0).max(0.0) / fh),
                    score: f.score() as f32,
                }
            })
            .filter(|f| f.rect.w > 0.0 && f.rect.h > 0.0)
            .collect();
        faces.sort_by(|a, b| b.score.total_cmp(&a.score));
        faces
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODEL: &[u8] = include_bytes!("../../../web/models/seeta_fd_frontal_v1.0.bin");
    /// Crop of the 1927 Solvay Conference photo (public domain) as shipped in
    /// rustface's test assets: 420×170 px, ~12 frontal faces of 20–25 px —
    /// right at the detector minimum, so only about half are found.
    const SOLVAY: &[u8] = include_bytes!("../tests/fixtures/solvay_crop.jpg");

    fn rgba_of(jpeg: &[u8]) -> (Vec<u8>, u32, u32) {
        let img = image::load_from_memory(jpeg).unwrap().to_rgba8();
        let (w, h) = img.dimensions();
        (img.into_raw(), w, h)
    }

    #[test]
    fn detected_face_serialises_flat() {
        let f = DetectedFace { rect: FaceBox::new(0.25, 0.5, 0.125, 0.0625), score: 3.0 };
        assert_eq!(serde_json::to_string(&f).unwrap(), r#"{"x":0.25,"y":0.5,"w":0.125,"h":0.0625,"score":3.0}"#);
    }

    #[test]
    fn detects_faces_in_group_photo() {
        let mut det = FaceDetector::from_model(MODEL).unwrap();
        let (rgba, w, h) = rgba_of(SOLVAY);
        let t = std::time::Instant::now();
        let faces = det.detect_rgba_impl(&rgba, w, h);
        eprintln!("{} faces in {:?}", faces.len(), t.elapsed());
        assert!(faces.len() >= 5, "found only {} faces", faces.len());
        for f in &faces {
            assert!(f.rect.x >= 0.0 && f.rect.y >= 0.0 && f.rect.right() <= 1.0 + 1e-6 && f.rect.bottom() <= 1.0 + 1e-6);
            // Faces in this crop are small: well under a fifth of the width.
            assert!(f.rect.w < 0.2, "{f:?}");
        }
    }

    #[test]
    fn blank_and_tiny_images_have_no_faces() {
        let mut det = FaceDetector::from_model(MODEL).unwrap();
        assert!(det.detect_rgba_impl(&vec![128u8; 64 * 64 * 4], 64, 64).is_empty());
        assert!(det.detect_rgba_impl(&[0u8; 10 * 10 * 4], 10, 10).is_empty());
        // Short buffer is rejected rather than panicking.
        assert!(det.detect_rgba_impl(&[0u8; 16], 64, 64).is_empty());
    }

    #[test]
    fn rejects_garbage_model() {
        assert!(FaceDetector::from_model(&[1, 2, 3]).is_err());
    }
}
