// crates/pocket-pdl2/src/fonts.rs
//
// Pure-Rust TrueType / OpenType Collection (.ttf / .ttc) Vector Font Cascade
// using `ttf-parser` -> `tiny_skia::PathBuilder`.
//
// Zero CoreText / FreeType / Wayland / X11 dependency: works identically on
// macOS, Linux KMS/DRM (`omarchy-pocket` RG DS Plus / uConsole), and Android (`AYN Thor`).

use std::fs;
use std::path::Path as FsPath;
use std::sync::Arc;
use tiny_skia::{Path, PathBuilder};
use ttf_parser::{Face, OutlineBuilder};

#[derive(Clone)]
struct FontBlob {
    bytes: Arc<Vec<u8>>,
    face_index: u32,
    is_bold: bool,
    is_mono: bool,
    is_cjk: bool,
}

pub struct FontSystem {
    fonts: Vec<FontBlob>,
}

struct GlyphPathSink<'a> {
    pb: &'a mut PathBuilder,
    origin_x: f32,
    baseline_y: f32,
    scale: f32,
    italic_shear: f32,
}

impl OutlineBuilder for GlyphPathSink<'_> {
    fn move_to(&mut self, x: f32, y: f32) {
        let px = self.origin_x + (x + y * self.italic_shear) * self.scale;
        let py = self.baseline_y - y * self.scale;
        self.pb.move_to(px, py);
    }

    fn line_to(&mut self, x: f32, y: f32) {
        let px = self.origin_x + (x + y * self.italic_shear) * self.scale;
        let py = self.baseline_y - y * self.scale;
        self.pb.line_to(px, py);
    }

    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let px1 = self.origin_x + (x1 + y1 * self.italic_shear) * self.scale;
        let py1 = self.baseline_y - y1 * self.scale;
        let px = self.origin_x + (x + y * self.italic_shear) * self.scale;
        let py = self.baseline_y - y * self.scale;
        self.pb.quad_to(px1, py1, px, py);
    }

    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let px1 = self.origin_x + (x1 + y1 * self.italic_shear) * self.scale;
        let py1 = self.baseline_y - y1 * self.scale;
        let px2 = self.origin_x + (x2 + y2 * self.italic_shear) * self.scale;
        let py2 = self.baseline_y - y2 * self.scale;
        let px = self.origin_x + (x + y * self.italic_shear) * self.scale;
        let py = self.baseline_y - y * self.scale;
        self.pb.cubic_to(px1, py1, px2, py2, px, py);
    }

    fn close(&mut self) {
        self.pb.close();
    }
}

impl Default for FontSystem {
    fn default() -> Self {
        Self::new()
    }
}

impl FontSystem {
    pub fn new() -> Self {
        let mut sys = Self { fonts: Vec::new() };
        sys.load_system_defaults();
        sys
    }

    pub fn load_font_bytes(&mut self, data: Vec<u8>, is_mono: bool, is_cjk: bool) {
        let arc = Arc::new(data);
        let count = ttf_parser::fonts_in_collection(&arc).unwrap_or(1).min(8);
        for idx in 0..count {
            if let Ok(face) = Face::parse(&arc, idx) {
                let is_bold = face.is_bold() || face.weight().to_number() >= 600;
                self.fonts.push(FontBlob {
                    bytes: Arc::clone(&arc),
                    face_index: idx,
                    is_bold,
                    is_mono,
                    is_cjk,
                });
            }
        }
    }

    fn try_load_path(&mut self, path: &str, is_mono: bool, is_cjk: bool) -> bool {
        if !FsPath::new(path).exists() {
            return false;
        }
        if let Ok(bytes) = fs::read(path) {
            self.load_font_bytes(bytes, is_mono, is_cjk);
            return true;
        }
        false
    }

    fn load_system_defaults(&mut self) {
        // 1. Primary Sans-Serif Latin (macOS + Omarchy Pocket Arch ARM + Debian/Ubuntu)
        for p in [
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/System/Library/Fonts/Helvetica.ttc",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/usr/share/fonts/noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/TTF/DejaVuSans.ttf",
            "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ] {
            self.try_load_path(p, false, false);
        }

        // 2. Monospace (`<code>` pills like `LibWeb`, `LibJS`, `LibWasm`)
        for p in [
            "/System/Library/Fonts/Menlo.ttc",
            "/System/Library/Fonts/Courier.ttc",
            "/usr/share/fonts/TTF/JetBrainsMonoNerdFont-Regular.ttf",
            "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        ] {
            self.try_load_path(p, true, false);
        }

        // 3. Full Simplified Chinese / CJK (GB18030 / Pan-CJK)
        let mut loaded_cjk = false;
        for p in [
            "/System/Library/Fonts/STHeiti Light.ttc",
            "/System/Library/Fonts/STHeiti Medium.ttc",
            "/System/Library/Fonts/Hiragino Sans GB.ttc",
            "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
        ] {
            if self.try_load_path(p, false, true) {
                loaded_cjk = true;
                // Keep at most two CJK collections so startup stays < 15ms
                if self.fonts.iter().filter(|f| f.is_cjk).count() >= 4 {
                    break;
                }
            }
        }
        let _ = loaded_cjk;

        // 4. Unicode Symbols (`→`, `•`, `‹`, `›`, `↻`, `✓`)
        for p in [
            "/System/Library/Fonts/Apple Symbols.ttf",
            "/usr/share/fonts/noto/NotoSansSymbols2-Regular.ttf",
        ] {
            self.try_load_path(p, false, false);
        }
    }

