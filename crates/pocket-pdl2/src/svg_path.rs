// crates/pocket-pdl2/src/svg_path.rs
//
// Zero-dependency SVG Path (`M/L/H/V/C/S/Q/T/A/Z`) & Rounded-Rect / Ring builder
// producing `tiny_skia::Path` at full floating-point vector precision.

use std::f32::consts::PI;
use tiny_skia::{Path, PathBuilder};
use crate::protocol::CornerRadii4;

const KAPPA: f32 = 0.5522847498;

pub fn add_rounded_rect_subpath(
    pb: &mut PathBuilder,
    rect: [f32; 4],
    radii: &CornerRadii4,
    ccw: bool,
) {
    let [x, y, w, h] = rect;
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    let max_rx = w * 0.5;
    let max_ry = h * 0.5;
    let tlx = radii[0][0].max(0.0).min(max_rx);
    let tly = radii[0][1].max(0.0).min(max_ry);
    let trx = radii[1][0].max(0.0).min(max_rx);
    let try_ = radii[1][1].max(0.0).min(max_ry);
    let brx = radii[2][0].max(0.0).min(max_rx);
    let bry = radii[2][1].max(0.0).min(max_ry);
    let blx = radii[3][0].max(0.0).min(max_rx);
    let bly = radii[3][1].max(0.0).min(max_ry);

    if tlx == 0.0 && trx == 0.0 && brx == 0.0 && blx == 0.0 && tly == 0.0 && try_ == 0.0 && bry == 0.0 && bly == 0.0 {
        if !ccw {
            pb.move_to(x, y);
            pb.line_to(x + w, y);
            pb.line_to(x + w, y + h);
            pb.line_to(x, y + h);
            pb.close();
        } else {
            pb.move_to(x, y);
            pb.line_to(x, y + h);
            pb.line_to(x + w, y + h);
            pb.line_to(x + w, y);
            pb.close();
        }
        return;
    }

    if !ccw {
        pb.move_to(x + tlx, y);
        pb.line_to(x + w - trx, y);
        if trx > 0.0 || try_ > 0.0 {
            pb.cubic_to(
                x + w - trx + trx * KAPPA,
                y,
                x + w,
                y + try_ - try_ * KAPPA,
                x + w,
                y + try_,
            );
        }
        pb.line_to(x + w, y + h - bry);
        if brx > 0.0 || bry > 0.0 {
            pb.cubic_to(
                x + w,
                y + h - bry + bry * KAPPA,
                x + w - brx + brx * KAPPA,
                y + h,
                x + w - brx,
                y + h,
            );
        }
        pb.line_to(x + blx, y + h);
        if blx > 0.0 || bly > 0.0 {
            pb.cubic_to(
                x + blx - blx * KAPPA,
                y + h,
                x,
                y + h - bly + bly * KAPPA,
                x,
                y + h - bly,
            );
        }
        pb.line_to(x, y + tly);
        if tlx > 0.0 || tly > 0.0 {
            pb.cubic_to(
                x,
                y + tly - tly * KAPPA,
                x + tlx - tlx * KAPPA,
                y,
                x + tlx,
                y,
            );
        }
        pb.close();
    } else {
        pb.move_to(x + tlx, y);
        if tlx > 0.0 || tly > 0.0 {
            pb.cubic_to(
                x + tlx - tlx * KAPPA,
                y,
                x,
                y + tly - tly * KAPPA,
                x,
                y + tly,
            );
        }
        pb.line_to(x, y + h - bly);
        if blx > 0.0 || bly > 0.0 {
            pb.cubic_to(
                x,
                y + h - bly + bly * KAPPA,
                x + blx - blx * KAPPA,
                y + h,
                x + blx,
                y + h,
            );
        }
        pb.line_to(x + w - brx, y + h);
        if brx > 0.0 || bry > 0.0 {
            pb.cubic_to(
                x + w - brx + brx * KAPPA,
                y + h,
                x + w,
                y + h - bry + bry * KAPPA,
                x + w,
                y + h - bry,
            );
        }
        pb.line_to(x + w, y + try_);
        if trx > 0.0 || try_ > 0.0 {
            pb.cubic_to(
                x + w,
                y + try_ - try_ * KAPPA,
                x + w - trx + trx * KAPPA,
                y,
                x + w - trx,
                y,
            );
        }
        pb.close();
    }
}

pub fn build_rounded_rect_path(rect: [f32; 4], radii: &CornerRadii4) -> Option<Path> {
    let mut pb = PathBuilder::new();
    add_rounded_rect_subpath(&mut pb, rect, radii, false);
    pb.finish()
}

