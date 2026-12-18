/// Resolution a photo's pixels are taken to have at zoom 1: its natural
/// size in mm, from which placement (canvas, PDF, CEWE) and effective-dpi
/// maths start.
pub const NAT_DPI: f32 = 300.0;

/// Natural size in mm of a `w × h` px photo at `NAT_DPI`.
pub fn natural_size_mm(w_px: u32, h_px: u32) -> (f32, f32) {
    (w_px as f32 / NAT_DPI * 25.4, h_px as f32 / NAT_DPI * 25.4)
}

/// Print resolution of a `size` px photo cover-fitted into a `w × h` mm
/// frame at its rotation and zoom; None for degenerate input.
pub fn effective_dpi((img_w, img_h): (u32, u32), w: f32, h: f32, rotation_deg: f32, scale: f32) -> Option<f32> {
    if img_w == 0 || img_h == 0 || w <= 0.0 || h <= 0.0 { return None; }
    let (nat_w_mm, nat_h_mm) = natural_size_mm(img_w, img_h);
    let (_, _, total_scale) = image_cover_factors(w, h, nat_w_mm, nat_h_mm, rotation_deg, scale);
    Some(NAT_DPI / total_scale)
}

/// Compute cover-fit scale factors for image placement.
/// Works in any consistent unit (both frame and image dimensions must use the same unit).
///
/// Returns `(cover_scale, rot_factor, total_scale)`:
/// - `cover_scale`  — minimum scale to fully cover the frame (ignoring rotation)
/// - `rot_factor`   — additional multiplier to maintain coverage under rotation (≥ 1.0)
/// - `total_scale`  — `cover_scale × rot_factor × user_scale.max(1.0)`
pub fn image_cover_factors(
    frame_w: f32, frame_h: f32,
    img_w: f32, img_h: f32,
    rotation_deg: f32,
    user_scale: f32,
) -> (f32, f32, f32) {
    if img_w <= 0.0 || img_h <= 0.0 || frame_w <= 0.0 || frame_h <= 0.0 {
        return (1.0, 1.0, 1.0);
    }
    let img_ratio   = img_w / img_h;
    let frame_ratio = frame_w / frame_h;
    // Minimum scale to cover the frame in the non-rotated case.
    let cover_scale = if img_ratio > frame_ratio { frame_h / img_h } else { frame_w / img_w };

    // Extra scale needed so the rotated image still covers the frame.
    let rad   = rotation_deg.to_radians();
    let cos_a = rad.cos().abs();
    let sin_a = rad.sin().abs();
    let sw0 = img_w * cover_scale;
    let sh0 = img_h * cover_scale;
    let rot_factor = if sw0 > 0.0 && sh0 > 0.0 {
        ((frame_w * cos_a + frame_h * sin_a) / sw0)
            .max((frame_w * sin_a + frame_h * cos_a) / sh0)
            .max(1.0)
    } else {
        1.0
    };

    let total_scale = cover_scale * rot_factor * user_scale.max(1.0);
    (cover_scale, rot_factor, total_scale)
}


/// Where a cover-fitted photo sits in its frame. Every renderer (canvas.ts
/// `_drawImageCover`, the PDF, the CEWE export) draws the photo, `sw × sh`,
/// centred on the frame's centre plus (`off_x`, `off_y`) in the photo's own
/// turned axes (y down), then turns it counter-clockwise by `rotation_deg` and
/// mirrors it about the frame's centre. The pan (0..1 per axis) moves the photo
/// across `range_x`/`range_y`: its size less the turned frame's extent along
/// that axis, so even a turned photo panned to its edge covers the frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ImagePan {
    pub range_x: f32,
    pub range_y: f32,
    pub off_x: f32,
    pub off_y: f32,
}

/// The pan of a photo drawn `sw × sh` in a `frame_w × frame_h` frame (see `ImagePan`).
pub fn image_pan(frame_w: f32, frame_h: f32, sw: f32, sh: f32, rotation_deg: f32, pan_x: f32, pan_y: f32) -> ImagePan {
    let (sin, cos) = rotation_deg.to_radians().sin_cos();
    let (sin, cos) = (sin.abs(), cos.abs());
    let range_x = (sw - (frame_w * cos + frame_h * sin)).max(0.0);
    let range_y = (sh - (frame_w * sin + frame_h * cos)).max(0.0);
    ImagePan { range_x, range_y, off_x: (0.5 - pan_x) * range_x, off_y: (0.5 - pan_y) * range_y }
}

/// The pan after dragging a photo by (`dx`, `dy`) in page axes (y down, the
/// frame's units) from `pan`: the drag is taken into the photo's own axes (the
/// frame's turn `frame_rotation_deg`, the mirror and the photo's turn undone),
/// so the photo follows the pointer. Clamped to 0..1; 0.5 on an axis without
/// room to pan.
#[allow(clippy::too_many_arguments)]
pub fn pan_after_drag(frame_w: f32, frame_h: f32, sw: f32, sh: f32, rotation_deg: f32,
                      flip_h: bool, flip_v: bool, frame_rotation_deg: f32,
                      (pan_x, pan_y): (f32, f32), (dx, dy): (f32, f32)) -> (f32, f32) {
    // A counter-clockwise turn by `deg` on screen (y down), undone.
    let unturn = |(x, y): (f32, f32), deg: f32| {
        let (sin, cos) = deg.to_radians().sin_cos();
        (x * cos - y * sin, x * sin + y * cos)
    };
    let (x, y) = unturn((dx, dy), frame_rotation_deg);
    let (x, y) = (if flip_h { -x } else { x }, if flip_v { -y } else { y });
    let (qx, qy) = unturn((x, y), rotation_deg);
    let p = image_pan(frame_w, frame_h, sw, sh, rotation_deg, pan_x, pan_y);
    let step = |pan: f32, d: f32, range: f32| if range > 0.0 { (pan - d / range).clamp(0.0, 1.0) } else { 0.5 };
    (step(pan_x, qx, p.range_x), step(pan_y, qy, p.range_y))
}

