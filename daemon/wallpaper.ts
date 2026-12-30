// The stage's wallpaper from Omarchy's current background
// (~/.local/state/omarchy/current/background, which omarchy-theme-bg-set and
// omarchy-theme-set point at). Omarchy's backgrounds are up to 8192 x 4608;
// vipsthumbnail shrinks on load and crops to the top panel's 1024 x 768
// pixels, as Omarchy's own omarchy-menu-images does for its thumbnails. The
// result is cut into the textures the shell can upload (a power of two of at
// most 512 per side): raw RGBA8888 files the host program reads itself. The
// shell names the panel's size (1920 x 1080 on the AYN Thor); a tile at the
// right or bottom edge is padded to a power of two and runs off the panel.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { F9900, scaledRgb } from "./f9900.ts";
import type { WallTile } from "./protocol.ts";

/** the RG DS Plus's top panel, for a request that names no size */
const PANEL: [number, number] = [1024, 768];
const TILE = 512;
const pow2 = (n: number) => 2 ** Math.ceil(Math.log2(n));
/** backgrounds whose tiles stay in the runtime directory (tmpfs: RAM), for the picker's previews */
const KEEP = F9900 ? 48 : 4;

/** The background scaled and cropped by vips: W x H pixels of three or four bytes. */
async function vipsPixels(source: string, base: string, W: number, H: number, fit: boolean): Promise<Uint8Array> {
  const scaled = `${base}.v`;
  const raw = `${base}.raw`;
  const env = { ...process.env, VIPS_CONCURRENCY: "1", VIPS_WARNING: "0" };
  const crop = fit ? [] : ["--smartcrop=centre"];
  const thumb = Bun.spawn(["vipsthumbnail", source, "--size", `${W}x${H}`, ...crop, "-o", fit ? `${scaled}.fit.v` : scaled], { env, stderr: "pipe" });
  if ((await thumb.exited) !== 0) throw new Error(`vipsthumbnail ${source}: ${(await new Response(thumb.stderr).text()).trim().split("\n").pop()}`);
  if (fit) {
    // the whole picture, centred on black
    const embed = Bun.spawn(["vips", "gravity", `${scaled}.fit.v`, scaled, "centre", String(W), String(H), "--extend", "black"], { env, stderr: "pipe" });
    if ((await embed.exited) !== 0) throw new Error(`vips gravity: ${(await new Response(embed.stderr).text()).trim().split("\n").pop()}`);
    rmSync(`${scaled}.fit.v`, { force: true });
  }
  const save = Bun.spawn(["vips", "rawsave", scaled, raw], { env, stderr: "pipe" });
  if ((await save.exited) !== 0) throw new Error(`vips rawsave: ${(await new Response(save.stderr).text()).trim().split("\n").pop()}`);
  const pixels = readFileSync(raw);
  rmSync(scaled, { force: true });
  rmSync(raw, { force: true });
  return pixels;
}

export async function wallpaper(runtime: string, home: string, requested?: string, fit = false, size: [number, number] = PANEL): Promise<WallTile[]> {
  const [W, H] = size.length === 2 && size.every((v) => Number.isInteger(v) && v > 0 && v <= 4096) ? size : PANEL;
  const source = realpathSync(requested || join(home, ".local", "state", "omarchy", "current", "background"));
  const stat = statSync(source);
  const key = new Bun.CryptoHasher("md5").update(`${source}\n${stat.mtimeMs}\n${stat.size}\n${fit}\n${W}x${H}`).digest("hex").slice(0, 12);
  // the f9900 keeps every theme's on its disk: scaling one takes python a second there
  const dir = F9900 ? join(home, ".cache", "omarchy-pocket", "wall") : join(runtime, "omarchy-pocket", "wall");
  mkdirSync(dir, { recursive: true });
  const tiles: WallTile[] = [];
  for (let row = 0; row * TILE < H; row++) {
    for (let col = 0; col * TILE < W; col++) {
      const w = pow2(Math.min(TILE, W - col * TILE));
      const h = pow2(Math.min(TILE, H - row * TILE));
      tiles.push({ file: join(dir, `${key}-${col}-${row}.rgba`), x: col * TILE, y: row * TILE, w, h });
    }
  }
  if (tiles.every((t) => existsSync(t.file))) return tiles;

  const pixels = F9900 ? await scaledRgb(source, W, H, fit, join(dir, key)) : await vipsPixels(source, join(dir, key), W, H, fit);
  const bands = pixels.length / (W * H);
  if (bands !== 3 && bands !== 4) throw new Error(`${source}: ${pixels.length} bytes after scaling, not ${W}x${H}`);

  for (const t of tiles) {
    const out = new Uint8Array(t.w * t.h * 4);
    // the padding past the panel's edge stays transparent black
    for (let y = 0; y < Math.min(t.h, H - t.y); y++) {
      let from = ((t.y + y) * W + t.x) * bands;
      let to = y * t.w * 4;
      for (let x = 0; x < Math.min(t.w, W - t.x); x++, from += bands, to += 4) {
        out[to] = pixels[from]!;
        out[to + 1] = pixels[from + 1]!;
        out[to + 2] = pixels[from + 2]!;
        out[to + 3] = bands === 4 ? pixels[from + 3]! : 255;
      }
    }
    writeFileSync(t.file, out);
  }

  // keep the newest backgrounds' tiles; a theme switch back reuses them
  const keys = [...new Set(readdirSync(dir).filter((n) => n.endsWith(".rgba")).map((n) => n.split("-")[0]!))];
  const byAge = keys.map((k) => ({ k, at: statSync(join(dir, `${k}-0-0.rgba`)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { k } of byAge.slice(KEEP)) for (const n of readdirSync(dir)) if (n.startsWith(`${k}-`)) rmSync(join(dir, n), { force: true });
  return tiles;
}
