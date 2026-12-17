// crates/pocket-pdl2/src/protocol.rs
//
// Lossless Rust decoder & retained ChunkId scene model for `PDLB-2` (magic 0x324c4450).
// Matches `pdl/pdl-protocol.ts` byte-for-byte.

use std::collections::{HashMap, HashSet};

pub const PDL_MAGIC: u32 = 0x324c_4450; // "PDL2" LE
pub const PDL_VERSION: u8 = 2;

pub type CornerRadii4 = [[f32; 2]; 4];
pub const ZERO_RADII: CornerRadii4 = [[0.0, 0.0]; 4];

#[derive(Clone, Debug, PartialEq)]
pub enum SpatialKind {
    Viewport,
    Scroll,
    Transform,
    Sticky,
    AnchorShift,
    Other,
}

#[derive(Clone, Debug)]
pub struct StickyConstraint {
    pub scroller_id: u32,
    pub pos_in_scroller: [f32; 2],
    pub box_origin: [f32; 2],
    pub box_size: [f32; 2],
    pub scrollport_size: [f32; 2],
    pub containing_region: [f32; 4],
    pub inset_top: Option<f32>,
    pub inset_right: Option<f32>,
    pub inset_bottom: Option<f32>,
    pub inset_left: Option<f32>,
}

#[derive(Clone, Debug)]
pub struct AnchorShift {
    pub scroller_id: u32,
    pub negate: bool,
    pub x: bool,
    pub y: bool,
}

#[derive(Clone, Debug)]
pub struct PDLSpatialNode {
    pub id: u32,
    pub parent_id: i32,
    pub kind: SpatialKind,
    pub matrix: Option<[f32; 6]>,
    pub origin: Option<[f32; 2]>,
    pub sticky: Option<StickyConstraint>,
    pub anchor_shift: Option<AnchorShift>,
}

#[derive(Clone, Debug)]
pub struct PDLScrollNode {
    pub spatial_id: u32,
    pub parent_spatial_id: u32,
    pub scrollport_rect: [f32; 4],
    pub min_offset: [f32; 2],
    pub max_offset: [f32; 2],
    pub is_viewport: bool,
}

#[derive(Clone, Debug)]
pub struct PDLClipNode {
    pub id: u32,
    pub parent_id: i32,
    pub space_id: u32,
    pub rect: [f32; 4],
    pub radii: CornerRadii4,
    pub svg_path: Option<String>,
    pub even_odd: bool,
    pub difference: bool,
}

#[derive(Clone, Debug)]
pub struct PDLEffectNode {
    pub id: u32,
    pub parent_id: i32,
    pub space_id: u32,
    pub output_clip_id: i32,
    pub opacity: f32,
}

#[derive(Clone, Debug)]
pub struct PDLInlineClip {
    pub kind: u8, // 0 = rect, 1 = rounded, 2 = path
    pub rect: [f32; 4],
    pub radii: CornerRadii4,
    pub svg_path: Option<String>,
    pub even_odd: bool,
}

#[derive(Clone, Debug)]
pub struct PDLGradientStop {
    pub color: u32,
    pub pos: f32,
}

#[derive(Clone, Debug)]
pub struct PDLPathGrad {
    pub p0: [f32; 2],
    pub p1: [f32; 2],
    pub stops: Vec<PDLGradientStop>,
}

