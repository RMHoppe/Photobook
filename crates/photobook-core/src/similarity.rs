//! Near-duplicate detection: which photos are the same shot or the same
//! burst, and which one of each series is the best.
//!
//! Three pieces, all pure and cheap enough for a whole folder:
//! - [`fingerprint`] — a photo's visual signature from any small rendition
//!   (the EXIF preview or a decoded proxy): a 16×16 Oklab thumbnail, a DCT
//!   perceptual hash (pHash) and the aspect.
//!   EXIF previews are stored unrotated and, for non-4:3 photos, letterboxed,
//!   so the caller passes the orientation and the main image's aspect and
//!   the sampler crops and rotates; every rendition of a photo then gives
//!   (almost) the same signature.
//! - [`quality`] — sharpness and clipping of one rendition, to pick the best
//!   photo of a series (only compared within a group, so absolute values
//!   don't matter).
//! - [`group_similar`] — clusters photos in capture order: a photo joins a
//!   recent group when it is close to one of its members *and* to the
//!   group's first photo, so a slow pan cannot chain into one long group.
//!
//! The distance compares the thumbnails at the best small shift, over the
//! best-matching 70 % of the overlap, after evening out exposure. That keeps
//! the pan, the auto-exposure change and the person walking through between
//! two shots of a burst from splitting it, which global hashes (pHash, dHash)
//! did on real photos. The pHash only confirms "identical". [`SimilarityLevel`]
//! picks the threshold; they were tuned on a real 733-photo phone library
//! with the ignored `eval_similarity` test (contact sheets of the groups).

use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

/// Visual signature of one photo.
#[derive(Clone, Debug, PartialEq)]
pub struct Fingerprint {
    pub phash: u64,
    /// CN×CN Oklab thumbnail, row-major, as displayed.
    pub colour: Vec<[f32; 3]>,
    /// Displayed width / height.
    pub aspect: f32,
}

/// Wire form: hashes as hex (u64 doesn't fit a JS number), colour quantised.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FingerprintJson {
    pub p: String,
    /// CN² × (L, a, b) bytes as hex.
    pub c: String,
    pub a: f32,
}

impl Fingerprint {
    pub fn to_json(&self) -> FingerprintJson {
        let mut c = String::with_capacity(CN * CN * 6);
        for [l, a, b] in &self.colour {
            for v in [*l, *a + 0.5, *b + 0.5] {
                c.push_str(&format!("{:02x}", (v.clamp(0.0, 1.0) * 255.0).round() as u8));
            }
        }
        FingerprintJson { p: format!("{:016x}", self.phash), c, a: self.aspect }
    }

    pub fn from_json(j: &FingerprintJson) -> Option<Fingerprint> {
        let phash = u64::from_str_radix(&j.p, 16).ok()?;
        if j.c.len() != CN * CN * 6 { return None; }
        let mut colour = vec![[0.0f32; 3]; CN * CN];
        for (i, cell) in colour.iter_mut().enumerate() {
            for (k, v) in cell.iter_mut().enumerate() {
                let at = (i * 3 + k) * 2;
                let byte = u8::from_str_radix(j.c.get(at..at + 2)?, 16).ok()? as f32 / 255.0;
                *v = if k == 0 { byte } else { byte - 0.5 };
            }
        }
        Some(Fingerprint { phash, colour, aspect: j.a })
    }
}

/// How alike two photos must be to count as one series.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SimilarityLevel {
    /// The same shot: copies, re-exports, light edits.
    Identical,
    /// A burst or a repeat of the same framing.
    Similar,
    /// The same scene from about the same spot.
    Series,
}

impl SimilarityLevel {
    /// Upper bound of [`distance`] (Oklab ΔE) for one pair. On the tuning
    /// library, re-saves and copies stay below 0.01, shots of one burst or
    /// one framing at 0.01–0.055, the same scene re-framed up to ~0.085 and
    /// different scenes above ~0.09.
    fn threshold(self) -> f32 {
        match self {
            SimilarityLevel::Identical => 0.015,
            SimilarityLevel::Similar => 0.055,
            SimilarityLevel::Series => 0.085,
        }
    }

    /// [`distance`] at this level, exact up to `limit` (anything above it
    /// only means "too far").
    fn distance(self, a: &Fingerprint, b: &Fingerprint, limit: f32) -> f32 {
        // Copies also share their exact structure (pHash bits).
        if self == SimilarityLevel::Identical && (a.phash ^ b.phash).count_ones() > MAX_IDENTICAL_BITS { return f32::INFINITY; }
        distance_within(a, b, limit)
    }
}

