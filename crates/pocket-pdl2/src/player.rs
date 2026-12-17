// crates/pocket-pdl2/src/player.rs
//
// Pure-Rust Wayland-Free `PDL-2` Compositor & High-DPI Vector Rasterizer.
//
// Replays Ladybird's post-layout `RecordedDisplayList` chunks + `VisualContextTree`
// directly into an RGBA8888 or RGB565 (`omarchy-pocket` PSM_5650) pixel buffer using
// `tiny-skia` + `FontSystem` (`ttf-parser`).
//
// Supports:
//   - 0-RTT Multi-Layer Async Scrolling (viewport + nested horizontal/vertical scrollers)
//   - 0-RTT CSS `sticky` & `anchor_shift` spatial constraint solving
//   - 0-RTT Vector Pinch-Zoom (`1.0x .. 3.5x` infinite-DPI font & SVG path re-rasterization)
//   - Hierarchical `VisualContextTree` clip masks (rounded rects + SVG clip paths)
//   - Scroll- & Zoom-Aware Semantic Hit-Testing (`<a>`, `<input>`, `<button>`, `[role=tab]`)

use std::collections::HashMap;
use tiny_skia::{
    Color, FillRule, FilterQuality, GradientStop, LineCap, LineJoin, LinearGradient, Mask, Paint,
    Path, PathBuilder, Pixmap, PixmapPaint, Point, PremultipliedColorU8, Rect, SpreadMode,
    Stroke, StrokeDash, Transform,
};

use crate::fonts::FontSystem;
use crate::protocol::{
    decode_pdl_packet, CornerRadii4, PDLClipNode, PDLCommand, PDLDrawOp, PDLGradientStop,
    PDLHitRegion, RetainedPDLScene, SpatialKind, ZERO_RADII,
};
use crate::svg_path::{add_rounded_rect_subpath, build_rounded_rect_path, parse_svg_path};

pub type Matrix2D = [f32; 6];

fn mul_matrix(m1: Matrix2D, m2: Matrix2D) -> Matrix2D {
    [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ]
}

fn translate_matrix(m: Matrix2D, tx: f32, ty: f32) -> Matrix2D {
    if tx == 0.0 && ty == 0.0 {
        return m;
    }
    mul_matrix(m, [1.0, 0.0, 0.0, 1.0, tx, ty])
}

fn to_skia_transform(m: Matrix2D) -> Transform {
    Transform::from_row(m[0], m[1], m[2], m[3], m[4], m[5])
}

fn u32_to_color(c: u32, extra_alpha: f32) -> Color {
    let r = ((c >> 24) & 0xff) as f32 / 255.0;
    let g = ((c >> 16) & 0xff) as f32 / 255.0;
    let b = ((c >> 8) & 0xff) as f32 / 255.0;
    let a = (((c & 0xff) as f32 / 255.0) * extra_alpha).clamp(0.0, 1.0);
    Color::from_rgba(r, g, b, a).unwrap_or(Color::BLACK)
}

fn normalize_gradient_stops(stops: &[PDLGradientStop], extra_alpha: f32) -> Vec<GradientStop> {
    if stops.is_empty() {
        return Vec::new();
    }
    stops
        .iter()
        .enumerate()
        .map(|(idx, st)| {
            let mut c = st.color;
            if (c & 0xff) == 0 {
                // Inherit RGB from nearest non-transparent stop so CSS `transparent` fades cleanly
                let neighbor = stops[idx + 1..]
                    .iter()
                    .find(|s| (s.color & 0xff) > 0)
                    .or_else(|| stops[..idx].iter().rev().find(|s| (s.color & 0xff) > 0));
                if let Some(nb) = neighbor {
                    c = nb.color & 0xffff_ff00;
                }
            }
            GradientStop::new(st.pos.clamp(0.0, 1.0), u32_to_color(c, extra_alpha))
        })
        .collect()
}

pub struct RenderStats {
    pub commands_executed: u32,
    pub pending_images: u32,
}

pub struct NativeDisplayListPlayer {
    pub scene: RetainedPDLScene,
    pub scroll_offsets: HashMap<u32, [f32; 2]>,
    pub zoom: f32,
    pub zoom_origin_css: [f32; 2],
    pub fonts: FontSystem,

    asset_pixmaps: HashMap<String, Pixmap>,
    svg_cache: HashMap<String, Option<Path>>,
    last_scene_url: String,
    pixmap: Option<Pixmap>,
    unpremul_buf: Vec<u8>,
}

impl Default for NativeDisplayListPlayer {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeDisplayListPlayer {
    pub fn new() -> Self {
        Self {
            scene: RetainedPDLScene::new(),
            scroll_offsets: HashMap::new(),
            zoom: 1.0,
            zoom_origin_css: [0.0, 0.0],
            fonts: FontSystem::new(),
            asset_pixmaps: HashMap::new(),
            svg_cache: HashMap::new(),
            last_scene_url: String::new(),
            pixmap: None,
            unpremul_buf: Vec::new(),
        }
    }

