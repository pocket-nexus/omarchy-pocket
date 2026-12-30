// Omarchy's commands on the f9900, for the menu and for a terminal there:
// f9900/bin/run is linked under each name and passes it on as the first
// argument, which picks the command. Omarchy's own are bash over jq, socat, gum and
// Hyprland on Arch; these keep the same state files (~/.local/state/omarchy,
// ~/.config/omarchy/shell.json), so what they set reads the same.
//
//   omarchy-shell [-q] <target> <method> [args...]     a call to the shell
//   omarchy-theme-list, omarchy-theme-current
//   omarchy-theme-switcher --print-rows                rows for the shell's picker
//   omarchy-theme-set <name>, omarchy-theme-bg-set <picture>, omarchy-theme-bg-next
//   omarchy-theme-bg-switcher                          the picker over the theme's backgrounds; prints the choice
//   omarchy-bar position|background|set ...            shell.json
//   omarchy-toggle-bar, omarchy-toggle-screensaver, omarchy-toggle-enabled <flag>
//   omarchy-launch-screensaver
//   omarchy-capture-screenshot [-q]                    the screen as a PNG in ~/Pictures
//   omarchy-pocket-term [--title=T] [--dir=D] [-e cmd args...]
//   omarchy-pocket-dress                               the theme and its background on the phone's lock and bars
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { OMARCHY_PATH, RUNTIME, shellPath } from "./paths.ts";
import { backgrounds, isFile, isLight, paths, picturesIn, ppm, themes, userDir, writeAtomic } from "./f9900.ts";
import { FUZZEL_MARK, fuzzelStyle, phoshStyle } from "./phosh-style.ts";

const HOME = process.env.HOME ?? "/home/f9900";
const at = paths(HOME, OMARCHY_PATH);
const [name = "", ...args] = process.argv.slice(2);