/// Most pHash bits two copies of one shot may differ in.
const MAX_IDENTICAL_BITS: u32 = 10;
/// Photos whose aspects differ by more than this factor never match.
const MAX_ASPECT_RATIO: f32 = 1.08;
/// A photo may be this much further from the group's first photo than the
/// pair threshold (it must be within the threshold of *some* member).
const LEAD_SLACK: f32 = 1.3;
/// A group stays open for this long after its latest photo…
const MAX_GAP_MS: f64 = 10.0 * 60_000.0;
/// …and at most this many photos (bounds the work in a dense shoot)…
const MAX_OPEN_PHOTOS: usize = 30;
/// …or, for photos without a capture time, this many photos.
const MAX_GAP_PHOTOS: usize = 12;

/// Visual distance of two photos ([`shifted_distance`]), infinite when the
/// aspects differ. Used by the tests and the tuning eval.
#[cfg(test)]
pub fn distance(a: &Fingerprint, b: &Fingerprint) -> f32 {
    distance_within(a, b, f32::INFINITY)
}

/// [`distance`], skipping the shift search when the unshifted distance is
/// already far beyond `limit` (a small shift never gains that much).
fn distance_within(a: &Fingerprint, b: &Fingerprint, limit: f32) -> f32 {
    let ar = (a.aspect / b.aspect).max(b.aspect / a.aspect);
    if !ar.is_finite() || ar > MAX_ASPECT_RATIO { return f32::INFINITY; }
    shifted_distance(a, b, PREFILTER * limit)
}

/// The unshifted distance at which [`distance_within`] gives up, as a
/// multiple of its limit. On the tuning library no pair that matched at any
/// level was this far apart unshifted.
const PREFILTER: f32 = 2.5;

/// Side of the colour thumbnail.
const CN: usize = 16;
/// Largest shift (thumbnail cells) tried when matching two thumbnails.
const MAX_SHIFT: i32 = 3;
/// Share of the overlap that has to match (the rest may differ freely).
const KEEP_CELLS: f32 = 0.7;
/// Weight of the plain mean, the floor under the trimmed one.
const FULL_WEIGHT: f32 = 0.5;

/// Mean Oklab ΔE between the thumbnails at the best relative shift (up to
/// MAX_SHIFT cells each way, over the overlap), after matching the mean
/// lightness of the overlap — tolerates the small pan and auto-exposure
/// changes between two shots of a burst.
pub(crate) fn shifted_distance(a: &Fingerprint, b: &Fingerprint, give_up: f32) -> f32 {
    // Descend from no shift to the best neighbouring shift until none is
    // better (the landscape is smooth for photos): ~15 of the 49 shifts.
    let side = (2 * MAX_SHIFT + 1) as usize;
    let mut memo = [f32::NAN; 49];
    let mut diffs = Vec::with_capacity(CN * CN);
    let mut at = |dx: i32, dy: i32, diffs: &mut Vec<f32>| -> f32 {
        let k = (dy + MAX_SHIFT) as usize * side + (dx + MAX_SHIFT) as usize;
        if memo[k].is_nan() { memo[k] = distance_at(a, b, dx, dy, diffs); }
        memo[k]
    };
    let (mut cx, mut cy) = (0i32, 0i32);
    let mut best = at(0, 0, &mut diffs);
    if best > give_up { return best; }
    loop {
        let mut next = None;
        for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)] {
            let (x, y) = (cx + dx, cy + dy);
            if x.abs() > MAX_SHIFT || y.abs() > MAX_SHIFT { continue; }
            let d = at(x, y, &mut diffs);
            if d < best { best = d; next = Some((x, y)); }
        }
        match next {
            Some((x, y)) => { cx = x; cy = y; }
            None => return best,
        }
    }
}

/// [`shifted_distance`] at one shift of `b` against `a` (thumbnail cells).
fn distance_at(a: &Fingerprint, b: &Fingerprint, dx: i32, dy: i32, diffs: &mut Vec<f32>) -> f32 {
    let n = CN as i32;
    let (x0, x1) = (0.max(-dx), n.min(n - dx));
    let (y0, y1) = (0.max(-dy), n.min(n - dy));
    let cells = ((x1 - x0) * (y1 - y0)) as f32;
    let mut dl_mean = 0.0;
    for y in y0..y1 {
        for x in x0..x1 {
            dl_mean += a.colour[(y * n + x) as usize][0] - b.colour[((y + dy) * n + x + dx) as usize][0];
        }
    }
    dl_mean /= cells;
    diffs.clear();
    for y in y0..y1 {
        for x in x0..x1 {
            let (p, q) = (a.colour[(y * n + x) as usize], b.colour[((y + dy) * n + x + dx) as usize]);
            let (dl, da, db) = (p[0] - q[0] - dl_mean, p[1] - q[1], p[2] - q[2]);
            diffs.push((dl * dl + da * da + db * db).sqrt());
        }
    }
    // Mean of the best KEEP_CELLS: someone walking through the frame or a
    // finger over the lens changes only part of it. The plain mean still
    // counts a little, so a large change (a person in front of the view) is
    // not ignored altogether.
    let keep = ((diffs.len() as f32 * KEEP_CELLS) as usize).max(1);
    let full = diffs.iter().sum::<f32>() / diffs.len() as f32;
    diffs.select_nth_unstable_by(keep - 1, f32::total_cmp);
    let trimmed = diffs[..keep].iter().sum::<f32>() / keep as f32;
    // A shift costs a little, so an aligned match wins ties.
    trimmed.max(FULL_WEIGHT * full) + 0.002 * (dx.abs() + dy.abs()) as f32 + 0.5 * dl_mean.abs()
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

/// A rendition of a photo, with what is needed to show it upright.
struct Source<'a> {
    rgba: &'a [u8],
    w: usize,
    h: usize,
    /// EXIF orientation 1–8 (1 = already upright).
    orientation: u8,
    /// Crop of the stored pixels (x0, y0, x1, y1) that holds the photo.
    crop: (f32, f32, f32, f32),
}