pub fn parse_svg_path(d: &str) -> Option<Path> {
    let mut pb = PathBuilder::new();
    let bytes = d.as_bytes();
    let mut i = 0usize;

    let skip_ws_comma = |idx: &mut usize| {
        while *idx < bytes.len() {
            let b = bytes[*idx];
            if b.is_ascii_whitespace() || b == b',' {
                *idx += 1;
            } else {
                break;
            }
        }
    };

    let parse_num = |idx: &mut usize| -> Option<f32> {
        skip_ws_comma(idx);
        if *idx >= bytes.len() {
            return None;
        }
        let start = *idx;
        if bytes[*idx] == b'+' || bytes[*idx] == b'-' {
            *idx += 1;
        }
        let mut saw_digit = false;
        while *idx < bytes.len() && bytes[*idx].is_ascii_digit() {
            saw_digit = true;
            *idx += 1;
        }
        if *idx < bytes.len() && bytes[*idx] == b'.' {
            *idx += 1;
            while *idx < bytes.len() && bytes[*idx].is_ascii_digit() {
                saw_digit = true;
                *idx += 1;
            }
        }
        if !saw_digit {
            *idx = start;
            return None;
        }
        if *idx < bytes.len() && (bytes[*idx] == b'e' || bytes[*idx] == b'E') {
            let exp_pos = *idx;
            *idx += 1;
            if *idx < bytes.len() && (bytes[*idx] == b'+' || bytes[*idx] == b'-') {
                *idx += 1;
            }
            let mut exp_digits = false;
            while *idx < bytes.len() && bytes[*idx].is_ascii_digit() {
                exp_digits = true;
                *idx += 1;
            }
            if !exp_digits {
                *idx = exp_pos;
            }
        }
        std::str::from_utf8(&bytes[start..*idx]).ok()?.parse::<f32>().ok()
    };

    let parse_flag = |idx: &mut usize| -> Option<bool> {
        skip_ws_comma(idx);
        if *idx >= bytes.len() {
            return None;
        }
        let b = bytes[*idx];
        if b == b'0' {
            *idx += 1;
            Some(false)
        } else if b == b'1' {
            *idx += 1;
            Some(true)
        } else {
            None
        }
    };

    let mut cur_x = 0.0f32;
    let mut cur_y = 0.0f32;
    let mut start_x = 0.0f32;
    let mut start_y = 0.0f32;
    let mut last_ctrl: Option<(f32, f32)> = None;
    let mut last_cmd = b' ';

    while i < bytes.len() {
        skip_ws_comma(&mut i);
        if i >= bytes.len() {
            break;
        }
        let c = bytes[i];
        let cmd = if c.is_ascii_alphabetic() {
            i += 1;
            c
        } else if last_cmd != b' ' {
            match last_cmd {
                b'M' => b'L',
                b'm' => b'l',
                other => other,
            }
        } else {
            break;
        };

        let rel = cmd.is_ascii_lowercase();
        match cmd.to_ascii_uppercase() {
            b'M' => {
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x += cur_x;
                    y += cur_y;
                }
                pb.move_to(x, y);
                cur_x = x;
                cur_y = y;
                start_x = x;
                start_y = y;
                last_ctrl = None;
            }
            b'L' => {
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x += cur_x;
                    y += cur_y;
                }
                pb.line_to(x, y);
                cur_x = x;
                cur_y = y;
                last_ctrl = None;
            }
            b'H' => {
                let mut x = parse_num(&mut i)?;
                if rel {
                    x += cur_x;
                }
                pb.line_to(x, cur_y);
                cur_x = x;
                last_ctrl = None;
            }
            b'V' => {
                let mut y = parse_num(&mut i)?;
                if rel {
                    y += cur_y;
                }
                pb.line_to(cur_x, y);
                cur_y = y;
                last_ctrl = None;
            }
            b'C' => {
                let mut x1 = parse_num(&mut i)?;
                let mut y1 = parse_num(&mut i)?;
                let mut x2 = parse_num(&mut i)?;
                let mut y2 = parse_num(&mut i)?;
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x1 += cur_x;
                    y1 += cur_y;
                    x2 += cur_x;
                    y2 += cur_y;
                    x += cur_x;
                    y += cur_y;
                }
                pb.cubic_to(x1, y1, x2, y2, x, y);
                last_ctrl = Some((x2, y2));
                cur_x = x;
                cur_y = y;
            }
            b'S' => {
                let (x1, y1) = match last_ctrl {
                    Some((cx, cy)) if matches!(last_cmd, b'C' | b'c' | b'S' | b's') => {
                        (2.0 * cur_x - cx, 2.0 * cur_y - cy)
                    }
                    _ => (cur_x, cur_y),
                };
                let mut x2 = parse_num(&mut i)?;
                let mut y2 = parse_num(&mut i)?;
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x2 += cur_x;
                    y2 += cur_y;
                    x += cur_x;
                    y += cur_y;
                }
                pb.cubic_to(x1, y1, x2, y2, x, y);
                last_ctrl = Some((x2, y2));
                cur_x = x;
                cur_y = y;
            }
            b'Q' => {
                let mut x1 = parse_num(&mut i)?;
                let mut y1 = parse_num(&mut i)?;
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x1 += cur_x;
                    y1 += cur_y;
                    x += cur_x;
                    y += cur_y;
                }
                pb.quad_to(x1, y1, x, y);
                last_ctrl = Some((x1, y1));
                cur_x = x;
                cur_y = y;
            }
            b'T' => {
                let (x1, y1) = match last_ctrl {
                    Some((cx, cy)) if matches!(last_cmd, b'Q' | b'q' | b'T' | b't') => {
                        (2.0 * cur_x - cx, 2.0 * cur_y - cy)
                    }
                    _ => (cur_x, cur_y),
                };
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x += cur_x;
                    y += cur_y;
                }
                pb.quad_to(x1, y1, x, y);
                last_ctrl = Some((x1, y1));
                cur_x = x;
                cur_y = y;
            }
            b'A' => {
                let rx = parse_num(&mut i)?.abs();
                let ry = parse_num(&mut i)?.abs();
                let x_rot = parse_num(&mut i)?;
                let large_arc = parse_flag(&mut i)?;
                let sweep = parse_flag(&mut i)?;
                let mut x = parse_num(&mut i)?;
                let mut y = parse_num(&mut i)?;
                if rel {
                    x += cur_x;
                    y += cur_y;
                }
                svg_arc_to_cubics(&mut pb, cur_x, cur_y, rx, ry, x_rot, large_arc, sweep, x, y);
                cur_x = x;
                cur_y = y;
                last_ctrl = None;
            }
            b'Z' => {
                pb.close();
                cur_x = start_x;
                cur_y = start_y;
                last_ctrl = None;
            }
            _ => break,
        }
        last_cmd = cmd;
    }

    pb.finish()
}

