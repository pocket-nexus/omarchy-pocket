// crates/pocket-pdl2/src/lib.rs
//
// `pocket-pdl2`: Pure-Rust Wayland-Free `surface.display_list.v2` Engine
// for PocketJS & Omarchy Pocket (`rlib` + C-ABI `cdylib`).

pub mod fonts;
pub mod player;
pub mod protocol;
pub mod svg_path;

use std::slice;
use player::NativeDisplayListPlayer;

// ============================================================================
// C-ABI FFI Surface (`libpocket_pdl2.dylib` / `libpocket_pdl2.so`)
// Used by `omarchy-pocket-host` and `bun:ffi` (`pdl/native-pdl-player.ts`).
// ============================================================================

#[no_mangle]
pub extern "C" fn pdl2_player_new() -> *mut NativeDisplayListPlayer {
    Box::into_raw(Box::new(NativeDisplayListPlayer::new()))
}

/// # Safety
/// `ptr` must be a valid pointer returned by `pdl2_player_new` or null.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_free(ptr: *mut NativeDisplayListPlayer) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

/// Apply a `PDLB-2` binary packet; returns applied `rev` (> 0) on success, or `0` on base mismatch / error.
///
/// # Safety
/// `ptr` must be valid, and `(data, len)` must point to `len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_apply_packet(
    ptr: *mut NativeDisplayListPlayer,
    data: *const u8,
    len: usize,
) -> u32 {
    if ptr.is_null() || data.is_null() || len == 0 {
        return 0;
    }
    let player = &mut *ptr;
    let slice = slice::from_raw_parts(data, len);
    player.apply_binary_packet(slice).unwrap_or(0)
}

/// Upload a decoded `RGBA8888` raster image tile (`CH_ASSET`).
///
/// # Safety
/// `ptr`, `(id_ptr, id_len)`, and `(rgba_ptr, rgba_len)` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_upload_tile(
    ptr: *mut NativeDisplayListPlayer,
    id_ptr: *const u8,
    id_len: usize,
    width: u32,
    height: u32,
    rgba_ptr: *const u8,
    rgba_len: usize,
) -> u32 {
    if ptr.is_null() || id_ptr.is_null() || rgba_ptr.is_null() {
        return 0;
    }
    let player = &mut *ptr;
    let id = match std::str::from_utf8(slice::from_raw_parts(id_ptr, id_len)) {
        Ok(s) => s,
        Err(_) => return 0,
    };
    let rgba = slice::from_raw_parts(rgba_ptr, rgba_len);
    if player.upload_asset_tile(id, width, height, rgba) {
        1
    } else {
        0
    }
}

/// # Safety
/// `ptr` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_set_scroll_y(ptr: *mut NativeDisplayListPlayer, css_y: f32) {
    if !ptr.is_null() {
        (*ptr).set_viewport_scroll_css_y(css_y);
    }
}

/// # Safety
/// `ptr` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_get_scroll_y(ptr: *const NativeDisplayListPlayer) -> f32 {
    if ptr.is_null() {
        return 0.0;
    }
    (*ptr).get_viewport_scroll_css_y()
}

/// # Safety
/// `ptr` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_scroll_at(
    ptr: *mut NativeDisplayListPlayer,
    css_x: f32,
    css_y: f32,
    dx: f32,
    dy: f32,
) {
    if !ptr.is_null() {
        (*ptr).scroll_at_css_point(css_x, css_y, dx, dy);
    }
}

/// # Safety
/// `ptr` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_set_zoom(
    ptr: *mut NativeDisplayListPlayer,
    zoom: f32,
    cx: f32,
    cy: f32,
) {
    if !ptr.is_null() {
        (*ptr).set_zoom(zoom, cx, cy);
    }
}

/// Scroll- & zoom-aware semantic hit-test; returns matching `dom_id` (or `0` when none).
///
/// # Safety
/// `ptr` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_hit_test_dom_id(
    ptr: *const NativeDisplayListPlayer,
    css_x: f32,
    css_y: f32,
) -> u32 {
    if ptr.is_null() {
        return 0;
    }
    (*ptr).hit_test_css(css_x, css_y).map(|h| h.dom_id).unwrap_or(0)
}