impl<'a> Source<'a> {
    /// `aspect` = the main image's stored width / height, to cut off the
    /// letterbox bars of an EXIF preview (None = use all pixels).
    fn new(rgba: &'a [u8], w: u32, h: u32, orientation: u8, aspect: Option<f32>) -> Option<Source<'a>> {
        let (w, h) = (w as usize, h as usize);
        if w < 4 || h < 4 || rgba.len() < w * h * 4 { return None; }
        let (fw, fh) = (w as f32, h as f32);
        let crop = match aspect.filter(|a| a.is_finite() && *a > 0.0) {
            Some(a) if fw / fh > a * 1.02 => { let cw = fh * a; ((fw - cw) / 2.0, 0.0, (fw + cw) / 2.0, fh) }
            Some(a) if fw / fh < a / 1.02 => { let ch = fw / a; (0.0, (fh - ch) / 2.0, fw, (fh + ch) / 2.0) }
            _ => (0.0, 0.0, fw, fh),
        };
        Some(Source { rgba, w, h, orientation: if (1..=8).contains(&orientation) { orientation } else { 1 }, crop })
    }

    /// Displayed width / height.
    fn aspect(&self) -> f32 {
        let a = (self.crop.2 - self.crop.0) / (self.crop.3 - self.crop.1);
        if self.orientation >= 5 { 1.0 / a } else { a }
    }

    /// Displayed (u, v) in 0..1 → stored (u, v) in 0..1 within the crop.
    fn to_stored(&self, u: f32, v: f32) -> (f32, f32) {
        match self.orientation {
            2 => (1.0 - u, v),
            3 => (1.0 - u, 1.0 - v),
            4 => (u, 1.0 - v),
            5 => (v, u),
            6 => (v, 1.0 - u),
            7 => (1.0 - v, 1.0 - u),
            8 => (1.0 - v, u),
            _ => (u, v),
        }
    }

    /// Area-averaged sRGB (0..1, gamma-encoded) on a gw × gh displayed grid.
    fn grid(&self, gw: usize, gh: usize) -> Vec<[f32; 3]> {
        let (x0, y0, x1, y1) = self.crop;
        let mut out = Vec::with_capacity(gw * gh);
        for gy in 0..gh {
            for gx in 0..gw {
                let (u0, v0) = self.to_stored(gx as f32 / gw as f32, gy as f32 / gh as f32);
                let (u1, v1) = self.to_stored((gx + 1) as f32 / gw as f32, (gy + 1) as f32 / gh as f32);
                let (ua, ub) = (u0.min(u1), u0.max(u1));
                let (va, vb) = (v0.min(v1), v0.max(v1));
                let sx0 = (x0 + ua * (x1 - x0)).floor() as usize;
                let sx1 = ((x0 + ub * (x1 - x0)).ceil() as usize).clamp(sx0 + 1, self.w);
                let sy0 = (y0 + va * (y1 - y0)).floor() as usize;
                let sy1 = ((y0 + vb * (y1 - y0)).ceil() as usize).clamp(sy0 + 1, self.h);
                let (sx0, sy0) = (sx0.min(self.w - 1), sy0.min(self.h - 1));
                let mut acc = [0u32; 3];
                for y in sy0..sy1 {
                    let row = &self.rgba[(y * self.w + sx0) * 4..(y * self.w + sx1) * 4];
                    for px in row.chunks_exact(4) {
                        acc[0] += px[0] as u32;
                        acc[1] += px[1] as u32;
                        acc[2] += px[2] as u32;
                    }
                }
                let n = ((sx1 - sx0) * (sy1 - sy0)) as f32 * 255.0;
                out.push([acc[0] as f32 / n, acc[1] as f32 / n, acc[2] as f32 / n]);
            }
        }
        out
    }
}

fn luma(c: &[f32; 3]) -> f32 { 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] }