    pub fn apply_binary_packet(&mut self, packet_bytes: &[u8]) -> Result<u32, String> {
        let pkt = decode_pdl_packet(packet_bytes)?;
        self.scene
            .try_apply(pkt)
            .map_err(|missing| format!("Missing {} chunks (base mismatch)", missing.len()))?;
        self.on_scene_updated();
        Ok(self.scene.rev)
    }

    pub fn on_scene_updated(&mut self) {
        if self.scene.meta.url != self.last_scene_url {
            let prev_base = self.last_scene_url.split('?').next().unwrap_or("");
            let next_base = self.scene.meta.url.split('?').next().unwrap_or("");
            if prev_base != next_base || self.last_scene_url == "about:blank" || self.last_scene_url.is_empty() {
                self.scroll_offsets.clear();
                self.zoom = 1.0;
                self.zoom_origin_css = [0.0, 0.0];
            }
            self.last_scene_url = self.scene.meta.url.clone();
        }
        for (sid, cur) in self.scroll_offsets.iter_mut() {
            if let Some(sn) = self.scene.scroll_nodes.get(sid) {
                cur[0] = cur[0].clamp(sn.min_offset[0], sn.max_offset[0]);
                cur[1] = cur[1].clamp(sn.min_offset[1], sn.max_offset[1]);
            }
        }
    }

    pub fn upload_asset_tile(&mut self, asset_id: &str, width: u32, height: u32, rgba: &[u8]) -> bool {
        if width == 0 || height == 0 || rgba.len() < (width as usize * height as usize * 4) {
            return false;
        }
        let Some(mut pm) = Pixmap::new(width, height) else {
            return false;
        };
        let dst = pm.pixels_mut();
        for (i, px) in dst.iter_mut().enumerate() {
            let base = i * 4;
            let r = rgba[base];
            let g = rgba[base + 1];
            let b = rgba[base + 2];
            let a = rgba[base + 3];
            let pm_r = ((r as u16 * a as u16 + 127) / 255) as u8;
            let pm_g = ((g as u16 * a as u16 + 127) / 255) as u8;
            let pm_b = ((b as u16 * a as u16 + 127) / 255) as u8;
            if let Some(c) = PremultipliedColorU8::from_rgba(pm_r, pm_g, pm_b, a) {
                *px = c;
            }
        }
        self.asset_pixmaps.insert(asset_id.to_string(), pm);
        true
    }

    pub fn viewport_scroller_id(&self) -> u32 {
        for sn in self.scene.scroll_nodes.values() {
            if sn.is_viewport {
                return sn.spatial_id;
            }
        }
        1
    }

    pub fn get_viewport_scroll_css_y(&self) -> f32 {
        let sid = self.viewport_scroller_id();
        let dpr = if self.scene.meta.dpr > 0.0 { self.scene.meta.dpr } else { 1.0 };
        self.scroll_offsets.get(&sid).map(|o| o[1] / dpr).unwrap_or(0.0)
    }

    pub fn set_viewport_scroll_css_y(&mut self, css_y: f32) {
        let sid = self.viewport_scroller_id();
        let dpr = if self.scene.meta.dpr > 0.0 { self.scene.meta.dpr } else { 1.0 };
        let dev_y = css_y * dpr;
        let (min_y, max_y) = self
            .scene
            .scroll_nodes
            .get(&sid)
            .map(|sn| (sn.min_offset[1], sn.max_offset[1].max(3200.0 * dpr)))
            .unwrap_or((0.0, 4000.0 * dpr));
        let prev_x = self.scroll_offsets.get(&sid).map(|o| o[0]).unwrap_or(0.0);
        self.scroll_offsets.insert(sid, [prev_x, dev_y.clamp(min_y, max_y)]);
    }

