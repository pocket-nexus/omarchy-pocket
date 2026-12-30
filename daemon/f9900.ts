// omarchy-pocketd on the f9900 phone (OMARCHY_POCKET_PLATFORM=f9900, set by
// f9900/units/omarchy-pocketd.service): Droidian, under the phone's own
// desktop (Phosh), whose bar, notifications and lock screen go on
// underneath. So here the daemon takes no notifications, no volume keys and
// no sleep; it reads and sets what the phone's own services keep:
//
//   sound       PulseAudio 14 through pactl, which has no JSON and no
//               get-default-sink: its English text is read
//   brightness  gnome-settings-daemon's Power.Screen (sysfs is root's)
//   signal      ModemManager's properties, read only
//   apps        the desktop entries Phosh would show, started in a scope of
//               their own, so they outlive this daemon
//   pictures    GdkPixbuf (python3-gi), in place of vips
//
// Calls and texts are its own (telephony/): Omarchy's Phone and Messages take
// the place of the phone's.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App, AudioDevice, AudioPanel, SystemState } from "./protocol.ts";

export const F9900 = process.env.OMARCHY_POCKET_PLATFORM === "f9900";

async function output(argv: string[]): Promise<string> {
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? text : "";
  } catch {
    return "";
  }
}

async function must(argv: string[]) {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } });
  const [text, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(text.trim().split("\n").pop() || `${argv[0]} exited ${code}`);
}

// ---- sound ------------------------------------------------------------------

/** `pactl list sinks|sources` in English: each device's name, words, level and mute. */
export function parseDevices(text: string, current: string): AudioDevice[] {
  return text.split(/\n(?=(?:Sink|Source) #\d+)/).flatMap((block) => {
    const field = (name: string) => new RegExp(`^\\t${name}: (.*)$`, "m").exec(block)?.[1]?.trim() ?? "";
    const name = field("Name");
    if (!name || name.endsWith(".monitor")) return [];
    const levels = [...field("Volume").matchAll(/(\d+)%/g)].map((m) => Number(m[1]));
    return [{
      name,
      label: field("Description").replace(/^Built-in Audio /, "") || name,
      volume: levels.length ? Math.round(levels.reduce((a, b) => a + b, 0) / levels.length) : 0,
      muted: field("Mute") === "yes",
      current: name === current,
    }];
  });
}

export async function audioPanel(): Promise<AudioPanel> {
  const [info, sinks, sources] = await Promise.all([output(["pactl", "info"]), output(["pactl", "list", "sinks"]), output(["pactl", "list", "sources"])]);
  const current = (kind: string) => new RegExp(`^Default ${kind}: (.*)$`, "m").exec(info)?.[1]?.trim() ?? "";
  // the phone names a device by everything it can be; the bar's panel needs a word
  const short = (list: AudioDevice[], word: string) => list.map((d) => ({ ...d, label: /Speaker|Earpiece|Microphone|Headset/i.test(d.label) ? word : d.label }));
  return { outputs: short(parseDevices(sinks, current("Sink")), "Phone"), inputs: short(parseDevices(sources, current("Source")), "Microphone") };
}

export async function audioState(): Promise<SystemState["audio"]> {
  const [info, sinks] = await Promise.all([output(["pactl", "info"]), output(["pactl", "list", "sinks"])]);
  const name = /^Default Sink: (.*)$/m.exec(info)?.[1]?.trim() ?? "";
  const list = parseDevices(sinks, name);
  const sink = list.find((d) => d.current) ?? list[0];
  return sink ? { volume: sink.volume, muted: sink.muted } : null;
}

/** Whether a list of sinks (`pactl list short sinks`) has one of the phone's: without any, PulseAudio makes one up. */
export const hasOutput = (sinks: string) => sinks.split("\n").some((line) => /^\d+\t(?!auto_null\t)/.test(line));
export const audible = async () => hasOutput(await output(["pactl", "list", "short", "sinks"]));

/** PulseAudio's 100% is the phone's loudest: nothing above it. */
export async function audioSet(kind: "sink" | "source", name: string, change: { volume?: number; muted?: boolean; current?: boolean }) {
  if (change.volume !== undefined) await must(["pactl", `set-${kind}-volume`, name, `${Math.max(0, Math.min(100, Math.round(change.volume)))}%`]);
  if (change.muted !== undefined) await must(["pactl", `set-${kind}-mute`, name, change.muted ? "1" : "0"]);
  if (change.current) await must(["pactl", `set-default-${kind}`, name]);
}

// ---- brightness ---------------------------------------------------------------

