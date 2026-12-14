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