fn srgb_to_linear(v: f32) -> f32 {
    if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
}

fn oklab(c: &[f32; 3]) -> [f32; 3] {
    let (r, g, b) = (srgb_to_linear(c[0]), srgb_to_linear(c[1]), srgb_to_linear(c[2]));
    let l = (0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b).cbrt();
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
    let s = (0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b).cbrt();
    [
        0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

/// Fingerprint of one rendition (any size ≥ 32 px works; ~160 px is plenty).
pub fn fingerprint(rgba: &[u8], w: u32, h: u32, orientation: u8, aspect: Option<f32>) -> Option<Fingerprint> {
    let src = Source::new(rgba, w, h, orientation, aspect)?;

    // pHash: signs of the low 8×8 DCT coefficients of a 32×32 luma resample,
    // against their median (DC excluded from the median).
    const N: usize = 32;
    let lum: Vec<f32> = src.grid(N, N).iter().map(luma).collect();
    let cos: Vec<f32> = (0..8 * N).map(|i| {
        let (k, n) = (i / N, i % N);
        (std::f32::consts::PI * (2 * n + 1) as f32 * k as f32 / (2 * N) as f32).cos()
    }).collect();
    let mut rows = [[0.0f32; 8]; N]; // DCT along x for each row
    for y in 0..N {
        for k in 0..8 {
            rows[y][k] = (0..N).map(|x| lum[y * N + x] * cos[k * N + x]).sum();
        }
    }
    let mut coef = [0.0f32; 64];
    for v in 0..8 {
        for u in 0..8 {
            coef[v * 8 + u] = (0..N).map(|y| rows[y][u] * cos[v * N + y]).sum();
        }
    }
    let mut ac: Vec<f32> = coef[1..].to_vec();
    ac.sort_by(|a, b| a.total_cmp(b));
    let median = 0.5 * (ac[31] + ac[32]);
    let phash = coef.iter().enumerate().fold(0u64, |h, (i, &c)| if c > median { h | 1 << i } else { h });

    let colour = src.grid(CN, CN).iter().map(oklab).collect();

    Some(Fingerprint { phash, colour, aspect: src.aspect() })
}

/// WASM: fingerprint of an RGBA rendition. `orientation` = EXIF orientation of
/// the pixels as stored (1 for an already-upright bitmap); `aspect` = the main
/// image's stored width / height, to crop an EXIF preview's letterbox
/// (≤ 0 = none). Returns `FingerprintJson`, or `null` for a too-small image.
#[wasm_bindgen]
pub fn image_fingerprint_rgba(rgba: &[u8], width: u32, height: u32, orientation: u8, aspect: f32) -> String {
    let aspect = (aspect > 0.0).then_some(aspect);
    match fingerprint(rgba, width, height, orientation, aspect) {
        Some(fp) => serde_json::to_string(&fp.to_json()).unwrap_or_else(|_| "null".into()),
        None => "null".into(),
    }
}

// ---------------------------------------------------------------------------
// Quality
// ---------------------------------------------------------------------------

/// How good one rendition looks; only compared within a series.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Quality {
    /// Variance of the Laplacian of luma at QUALITY_PX (higher = sharper).
    pub sharpness: f32,
    /// Fraction of pixels crushed to black or blown to white.
    pub clipped: f32,
}

/// Longest side the sharpness is measured at, so every source (proxy,
/// preview) is judged at the same scale.
const QUALITY_PX: usize = 384;

/// Quality of a rendition; `aspect` crops a preview's letterbox as in [`fingerprint`].
pub fn quality(rgba: &[u8], w: u32, h: u32, aspect: Option<f32>) -> Option<Quality> {
    let src = Source::new(rgba, w, h, 1, aspect)?;
    let (cw, ch) = (src.crop.2 - src.crop.0, src.crop.3 - src.crop.1);
    let s = (QUALITY_PX as f32 / cw.max(ch)).min(1.0);
    let (gw, gh) = (((cw * s).round() as usize).max(3), ((ch * s).round() as usize).max(3));
    let lum: Vec<f32> = src.grid(gw, gh).iter().map(luma).collect();
    let (mut sum, mut sum2, mut n) = (0.0f64, 0.0f64, 0usize);
    for y in 1..gh - 1 {
        for x in 1..gw - 1 {
            let i = y * gw + x;
            let l = (lum[i - 1] + lum[i + 1] + lum[i - gw] + lum[i + gw] - 4.0 * lum[i]) as f64;
            sum += l;
            sum2 += l * l;
            n += 1;
        }
    }
    let mean = sum / n as f64;
    let sharpness = (sum2 / n as f64 - mean * mean).max(0.0) as f32;
    let clipped = lum.iter().filter(|&&l| !(0.02..=0.98).contains(&l)).count() as f32 / lum.len() as f32;
    Some(Quality { sharpness, clipped })
}

/// Ranking score: sharper is better, clipping costs (log-sharpness units).
fn quality_score(q: &Quality) -> f32 {
    (q.sharpness.max(1e-9)).ln() - 4.0 * q.clipped
}

/// WASM: `Quality` JSON of an RGBA rendition (`aspect` as for
/// [`image_fingerprint_rgba`]; orientation doesn't matter), or `null`.
#[wasm_bindgen]
pub fn image_quality_rgba(rgba: &[u8], width: u32, height: u32, aspect: f32) -> String {
    match quality(rgba, width, height, (aspect > 0.0).then_some(aspect)) {
        Some(q) => serde_json::to_string(&q).unwrap_or_else(|_| "null".into()),
        None => "null".into(),
    }
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug)]
pub struct SimilarItem {
    pub id: String,
    /// None = not fingerprinted (never grouped).
    pub fp: Option<FingerprintJson>,
    /// Capture time, ms since the epoch.
    #[serde(default)]
    pub t: Option<f64>,
    #[serde(default)]
    pub q: Option<Quality>,
    /// Number of detected faces (more is better when sharpness ties).
    #[serde(default)]
    pub faces: Option<u32>,
}

