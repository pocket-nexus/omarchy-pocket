import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./companion-f9900.ts";
import { FUZZEL_MARK, fuzzelStyle, hexes, phoshStyle } from "./phosh-style.ts";
import { dark, hasOutput, isLight, parseDevices, phoneApps, themes, userDir, ppm } from "./f9900.ts";

// `pactl list sinks` and `sources` as the phone's PulseAudio 14 prints them
const SINK = "alsa_output.platform-sound_0.HiFi__hw_sprdphone_0__sink";
const SINKS = `Sink #0
\tState: SUSPENDED
\tName: ${SINK}
\tDescription: Built-in Audio 3.5mm Headphones + Internal Earpiece + Internal Speaker
\tMute: no
\tVolume: front-left: 41943 /  64% / -11.63 dB,   front-right: 41943 /  64% / -11.63 dB
\t        balance 0.00
\tBase Volume: 65536 / 100% / 0.00 dB
\tProperties:
\t\tdevice.profile.name = "HiFi: hw:sprdphone,0: sink"

Sink #3
\tState: RUNNING
\tName: bluez_sink.AA_BB
\tDescription: Headset
\tMute: yes
\tVolume: mono: 32768 /  50% / -18.06 dB
`;
const SOURCES = `Source #0
\tName: ${SINK}.monitor
\tDescription: Monitor of Built-in Audio
\tMute: no
\tVolume: front-left: 65536 / 100% / 0.00 dB,   front-right: 65536 / 100% / 0.00 dB

Source #1
\tName: alsa_input.source
\tDescription: Built-in Audio 3.5mm Headset Microphone + Internal Microphone
\tMute: no
\tVolume: mono: 65536 / 100% / 0.00 dB
`;

test("the phone's sound devices come out of pactl's text", () => {
  const sinks = parseDevices(SINKS, SINK);
  expect(sinks.map((d) => [d.name, d.volume, d.muted, d.current])).toEqual([[SINK, 64, false, true], ["bluez_sink.AA_BB", 50, true, false]]);
  expect(sinks[0]!.label).toBe("3.5mm Headphones + Internal Earpiece + Internal Speaker");
  expect(parseDevices("", SINK)).toEqual([]);
});

test("the output PulseAudio makes up when there is none is none", () => {
  expect(hasOutput(`0\t${SINK}\tmodule-alsa-card.c\ts16le 2ch 48000Hz\tSUSPENDED\n`)).toBe(true);
  expect(hasOutput("7\tauto_null\tmodule-null-sink.c\ts16le 2ch 48000Hz\tIDLE\n")).toBe(false);
  expect(hasOutput("")).toBe(false);
});

test("a sink's monitor is no microphone", () => {
  expect(parseDevices(SOURCES, "alsa_input.source").map((d) => d.name)).toEqual(["alsa_input.source"]);
});

test("the phone's apps: the often used first, the user's entry over the system's, hidden ones and Omarchy's own left out", () => {
  const home = mkdtempSync(join(tmpdir(), "f9900-"));
  const [own, system] = [join(home, "own"), join(home, "system")];
  for (const dir of [own, system]) mkdirSync(dir);
  const entry = (dir: string, id: string, lines: string) => writeFileSync(join(dir, `${id}.desktop`), `[Desktop Entry]\nType=Application\nExec=true\n${lines}\n\n[Desktop Action new]\nName=Another\n`);
  entry(system, "org.gnome.Weather", "Name=Weather");
  entry(system, "org.gnome.Calls", "Name=Calls\nName[zh_CN]=通话");
  entry(system, "sm.puri.Chatty", "Name=Chats");
  entry(own, "sm.puri.Chatty", "Name=Messages");
  entry(system, "org.gnome.Settings", "Name=Settings\nOnlyShowIn=GNOME;Unity;");
  entry(system, "lomiri", "Name=Handler\nOnlyShowIn=Unity;");
  entry(system, "hidden", "Name=Hidden\nNoDisplay=true");
  entry(system, "calc", "Name=System calculator");
  entry(own, "calc", "Name=Calculator");
  entry(system, "vim", "Name=Vim\nExec=vim %F\nTerminal=true".replace("Exec=true\n", ""));
  const apps = phoneApps(home, [own, system, join(home, "missing")]);
  expect(apps.map((a) => a.name)).toEqual(["Settings", "Calculator", "Vim", "Weather"]);
  expect(apps.map((a) => a.first)).toEqual([true, false, false, false]);
  expect(apps[0]!.command).toBe(`omarchy-pocket-launch '${join(system, "org.gnome.Settings.desktop")}'`);
  expect(apps[2]!.command).toStartWith("omarchy-pocket-term --title='Vim' -e ");
});

test("folders go by the phone's language", () => {
  const home = mkdtempSync(join(tmpdir(), "f9900-"));
  expect(userDir(home, "PICTURES", "Pictures")).toBe(join(home, "Pictures"));
  mkdirSync(join(home, ".config"));
  writeFileSync(join(home, ".config", "user-dirs.dirs"), 'XDG_PICTURES_DIR="$HOME/图片"\nXDG_DOCUMENTS_DIR="$HOME/"\n');
  expect(userDir(home, "PICTURES", "Pictures")).toBe(join(home, "图片"));
  expect(userDir(home, "DOCUMENTS", "Documents")).toBe(join(home, "Documents"));
});