function die(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

/** One request over omarchy-shell's socket; null when the shell has no such method or is away. */
async function call(words: string[]): Promise<string | null> {
  let reply = "";
  try {
    await new Promise<void>((done, fail) => {
      Bun.connect({
        unix: shellPath,
        socket: {
          open: (socket) => void socket.write(words.join("\x1f") + "\x1e"),
          data: (_, chunk) => void (reply += chunk.toString()),
          close: () => done(),
          error: (_, error) => fail(error),
        },
      }).catch(fail);
    });
  } catch {
    return null;
  }
  return reply.startsWith("OK\x1f") ? reply.slice(3, reply.indexOf("\x1e")) : null;
}

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const themeName = () => read(join(at.current, "theme.name")).trim();
const themeDir = () => join(at.current, "theme");
const background = () => {
  try {
    return readlinkSync(join(at.current, "background"));
  } catch {
    return "";
  }
};

/** Points `link` at `target`, whatever it was. */
function link(target: string, path: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  rmSync(path, { recursive: true, force: true });
  symlinkSync(target, path);
}

/** The theme's pictures and the user's own for it. */
const choices = () => [...backgrounds(themeDir()), ...picturesIn(join(HOME, ".config", "omarchy", "backgrounds", themeName()))];

const gsettings = (...words: string[]) => void Bun.spawnSync(["gsettings", "set", ...words], { stdio: ["ignore", "ignore", "ignore"] });

/** Phosh in the theme's colours over its background (f9900/phosh). The
 *  wallpapers are the user's own again once that is off (omarchy-pocket-session). */
function dress() {
  const picture = background();
  const uri = picture && Bun.pathToFileURL(picture).href;
  writeAtomic(join(at.current, "phosh.css"), phoshStyle(read(join(themeDir(), "colors.toml")), read(join(themeDir(), "shell.lock.toml")), uri));
  if (!picture || !existsSync(join(HOME, ".config/systemd/user/mobi.phosh.Shell.service.d/50-omarchy.conf"))) return;
  gsettings("org.gnome.desktop.background", "picture-uri", uri);
  gsettings("org.gnome.desktop.background", "picture-uri-dark", uri);
  gsettings("org.gnome.desktop.screensaver", "picture-uri", uri);
  const [launcher, base] = [join(HOME, ".config/fuzzel/fuzzel.ini"), "/etc/xdg/fuzzel/fuzzel.ini"];
  if (existsSync(launcher) && !read(launcher).startsWith(FUZZEL_MARK)) return;
  writeAtomic(launcher, fuzzelStyle(read(join(themeDir(), "colors.toml")), isFile(base) ? base : ""));
}

async function setBackground(picture: string) {
  const path = resolve(picture);
  if (!isFile(path)) die(`File does not exist: ${path}`);
  link(path, join(at.current, "background"));
  dress();
  await call(["background", "set", path]);
}

async function setTheme(wanted: string) {
  const id = wanted.toLowerCase().replace(/<[^>]+>/g, "").trim().replace(/\s+/g, "-");
  const dir = themes(HOME, OMARCHY_PATH).get(id);
  if (!dir) die(`Theme '${wanted}' does not exist`);
  link(dir, themeDir());
  writeAtomic(join(at.current, "theme.name"), `${id}\n`);
  // the background last chosen for this theme, else its first
  const remembered = read(join(at.state, "theme-backgrounds", id)).trim();
  const picture = [remembered, ...backgrounds(dir)].find((p) => p && isFile(p));
  if (picture) link(picture, join(at.current, "background"));
  // the phone's own apps go dark or light with it, unless the user turned that off
  if (!existsSync(join(at.toggles, "phone-colors-off"))) {
    const light = isLight(read(join(dir, "colors.toml")));
    gsettings("org.gnome.desktop.interface", "color-scheme", light ? "prefer-light" : "prefer-dark");
    // GTK 3 apps go by the name of their theme
    gsettings("org.gnome.desktop.interface", "gtk-theme", light ? "adw-gtk3" : "adw-gtk3-dark");
  }
  dress();
  await call(["omarchy.indicators", "refresh"]);
  if (picture) await call(["background", "set", picture]);
}

interface ShellConfig {
  bar?: { position?: string; background?: string; transparent?: boolean; layout?: Record<string, { id: string; [key: string]: unknown }[]> };
  [key: string]: unknown;
}

async function bar(words: string[]) {
  const config: ShellConfig = JSON.parse(read(at.shell) || "{}");
  const b = (config.bar ??= {});
  const [command, first, ...rest] = words;
  if (command === "position") {
    if (!first) return console.log(b.position ?? "top");
    if (!["top", "bottom"].includes(first)) die("position must be top or bottom");
    b.position = first;
  } else if (command === "background") {
    const now = b.background ?? (b.transparent ? "none" : "opaque");
    if (!first) return console.log(now);
    if (!["opaque", "glassy", "none"].includes(first)) die("background must be opaque, glassy, or none");
    b.background = first;
    delete b.transparent;
  } else if (command === "set") {
    const [key, value] = rest;
    if (!first || !key || value === undefined) die("Usage: omarchy-bar set <id> <key> <value>");
    const layout = (b.layout ??= {});
    let widget = Object.values(layout).flat().find((w) => w.id === first);
    if (!widget) (layout.center ??= []).push((widget = { id: first }));
    widget[key] = value;
  } else die("Usage: omarchy-bar position [top|bottom] | background [opaque|glassy|none] | set <id> <key> <value>");
  writeAtomic(at.shell, JSON.stringify(config, null, 2) + "\n");
  await call(["shell", "reloadConfig"]);
}

/** Flips a flag file as omarchy-toggle does; `on` or `off` sets it. */
function toggle(flag: string, to = "toggle") {
  const file = join(at.toggles, flag);
  const next = to === "toggle" ? !existsSync(file) : to === "on";
  if (next) writeAtomic(file, "");
  else rmSync(file, { force: true });
  return next;
}

/** The picker over the theme's backgrounds; resolves to the picture chosen, or "". */
async function choose(): Promise<string> {
  const pictures = choices();
  if (!pictures.length) return "";
  const dir = mkdtempSync(join(RUNTIME, "omarchy-images-"));
  const [selection, done] = [join(dir, "selection"), join(dir, "done")];
  const rows = pictures.map((p) => `${p}\t${p}`).join("\n");
  const answer = await call(["image-selector", "open", "", Buffer.from(rows).toString("base64"), background(), selection, done]);
  if (answer !== null) while (!existsSync(done)) await Bun.sleep(120);
  const picked = read(selection).trim();
  rmSync(dir, { recursive: true, force: true });
  return picked;
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function png(rgb: Uint8Array, w: number, h: number): Buffer {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    let c = 0xffffffff;
    for (const b of body) c = CRC[(c ^ b) & 255]! ^ (c >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(~c >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) rows.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * (w * 3 + 1) + 1);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array())]);
}

interface Picture {
  rgb: Uint8Array;
  w: number;
  h: number;
}

/** The phone's screen as it is, with one of its apps over the shell too: from
 *  the compositor, by the phone's own tool (a binary PPM). Null without it. */
function screen(): Picture | null {
  const tool = Bun.which("f9900-screencopy");
  if (!tool) return null;
  const file = join(process.env.XDG_RUNTIME_DIR ?? "/tmp", "omarchy-pocket-screen.ppm");
  const env = { ...process.env, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY ?? "wayland-0" };
  Bun.spawnSync([tool, file], { env, stdio: ["ignore", "ignore", "ignore"], timeout: 5000 });
  if (!isFile(file)) return null;
  const picture = ppm(readFileSync(file));
  rmSync(file, { force: true });
  return picture;
}