#[allow(clippy::too_many_arguments)]
fn svg_arc_to_cubics(
    pb: &mut PathBuilder,
    x1: f32,
    y1: f32,
    mut rx: f32,
    mut ry: f32,
    x_axis_rotation_deg: f32,
    large_arc: bool,
    sweep: bool,
    x2: f32,
    y2: f32,
) {
    if (x1 - x2).abs() < 1e-5 && (y1 - y2).abs() < 1e-5 {
        return;
    }
    if rx < 1e-5 || ry < 1e-5 {
        pb.line_to(x2, y2);
        return;
    }

    let phi = x_axis_rotation_deg.to_radians();
    let cos_phi = phi.cos();
    let sin_phi = phi.sin();

    let dx2 = (x1 - x2) * 0.5;
    let dy2 = (y1 - y2) * 0.5;
    let x1p = cos_phi * dx2 + sin_phi * dy2;
    let y1p = -sin_phi * dx2 + cos_phi * dy2;

    let rx_sq = rx * rx;
    let ry_sq = ry * ry;
    let x1p_sq = x1p * x1p;
    let y1p_sq = y1p * y1p;

    let lambda = x1p_sq / rx_sq + y1p_sq / ry_sq;
    if lambda > 1.0 {
        let s = lambda.sqrt();
        rx *= s;
        ry *= s;
    }

    let rx_sq = rx * rx;
    let ry_sq = ry * ry;
    let num = (rx_sq * ry_sq - rx_sq * y1p_sq - ry_sq * x1p_sq).max(0.0);
    let den = (rx_sq * y1p_sq + ry_sq * x1p_sq).max(1e-9);
    let sign = if large_arc == sweep { -1.0 } else { 1.0 };
    let coef = sign * (num / den).sqrt();

    let cxp = coef * (rx * y1p) / ry;
    let cyp = coef * -(ry * x1p) / rx;

    let cx = cos_phi * cxp - sin_phi * cyp + (x1 + x2) * 0.5;
    let cy = sin_phi * cxp + cos_phi * cyp + (y1 + y2) * 0.5;

    let vec_angle = |ux: f32, uy: f32, vx: f32, vy: f32| -> f32 {
        let dot = ux * vx + uy * vy;
        let det = ux * vy - uy * vx;
        det.atan2(dot)
    };

    let ux = (x1p - cxp) / rx;
    let uy = (y1p - cyp) / ry;
    let vx = (-x1p - cxp) / rx;
    let vy = (-y1p - cyp) / ry;

    let theta1 = vec_angle(1.0, 0.0, ux, uy);
    let mut dtheta = vec_angle(ux, uy, vx, vy);
    if !sweep && dtheta > 0.0 {
        dtheta -= 2.0 * PI;
    } else if sweep && dtheta < 0.0 {
        dtheta += 2.0 * PI;
    }

    let segments = ((dtheta.abs() / (PI * 0.5)).ceil() as usize).max(1);
    let delta = dtheta / segments as f32;
    let alpha = (4.0 / 3.0) * (delta * 0.25).tan();

    let map_pt = |px: f32, py: f32| -> (f32, f32) {
        (
            cos_phi * rx * px - sin_phi * ry * py + cx,
            sin_phi * rx * px + cos_phi * ry * py + cy,
        )
    };

    let mut t = theta1;
    for _ in 0..segments {
        let t2 = t + delta;
        let (c1, s1) = (t.cos(), t.sin());
        let (c2, s2) = (t2.cos(), t2.sin());

        let p1 = map_pt(c1 - alpha * s1, s1 + alpha * c1);
        let p2 = map_pt(c2 + alpha * s2, s2 - alpha * c2);
        let p = map_pt(c2, s2);
        pb.cubic_to(p1.0, p1.1, p2.0, p2.1, p.0, p.1);
        t = t2;
    }
}