test("a theme is a directory with colors, the user's own first", () => {
  const home = mkdtempSync(join(tmpdir(), "f9900-"));
  const omarchy = join(home, "omarchy");
  for (const dir of [join(omarchy, "themes", "nord"), join(omarchy, "themes", "empty"), join(home, ".config", "omarchy", "themes", "nord"), join(omarchy, "themes", "ash")]) mkdirSync(dir, { recursive: true });
  for (const dir of [join(omarchy, "themes", "nord"), join(home, ".config", "omarchy", "themes", "nord"), join(omarchy, "themes", "ash")]) writeFileSync(join(dir, "colors.toml"), "");
  expect([...themes(home, omarchy)]).toEqual([["ash", join(omarchy, "themes", "ash")], ["nord", join(home, ".config", "omarchy", "themes", "nord")]]);
});

test("light and dark themes are told by their background", () => {
  expect(isLight('accent = "#000000"\nbackground = "#eff1f5"\n')).toBe(true);
  expect(isLight('background = "#1a1b26"\n')).toBe(false);
  expect(isLight("")).toBe(false);
});

test("the applets' store keeps one JSON document by name, and no path outside itself", () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "f9900-")), "store"));
  const at = (path: string) => new URL(`https://companion.pocket/store${path}`);
  const read = (r: { status: number; body: Uint8Array }) => [r.status, JSON.parse(new TextDecoder().decode(r.body))];
  expect(read(store.handle("GET", at("/get?name=weather"), new Uint8Array()))).toEqual([200, { value: null }]);
  expect(read(store.handle("POST", at("/set?name=weather"), new TextEncoder().encode('{"places":[1]}')))).toEqual([200, { ok: true }]);
  expect(read(store.handle("GET", at("/get?name=weather"), new Uint8Array()))).toEqual([200, { value: { places: [1] } }]);
  expect(store.handle("GET", at("/get?name=..%2Fescape"), new Uint8Array()).status).toBe(400);
  expect(store.handle("POST", at("/set?name=weather"), new TextEncoder().encode("{")).status).toBe(400);
  expect(store.handle("GET", at("/list"), new Uint8Array()).status).toBe(400);
});

test("the display is off when its backlight has no power, and on when nothing tells", () => {
  const file = join(mkdtempSync(join(tmpdir(), "f9900-")), "bl_power");
  expect(dark(file)).toBe(false);
  writeFileSync(file, "4\n");
  expect(dark(file)).toBe(true);
  writeFileSync(file, "0\n");
  expect(dark(file)).toBe(false);
});

test("a theme's colours on the phone's lock and bars", () => {
  const colors = 'mode = "dark"\naccent = "#7aa2f7"\nbackground = "#1a1b26"\nforeground = "#a9b1d6"\nbright_foreground = "#c0caf5"\nlighter_background = "#24283b"\n';
  expect(hexes(colors)).toEqual({ accent: "#7aa2f7", background: "#1a1b26", foreground: "#a9b1d6", bright_foreground: "#c0caf5", lighter_background: "#24283b" });
  const css = phoshStyle(colors, 'border        = "#010203"\nborder-active = "#040506"\n');
  expect(css).toContain("@define-color phosh_bg_color #1a1b26;");
  expect(css).toContain("border: 3px solid #040506;");
  expect(phoshStyle(colors, "", "file:///a%20b.jpg")).toContain('#1a1b26 url("file:///a%20b.jpg") center / cover no-repeat;');
  const launcher = fuzzelStyle(colors, "/etc/xdg/fuzzel/fuzzel.ini");
  expect(launcher.startsWith(`${FUZZEL_MARK}\n[main]\ninclude=/etc/xdg/fuzzel/fuzzel.ini\nfont=`)).toBe(true);
  expect(launcher).toContain("\nborder=7aa2f7ff\n");
  for (const text of [launcher, fuzzelStyle("")]) expect(text).not.toMatch(/undefined|null|NaN|#[0-9a-f]{6}/);
  // a theme with next to nothing in it still gives a whole sheet
  for (const sheet of [css, phoshStyle("")]) {
    expect(sheet).not.toMatch(/undefined|null|NaN/);
    expect(sheet.split("{").length).toBe(sheet.split("}").length);
  }
});

test("a picture of the screen is read whole or not at all", () => {
  const pixels = [1, 2, 3, 10, 13, 32];
  const data = Buffer.concat([Buffer.from("P6\n2 1\n255\n"), Buffer.from(pixels)]);
  const picture = ppm(data)!;
  expect([picture.w, picture.h, ...picture.rgb]).toEqual([2, 1, ...pixels]);
  expect(ppm(data.subarray(0, -1))).toBeNull();
  expect(ppm(Buffer.from("P5\n2 1\n255\nab"))).toBeNull();
});