    pub fn scroll_at_css_point(&mut self, css_x: f32, css_y: f32, delta_css_x: f32, delta_css_y: f32) {
        if self.zoom > 1.01 {
            let max_pan_x = self.scene.meta.css_viewport[0] * (self.zoom - 1.0);
            if delta_css_x.abs() > 0.1 {
                self.zoom_origin_css[0] =
                    (self.zoom_origin_css[0] + delta_css_x / self.zoom).clamp(0.0, max_pan_x.max(0.0));
            }
        }

        let dpr = if self.scene.meta.dpr > 0.0 { self.scene.meta.dpr } else { 1.0 };
        let dev_x = (css_x / self.zoom + self.zoom_origin_css[0]) * dpr;
        let dev_y = (css_y / self.zoom + self.zoom_origin_css[1]) * dpr;
        let vp_sid = self.viewport_scroller_id();
        let vp_off = self.scroll_offsets.get(&vp_sid).copied().unwrap_or([0.0, 0.0]);

        let mut hit_nested: Option<(u32, [f32; 2])> = None;
        for sn in self.scene.scroll_nodes.values() {
            if sn.is_viewport {
                continue;
            }
            let r = sn.scrollport_rect;
            let tx = dev_x + vp_off[0];
            let ty = dev_y + vp_off[1];
            if tx >= r[0] && tx <= r[0] + r[2] && ty >= r[1] && ty <= r[1] + r[3] {
                let cur = self.scroll_offsets.get(&sn.spatial_id).copied().unwrap_or([0.0, 0.0]);
                let can_x = sn.max_offset[0] > sn.min_offset[0] && delta_css_x.abs() >= delta_css_y.abs();
                let can_y = sn.max_offset[1] > sn.min_offset[1] && delta_css_y.abs() > delta_css_x.abs();
                if can_x {
                    let nx = (cur[0] + delta_css_x * dpr).clamp(sn.min_offset[0], sn.max_offset[0]);
                    if (nx - cur[0]).abs() > 1e-3 {
                        hit_nested = Some((sn.spatial_id, [nx, cur[1]]));
                        break;
                    }
                }
                if can_y {
                    let ny = (cur[1] + delta_css_y * dpr).clamp(sn.min_offset[1], sn.max_offset[1]);
                    if (ny - cur[1]).abs() > 1e-3 {
                        hit_nested = Some((sn.spatial_id, [cur[0], ny]));
                        break;
                    }
                }
            }
        }
        if let Some((sid, next_off)) = hit_nested {
            self.scroll_offsets.insert(sid, next_off);
            return;
        }

        let (min_x, max_x, min_y, max_y) = self
            .scene
            .scroll_nodes
            .get(&vp_sid)
            .map(|sn| {
                (
                    sn.min_offset[0],
                    sn.max_offset[0],
                    sn.min_offset[1],
                    sn.max_offset[1].max(2400.0 * dpr),
                )
            })
            .unwrap_or((0.0, 0.0, 0.0, 3600.0 * dpr));
        self.scroll_offsets.insert(
            vp_sid,
            [
                (vp_off[0] + delta_css_x * dpr).clamp(min_x, max_x),
                (vp_off[1] + delta_css_y * dpr).clamp(min_y, max_y),
            ],
        );
    }

    pub fn set_zoom(&mut self, next_zoom: f32, center_css_x: f32, center_css_y: f32) {
        let clamped = ((next_zoom * 100.0).round() / 100.0).clamp(1.0, 3.5);
        if clamped <= 1.01 {
            self.zoom = 1.0;
            self.zoom_origin_css = [0.0, 0.0];
            return;
        }
        let cx = if center_css_x >= 0.0 {
            center_css_x
        } else {
            self.scene.meta.css_viewport[0] * 0.5
        };
        let cy = if center_css_y >= 0.0 {
            center_css_y
        } else {
            self.scene.meta.css_viewport[1] * 0.35
        };
        let doc_x = self.zoom_origin_css[0] + cx / self.zoom;
        let doc_y = self.zoom_origin_css[1] + cy / self.zoom;
        self.zoom = clamped;
        let max_ox = (self.scene.meta.css_viewport[0] * (1.0 - 1.0 / clamped)).max(0.0);
        let max_oy = (self.scene.meta.css_viewport[1] * (1.0 - 1.0 / clamped)).max(0.0);
        self.zoom_origin_css = [
            (doc_x - cx / clamped).clamp(0.0, max_ox),
            (doc_y - cy / clamped).clamp(0.0, max_oy),
        ];
    }

    pub fn hit_test_css(&self, css_x: f32, css_y: f32) -> Option<&PDLHitRegion> {
        let doc_view_x = self.zoom_origin_css[0] + css_x / self.zoom;
        let doc_view_y = self.zoom_origin_css[1] + css_y / self.zoom;
        let scroll_css_y = self.get_viewport_scroll_css_y();
        let vp_sid = self.viewport_scroller_id();
        let dpr = if self.scene.meta.dpr > 0.0 { self.scene.meta.dpr } else { 1.0 };
        let scroll_css_x = self.scroll_offsets.get(&vp_sid).map(|o| o[0] / dpr).unwrap_or(0.0);

        for h in self.scene.hit_regions.iter().rev() {
            let tx = if h.fixed_to_viewport { doc_view_x } else { doc_view_x + scroll_css_x };
            let ty = if h.fixed_to_viewport { doc_view_y } else { doc_view_y + scroll_css_y };
            if tx >= h.rect[0] && tx <= h.rect[0] + h.rect[2] && ty >= h.rect[1] && ty <= h.rect[1] + h.rect[3] {
                return Some(h);
            }
        }
        None
    }

    /// Render the retained scene into an unpremultiplied `RGBA8888` framebuffer of `(width_px, height_px)`.
    pub fn render_rgba(
        &mut self,
        width_px: u32,
        height_px: u32,
        target_css_w: f32,
        target_css_h: f32,
        raster_scale: f32,
        top_offset_css: f32,
    ) -> (&[u8], RenderStats) {
        let need_new = self
            .pixmap
            .as_ref()
            .map(|p| p.width() != width_px || p.height() != height_px)
            .unwrap_or(true);
        if need_new {
            self.pixmap = Pixmap::new(width_px.max(1), height_px.max(1));
        }
        let stats = self.render_into_pixmap(target_css_w, target_css_h, raster_scale, top_offset_css);

        let pm = self.pixmap.as_ref().unwrap();
        let src = pm.data();
        self.unpremul_buf.resize(src.len(), 0);
        for (dst_chunk, src_chunk) in self.unpremul_buf.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
            let a = src_chunk[3];
            if a == 255 {
                dst_chunk.copy_from_slice(src_chunk);
            } else if a == 0 {
                dst_chunk.copy_from_slice(&[0, 0, 0, 0]);
            } else {
                let a32 = a as u32;
                dst_chunk[0] = ((src_chunk[0] as u32 * 255 + a32 / 2) / a32).min(255) as u8;
                dst_chunk[1] = ((src_chunk[1] as u32 * 255 + a32 / 2) / a32).min(255) as u8;
                dst_chunk[2] = ((src_chunk[2] as u32 * 255 + a32 / 2) / a32).min(255) as u8;
                dst_chunk[3] = a;
            }
        }
        (&self.unpremul_buf, stats)
    }