/// White: the fallback for an invalid page colour (bare paper).
pub const WHITE: (u8, u8, u8) = (255, 255, 255);
/// Black: the fallback for an invalid ink colour (text, border, shadow), the
/// canvas default fill.
pub const BLACK: (u8, u8, u8) = (0, 0, 0);

/// Parse a CSS hex colour, "#RRGGBB" or "#RGB" (case-insensitive; the `#` is
/// optional), into 8-bit RGB. `None` for anything else, so each caller picks
/// its own fallback (`WHITE` for page fills, `BLACK` for ink).
pub fn parse_hex_color(s: &str) -> Option<(u8, u8, u8)> {
    let h = s.trim();
    let h = h.strip_prefix('#').unwrap_or(h);
    if !h.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
    let digit = |i: usize| u8::from_str_radix(&h[i..i + 1], 16).ok();
    match h.len() {
        6 => {
            let v = u32::from_str_radix(h, 16).ok()?;
            Some(((v >> 16) as u8, (v >> 8) as u8, v as u8))
        }
        3 => Some((digit(0)? * 17, digit(1)? * 17, digit(2)? * 17)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The photo point drawn at frame point (x, y) (from the frame's centre,
    /// y down), from its top-left corner — the canvas's transform undone.
    fn photo_point(p: ImagePan, sw: f32, sh: f32, rot: f32, (x, y): (f32, f32)) -> (f32, f32) {
        let (sin, cos) = rot.to_radians().sin_cos();
        let (qx, qy) = (x * cos - y * sin, x * sin + y * cos);
        (qx - p.off_x + sw / 2.0, qy - p.off_y + sh / 2.0)
    }

    #[test]
    fn a_turned_photo_panned_to_its_edge_covers_the_frame() {
        let (fw, fh) = (60.0, 40.0);
        for rot in [0.0, 11.0, -25.0, 40.0, 90.0, 137.0] {
            let total = image_cover_factors(fw, fh, 120.0, 40.0, rot, 1.2).2;
            let (sw, sh) = (120.0 * total, 40.0 * total);
            for pan in [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0), (0.5, 0.42)] {
                let p = image_pan(fw, fh, sw, sh, rot, pan.0, pan.1);
                for c in [(-fw / 2.0, -fh / 2.0), (fw / 2.0, -fh / 2.0), (-fw / 2.0, fh / 2.0), (fw / 2.0, fh / 2.0)] {
                    let (u, v) = photo_point(p, sw, sh, rot, c);
                    assert!((-1e-3..=sw + 1e-3).contains(&u) && (-1e-3..=sh + 1e-3).contains(&v),
                        "turn {rot} pan {pan:?}: corner {c:?} at ({u}, {v}) outside {sw} × {sh}");
                }
            }
        }
        // Unturned, the range is the plain overflow, as before.
        let p = image_pan(60.0, 40.0, 120.0, 40.0, 0.0, 0.0, 0.5);
        assert_eq!((p.range_x, p.range_y, p.off_x, p.off_y), (60.0, 0.0, 30.0, 0.0));
    }

    #[test]
    fn a_dragged_photo_follows_the_pointer() {
        // The photo point under the frame's centre moves with the drag: after
        // dragging by d, the point now at centre + d was at the centre.
        let (fw, fh, sw, sh) = (60.0, 40.0, 200.0, 150.0);
        for (rot, flip_h, flip_v, frame_rot) in [(0.0, false, false, 0.0), (30.0, false, false, 0.0),
                                                 (90.0, true, false, 0.0), (-20.0, false, true, 15.0),
                                                 (0.0, true, true, 45.0)] {
            let start = (0.5, 0.5);
            let d = (4.0, -3.0);
            let (px, py) = pan_after_drag(fw, fh, sw, sh, rot, flip_h, flip_v, frame_rot, start, d);
            // Page → frame (undo the frame's turn) → mirror → photo axes.
            let to_photo = |pan: (f32, f32), (x, y): (f32, f32)| {
                let (s, c) = frame_rot.to_radians().sin_cos();
                let (x, y) = (x * c - y * s, x * s + y * c);
                let (x, y) = (if flip_h { -x } else { x }, if flip_v { -y } else { y });
                photo_point(image_pan(fw, fh, sw, sh, rot, pan.0, pan.1), sw, sh, rot, (x, y))
            };
            let before = to_photo(start, (0.0, 0.0));
            let after = to_photo((px, py), d);
            assert!((before.0 - after.0).abs() < 1e-3 && (before.1 - after.1).abs() < 1e-3,
                "turn {rot} flips {flip_h}/{flip_v} frame {frame_rot}: {before:?} vs {after:?}");
        }
    }

    #[test]
    fn parses_hex_colours() {
        assert_eq!(parse_hex_color("#1a2B3c"), Some((0x1a, 0x2b, 0x3c)));
        assert_eq!(parse_hex_color("#FFFFFF"), Some(WHITE));
        assert_eq!(parse_hex_color("00ff80"), Some((0, 255, 128)));
        assert_eq!(parse_hex_color("#f0A"), Some((255, 0, 170)));
        assert_eq!(parse_hex_color(" #000000 "), Some(BLACK));
        for bad in ["", "#", "#12345", "#1234567", "#ggg", "#12 456", "red", "#+12345", "#ü12"] {
            assert_eq!(parse_hex_color(bad), None, "{bad:?}");
        }
    }
}