/** The next frame the shell draws, read back from the GPU (host/src/gpu.rs dump). */
async function shellFrame(): Promise<Picture> {
  const [w, h] = [720, 540];
  const [ask, frame] = ["/tmp/pocket-shot", "/tmp/pocket-shot-0.rgba"];
  rmSync(frame, { force: true });
  writeFileSync(ask, "");
  for (let i = 0; i < 50 && !(existsSync(frame) && !existsSync(ask)); i++) await Bun.sleep(100);
  rmSync(ask, { force: true });
  if (!existsSync(frame)) die("the shell did not draw a frame");
  await Bun.sleep(100);
  const raw = readFileSync(frame);
  rmSync(frame, { force: true });
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = ((h - 1 - y) * w + x) * 4;
      rgb.set(raw.subarray(from, from + 3), (y * w + x) * 3);
    }
  }
  return { rgb, w, h };
}

async function screenshot() {
  await Bun.sleep(900); // the menu this was chosen from goes first, and the app under it is back
  const { rgb, w, h } = screen() ?? (await shellFrame());
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const dir = userDir(HOME, "PICTURES", "Pictures");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `screenshot-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}.png`);
  writeFileSync(file, png(rgb, w, h));
  console.log(file);
  if (args[0] === "-q") return;
  // to paste, and with a notification, which shows over an app too
  if (Bun.which("wl-copy")) Bun.spawnSync(["wl-copy", "--type", "image/png"], { env: { ...process.env, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY ?? "wayland-0" }, stdio: [Bun.file(file), "ignore", "ignore"], timeout: 3000 });
  const told = Bun.which("notify-send") && Bun.spawnSync(["notify-send", "-a", "Omarchy", "-i", "camera-photo-symbolic", "Screenshot saved", file.split("/").pop()!], { stdio: ["ignore", "ignore", "ignore"], timeout: 3000 }).exitCode === 0;
  if (!told) await call(["osd", "show", JSON.stringify({ icon: "\u{f0100}", message: "Screenshot saved" })]);
}

async function terminal(words: string[]) {
  const options: { argv: string[]; title?: string; cwd?: string; env: Record<string, string> } = { argv: [], env: {} };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-e") {
      options.argv = words.slice(i + 1);
      break;
    }
    if (word.startsWith("--title=")) options.title = word.slice(8);
    else if (word.startsWith("--dir=")) options.cwd = word.slice(6);
  }
  const sid = await call(["pocket.term", "open", JSON.stringify(options)]);
  if (sid === null) die("omarchy-pocketd did not open the terminal");
  console.log(sid);
}

switch (name) {
  case "omarchy-shell": {
    const quiet = args[0] === "-q";
    const answer = await call(quiet ? args.slice(1) : args);
    if (answer === null) quiet ? process.exit(0) : die("Omarchy Pocket has no such call, or is not running");
    if (answer && !quiet) console.log(answer);
    break;
  }
  case "omarchy-theme-list":
    console.log([...themes(HOME, OMARCHY_PATH).keys()].join("\n"));
    break;
  case "omarchy-theme-current":
    console.log(themeName());
    break;
  case "omarchy-theme-switcher":
    // the picker names a row by its first column's file and previews the second
    if (args[0] !== "--print-rows") await call(["shell", "summon", "omarchy.image-picker", '{"source":"themes"}']);
    else for (const [id, dir] of themes(HOME, OMARCHY_PATH)) console.log(`${dir}/${id}.theme\t${backgrounds(dir)[0] ?? join(dir, "preview.png")}`);
    break;
  case "omarchy-theme-set":
    await setTheme(args.join(" ") || die("Usage: omarchy-theme-set <theme-name>"));
    break;
  case "omarchy-theme-bg-set":
    await setBackground(args[0] ?? die("Usage: omarchy-theme-bg-set <picture>"));
    writeAtomic(join(at.state, "theme-backgrounds", themeName()), `${background()}\n`);
    break;
  case "omarchy-theme-bg-next": {
    const all = choices();
    if (!all.length) die("No background for this theme");
    await setBackground(all[(all.indexOf(background()) + 1) % all.length]!);
    writeAtomic(join(at.state, "theme-backgrounds", themeName()), `${background()}\n`);
    break;
  }
  case "omarchy-theme-bg-switcher":
    console.log(await choose());
    break;
  case "omarchy-bar":
    await bar(args);
    break;
  case "omarchy-toggle-bar":
    toggle("bar-off", args[0]);
    await call(["omarchy.bar", "syncHidden"]);
    break;
  case "omarchy-toggle-screensaver":
    toggle("screensaver-off", args[0]);
    await call(["omarchy.indicators", "refresh"]);
    break;
  case "omarchy-launch-screensaver":
    if ((await call(["pocket.screensaver", "start"])) === null) process.exit(1);
    break;
  case "omarchy-capture-screenshot":
    await screenshot();
    break;
  case "omarchy-pocket-dress":
    dress();
    break;
  case "omarchy-pocket-term":
    await terminal(args);
    break;
  default:
    die(`omarchy-pocket: unknown name ${name}`, 2);
}