/** Whether the display is off: its backlight's bl_power is 0 when lit. */
export function dark(file = "/sys/class/backlight/sprd_backlight/bl_power"): boolean {
  try {
    return Number(readFileSync(file, "utf8")) !== 0;
  } catch {
    return false;
  }
}

const SCREEN = ["org.gnome.SettingsDaemon.Power", "/org/gnome/SettingsDaemon/Power", "org.gnome.SettingsDaemon.Power.Screen", "Brightness"];

export async function brightness(): Promise<number | null> {
  const percent = Number((await output(["busctl", "--user", "get-property", ...SCREEN])).trim().split(" ")[1]);
  return Number.isFinite(percent) && percent >= 0 ? percent : null;
}

export async function setBrightness(percent: number) {
  await must(["busctl", "--user", "set-property", ...SCREEN, "i", String(Math.max(5, Math.min(100, Math.round(percent))))]);
}

// ---- battery and signal ---------------------------------------------------------

export function battery(): SystemState["battery"] {
  const read = (name: string) => {
    try {
      return readFileSync(`/sys/class/power_supply/battery/${name}`, "utf8").trim();
    } catch {
      return "";
    }
  };
  const percent = Number(read("capacity") || NaN);
  const status = read("status");
  return Number.isFinite(percent) ? { percent, charging: status === "Charging" || status === "Full" } : null;
}

const MODEM = ["busctl", "--system", "get-property", "org.freedesktop.ModemManager1", "/org/freedesktop/ModemManager1/Modem/0"];
/** MM_MODEM_STATE_REGISTERED: this and above, the phone is on a network */
const REGISTERED = 8;

/** The modem's signal, state and operator: three properties, nothing sent to the modem. */
export async function cellular(): Promise<SystemState["cellular"]> {
  const [facts, operator] = await Promise.all([
    output([...MODEM, "org.freedesktop.ModemManager1.Modem", "SignalQuality", "State"]),
    output([...MODEM, "org.freedesktop.ModemManager1.Modem.Modem3gpp", "OperatorName"]),
  ]);
  const signal = Number(/^\(ub\) (\d+)/m.exec(facts)?.[1]);
  const state = Number(/^i (-?\d+)/m.exec(facts)?.[1]);
  if (!Number.isFinite(signal) || !Number.isFinite(state)) return null;
  return { signal, connected: state >= REGISTERED, name: /^s "(.*)"/m.exec(operator)?.[1] ?? "" };
}

// ---- the phone's apps ---------------------------------------------------------------

/** What a phone is for comes first; the rest go by name. */
const FIRST = ["firefox", "org.gnome.Contacts", "droidian-camera", "org.gnome.Settings"];
/** Omarchy Pocket's own window has these (a terminal, Phone and Messages), or they are parts of the system and no app */
const HIDDEN = new Set(["org.gnome.Calls", "sm.puri.Chatty", "org.gnome.Console", "org.fcitx.Fcitx5", "lomiri-handler-appid", "mobi.phosh.PhoshTour", "dev.omarchy.pocket"]);