    fn is_cjk_char(ch: char) -> bool {
        let u = ch as u32;
        (0x2E80..=0x9FFF).contains(&u)
            || (0xF900..=0xFAFF).contains(&u)
            || (0xFF00..=0xFFEF).contains(&u)
            || (0x3000..=0x303F).contains(&u)
    }

    /// Build a single `tiny_skia::Path` for `text` positioned at `(top_left_x, top_of_ascent_y)`
    /// matching Ladybird's `DisplayListRasterCache.cpp:525` (`y + font_ascent * scale`).
    pub fn outline_glyph_run(
        &self,
        text: &str,
        top_x: f32,
        top_y: f32,
        px: f32,
        weight: u16,
        italic: bool,
        family: &str,
    ) -> (Option<Path>, bool) {
        if self.fonts.is_empty() || text.is_empty() || px <= 0.5 {
            return (None, false);
        }

        let want_bold = weight >= 600;
        let fam_lower = family.to_ascii_lowercase();
        let want_mono = fam_lower.contains("mono")
            || fam_lower.contains("menlo")
            || fam_lower.contains("courier")
            || fam_lower.contains("consolas");

        // Compute primary ascent from the best matching primary face for this run
        let run_has_cjk = text.chars().any(Self::is_cjk_char);
        let primary_ascent = self
            .pick_face_for_char(
                text.chars().find(|c| !c.is_whitespace()).unwrap_or('H'),
                want_bold,
                want_mono,
                run_has_cjk,
            )
            .map(|(face, _)| {
                let upem = face.units_per_em().max(1) as f32;
                let asc = face.ascender() as f32;
                if asc > 0.0 {
                    (asc / upem) * px
                } else {
                    px * 0.82
                }
            })
            .unwrap_or(px * 0.82);

        let baseline_y = top_y + primary_ascent;
        let italic_shear = if italic { 0.20 } else { 0.0 };

        let mut pb = PathBuilder::new();
        let mut cursor_x = top_x;
        let mut needs_synthetic_bold = false;

        for ch in text.chars() {
            if ch == '\n' || ch == '\r' {
                continue;
            }
            let prefer_cjk = Self::is_cjk_char(ch);
            if let Some((face, matched_bold)) =
                self.pick_face_for_char(ch, want_bold, want_mono, prefer_cjk)
            {
                if want_bold && !matched_bold {
                    needs_synthetic_bold = true;
                }
                let upem = face.units_per_em().max(1) as f32;
                let unit_scale = px / upem;
                if let Some(gid) = face.glyph_index(ch) {
                    if !ch.is_whitespace() {
                        let mut sink = GlyphPathSink {
                            pb: &mut pb,
                            origin_x: cursor_x,
                            baseline_y,
                            scale: unit_scale,
                            italic_shear,
                        };
                        let _ = face.outline_glyph(gid, &mut sink);
                    }
                    let adv = face
                        .glyph_hor_advance(gid)
                        .map(|a| a as f32 * unit_scale)
                        .unwrap_or_else(|| if prefer_cjk { px } else { px * 0.52 });
                    cursor_x += adv;
                    continue;
                }
            }
            cursor_x += if ch.is_whitespace() { px * 0.30 } else { px * 0.55 };
        }

        (pb.finish(), needs_synthetic_bold)
    }

    fn pick_face_for_char(
        &self,
        ch: char,
        want_bold: bool,
        want_mono: bool,
        prefer_cjk: bool,
    ) -> Option<(Face<'_>, bool)> {
        // Priority passes:
        // 1. Exact category (mono / cjk / latin) + exact bold match
        // 2. Exact category + any weight
        // 3. Any loaded face containing the glyph
        for pass in 0..3 {
            for blob in &self.fonts {
                match pass {
                    0 => {
                        if want_mono && !blob.is_mono {
                            continue;
                        }
                        if !want_mono && blob.is_mono {
                            continue;
                        }
                        if prefer_cjk != blob.is_cjk {
                            continue;
                        }
                        if want_bold != blob.is_bold {
                            continue;
                        }
                    }
                    1 => {
                        if want_mono && !blob.is_mono {
                            continue;
                        }
                        if prefer_cjk != blob.is_cjk {
                            continue;
                        }
                    }
                    _ => {}
                }
                if let Ok(face) = Face::parse(&blob.bytes, blob.face_index) {
                    if let Some(gid) = face.glyph_index(ch) {
                        if gid.0 != 0 {
                            return Some((face, blob.is_bold));
                        }
                    }
                }
            }
        }
        None
    }
}