#[derive(Clone, Debug)]
pub enum PDLDrawOp {
    FillRect {
        rect: [f32; 4],
        color: u32,
    },
    FillRRect {
        rect: [f32; 4],
        color: u32,
        radii: CornerRadii4,
    },
    FillRing {
        rect: [f32; 4],
        color: u32,
        radii: CornerRadii4,
        widths: [f32; 4],
    },
    DrawRect {
        rect: [f32; 4],
        color: u32,
    },
    DrawLine {
        from: [f32; 2],
        to: [f32; 2],
        color: u32,
        width: f32,
        dotted: bool,
        dashed: bool,
    },
    OuterShadow {
        content_rect: [f32; 4],
        shadow_rect: [f32; 4],
        content_radii: CornerRadii4,
        shadow_radii: CornerRadii4,
        blur: f32,
        color: u32,
    },
    LinearGrad {
        rect: [f32; 4],
        angle_deg: f32,
        stops: Vec<PDLGradientStop>,
    },
    FillPath {
        bounds: [f32; 4],
        svg_path: String,
        color: u32,
        opacity: f32,
        even_odd: bool,
        grad: Option<PDLPathGrad>,
    },
    StrokePath {
        bounds: [f32; 4],
        svg_path: String,
        color: u32,
        opacity: f32,
        thickness: f32,
        cap: u8,  // 0=butt, 1=round, 2=square
        join: u8, // 0=miter, 1=round, 2=bevel
        dash: Vec<f32>,
    },
    GlyphRun {
        rect: [f32; 4],
        baseline: [f32; 2],
        scale: f32,
        color: u32,
        text: String,
        font_family: String,
        font_px: f32,
        font_weight: u16,
        italic: bool,
        stroke_width: f32,
    },
    Image {
        dst_rect: [f32; 4],
        asset_id: String,
        src_rect: Option<[f32; 4]>,
    },
    SvgGroup {
        dst_rect: [f32; 4],
        recorded_size: [f32; 2],
        commands: Vec<PDLCommand>,
    },
}

#[derive(Clone, Debug)]
pub struct PDLCommand {
    pub spatial_id: u32,
    pub clip_id: i32,
    pub effect_id: i32,
    pub inline_clips: Vec<PDLInlineClip>,
    pub inline_transform: Option<[f32; 6]>,
    pub draw: PDLDrawOp,
}

#[derive(Clone, Debug)]
pub struct PDLChunk {
    pub chunk_id: String,
    pub commands: Vec<PDLCommand>,
}

#[derive(Clone, Debug)]
pub struct PDLHitRegion {
    pub dom_id: u32,
    pub rect: [f32; 4],
    pub role: String,
    pub fixed_to_viewport: bool,
    pub focused: bool,
    pub href: String,
    pub value: String,
    pub placeholder: String,
}

#[derive(Clone, Debug, Default)]
pub struct PDLMeta {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub css_viewport: [f32; 2],
    pub device_viewport: [f32; 2],
    pub dpr: f32,
    pub cookie_count: u32,
}

#[derive(Clone, Debug, Default)]
pub struct PDLStats {
    pub total_chunks: u32,
    pub reused_chunks: u32,
    pub transmitted_chunks: u32,
    pub total_commands: u32,
    pub glyph_runs: u32,
    pub vector_paths: u32,
    pub raster_images: u32,
    pub upstream_tape_bytes: u32,
}

#[derive(Clone, Debug)]
pub struct PDLFramePacket {
    pub rev: u32,
    pub base_rev: u32,
    pub meta: PDLMeta,
    pub stats: PDLStats,
    pub spatial_nodes: Vec<PDLSpatialNode>,
    pub scroll_nodes: Vec<PDLScrollNode>,
    pub clip_nodes: Vec<PDLClipNode>,
    pub effect_nodes: Vec<PDLEffectNode>,
    pub chunk_order: Vec<String>,
    pub transmitted_chunks: Vec<PDLChunk>,
    pub asset_ids: Vec<String>,
    pub hit_regions: Vec<PDLHitRegion>,
}

#[derive(Clone, Debug, Default)]
pub struct RetainedPDLScene {
    pub rev: u32,
    pub meta: PDLMeta,
    pub stats: PDLStats,
    pub spatial_nodes: HashMap<u32, PDLSpatialNode>,
    pub scroll_nodes: HashMap<u32, PDLScrollNode>,
    pub clip_nodes: HashMap<u32, PDLClipNode>,
    pub effect_nodes: HashMap<u32, PDLEffectNode>,
    pub chunk_cache: HashMap<String, PDLChunk>,
    pub chunk_order: Vec<String>,
    pub hit_regions: Vec<PDLHitRegion>,
}