export function phoneApps(home: string, dirs = [join(home, ".local/share/applications"), join(home, ".local/share/flatpak/exports/share/applications"), "/var/lib/flatpak/exports/share/applications", "/usr/share/applications"]): App[] {
  const seen = new Map<string, App | null>();
  for (const dir of dirs) {
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".desktop"));
    } catch {
      continue;
    }
    for (const file of files) {
      const id = file.slice(0, -".desktop".length);
      if (seen.has(id)) continue; // the user's entry overrides the system's
      let text = "";
      try {
        text = readFileSync(join(dir, file), "utf8");
      } catch {
        continue;
      }
      const entry = /\[Desktop Entry\]\n([\s\S]*?)(?=\n\[|$)/.exec(text)?.[1] ?? "";
      const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(entry)?.[1]?.trim() ?? "";
      const only = field("OnlyShowIn").split(";").filter(Boolean);
      const hidden = HIDDEN.has(id) || field("Type") !== "Application" || field("NoDisplay") === "true" || field("Hidden") === "true" || !field("Exec") || (only.length > 0 && !only.some((d) => d === "GNOME" || d === "Phosh"));
      const command = field("Terminal") === "true" ? `omarchy-pocket-term --title='${(field("Name") || id).replace(/'/g, "")}' -e ${field("Exec").replace(/\s+%[a-zA-Z]/g, "")}` : `omarchy-pocket-launch '${join(dir, file).replace(/'/g, `'\\''`)}'`;
      seen.set(id, hidden ? null : { id, name: field("Name") || id, command, first: FIRST.includes(id) });
    }
  }
  const rank = (a: App) => (FIRST.indexOf(a.id) + 1 || FIRST.length + 1);
  return [...seen.values()].filter((a): a is App => a !== null).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

// ---- pictures -----------------------------------------------------------------------

/** GdkPixbuf reads the picture, turns it as its EXIF says, scales it to cover
 *  the box (or to fit it, on black) and writes W x H RGB rows. */
const SCALE = `
import sys, gi
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf
source, out, W, H, fit = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == "1"
_, w, h = GdkPixbuf.Pixbuf.get_file_info(source)
k = max(W / w, H / h) if not fit else min(W / w, H / h)
if w and h and k < 0.5: p = GdkPixbuf.Pixbuf.new_from_file_at_scale(source, max(W, round(w * k)) if not fit else round(w * k), -1, True)
else: p = GdkPixbuf.Pixbuf.new_from_file(source)
p = p.apply_embedded_orientation() or p
w, h = p.get_width(), p.get_height()
k = min(W / w, H / h) if fit else max(W / w, H / h)
sw, sh = max(1, round(w * k)), max(1, round(h * k))
page = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, W, H)
page.fill(0x000000ff)
x, y = (W - sw) // 2, (H - sh) // 2
dx, dy = max(0, x), max(0, y)
p.composite(page, dx, dy, min(W, sw), min(H, sh), x, y, sw / w, sh / h, GdkPixbuf.InterpType.BILINEAR, 255)
stride, data = page.get_rowstride(), page.get_pixels()
with open(out, "wb") as f:
    for row in range(H): f.write(data[row * stride:row * stride + W * 3])
`;

/** `source` as W x H RGB bytes. */
export async function scaledRgb(source: string, W: number, H: number, fit: boolean, scratch: string): Promise<Uint8Array> {
  const out = `${scratch}.rgb`;
  await must(["python3", "-c", SCALE, source, out, String(W), String(H), fit ? "1" : "0"]);
  const pixels = new Uint8Array(readFileSync(out));
  rmSync(out, { force: true });
  if (pixels.length !== W * H * 3) throw new Error(`${source}: ${pixels.length} bytes after scaling, not ${W}x${H}`);
  return pixels;
}

// ---- themes ----------------------------------------------------------------------------

export const paths = (home: string, omarchy: string) => {
  const state = join(home, ".local", "state", "omarchy");
  return { state, current: join(state, "current"), toggles: join(state, "toggles"), themes: [join(home, ".config", "omarchy", "themes"), join(omarchy, "themes")], shell: join(home, ".config", "omarchy", "shell.json") };
};

/** Every theme's directory by name, the user's own before Omarchy's. */
export function themes(home: string, omarchy: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const dir of paths(home, omarchy).themes) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) if (!out.has(name) && existsSync(join(dir, name, "colors.toml"))) out.set(name, join(dir, name));
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

const PICTURE = /\.(png|jpe?g|webp|jxl|gif|bmp)$/i;
export const picturesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => PICTURE.test(n)).sort().map((n) => join(dir, n)) : []);
export const backgrounds = (theme: string) => picturesIn(join(theme, "backgrounds"));

/** One of the user's folders (xdg-user-dirs: their names follow the phone's language). */
export function userDir(home: string, name: "PICTURES" | "DOCUMENTS", fallback: string): string {
  let text = "";
  try {
    text = readFileSync(join(home, ".config", "user-dirs.dirs"), "utf8");
  } catch {}
  const path = new RegExp(`^XDG_${name}_DIR="(.*)"$`, "m").exec(text)?.[1]?.replace("$HOME", home);
  return path && path !== `${home}/` && path !== home ? path : join(home, fallback);
}

/** Whether colors.toml's background is a light one. */
export function isLight(toml: string): boolean {
  const hex = /^background\s*=\s*"#([0-9a-fA-F]{6})"/m.exec(toml)?.[1];
  if (!hex) return false;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r! + 0.587 * g! + 0.114 * b! > 140;
}

/** A binary PPM of 8 bits a channel; null for anything else. */
export function ppm(data: Uint8Array): { rgb: Uint8Array; w: number; h: number } | null {
  const head = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(Buffer.from(data.buffer, data.byteOffset, Math.min(data.length, 64)).toString("latin1"));
  if (!head) return null;
  const [w, h] = [Number(head[1]), Number(head[2])];
  const rgb = data.subarray(head[0].length, head[0].length + w * h * 3);
  return w * h > 0 && rgb.length === w * h * 3 ? { rgb, w, h } : null;
}

export function writeAtomic(file: string, text: string) {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

export const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