    /// Convert rendered surface directly to `PSM_5650` RGB565 (red in low 5 bits, matching `omarchy-pocket/host/src/media.rs`).
    pub fn render_rgb565(
        &mut self,
        width_px: u32,
        height_px: u32,
        target_css_w: f32,
        target_css_h: f32,
        raster_scale: f32,
        top_offset_css: f32,
    ) -> (Vec<u8>, RenderStats) {
        let (rgba, stats) = self.render_rgba(
            width_px,
            height_px,
            target_css_w,
            target_css_h,
            raster_scale,
            top_offset_css,
        );
        let mut out = Vec::with_capacity((width_px as usize) * (height_px as usize) * 2);
        for px in rgba.chunks_exact(4) {
            let r5 = (px[0] >> 3) as u16;
            let g6 = (px[1] >> 2) as u16;
            let b5 = (px[2] >> 3) as u16;
            let word = r5 | (g6 << 5) | (b5 << 11);
            out.extend_from_slice(&word.to_le_bytes());
        }
        (out, stats)
    }

    fn render_into_pixmap(
        &mut self,
        target_css_w: f32,
        target_css_h: f32,
        raster_scale: f32,
        top_offset_css: f32,
    ) -> RenderStats {
        let Some(mut pm) = self.pixmap.take() else {
            return RenderStats {
                commands_executed: 0,
                pending_images: 0,
            };
        };

        // Clear aperture to white
        pm.fill(Color::WHITE);

        if self.scene.rev == 0 || self.scene.chunk_order.is_empty() {
            self.pixmap = Some(pm);
            return RenderStats {
                commands_executed: 0,
                pending_images: 0,
            };
        }

        let record_dpr = if self.scene.meta.dpr > 0.0 {
            self.scene.meta.dpr
        } else {
            1.0
        };
        let unit_scale = (raster_scale * self.zoom) / record_dpr;
        let root_ox = -self.zoom_origin_css[0] * raster_scale * self.zoom;
        let root_oy = top_offset_css * raster_scale - self.zoom_origin_css[1] * raster_scale * self.zoom;
        let root_matrix: Matrix2D = [unit_scale, 0.0, 0.0, unit_scale, root_ox, root_oy];

        // Viewport base mask (`[0, top_offset_css * rs, target_css_w * rs, target_css_h * rs]`)
        let mut viewport_mask = Mask::new(pm.width(), pm.height());
        if let Some(ref mut vm) = viewport_mask {
            if let Some(vp_path) = build_rounded_rect_path(
                [
                    0.0,
                    top_offset_css * raster_scale,
                    target_css_w * raster_scale,
                    target_css_h * raster_scale,
                ],
                &ZERO_RADII,
            ) {
                vm.fill_path(&vp_path, FillRule::Winding, true, Transform::identity());
            }
        }

        // Pre-resolve spatial node world matrices
        let mut spatial_world: HashMap<u32, Matrix2D> = HashMap::new();
        let spatial_ids: Vec<u32> = self.scene.spatial_nodes.keys().copied().collect();
        for sid in spatial_ids {
            let m = self.resolve_spatial_matrix(sid, root_matrix, &mut spatial_world, 0);
            spatial_world.insert(sid, m);
        }

        let mut clip_mask_cache: HashMap<i32, Option<Mask>> = HashMap::new();
        let mut commands_executed = 0u32;
        let mut pending_images = 0u32;

        let chunk_order = self.scene.chunk_order.clone();
        for cid in &chunk_order {
            let Some(chunk) = self.scene.chunk_cache.get(cid).cloned() else {
                continue;
            };
            for cmd in &chunk.commands {
                self.execute_command(
                    &mut pm,
                    cmd,
                    None,
                    unit_scale,
                    root_matrix,
                    &mut spatial_world,
                    &viewport_mask,
                    &mut clip_mask_cache,
                    &mut commands_executed,
                    &mut pending_images,
                );
            }
        }

        self.pixmap = Some(pm);
        RenderStats {
            commands_executed,
            pending_images,
        }
    }