impl RetainedPDLScene {
    pub fn new() -> Self {
        let mut s = Self::default();
        s.meta.url = "about:blank".into();
        s.meta.css_viewport = [390.0, 776.0];
        s.meta.device_viewport = [390.0, 776.0];
        s.meta.dpr = 1.0;
        s
    }

    pub fn try_apply(&mut self, pkt: PDLFramePacket) -> Result<(), Vec<String>> {
        let mut temp_known: HashSet<&str> = self.chunk_cache.keys().map(|s| s.as_str()).collect();
        for ch in &pkt.transmitted_chunks {
            temp_known.insert(ch.chunk_id.as_str());
        }
        let missing: Vec<String> = pkt
            .chunk_order
            .iter()
            .filter(|id| !temp_known.contains(id.as_str()))
            .cloned()
            .collect();
        if !missing.is_empty() {
            return Err(missing);
        }

        for ch in pkt.transmitted_chunks {
            self.chunk_cache.insert(ch.chunk_id.clone(), ch);
        }

        if self.chunk_cache.len() > 512 {
            let active: HashSet<&str> = pkt.chunk_order.iter().map(|s| s.as_str()).collect();
            let evict: Vec<String> = self
                .chunk_cache
                .keys()
                .filter(|k| !active.contains(k.as_str()))
                .take(128)
                .cloned()
                .collect();
            for k in evict {
                self.chunk_cache.remove(&k);
            }
        }

        self.rev = pkt.rev;
        self.meta = pkt.meta;
        self.stats = pkt.stats;
        self.spatial_nodes = pkt.spatial_nodes.into_iter().map(|n| (n.id, n)).collect();
        self.scroll_nodes = pkt.scroll_nodes.into_iter().map(|n| (n.spatial_id, n)).collect();
        self.clip_nodes = pkt.clip_nodes.into_iter().map(|n| (n.id, n)).collect();
        self.effect_nodes = pkt.effect_nodes.into_iter().map(|n| (n.id, n)).collect();
        self.chunk_order = pkt.chunk_order;
        self.hit_regions = pkt.hit_regions;
        Ok(())
    }
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.pos + n > self.buf.len() {
            return Err(format!("PDLB-2 unexpected EOF at {} + {} > {}", self.pos, n, self.buf.len()));
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, String> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f32(&mut self) -> Result<f32, String> {
        let b = self.take(4)?;
        Ok(f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn varu(&mut self) -> Result<u32, String> {
        let mut res: u32 = 0;
        let mut shift = 0;
        loop {
            let b = self.u8()?;
            res |= ((b & 0x7f) as u32) << shift;
            if (b & 0x80) == 0 {
                return Ok(res);
            }
            shift += 7;
            if shift > 35 {
                return Err("PDLB-2 varu overflow".into());
            }
        }
    }

    fn vars(&mut self) -> Result<i32, String> {
        let zz = self.varu()?;
        Ok(((zz >> 1) as i32) ^ -((zz & 1) as i32))
    }

    fn q4(&mut self) -> Result<f32, String> {
        Ok(self.vars()? as f32 / 16.0)
    }

    fn rect(&mut self) -> Result<[f32; 4], String> {
        Ok([self.q4()?, self.q4()?, self.q4()?, self.q4()?])
    }

    fn radii(&mut self) -> Result<CornerRadii4, String> {
        let mode = self.u8()?;
        if mode == 0 {
            return Ok(ZERO_RADII);
        }
        if mode == 1 {
            let r = self.q4()?;
            return Ok([[r, r], [r, r], [r, r], [r, r]]);
        }
        Ok([
            [self.q4()?, self.q4()?],
            [self.q4()?, self.q4()?],
            [self.q4()?, self.q4()?],
            [self.q4()?, self.q4()?],
        ])
    }

    fn bytes(&mut self) -> Result<&'a [u8], String> {
        let len = self.varu()? as usize;
        self.take(len)
    }

    fn raw16_hex(&mut self) -> Result<String, String> {
        let b = self.take(16)?;
        let mut out = String::with_capacity(32);
        for &byte in b {
            use std::fmt::Write;
            let _ = write!(&mut out, "{byte:02x}");
        }
        Ok(out)
    }
}

const HIT_ROLES: [&str; 5] = ["link", "searchbox", "textbox", "button", "tab"];

pub fn decode_pdl_packet(buf: &[u8]) -> Result<PDLFramePacket, String> {
    let mut r = BinReader::new(buf);
    let magic = r.u32()?;
    if magic != PDL_MAGIC {
        return Err(format!("Invalid PDL2 magic: 0x{magic:08x}"));
    }
    let ver = r.u8()?;
    if ver != PDL_VERSION {
        return Err(format!("Unsupported PDL version: {ver}"));
    }
    let _pkt_type = r.u8()?;
    let flags = r.u16()?;
    let rev = r.u32()?;
    let base_rev = r.u32()?;

    let str_count = r.varu()? as usize;
    let mut strings = Vec::with_capacity(str_count.max(1));
    strings.push(String::new());
    for _ in 1..str_count {
        let raw = r.bytes()?;
        strings.push(String::from_utf8_lossy(raw).into_owned());
    }
    let get_str = |idx: u32, table: &[String]| -> String {
        table.get(idx as usize).cloned().unwrap_or_default()
    };

    let url = get_str(r.varu()?, &strings);
    let title = get_str(r.varu()?, &strings);
    let css_vw = r.u16()? as f32;
    let css_vh = r.u16()? as f32;
    let dev_vw = r.u16()? as f32;
    let dev_vh = r.u16()? as f32;
    let dpr = r.f32()?;
    let cookie_count = r.varu()?;

    let stats = PDLStats {
        total_chunks: r.varu()?,
        reused_chunks: r.varu()?,
        transmitted_chunks: r.varu()?,
        total_commands: r.varu()?,
        glyph_runs: r.varu()?,
        vector_paths: r.varu()?,
        raster_images: r.varu()?,
        upstream_tape_bytes: r.varu()?,
    };

    let spatial_count = r.varu()? as usize;
    let mut spatial_nodes = Vec::with_capacity(spatial_count);
    for _ in 0..spatial_count {
        let id = r.varu()?;
        let parent_id = r.vars()?;
        let mask = r.u8()?;
        let kind = match mask & 0x07 {
            0 => SpatialKind::Viewport,
            1 => SpatialKind::Scroll,
            2 => SpatialKind::Transform,
            3 => SpatialKind::Sticky,
            4 => SpatialKind::AnchorShift,
            _ => SpatialKind::Other,
        };
        let matrix = if (mask & (1 << 3)) != 0 {
            Some([r.f32()?, r.f32()?, r.f32()?, r.f32()?, r.f32()?, r.f32()?])
        } else {
            None
        };
        let origin = if (mask & (1 << 4)) != 0 {
            Some([r.q4()?, r.q4()?])
        } else {
            None
        };
        let sticky = if (mask & (1 << 5)) != 0 {
            let scroller_id = r.varu()?;
            let pos_in_scroller = [r.q4()?, r.q4()?];
            let box_origin = [r.q4()?, r.q4()?];
            let box_size = [r.q4()?, r.q4()?];
            let scrollport_size = [r.q4()?, r.q4()?];
            let containing_region = r.rect()?;
            let im = r.u8()?;
            let inset_top = if (im & 1) != 0 { Some(r.q4()?) } else { None };
            let inset_right = if (im & 2) != 0 { Some(r.q4()?) } else { None };
            let inset_bottom = if (im & 4) != 0 { Some(r.q4()?) } else { None };
            let inset_left = if (im & 8) != 0 { Some(r.q4()?) } else { None };
            Some(StickyConstraint {
                scroller_id,
                pos_in_scroller,
                box_origin,
                box_size,
                scrollport_size,
                containing_region,
                inset_top,
                inset_right,
                inset_bottom,
                inset_left,
            })
        } else {
            None
        };
        let anchor_shift = if (mask & (1 << 6)) != 0 {
            let scroller_id = r.varu()?;
            let af = r.u8()?;
            Some(AnchorShift {
                scroller_id,
                negate: (af & 1) != 0,
                x: (af & 2) != 0,
                y: (af & 4) != 0,
            })
        } else {
            None
        };
        spatial_nodes.push(PDLSpatialNode {
            id,
            parent_id,
            kind,
            matrix,
            origin,
            sticky,
            anchor_shift,
        });
    }

    let scroll_count = r.varu()? as usize;
    let mut scroll_nodes = Vec::with_capacity(scroll_count);
    for _ in 0..scroll_count {
        scroll_nodes.push(PDLScrollNode {
            spatial_id: r.varu()?,
            parent_spatial_id: r.varu()?,
            scrollport_rect: r.rect()?,
            min_offset: [r.q4()?, r.q4()?],
            max_offset: [r.q4()?, r.q4()?],
            is_viewport: r.u8()? != 0,
        });
    }

    let clip_count = r.varu()? as usize;
    let mut clip_nodes = Vec::with_capacity(clip_count);
    for _ in 0..clip_count {
        let id = r.varu()?;
        let parent_id = r.vars()?;
        let space_id = r.varu()?;
        let rect = r.rect()?;
        let radii = r.radii()?;
        let svg = get_str(r.varu()?, &strings);
        let cf = r.u8()?;
        clip_nodes.push(PDLClipNode {
            id,
            parent_id,
            space_id,
            rect,
            radii,
            svg_path: if svg.is_empty() { None } else { Some(svg) },
            even_odd: (cf & 1) != 0,
            difference: (cf & 2) != 0,
        });
    }

    let effect_count = r.varu()? as usize;
    let mut effect_nodes = Vec::with_capacity(effect_count);
    for _ in 0..effect_count {
        effect_nodes.push(PDLEffectNode {
            id: r.varu()?,
            parent_id: r.vars()?,
            space_id: r.varu()?,
            output_clip_id: r.vars()?,
            opacity: r.f32()?,
        });
    }

    let read_chunk_id = |r: &mut BinReader<'_>, strings: &[String]| -> Result<String, String> {
        if r.u8()? == 1 {
            r.raw16_hex()
        } else {
            Ok(get_str(r.varu()?, strings))
        }
    };

    let chunk_order_len = r.varu()? as usize;
    let mut chunk_order = Vec::with_capacity(chunk_order_len);
    for _ in 0..chunk_order_len {
        chunk_order.push(read_chunk_id(&mut r, &strings)?);
    }

    let asset_len = r.varu()? as usize;
    let mut asset_ids = Vec::with_capacity(asset_len);
    for _ in 0..asset_len {
        asset_ids.push(get_str(r.varu()?, &strings));
    }

    let hit_len = r.varu()? as usize;
    let mut hit_regions = Vec::with_capacity(hit_len);
    for _ in 0..hit_len {
        let dom_id = r.varu()?;
        let rect = r.rect()?;
        let hf = r.u8()?;
        let href = get_str(r.varu()?, &strings);
        let value = get_str(r.varu()?, &strings);
        let placeholder = get_str(r.varu()?, &strings);
        hit_regions.push(PDLHitRegion {
            dom_id,
            rect,
            role: HIT_ROLES.get((hf & 0x07) as usize).copied().unwrap_or("link").into(),
            fixed_to_viewport: (hf & 8) != 0,
            focused: (hf & 16) != 0,
            href,
            value,
            placeholder,
        });
    }

    fn read_command(r: &mut BinReader<'_>, strings: &[String]) -> Result<PDLCommand, String> {
        let get_str = |idx: u32| -> String { strings.get(idx as usize).cloned().unwrap_or_default() };
        let spatial_id = r.varu()?;
        let clip_id = r.vars()?;
        let effect_id = r.vars()?;
        let tag_byte = r.u8()?;
        let op_tag = tag_byte & 0x3f;

        let mut inline_clips = Vec::new();
        if (tag_byte & 0x40) != 0 {
            let c = r.varu()? as usize;
            for _ in 0..c {
                let ck = r.u8()?;
                let rect = r.rect()?;
                if ck == 1 {
                    inline_clips.push(PDLInlineClip {
                        kind: 1,
                        rect,
                        radii: r.radii()?,
                        svg_path: None,
                        even_odd: false,
                    });
                } else if ck == 2 {
                    let s = get_str(r.varu()?);
                    let eo = r.u8()? != 0;
                    inline_clips.push(PDLInlineClip {
                        kind: 2,
                        rect,
                        radii: ZERO_RADII,
                        svg_path: Some(s),
                        even_odd: eo,
                    });
                } else {
                    inline_clips.push(PDLInlineClip {
                        kind: 0,
                        rect,
                        radii: ZERO_RADII,
                        svg_path: None,
                        even_odd: false,
                    });
                }
            }
        }

        let inline_transform = if (tag_byte & 0x80) != 0 {
            Some([r.f32()?, r.f32()?, r.f32()?, r.f32()?, r.f32()?, r.f32()?])
        } else {
            None
        };

        let draw = match op_tag {
            1 => PDLDrawOp::FillRect {
                rect: r.rect()?,
                color: r.u32()?,
            },
            2 => PDLDrawOp::FillRRect {
                rect: r.rect()?,
                color: r.u32()?,
                radii: r.radii()?,
            },
            3 => PDLDrawOp::FillRing {
                rect: r.rect()?,
                color: r.u32()?,
                radii: r.radii()?,
                widths: [r.q4()?, r.q4()?, r.q4()?, r.q4()?],
            },
            4 => PDLDrawOp::DrawRect {
                rect: r.rect()?,
                color: r.u32()?,
            },
            5 => {
                let from = [r.q4()?, r.q4()?];
                let to = [r.q4()?, r.q4()?];
                let color = r.u32()?;
                let width = r.q4()?;
                let lf = r.u8()?;
                PDLDrawOp::DrawLine {
                    from,
                    to,
                    color,
                    width,
                    dotted: (lf & 1) != 0,
                    dashed: (lf & 2) != 0,
                }
            }
            6 => PDLDrawOp::OuterShadow {
                content_rect: r.rect()?,
                shadow_rect: r.rect()?,
                content_radii: r.radii()?,
                shadow_radii: r.radii()?,
                blur: r.q4()?,
                color: r.u32()?,
            },
            7 => {
                let rect = r.rect()?;
                let angle_deg = r.f32()?;
                let n = r.varu()? as usize;
                let mut stops = Vec::with_capacity(n);
                for _ in 0..n {
                    stops.push(PDLGradientStop {
                        color: r.u32()?,
                        pos: r.f32()?,
                    });
                }
                PDLDrawOp::LinearGrad { rect, angle_deg, stops }
            }
            8 => {
                let bounds = r.rect()?;
                let svg_path = get_str(r.varu()?);
                let color = r.u32()?;
                let opacity = r.f32()?;
                let pf = r.u8()?;
                let grad = if (pf & 2) != 0 {
                    let p0 = [r.q4()?, r.q4()?];
                    let p1 = [r.q4()?, r.q4()?];
                    let n = r.varu()? as usize;
                    let mut stops = Vec::with_capacity(n);
                    for _ in 0..n {
                        stops.push(PDLGradientStop {
                            color: r.u32()?,
                            pos: r.f32()?,
                        });
                    }
                    Some(PDLPathGrad { p0, p1, stops })
                } else {
                    None
                };
                PDLDrawOp::FillPath {
                    bounds,
                    svg_path,
                    color,
                    opacity,
                    even_odd: (pf & 1) != 0,
                    grad,
                }
            }
            9 => {
                let bounds = r.rect()?;
                let svg_path = get_str(r.varu()?);
                let color = r.u32()?;
                let opacity = r.f32()?;
                let thickness = r.q4()?;
                let sf = r.u8()?;
                let mut dash = Vec::new();
                if (sf & 16) != 0 {
                    let dl = r.varu()? as usize;
                    for _ in 0..dl {
                        dash.push(r.q4()?);
                    }
                }
                PDLDrawOp::StrokePath {
                    bounds,
                    svg_path,
                    color,
                    opacity,
                    thickness,
                    cap: sf & 3,
                    join: (sf >> 2) & 3,
                    dash,
                }
            }
            10 => {
                let rect = r.rect()?;
                let baseline = [r.q4()?, r.q4()?];
                let scale = r.f32()?;
                let color = r.u32()?;
                let text = get_str(r.varu()?);
                let font_family = get_str(r.varu()?);
                let font_px = r.q4()?;
                let font_weight = r.u16()?;
                let gf = r.u8()?;
                let stroke_width = if (gf & 2) != 0 { r.q4()? } else { 0.0 };
                PDLDrawOp::GlyphRun {
                    rect,
                    baseline,
                    scale,
                    color,
                    text,
                    font_family,
                    font_px,
                    font_weight,
                    italic: (gf & 1) != 0,
                    stroke_width,
                }
            }
            11 => {
                let dst_rect = r.rect()?;
                let asset_id = get_str(r.varu()?);
                let has_src = r.u8()? != 0;
                let src_rect = if has_src { Some(r.rect()?) } else { None };
                PDLDrawOp::Image {
                    dst_rect,
                    asset_id,
                    src_rect,
                }
            }
            12 => {
                let dst_rect = r.rect()?;
                let recorded_size = [r.q4()?, r.q4()?];
                let count = r.varu()? as usize;
                let mut commands = Vec::with_capacity(count);
                for _ in 0..count {
                    commands.push(read_command(r, strings)?);
                }
                PDLDrawOp::SvgGroup {
                    dst_rect,
                    recorded_size,
                    commands,
                }
            }
            other => return Err(format!("Unknown PDL opTag: {other}")),
        };

        Ok(PDLCommand {
            spatial_id,
            clip_id,
            effect_id,
            inline_clips,
            inline_transform,
            draw,
        })
    }

    let tx_count = r.varu()? as usize;
    let mut transmitted_chunks = Vec::with_capacity(tx_count);
    for _ in 0..tx_count {
        let chunk_id = read_chunk_id(&mut r, &strings)?;
        let cmd_count = r.varu()? as usize;
        let mut commands = Vec::with_capacity(cmd_count);
        for _ in 0..cmd_count {
            commands.push(read_command(&mut r, &strings)?);
        }
        transmitted_chunks.push(PDLChunk { chunk_id, commands });
    }

    Ok(PDLFramePacket {
        rev,
        base_rev,
        meta: PDLMeta {
            url,
            title,
            loading: (flags & 1) != 0,
            can_go_back: (flags & 2) != 0,
            can_go_forward: (flags & 4) != 0,
            css_viewport: [css_vw, css_vh],
            device_viewport: [dev_vw, dev_vh],
            dpr,
            cookie_count,
        },
        stats,
        spatial_nodes,
        scroll_nodes,
        clip_nodes,
        effect_nodes,
        chunk_order,
        transmitted_chunks,
        asset_ids,
        hit_regions,
    })
}
