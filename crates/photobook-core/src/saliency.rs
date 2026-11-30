//! WASM export: the photo's main subject as a box, from a saliency map.
//!
//! Complements face detection for auto-layout framing: landscapes, objects,
//! pets and people seen from the side have no frontal face, but usually stand
//! out from their surroundings. Runs inside `face-worker.ts` on the same
//! bitmap the face detector gets; needs no model.
//!
//! Saliency = mean of two cheap, complementary cues on a 64×64 resample,
//! weighted by a mild centre prior (photographers frame towards the middle):
//! - **Spectral residual** (Hou & Zhang, 2007) on luma: the part of the log
//!   amplitude spectrum that deviates from its local average marks
//!   "unexpected" structure — edges and texture that stand out.
//! - **Colour contrast** (Achanta et al., 2009): distance of each (blurred)
//!   pixel from the image's mean colour — the red jacket on a grey street.
//!
//! The subject box spans the central `SUBJECT_MASS` of the squared saliency
//! mass along each axis.

use serde::Serialize;
use wasm_bindgen::prelude::*;

/// Resample size (a power of two, for the FFT).
const GRID: usize = 64;
/// Fraction of the saliency mass the subject box spans on each axis.
const SUBJECT_MASS: f32 = 0.7;
/// Gaussian σ (grid cells) smoothing the spectral-residual map.
const SR_BLUR_SIGMA: f32 = 2.5;
/// Centre prior: weight = 1 − CENTRE_PRIOR · (1 − gaussian(σ = CENTRE_SIGMA)).
const CENTRE_PRIOR: f32 = 0.5;
const CENTRE_SIGMA: f32 = 0.35;
/// Luma standard deviation below which a photo is "flat" (no subject).
const MIN_LUMA_STD: f32 = 0.01;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct SubjectBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// Find the main subject in an RGBA buffer (as returned by `getImageData`).
/// Returns JSON `{x,y,w,h}` normalised to the image, or `null` when the photo
/// has no distinct subject (flat or too small).
#[wasm_bindgen]
pub fn detect_subject_rgba(rgba: &[u8], width: u32, height: u32) -> String {
    match subject_box(rgba, width, height) {
        Some(b) => serde_json::to_string(&b).unwrap_or_else(|_| "null".into()),
        None => "null".into(),
    }
}

pub(crate) fn subject_box(rgba: &[u8], width: u32, height: u32) -> Option<SubjectBox> {
    let map = saliency_map(rgba, width as usize, height as usize)?;
    let mut col = [0.0f32; GRID];
    let mut row = [0.0f32; GRID];
    for y in 0..GRID {
        for x in 0..GRID {
            let s = map[y * GRID + x];
            let m = s * s;
            col[x] += m;
            row[y] += m;
        }
    }
    let (x0, x1) = mass_span(&col)?;
    let (y0, y1) = mass_span(&row)?;
    let g = GRID as f32;
    Some(SubjectBox { x: x0 / g, y: y0 / g, w: (x1 - x0) / g, h: (y1 - y0) / g })
}

/// Interval (in grid cells, fractional) holding the central `SUBJECT_MASS`
/// of `mass`.
fn mass_span(mass: &[f32]) -> Option<(f32, f32)> {
    let total: f32 = mass.iter().sum();
    if total <= 1e-12 { return None; }
    let tail = (1.0 - SUBJECT_MASS) * 0.5 * total;
    let at = |target: f32| -> f32 {
        let mut acc = 0.0;
        for (i, &m) in mass.iter().enumerate() {
            if acc + m >= target && m > 0.0 {
                return i as f32 + (target - acc) / m;
            }
            acc += m;
        }
        mass.len() as f32
    };
    let (lo, hi) = (at(tail), at(total - tail));
    (hi > lo).then_some((lo, hi))
}