    fn resolve_spatial_matrix(
        &self,
        id: u32,
        root_matrix: Matrix2D,
        memo: &mut HashMap<u32, Matrix2D>,
        depth: u32,
    ) -> Matrix2D {
        if depth > 32 {
            return root_matrix;
        }
        if let Some(&hit) = memo.get(&id) {
            return hit;
        }
        let Some(node) = self.scene.spatial_nodes.get(&id) else {
            let mut m = root_matrix;
            if self.scene.scroll_nodes.contains_key(&id) {
                let off = self.scroll_offsets.get(&id).copied().unwrap_or([0.0, 0.0]);
                m = translate_matrix(m, -off[0], -off[1]);
            }
            memo.insert(id, m);
            return m;
        };

        if id == 0 && node.parent_id < 0 && node.matrix.is_none() {
            let mut m = root_matrix;
            if self.scene.scroll_nodes.contains_key(&0) {
                let off = self.scroll_offsets.get(&0).copied().unwrap_or([0.0, 0.0]);
                m = translate_matrix(m, -off[0], -off[1]);
            }
            memo.insert(0, m);
            return m;
        }

        let mut m = if node.parent_id >= 0 {
            self.resolve_spatial_matrix(node.parent_id as u32, root_matrix, memo, depth + 1)
        } else {
            root_matrix
        };

        if node.kind == SpatialKind::Scroll || self.scene.scroll_nodes.contains_key(&id) {
            let off = self.scroll_offsets.get(&id).copied().unwrap_or([0.0, 0.0]);
            m = translate_matrix(m, -off[0], -off[1]);
        } else if node.kind == SpatialKind::Transform {
            if let Some(mat) = node.matrix {
                let [ox, oy] = node.origin.unwrap_or([0.0, 0.0]);
                if ox != 0.0 || oy != 0.0 {
                    m = translate_matrix(m, ox, oy);
                }
                m = mul_matrix(m, mat);
                if ox != 0.0 || oy != 0.0 {
                    m = translate_matrix(m, -ox, -oy);
                }
            }
        } else if node.kind == SpatialKind::Sticky {
            if let Some(ref st) = node.sticky {
                let scroll_off = self.scroll_offsets.get(&st.scroller_id).copied().unwrap_or([0.0, 0.0]);
                let mut dy = 0.0;
                if let Some(inset_top) = st.inset_top {
                    let min_top = scroll_off[1] + inset_top;
                    if st.pos_in_scroller[1] < min_top {
                        let max_shift = (st.containing_region[1] + st.containing_region[3]
                            - st.box_size[1]
                            - st.pos_in_scroller[1])
                            .max(0.0);
                        dy = (min_top - st.pos_in_scroller[1]).min(max_shift);
                    }
                }
                m = translate_matrix(m, 0.0, dy);
            }
        } else if node.kind == SpatialKind::AnchorShift {
            if let Some(ref ash) = node.anchor_shift {
                let off = self.scroll_offsets.get(&ash.scroller_id).copied().unwrap_or([0.0, 0.0]);
                let sign = if ash.negate { -1.0 } else { 1.0 };
                m = translate_matrix(
                    m,
                    if ash.x { sign * off[0] } else { 0.0 },
                    if ash.y { sign * off[1] } else { 0.0 },
                );
            }
        }

        memo.insert(id, m);
        m
    }

    fn resolve_effect_opacity(&self, effect_id: i32) -> f32 {
        if effect_id < 0 {
            return 1.0;
        }
        let mut op = 1.0f32;
        let mut cur = effect_id;
        let mut guard = 0;
        while cur >= 0 && guard < 16 {
            guard += 1;
            let Some(en) = self.scene.effect_nodes.get(&(cur as u32)) else {
                break;
            };
            op *= en.opacity;
            cur = en.parent_id;
        }
        op.clamp(0.0, 1.0)
    }

    fn get_svg_path(&mut self, svg: &str) -> Option<Path> {
        if let Some(cached) = self.svg_cache.get(svg) {
            return cached.clone();
        }
        let parsed = parse_svg_path(svg);
        if self.svg_cache.len() > 2048 {
            self.svg_cache.clear();
        }
        self.svg_cache.insert(svg.to_string(), parsed.clone());
        parsed
    }