#[derive(Deserialize, Debug)]
pub struct GroupRequest {
    pub level: SimilarityLevel,
    /// In the order the caller shows them; capture time reorders.
    pub items: Vec<SimilarItem>,
}

/// One series of two or more photos; `ids[0]` is the best one.
#[derive(Serialize, Debug, PartialEq)]
pub struct SimilarGroup {
    pub ids: Vec<String>,
}

struct Pending {
    members: Vec<usize>,
    last_t: Option<f64>,
    last_pos: usize,
}

/// Cluster `items` into series of near-identical photos (singletons left
/// out). Photos are walked in capture order (undated ones keep their given
/// order, after the dated); each joins the open group it matches best.
pub fn group_similar(level: SimilarityLevel, items: &[SimilarItem]) -> Vec<SimilarGroup> {
    let fps: Vec<Option<Fingerprint>> = items.iter().map(|it| it.fp.as_ref().and_then(Fingerprint::from_json)).collect();
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_by(|&a, &b| match (items[a].t, items[b].t) {
        (Some(x), Some(y)) => x.total_cmp(&y).then(a.cmp(&b)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.cmp(&b),
    });

    let thr = level.threshold();
    let mut open: Vec<Pending> = Vec::new();
    let mut done: Vec<Vec<usize>> = Vec::new();
    for (pos, &i) in order.iter().enumerate() {
        let Some(fp) = &fps[i] else { continue };
        let t = items[i].t;
        // Close groups out of reach.
        let (keep, closed): (Vec<Pending>, Vec<Pending>) = open.into_iter().partition(|g| match (g.last_t, t) {
            (Some(a), Some(b)) => b - a <= MAX_GAP_MS && pos - g.last_pos <= MAX_OPEN_PHOTOS,
            _ => pos - g.last_pos <= MAX_GAP_PHOTOS,
        });
        done.extend(closed.into_iter().map(|g| g.members));
        open = keep;

        let mut best: Option<(usize, f32)> = None;
        for (gi, g) in open.iter().enumerate() {
            let lead = fps[g.members[0]].as_ref().unwrap();
            let to_lead = level.distance(fp, lead, thr * LEAD_SLACK);
            if to_lead > thr * LEAD_SLACK { continue; }
            let d = g.members[1..].iter().map(|&m| level.distance(fp, fps[m].as_ref().unwrap(), thr)).fold(to_lead, f32::min);
            if d <= thr && best.is_none_or(|(_, bd)| d < bd) { best = Some((gi, d)); }
        }
        match best {
            Some((gi, _)) => {
                let g = &mut open[gi];
                g.members.push(i);
                g.last_t = t.or(g.last_t);
                g.last_pos = pos;
            }
            None => open.push(Pending { members: vec![i], last_t: t, last_pos: pos }),
        }
    }
    done.extend(open.into_iter().map(|g| g.members));

    let score = |i: usize| -> f32 {
        items[i].q.as_ref().map_or(f32::NEG_INFINITY, quality_score) + 0.3 * items[i].faces.unwrap_or(0).min(5) as f32
    };
    let mut groups: Vec<Vec<usize>> = done.into_iter().filter(|m| m.len() > 1).collect();
    for g in &mut groups {
        // Members in capture order, the best one first.
        let best = g.iter().copied().enumerate().max_by(|a, b| score(a.1).total_cmp(&score(b.1)).then(b.0.cmp(&a.0))).map(|(k, _)| k).unwrap();
        let lead = g.remove(best);
        g.insert(0, lead);
    }
    // In the caller's order of each group's first-shown member.
    groups.sort_by_key(|g| g.iter().copied().min());
    groups.into_iter().map(|g| SimilarGroup { ids: g.into_iter().map(|i| items[i].id.clone()).collect() }).collect()
}

/// WASM: `GroupRequest` JSON → `SimilarGroup[]` JSON.
#[wasm_bindgen]
pub fn group_similar_photos(request_json: &str) -> Result<String, JsError> {
    let req: GroupRequest = serde_json::from_str(request_json).map_err(|e| JsError::new(&e.to_string()))?;
    serde_json::to_string(&group_similar(req.level, &req.items)).map_err(|e| JsError::new(&e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A w×h test scene: gradient background + a coloured square at (cx, cy).
    fn scene(w: usize, h: usize, cx: f32, cy: f32, rgb: [u8; 3]) -> Vec<u8> {
        let mut v = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let inside = (x as f32 / w as f32 - cx).abs() < 0.15 && (y as f32 / h as f32 - cy).abs() < 0.2;
                let c = if inside { rgb } else { [(x * 200 / w) as u8, 90, (y * 200 / h) as u8] };
                v[i..i + 3].copy_from_slice(&c);
                v[i + 3] = 255;
            }
        }
        v
    }

    fn fp(v: &[u8], w: usize, h: usize) -> Fingerprint { fingerprint(v, w as u32, h as u32, 1, None).unwrap() }

    /// Vertical stripes of two colours, `period` px wide.
    fn stripes(w: usize, h: usize, period: usize, c1: [u8; 3], c2: [u8; 3]) -> Vec<u8> {
        (0..w * h).flat_map(|i| { let c = if (i % w) / period % 2 == 0 { c1 } else { c2 }; [c[0], c[1], c[2], 255] }).collect()
    }

    #[test]
    fn same_scene_at_another_size_is_identical() {
        let a = fp(&scene(320, 240, 0.4, 0.5, [250, 250, 40]), 320, 240);
        let b = fp(&scene(160, 120, 0.4, 0.5, [250, 250, 40]), 160, 120);
        assert!(SimilarityLevel::Identical.distance(&a, &b, 1.0) <= SimilarityLevel::Identical.threshold(), "{}", distance(&a, &b));
        let c = fp(&stripes(160, 120, 20, [20, 120, 40], [200, 200, 230]), 160, 120);
        assert!(distance(&a, &c) > SimilarityLevel::Series.threshold(), "{}", distance(&a, &c));
    }

    #[test]
    fn a_small_pan_stays_similar() {
        let a = fp(&scene(160, 120, 0.4, 0.5, [250, 250, 40]), 160, 120);
        // The same scene panned by 8 % (the subject moves with it).
        let panned = fp(&scene(160, 120, 0.48, 0.5, [250, 250, 40]), 160, 120);
        assert!(distance(&a, &panned) < SimilarityLevel::Similar.threshold(), "{}", distance(&a, &panned));
    }

    #[test]
    fn orientation_and_letterbox_are_undone() {
        // Upright 120×160 portrait vs the same stored as a rotated (EXIF 6)
        // 160×120 landscape inside a letterboxed 200×120 preview.
        let (w, h) = (120usize, 160usize);
        let upright = scene(w, h, 0.3, 0.6, [250, 30, 30]);
        let (sw, sh, pad) = (200usize, 120usize, 20usize);
        let mut stored = vec![0u8; sw * sh * 4];
        for y in 0..h {
            for x in 0..w {
                // Displayed (x, y) = stored rotated CW: stored (sx, sy) = (y, h-1-x).
                let (sx, sy) = (y + pad, w - 1 - x);
                let (d, s) = ((sy * sw + sx) * 4, (y * w + x) * 4);
                stored[d..d + 4].copy_from_slice(&upright[s..s + 4]);
            }
        }
        let a = fp(&upright, w, h);
        let b = fingerprint(&stored, sw as u32, sh as u32, 6, Some(160.0 / 120.0)).unwrap();
        assert!((b.aspect - 0.75).abs() < 0.01, "{}", b.aspect);
        assert!(distance(&a, &b) < SimilarityLevel::Identical.threshold(), "{}", distance(&a, &b));
    }

    #[test]
    fn json_round_trip() {
        let a = fp(&scene(160, 120, 0.4, 0.5, [250, 250, 40]), 160, 120);
        let b = Fingerprint::from_json(&a.to_json()).unwrap();
        assert_eq!(a.phash, b.phash);
        assert!(distance(&a, &b) < 0.05);
    }

    #[test]
    fn groups_bursts_and_picks_the_sharpest() {
        let fpj = |cx: f32, rgb: [u8; 3]| Some(fp(&scene(160, 120, cx, 0.5, rgb), 160, 120).to_json());
        let item = |id: &str, f: Option<FingerprintJson>, t: f64, sharp: f32| SimilarItem {
            id: id.into(), fp: f, t: Some(t), q: Some(Quality { sharpness: sharp, clipped: 0.0 }), faces: None,
        };
        let items = vec![
            item("a1", fpj(0.40, [250, 250, 40]), 0.0, 1.0),
            item("a2", fpj(0.41, [250, 250, 40]), 1000.0, 5.0),
            item("b", fpj(0.75, [20, 40, 250]), 2000.0, 1.0),
            item("a3", fpj(0.40, [250, 250, 40]), 3000.0, 2.0),
            // Same look as "a", but an hour later: a new moment.
            item("a4", fpj(0.40, [250, 250, 40]), 3_600_000.0, 1.0),
        ];
        let groups = group_similar(SimilarityLevel::Similar, &items);
        assert_eq!(groups, vec![SimilarGroup { ids: vec!["a2".into(), "a1".into(), "a3".into()] }]);
    }
}

/// Tuning on a real library. `SIMILARITY_TIMES` = TSV of `path<TAB>capture
/// ms`; `SIMILARITY_OUT` = folder for one contact sheet per photo folder
/// (photos in capture order, 8 per row, a coloured bar per group). Run with
/// `cargo test --release eval_similarity -- --ignored --nocapture`.
#[cfg(test)]
mod eval {
    use super::*;
    use std::collections::BTreeMap;

    struct Photo { path: String, t: f64, fp: Fingerprint, q: Quality, rgba: Vec<u8>, w: usize, h: usize }

    /// Decode at ≥ 400×300 (DCT scaling), cached as raw RGBA next to the sheets.
    fn load(path: &str, cache: &str) -> Option<(Vec<u8>, usize, usize)> {
        let key = format!("{cache}/{:016x}.rgba", path.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3)));
        if let Ok(raw) = std::fs::read(&key) {
            let w = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
            let h = u32::from_le_bytes(raw[4..8].try_into().unwrap()) as usize;
            return Some((raw[8..].to_vec(), w, h));
        }
        let (rgba, w, h) = decode(path)?;
        let mut raw = Vec::with_capacity(8 + rgba.len());
        raw.extend_from_slice(&(w as u32).to_le_bytes());
        raw.extend_from_slice(&(h as u32).to_le_bytes());
        raw.extend_from_slice(&rgba);
        let _ = std::fs::create_dir_all(cache);
        let _ = std::fs::write(&key, raw);
        Some((rgba, w, h))
    }

    fn decode(path: &str) -> Option<(Vec<u8>, usize, usize)> {
        let mut dec = jpeg_decoder::Decoder::new(std::io::BufReader::new(std::fs::File::open(path).ok()?));
        dec.read_info().ok()?;
        dec.scale(400, 300).ok()?;
        let px = dec.decode().ok()?;
        let info = dec.info()?;
        let (w, h) = (info.width as usize, info.height as usize);
        let rgba: Vec<u8> = match info.pixel_format {
            jpeg_decoder::PixelFormat::RGB24 => px.chunks_exact(3).flat_map(|c| [c[0], c[1], c[2], 255]).collect(),
            jpeg_decoder::PixelFormat::L8 => px.iter().flat_map(|&l| [l, l, l, 255]).collect(),
            jpeg_decoder::PixelFormat::CMYK32 => px.chunks_exact(4).flat_map(|c| [255 - c[0], 255 - c[1], 255 - c[2], 255]).collect(),
            _ => return None,
        };
        Some((rgba, w, h))
    }

    const PALETTE: [[u8; 3]; 8] = [[230, 25, 75], [60, 180, 75], [255, 200, 25], [0, 130, 200], [245, 130, 48], [145, 30, 180], [70, 240, 240], [240, 50, 230]];

    /// Tiles in capture order; a coloured bar under each grouped photo (one
    /// colour per group), a black bar on the left of a tile that starts more
    /// than a minute after the previous photo.
    fn sheet(photos: &[Photo], group_of: &[Option<usize>], out: &str) {
        const C: usize = 128;
        const COLS: usize = 8;
        let rows = photos.len().div_ceil(COLS);
        let (sw, sh) = (COLS * C, rows * (C + 4));
        let mut img = image::RgbImage::from_pixel(sw as u32, sh as u32, image::Rgb([255, 255, 255]));
        for (k, p) in photos.iter().enumerate() {
            let (ox, oy) = ((k % COLS) * C, (k / COLS) * (C + 4));
            let s = (C as f32 - 4.0) / p.w.max(p.h) as f32;
            let (tw, th) = ((p.w as f32 * s) as usize, (p.h as f32 * s) as usize);
            for y in 0..th {
                for x in 0..tw {
                    let (sx, sy) = ((x as f32 / s) as usize, (y as f32 / s) as usize);
                    let i = (sy * p.w + sx) * 4;
                    img.put_pixel((ox + 2 + x) as u32, (oy + 2 + y) as u32, image::Rgb([p.rgba[i], p.rgba[i + 1], p.rgba[i + 2]]));
                }
            }
            if k > 0 && p.t - photos[k - 1].t > 60_000.0 {
                for y in 0..C { for x in 0..2 { img.put_pixel((ox + x) as u32, (oy + y) as u32, image::Rgb([0, 0, 0])); } }
            }
            let bar = group_of[k].map_or([200, 200, 200], |g| PALETTE[g % PALETTE.len()]);
            let thick = if group_of[k].is_some() { 10 } else { 3 };
            for y in 0..thick {
                for x in 0..C - 2 {
                    img.put_pixel((ox + 1 + x) as u32, (oy + C - thick + y) as u32, image::Rgb(bar));
                }
            }
        }
        img.save(out).unwrap();
    }

    #[test] #[ignore]
    fn eval_similarity() {
        let times = std::env::var("SIMILARITY_TIMES").expect("SIMILARITY_TIMES");
        let out = std::env::var("SIMILARITY_OUT").expect("SIMILARITY_OUT");
        let level = match std::env::var("SIMILARITY_LEVEL").as_deref() {
            Ok("identical") => SimilarityLevel::Identical,
            Ok("series") => SimilarityLevel::Series,
            _ => SimilarityLevel::Similar,
        };
        let mut folders: BTreeMap<String, Vec<Photo>> = BTreeMap::new();
        let t0 = std::time::Instant::now();
        for line in std::fs::read_to_string(times).unwrap().lines() {
            let (path, t) = line.split_once('\t').unwrap();
            let Some((rgba, w, h)) = load(path, &format!("{out}/cache")) else { println!("skip {path}"); continue };
            let fp = fingerprint(&rgba, w as u32, h as u32, 1, None).unwrap();
            let q = quality(&rgba, w as u32, h as u32, None).unwrap();
            let folder = path.rsplit('/').nth(1).unwrap().to_string();
            folders.entry(folder).or_default().push(Photo { path: path.into(), t: t.parse().unwrap_or(0.0), fp, q, rgba, w, h });
        }
        println!("decoded in {:.1}s", t0.elapsed().as_secs_f32());
        let (mut total, mut grouped, mut groups_n) = (0, 0, 0);
        let mut group_ms = 0.0;
        for (folder, photos) in &mut folders {
            photos.sort_by(|a, b| a.t.total_cmp(&b.t));
            let items: Vec<SimilarItem> = photos.iter().map(|p| SimilarItem {
                id: p.path.clone(), fp: Some(p.fp.to_json()), t: Some(p.t), q: Some(p.q), faces: None,
            }).collect();
            let tg = std::time::Instant::now();
            let groups = group_similar(level, &items);
            group_ms += tg.elapsed().as_secs_f64() * 1000.0;
            let mut group_of = vec![None; photos.len()];
            for (g, grp) in groups.iter().enumerate() {
                for id in &grp.ids { group_of[photos.iter().position(|p| &p.path == id).unwrap()] = Some(g); }
            }
            total += photos.len();
            grouped += groups.iter().map(|g| g.ids.len() - 1).sum::<usize>();
            groups_n += groups.len();
            println!("\n== {folder}: {} photos, {} groups", photos.len(), groups.len());
            for k in 1..photos.len() {
                let (a, b) = (&photos[k - 1], &photos[k]);
                let d = distance(&a.fp, &b.fp);
                if (b.t - a.t) < 600_000.0 {
                    println!("  {:>3}-{:<3} d={:.3} p={:>2} dt={:>6.0}s  {}",
                        k - 1, k, d, (a.fp.phash ^ b.fp.phash).count_ones(), (b.t - a.t) / 1000.0, b.path.rsplit('/').next().unwrap());
                }
            }
            for (c, start) in (0..photos.len()).step_by(48).enumerate() {
                let end = (start + 48).min(photos.len());
                sheet(&photos[start..end], &group_of[start..end], &format!("{out}/sheet_{}_{c}.png", folder.replace(' ', "_")));
            }
        }
        println!("\n{level:?}: {total} photos, {groups_n} groups, {grouped} photos folded away → {} left; grouping {group_ms:.0} ms", total - grouped);
        // Groups as id lists, to diff runs.
        if let Ok(path) = std::env::var("SIMILARITY_GROUPS") {
            let mut lines = Vec::new();
            for photos in folders.values() {
                let items: Vec<SimilarItem> = photos.iter().map(|p| SimilarItem { id: p.path.clone(), fp: Some(p.fp.to_json()), t: Some(p.t), q: None, faces: None }).collect();
                for g in group_similar(level, &items) { let mut ids = g.ids; ids.sort(); lines.push(ids.join(" | ")); }
            }
            lines.sort();
            std::fs::write(path, lines.join("\n")).unwrap();
        }
    }
}