/// Combined, centre-weighted saliency on a GRID×GRID resample, 0..1.
fn saliency_map(rgba: &[u8], w: usize, h: usize) -> Option<Vec<f32>> {
    if w < 8 || h < 8 || rgba.len() < w * h * 4 { return None; }
    let n = GRID * GRID;

    // Area-average resample into luma and two opponent colour channels.
    let (mut lum, mut ca, mut cb) = (vec![0.0f32; n], vec![0.0f32; n], vec![0.0f32; n]);
    for gy in 0..GRID {
        let sy0 = gy * h / GRID;
        let sy1 = ((gy + 1) * h / GRID).max(sy0 + 1);
        for gx in 0..GRID {
            let sx0 = gx * w / GRID;
            let sx1 = ((gx + 1) * w / GRID).max(sx0 + 1);
            let (mut r, mut g, mut b) = (0u32, 0u32, 0u32);
            for sy in sy0..sy1 {
                for p in rgba[(sy * w + sx0) * 4..(sy * w + sx1) * 4].chunks_exact(4) {
                    r += p[0] as u32;
                    g += p[1] as u32;
                    b += p[2] as u32;
                }
            }
            let cnt = ((sy1 - sy0) * (sx1 - sx0)) as f32 * 255.0;
            let (r, g, b) = (r as f32 / cnt, g as f32 / cnt, b as f32 / cnt);
            let i = gy * GRID + gx;
            lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
            ca[i] = r - g;
            cb[i] = 0.5 * (r + g) - b;
        }
    }

    let mean = lum.iter().sum::<f32>() / n as f32;
    let var = lum.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / n as f32;
    if var.sqrt() < MIN_LUMA_STD { return None; }

    let mut sr = spectral_residual(&lum);
    gaussian_blur(&mut sr, SR_BLUR_SIGMA);
    normalise(&mut sr);

    // Colour contrast on a lightly blurred image.
    for ch in [&mut lum, &mut ca, &mut cb] { gaussian_blur(ch, 1.0); }
    let mean = |v: &[f32]| v.iter().sum::<f32>() / n as f32;
    let (ml, ma, mb) = (mean(&lum), mean(&ca), mean(&cb));
    let mut cc: Vec<f32> = (0..n).map(|i| {
        let (dl, da, db) = (lum[i] - ml, ca[i] - ma, cb[i] - mb);
        (dl * dl + da * da + db * db).sqrt()
    }).collect();
    normalise(&mut cc);

    let g = GRID as f32;
    let two_s2 = 2.0 * CENTRE_SIGMA * CENTRE_SIGMA;
    let mut out: Vec<f32> = (0..n).map(|i| {
        let dx = ((i % GRID) as f32 + 0.5) / g - 0.5;
        let dy = ((i / GRID) as f32 + 0.5) / g - 0.5;
        let prior = 1.0 - CENTRE_PRIOR * (1.0 - (-(dx * dx + dy * dy) / two_s2).exp());
        0.5 * (sr[i] + cc[i]) * prior
    }).collect();
    normalise(&mut out);
    Some(out)
}

/// Spectral-residual saliency of a GRID×GRID image (unnormalised).
fn spectral_residual(img: &[f32]) -> Vec<f32> {
    let n = GRID * GRID;
    let mut re: Vec<f32> = img.to_vec();
    let mut im = vec![0.0f32; n];
    fft2d(&mut re, &mut im, false);

    let log_amp: Vec<f32> = (0..n).map(|i| (re[i].hypot(im[i]) + 1e-6).ln()).collect();
    // 3×3 mean of the log amplitude (wrapping — the spectrum is periodic).
    let mut avg = vec![0.0f32; n];
    for y in 0..GRID {
        for x in 0..GRID {
            let mut s = 0.0;
            for dy in [GRID - 1, 0, 1] {
                for dx in [GRID - 1, 0, 1] {
                    s += log_amp[((y + dy) % GRID) * GRID + (x + dx) % GRID];
                }
            }
            avg[y * GRID + x] = s / 9.0;
        }
    }
    // exp(residual) with the original phase.
    for i in 0..n {
        let amp = re[i].hypot(im[i]);
        let k = if amp > 1e-12 { (log_amp[i] - avg[i]).exp() / amp } else { 0.0 };
        re[i] *= k;
        im[i] *= k;
    }
    fft2d(&mut re, &mut im, true);
    (0..n).map(|i| re[i] * re[i] + im[i] * im[i]).collect()
}

fn normalise(v: &mut [f32]) {
    let max = v.iter().copied().fold(0.0f32, f32::max);
    if max > 0.0 { for x in v { *x /= max; } }
}

/// Separable Gaussian blur of a GRID×GRID map (edges clamped).
fn gaussian_blur(v: &mut [f32], sigma: f32) {
    let r = (sigma * 2.5).ceil() as isize;
    let kernel: Vec<f32> = (-r..=r).map(|i| (-(i * i) as f32 / (2.0 * sigma * sigma)).exp()).collect();
    let ksum: f32 = kernel.iter().sum();
    let g = GRID as isize;
    let mut tmp = vec![0.0f32; v.len()];
    for y in 0..g {
        for x in 0..g {
            tmp[(y * g + x) as usize] = (-r..=r).map(|i| {
                v[(y * g + (x + i).clamp(0, g - 1)) as usize] * kernel[(i + r) as usize]
            }).sum::<f32>() / ksum;
        }
    }
    for y in 0..g {
        for x in 0..g {
            v[(y * g + x) as usize] = (-r..=r).map(|i| {
                tmp[((y + i).clamp(0, g - 1) * g + x) as usize] * kernel[(i + r) as usize]
            }).sum::<f32>() / ksum;
        }
    }
}