    fn build_clip_mask(
        &mut self,
        w: u32,
        h: u32,
        clip_id: i32,
        root_matrix: Matrix2D,
        spatial_world: &mut HashMap<u32, Matrix2D>,
        viewport_mask: &Option<Mask>,
    ) -> Option<Mask> {
        let mut chain: Vec<PDLClipNode> = Vec::new();
        let mut cur = clip_id;
        let mut guard = 0;
        while cur >= 0 && guard < 20 {
            guard += 1;
            let Some(cn) = self.scene.clip_nodes.get(&(cur as u32)).cloned() else {
                break;
            };
            let next_parent = cn.parent_id;
            chain.push(cn);
            cur = next_parent;
        }
        chain.reverse();

        let mut mask = viewport_mask.clone().or_else(|| {
            let mut m = Mask::new(w, h)?;
            m.data_mut().fill(255);
            Some(m)
        })?;

        for cn in chain {
            if cn.difference {
                continue;
            }
            if cn.svg_path.is_none() && (cn.rect[2] <= 1.0 || cn.rect[3] <= 1.0) {
                // Zero-area or 1x1 CSS visually-hidden accessibility clip (`clip: rect(0,0,0,0)` / `1px`)
                mask.clear();
                return Some(mask);
            }
            let cm = self.resolve_spatial_matrix(cn.space_id, root_matrix, spatial_world, 0);
            let tf = to_skia_transform(cm);
            if let Some(ref svg) = cn.svg_path {
                if let Some(p) = self.get_svg_path(svg) {
                    mask.intersect_path(
                        &p,
                        if cn.even_odd { FillRule::EvenOdd } else { FillRule::Winding },
                        true,
                        tf,
                    );
                } else {
                    mask.clear();
                }
            } else if let Some(p) = build_rounded_rect_path(cn.rect, &cn.radii) {
                mask.intersect_path(&p, FillRule::Winding, true, tf);
            } else {
                mask.clear();
            }
        }
        Some(mask)
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_command(
        &mut self,
        pm: &mut Pixmap,
        cmd: &PDLCommand,
        extra_local: Option<Matrix2D>,
        unit_scale: f32,
        root_matrix: Matrix2D,
        spatial_world: &mut HashMap<u32, Matrix2D>,
        viewport_mask: &Option<Mask>,
        clip_cache: &mut HashMap<i32, Option<Mask>>,
        commands_executed: &mut u32,
        pending_images: &mut u32,
    ) {
        *commands_executed += 1;

        let mut m = self.resolve_spatial_matrix(cmd.spatial_id, root_matrix, spatial_world, 0);
        if let Some(extra) = extra_local {
            m = mul_matrix(m, extra);
        }

        // Resolve clip mask (`clip_id` + optional `inline_clips`)
        if cmd.clip_id >= 0 && !clip_cache.contains_key(&cmd.clip_id) {
            let built = self.build_clip_mask(
                pm.width(),
                pm.height(),
                cmd.clip_id,
                root_matrix,
                spatial_world,
                viewport_mask,
            );
            clip_cache.insert(cmd.clip_id, built);
        }

        let base_mask: Option<&Mask> = if cmd.clip_id >= 0 {
            clip_cache.get(&cmd.clip_id).and_then(|o| o.as_ref())
        } else {
            viewport_mask.as_ref()
        };

        let mut owned_inline_mask: Option<Mask> = None;
        if !cmd.inline_clips.is_empty() {
            if let Some(bm) = base_mask {
                let mut im = bm.clone();
                let tf_before_inline = to_skia_transform(m);
                for ic in &cmd.inline_clips {
                    if ic.kind == 2 {
                        if let Some(ref s) = ic.svg_path {
                            if let Some(p) = self.get_svg_path(s) {
                                im.intersect_path(
                                    &p,
                                    if ic.even_odd { FillRule::EvenOdd } else { FillRule::Winding },
                                    true,
                                    tf_before_inline,
                                );
                            }
                        }
                    } else if ic.rect[2] <= 1.0 || ic.rect[3] <= 1.0 {
                        im.clear();
                    } else if let Some(p) = build_rounded_rect_path(ic.rect, &ic.radii) {
                        im.intersect_path(&p, FillRule::Winding, true, tf_before_inline);
                    } else {
                        im.clear();
                    }
                }
                owned_inline_mask = Some(im);
            }
        }

        if let Some(it) = cmd.inline_transform {
            m = mul_matrix(m, it);
        }

        let active_mask: Option<&Mask> = owned_inline_mask.as_ref().or(base_mask);
        let tf = to_skia_transform(m);
        let base_opacity = self.resolve_effect_opacity(cmd.effect_id);

        match &cmd.draw {
            PDLDrawOp::FillRect { rect, color } => {
                if let Some(r) = Rect::from_xywh(rect[0], rect[1], rect[2], rect[3]) {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity));
                    paint.anti_alias = true;
                    pm.fill_rect(r, &paint, tf, active_mask);
                }
            }
            PDLDrawOp::FillRRect { rect, color, radii } => {
                if let Some(path) = build_rounded_rect_path(*rect, radii) {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity));
                    paint.anti_alias = true;
                    pm.fill_path(&path, &paint, FillRule::Winding, tf, active_mask);
                }
            }
            PDLDrawOp::FillRing {
                rect,
                color,
                radii,
                widths,
            } => {
                let [x, y, w, h] = *rect;
                let [tw, rw, bw, lw] = *widths;
                let mut pb = PathBuilder::new();
                add_rounded_rect_subpath(&mut pb, *rect, radii, false);
                let iw = (w - lw - rw).max(0.0);
                let ih = (h - tw - bw).max(0.0);
                if iw > 0.0 && ih > 0.0 {
                    let inner_radii: CornerRadii4 = [
                        [(radii[0][0] - lw).max(0.0), (radii[0][1] - tw).max(0.0)],
                        [(radii[1][0] - rw).max(0.0), (radii[1][1] - tw).max(0.0)],
                        [(radii[2][0] - rw).max(0.0), (radii[2][1] - bw).max(0.0)],
                        [(radii[3][0] - lw).max(0.0), (radii[3][1] - bw).max(0.0)],
                    ];
                    add_rounded_rect_subpath(&mut pb, [x + lw, y + tw, iw, ih], &inner_radii, true);
                }
                if let Some(path) = pb.finish() {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity));
                    paint.anti_alias = true;
                    pm.fill_path(&path, &paint, FillRule::EvenOdd, tf, active_mask);
                }
            }
            PDLDrawOp::DrawRect { rect, color } => {
                if let Some(path) = build_rounded_rect_path(
                    [rect[0] + 0.5, rect[1] + 0.5, (rect[2] - 1.0).max(0.0), (rect[3] - 1.0).max(0.0)],
                    &ZERO_RADII,
                ) {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity));
                    paint.anti_alias = true;
                    let stroke = Stroke {
                        width: 1.0,
                        ..Stroke::default()
                    };
                    pm.stroke_path(&path, &paint, &stroke, tf, active_mask);
                }
            }
            PDLDrawOp::DrawLine {
                from,
                to,
                color,
                width,
                dotted,
                dashed,
            } => {
                let mut pb = PathBuilder::new();
                pb.move_to(from[0], from[1]);
                pb.line_to(to[0], to[1]);
                if let Some(path) = pb.finish() {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity));
                    paint.anti_alias = true;
                    let mut stroke = Stroke {
                        width: width.max(1.0),
                        ..Stroke::default()
                    };
                    if *dotted {
                        stroke.dash = StrokeDash::new(vec![*width, *width * 1.5], 0.0);
                    } else if *dashed {
                        stroke.dash = StrokeDash::new(vec![*width * 3.0, *width * 2.0], 0.0);
                    }
                    pm.stroke_path(&path, &paint, &stroke, tf, active_mask);
                }
            }
            PDLDrawOp::OuterShadow {
                content_rect,
                shadow_rect,
                content_radii,
                shadow_radii,
                blur,
                color,
            } => {
                // Soft multi-ring outer box shadow (pure vector anti-aliased rings outside content_rect!)
                let steps = if *blur <= 1.0 { 1 } else { 4 };
                let base_alpha = (((*color & 0xff) as f32 / 255.0) * base_opacity) / (steps as f32);
                for s in 0..steps {
                    let expand = (*blur * (s + 1) as f32) / (steps as f32) * 0.65;
                    let outer = [
                        shadow_rect[0] - expand,
                        shadow_rect[1] - expand,
                        shadow_rect[2] + expand * 2.0,
                        shadow_rect[3] + expand * 2.0,
                    ];
                    let outer_rad: CornerRadii4 = [
                        [shadow_radii[0][0] + expand, shadow_radii[0][1] + expand],
                        [shadow_radii[1][0] + expand, shadow_radii[1][1] + expand],
                        [shadow_radii[2][0] + expand, shadow_radii[2][1] + expand],
                        [shadow_radii[3][0] + expand, shadow_radii[3][1] + expand],
                    ];
                    let mut pb = PathBuilder::new();
                    add_rounded_rect_subpath(&mut pb, outer, &outer_rad, false);
                    add_rounded_rect_subpath(&mut pb, *content_rect, content_radii, true);
                    if let Some(path) = pb.finish() {
                        let mut paint = Paint::default();
                        let rgb_only = (*color & 0xffff_ff00) | ((base_alpha.clamp(0.0, 1.0) * 255.0) as u32);
                        paint.set_color(u32_to_color(rgb_only, 1.0));
                        paint.anti_alias = true;
                        pm.fill_path(&path, &paint, FillRule::EvenOdd, tf, active_mask);
                    }
                }
            }
            PDLDrawOp::LinearGrad {
                rect,
                angle_deg,
                stops,
            } => {
                if let Some(r) = Rect::from_xywh(rect[0], rect[1], rect[2], rect[3]) {
                    let rad = (angle_deg - 90.0).to_radians();
                    let cx = rect[0] + rect[2] * 0.5;
                    let cy = rect[1] + rect[3] * 0.5;
                    let half_len = (rect[2] * rad.cos().abs() + rect[3] * rad.sin().abs()) * 0.5;
                    let p0 = Point::from_xy(cx - rad.cos() * half_len, cy - rad.sin() * half_len);
                    let p1 = Point::from_xy(cx + rad.cos() * half_len, cy + rad.sin() * half_len);
                    let gstops = normalize_gradient_stops(stops, base_opacity);
                    if let Some(shader) = LinearGradient::new(p0, p1, gstops, SpreadMode::Pad, Transform::identity()) {
                        let paint = Paint {
                            shader,
                            anti_alias: true,
                            ..Paint::default()
                        };
                        pm.fill_rect(r, &paint, tf, active_mask);
                    }
                }
            }
            PDLDrawOp::FillPath {
                svg_path,
                color,
                opacity,
                even_odd,
                grad,
                ..
            } => {
                let svg_copy = svg_path.clone();
                if let Some(path) = self.get_svg_path(&svg_copy) {
                    let eff_op = base_opacity * (*opacity);
                    let mut paint = Paint {
                        anti_alias: true,
                        ..Paint::default()
                    };
                    let mut used_grad = false;
                    if let Some(ref g) = grad {
                        let gstops = normalize_gradient_stops(&g.stops, eff_op);
                        if let Some(sh) = LinearGradient::new(
                            Point::from_xy(g.p0[0], g.p0[1]),
                            Point::from_xy(g.p1[0], g.p1[1]),
                            gstops,
                            SpreadMode::Pad,
                            Transform::identity(),
                        ) {
                            paint.shader = sh;
                            used_grad = true;
                        }
                    }
                    if !used_grad {
                        paint.set_color(u32_to_color(*color, eff_op));
                    }
                    pm.fill_path(
                        &path,
                        &paint,
                        if *even_odd { FillRule::EvenOdd } else { FillRule::Winding },
                        tf,
                        active_mask,
                    );
                }
            }
            PDLDrawOp::StrokePath {
                svg_path,
                color,
                opacity,
                thickness,
                cap,
                join,
                dash,
                ..
            } => {
                let svg_copy = svg_path.clone();
                if let Some(path) = self.get_svg_path(&svg_copy) {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity * (*opacity)));
                    paint.anti_alias = true;
                    let mut stroke = Stroke {
                        width: thickness.max(0.5),
                        line_cap: match cap {
                            1 => LineCap::Round,
                            2 => LineCap::Square,
                            _ => LineCap::Butt,
                        },
                        line_join: match join {
                            1 => LineJoin::Round,
                            2 => LineJoin::Bevel,
                            _ => LineJoin::Miter,
                        },
                        ..Stroke::default()
                    };
                    if !dash.is_empty() {
                        stroke.dash = StrokeDash::new(dash.clone(), 0.0);
                    }
                    pm.stroke_path(&path, &paint, &stroke, tf, active_mask);
                }
            }
            PDLDrawOp::GlyphRun {
                baseline,
                scale,
                color,
                text,
                font_family,
                font_px,
                font_weight,
                italic,
                stroke_width,
                ..
            } => {
                let px = (font_px * scale).max(6.0);
                let (maybe_path, synthetic_bold) = self.fonts.outline_glyph_run(
                    text,
                    baseline[0],
                    baseline[1],
                    px,
                    *font_weight,
                    *italic,
                    font_family,
                );
                if let Some(path) = maybe_path {
                    let mut paint = Paint::default();
                    paint.set_color(u32_to_color(*color, base_opacity));
                    paint.anti_alias = true;
                    if *stroke_width > 0.0 {
                        let stroke = Stroke {
                            width: *stroke_width,
                            ..Stroke::default()
                        };
                        pm.stroke_path(&path, &paint, &stroke, tf, active_mask);
                    } else {
                        pm.fill_path(&path, &paint, FillRule::Winding, tf, active_mask);
                        if synthetic_bold {
                            let stroke = Stroke {
                                width: (px * 0.032).clamp(0.35, 1.2),
                                line_join: LineJoin::Round,
                                ..Stroke::default()
                            };
                            pm.stroke_path(&path, &paint, &stroke, tf, active_mask);
                        }
                    }
                }
            }
            PDLDrawOp::Image {
                dst_rect,
                asset_id,
                ..
            } => {
                if let Some(tile_pm) = self.asset_pixmaps.get(asset_id) {
                    if dst_rect[2] > 0.0 && dst_rect[3] > 0.0 {
                        let sx = dst_rect[2] / (tile_pm.width().max(1) as f32);
                        let sy = dst_rect[3] / (tile_pm.height().max(1) as f32);
                        let img_mat = mul_matrix(m, [sx, 0.0, 0.0, sy, dst_rect[0], dst_rect[1]]);
                        let p_paint = PixmapPaint {
                            opacity: base_opacity,
                            quality: FilterQuality::Bilinear,
                            ..PixmapPaint::default()
                        };
                        pm.draw_pixmap(0, 0, tile_pm.as_ref(), &p_paint, to_skia_transform(img_mat), active_mask);
                    }
                } else {
                    *pending_images += 1;
                    if let Some(r) = Rect::from_xywh(dst_rect[0], dst_rect[1], dst_rect[2], dst_rect[3]) {
                        let mut paint = Paint::default();
                        paint.set_color_rgba8(241, 245, 249, 242);
                        pm.fill_rect(r, &paint, tf, active_mask);
                    }
                }
            }
            PDLDrawOp::SvgGroup {
                dst_rect,
                recorded_size,
                commands,
            } => {
                let sx = dst_rect[2] / recorded_size[0].max(1.0);
                let sy = dst_rect[3] / recorded_size[1].max(1.0);
                let sub_mat: Matrix2D = [sx, 0.0, 0.0, sy, dst_rect[0], dst_rect[1]];
                let combined = match extra_local {
                    Some(prev) => mul_matrix(prev, sub_mat),
                    None => sub_mat,
                };
                let sub_cmds = commands.clone();
                for sub in &sub_cmds {
                    self.execute_command(
                        pm,
                        sub,
                        Some(combined),
                        unit_scale,
                        root_matrix,
                        spatial_world,
                        viewport_mask,
                        clip_cache,
                        commands_executed,
                        pending_images,
                    );
                }
            }
        }
    }
}