/// Render retained `PDL-2` scene into caller-provided `out_rgba` (`width_px * height_px * 4` bytes).
/// Returns number of executed `PDLCommand`s.
///
/// # Safety
/// `ptr` and `(out_rgba, out_len)` must be valid.
#[no_mangle]
pub unsafe extern "C" fn pdl2_player_render_rgba(
    ptr: *mut NativeDisplayListPlayer,
    width_px: u32,
    height_px: u32,
    target_css_w: f32,
    target_css_h: f32,
    raster_scale: f32,
    top_offset_css: f32,
    out_rgba: *mut u8,
    out_len: usize,
) -> u32 {
    if ptr.is_null() || out_rgba.is_null() {
        return 0;
    }
    let needed = (width_px as usize) * (height_px as usize) * 4;
    if out_len < needed {
        return 0;
    }
    let player = &mut *ptr;
    let (rgba, stats) = player.render_rgba(
        width_px,
        height_px,
        target_css_w,
        target_css_h,
        raster_scale,
        top_offset_css,
    );
    let dst = slice::from_raw_parts_mut(out_rgba, needed);
    dst.copy_from_slice(&rgba[..needed]);
    stats.commands_executed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::*;

    #[test]
    fn svg_bezier_and_arc_paths_build_cleanly() {
        let p = svg_path::parse_svg_path("M 10 20 C 10 10 25 10 25 20 A 8 8 0 1 1 40 20 Z");
        assert!(p.is_some());
        let bounds = p.unwrap().bounds();
        assert!(bounds.width() > 25.0);
        assert!(bounds.height() > 5.0);
    }

    #[test]
    fn native_player_rasters_vector_glyphs_rings_and_scrolls_0rtt() {
        let mut player = NativeDisplayListPlayer::new();
        player.scene.rev = 1;
        player.scene.meta.url = "https://www.google.com/search?q=Ladybird".into();
        player.scene.meta.css_viewport = [320.0, 240.0];
        player.scene.meta.device_viewport = [320.0, 240.0];
        player.scene.meta.dpr = 1.0;

        player.scene.spatial_nodes.insert(
            0,
            PDLSpatialNode {
                id: 0,
                parent_id: -1,
                kind: SpatialKind::Viewport,
                matrix: None,
                origin: None,
                sticky: None,
                anchor_shift: None,
            },
        );
        player.scene.spatial_nodes.insert(
            1,
            PDLSpatialNode {
                id: 1,
                parent_id: 0,
                kind: SpatialKind::Scroll,
                matrix: None,
                origin: None,
                sticky: None,
                anchor_shift: None,
            },
        );
        player.scene.scroll_nodes.insert(
            1,
            PDLScrollNode {
                spatial_id: 1,
                parent_spatial_id: 0,
                scrollport_rect: [0.0, 0.0, 320.0, 240.0],
                min_offset: [0.0, 0.0],
                max_offset: [0.0, 1200.0],
                is_viewport: true,
            },
        );

        let cid = "0123456789abcdef0123456789abcdef".to_string();
        player.scene.chunk_order.push(cid.clone());
        player.scene.chunk_cache.insert(
            cid.clone(),
            PDLChunk {
                chunk_id: cid,
                commands: vec![
                    PDLCommand {
                        spatial_id: 1,
                        clip_id: -1,
                        effect_id: -1,
                        inline_clips: vec![],
                        inline_transform: None,
                        draw: PDLDrawOp::FillRing {
                            rect: [12.0, 12.0, 120.0, 32.0],
                            color: 0x1a73_e8ff,
                            radii: [[8.0, 8.0]; 4],
                            widths: [0.0, 0.0, 3.0, 0.0],
                        },
                    },
                    PDLCommand {
                        spatial_id: 1,
                        clip_id: -1,
                        effect_id: -1,
                        inline_clips: vec![],
                        inline_transform: None,
                        draw: PDLDrawOp::GlyphRun {
                            rect: [16.0, 16.0, 220.0, 22.0],
                            baseline: [16.0, 16.0],
                            scale: 1.0,
                            color: 0x2021_24ff,
                            text: "Ladybird 浏览器无 Wayland".into(),
                            font_family: "Helvetica Neue".into(),
                            font_px: 16.0,
                            font_weight: 700,
                            italic: false,
                            stroke_width: 0.0,
                        },
                    },
                ],
            },
        );
        player.scene.hit_regions.push(PDLHitRegion {
            dom_id: 77,
            rect: [16.0, 316.0, 180.0, 28.0],
            role: "link".into(),
            fixed_to_viewport: false,
            focused: false,
            href: "https://omapocket.org".into(),
            value: String::new(),
            placeholder: String::new(),
        });

        let (rgba, stats) = player.render_rgba(640, 480, 320.0, 240.0, 2.0, 0.0);
        assert_eq!(stats.commands_executed, 2);
        // Confirm non-white vector glyph & ring pixels were rasterized into RGBA8888
        let non_white = rgba
            .chunks_exact(4)
            .filter(|px| px[0] < 245 || px[1] < 245 || px[2] < 245)
            .count();
        assert!(non_white > 150, "expected >150 rasterized pixels, got {non_white}");

        // Scroll 300px down (0-RTT) and verify offscreen link enters hit region!
        player.set_viewport_scroll_css_y(300.0);
        let hit = player.hit_test_css(40.0, 25.0);
        assert_eq!(hit.map(|h| h.dom_id), Some(77));
    }
}