/// In-place 2-D FFT of a GRID×GRID complex image (rows, then columns).
fn fft2d(re: &mut [f32], im: &mut [f32], inverse: bool) {
    let (mut rr, mut ri) = ([0.0f32; GRID], [0.0f32; GRID]);
    for y in 0..GRID {
        let row = y * GRID..(y + 1) * GRID;
        rr.copy_from_slice(&re[row.clone()]);
        ri.copy_from_slice(&im[row.clone()]);
        fft(&mut rr, &mut ri, inverse);
        re[row.clone()].copy_from_slice(&rr);
        im[row].copy_from_slice(&ri);
    }
    for x in 0..GRID {
        for y in 0..GRID { rr[y] = re[y * GRID + x]; ri[y] = im[y * GRID + x]; }
        fft(&mut rr, &mut ri, inverse);
        for y in 0..GRID { re[y * GRID + x] = rr[y]; im[y * GRID + x] = ri[y]; }
    }
}

/// Iterative radix-2 FFT. The inverse is scaled by 1/n.
fn fft(re: &mut [f32], im: &mut [f32], inverse: bool) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 { j ^= bit; bit >>= 1; }
        j |= bit;
        if i < j { re.swap(i, j); im.swap(i, j); }
    }
    let sign = if inverse { 1.0 } else { -1.0 };
    let mut len = 2;
    while len <= n {
        let ang = sign * 2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let (tr, ti) = (re[b] * cr - im[b] * ci, re[b] * ci + im[b] * cr);
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                (cr, ci) = (cr * wr - ci * wi, cr * wi + ci * wr);
            }
        }
        len <<= 1;
    }
    if inverse {
        let k = 1.0 / n as f32;
        for v in re.iter_mut().chain(im.iter_mut()) { *v *= k; }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mid-grey canvas with mild horizontal shading and a `size`-px square of
    /// `rgb` centred at (cx, cy) (normalised).
    fn scene(w: usize, h: usize, cx: f32, cy: f32, size: usize, rgb: [u8; 3]) -> Vec<u8> {
        let mut px = Vec::with_capacity(w * h * 4);
        let (x0, y0) = ((cx * w as f32) as usize - size / 2, (cy * h as f32) as usize - size / 2);
        for y in 0..h {
            for x in 0..w {
                let inside = (x0..x0 + size).contains(&x) && (y0..y0 + size).contains(&y);
                let bg = 110 + (x * 30 / w) as u8;
                let [r, g, b] = if inside { rgb } else { [bg, bg, bg] };
                px.extend_from_slice(&[r, g, b, 255]);
            }
        }
        px
    }

    fn contains(b: &SubjectBox, x: f32, y: f32) -> bool {
        b.x <= x && x <= b.x + b.w && b.y <= y && y <= b.y + b.h
    }

    #[test]
    fn finds_off_centre_subject() {
        let (w, h) = (480, 320);
        let img = scene(w, h, 0.78, 0.3, 40, [220, 40, 30]);
        let b = subject_box(&img, w as u32, h as u32).expect("subject");
        assert!(contains(&b, 0.78, 0.3), "{b:?}");
        assert!(b.w < 0.4 && b.h < 0.5, "box too loose: {b:?}");
        // A subject on the other side moves the box with it.
        let img = scene(w, h, 0.2, 0.7, 40, [30, 60, 220]);
        let b = subject_box(&img, w as u32, h as u32).expect("subject");
        assert!(contains(&b, 0.2, 0.7), "{b:?}");
    }

    #[test]
    fn flat_and_tiny_images_have_no_subject() {
        assert!(subject_box(&vec![128u8; 100 * 80 * 4], 100, 80).is_none());
        assert!(subject_box(&[0u8; 4 * 4 * 4], 4, 4).is_none());
        assert!(subject_box(&[0u8; 16], 64, 64).is_none());
    }

    #[test]
    fn fft_round_trips() {
        let mut re: Vec<f32> = (0..GRID * GRID).map(|i| ((i * 37) % 101) as f32 / 101.0).collect();
        let orig = re.clone();
        let mut im = vec![0.0; GRID * GRID];
        fft2d(&mut re, &mut im, false);
        fft2d(&mut re, &mut im, true);
        for (a, b) in re.iter().zip(&orig) { assert!((a - b).abs() < 1e-4); }
    }
}
