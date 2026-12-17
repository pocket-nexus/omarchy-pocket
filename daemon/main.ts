#!/usr/bin/env bun
// omarchy-pocketd: the Omarchy side of Omarchy Pocket. It runs as the Omarchy
// user in that user's systemd manager (omarchy-pocketd.service) and is the
// shell's only way into the system:
//
//   $XDG_RUNTIME_DIR/omarchy-pocket/bridge.sock   the shell's bridge (protocol.ts):
//       run commands, evaluate menu conditions, push SystemState
//   org.freedesktop.Notifications on the session bus (notifications.ts)
//   $XDG_RUNTIME_DIR/omarchy-shell-<id>.sock      the socket Omarchy's
//       `omarchy-shell` CLI talks to, served in place of Quickshell's; each
//       call goes to the shell as a `shell` event and the shell's answer
//       goes back to the CLI, except the targets the daemon serves itself
//       (`pocket.term`: the terminals, term.ts)
//
// Commands run as `bash -c` with this process's environment, which the unit
// sets to Omarchy's (OMARCHY_PATH, PATH with $OMARCHY_PATH/bin).
import type { Socket, UnixSocketListener } from "bun";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { bridgePath, shellPath } from "./paths.ts";
import { levelOsd, LOCK_ICON, type AppNetLine, type DaemonMessage, type Request, type RunResult, type SystemState } from "./protocol.ts";
import { AppNet } from "./companion.ts";
import { CLOSED, Notifications } from "./notifications.ts";
import { Terminals, type OpenOptions } from "./term.ts";
import { wallpaper } from "./wallpaper.ts";
import * as panels from "./panels.ts";
import * as proxy from "./proxy.ts";
import * as tailscale from "./tailscale.ts";
import { checkPassword, watchSleep } from "./session.ts";
import { Glyphs } from "./glyphs.ts";
import { commonHanzi, Ime } from "./ime.ts";
import { apps } from "./apps.ts";
import { readPins, writePins } from "./pins.ts";
import { Bar } from "./bar.ts";
import * as applets from "./applets.ts";
import { RUNTIME } from "./paths.ts";
import { Voice } from "./voice.ts";
import { volumeStepper, watchVolumeKeys } from "./volume-keys.ts";
import { ANDROID, androidState, watchAndroid } from "./android.ts";
import { UCONSOLE, watchUconsoleKeys } from "./uconsole.ts";

if (process.argv[2] === "bake") {
  await (await import("./glyphs.ts")).bakeMain(process.argv[3]!);
  process.exit(0);
}
if (process.argv[2] === "atlas-baker") {
  await (await import("./glyphs.ts")).atlasBakerMain();
  process.exit(0);
}

// systemd stops this unit with SIGTERM to its main process only
// (KillMode=process): exit through process.exit so the programs services
// supervise stop with it (Pocket Hub's tools/companion/supervise.ts)
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(0));

const HOME = process.env.HOME ?? "/home/omarchy";
const OUTPUT_LIMIT = 64 * 1024;
const LINE_LIMIT = 4 * 1024 * 1024;
const STATE_EVERY_MS = 15_000;
const ANSWER_TIMEOUT_MS = 1_500;
const CONDITION_JOBS = 4;

const log = (...parts: unknown[]) => console.error("omarchy-pocketd:", ...parts);

// ---- commands -------------------------------------------------------------

/** Keeps the last `limit` bytes of a stream. */
async function tail(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
    while (size - chunks[0]!.length >= limit) size -= chunks.shift()!.length;
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > limit ? text.slice(-limit) : text;
}

async function run(command: string): Promise<RunResult> {
  const child = Bun.spawn(["bash", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: HOME });
  const [stdout, stderr, code] = await Promise.all([tail(child.stdout, OUTPUT_LIMIT), tail(child.stderr, OUTPUT_LIMIT), child.exited]);
  return { code, stdout, stderr };
}

async function succeeds(command: string): Promise<boolean> {
  const child = Bun.spawn(["bash", "-c", command], { stdin: "ignore", stdout: "ignore", stderr: "ignore", cwd: HOME });
  return (await child.exited) === 0;
}

async function conditions(commands: string[]): Promise<boolean[]> {
  const results = new Array<boolean>(commands.length).fill(false);
  let next = 0;
  const worker = async () => {
    while (next < commands.length) {
      const index = next++;
      results[index] = await succeeds(commands[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONDITION_JOBS, commands.length) }, worker));
  return results;
}

// ---- system state ---------------------------------------------------------

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
};

async function output(argv: string[]): Promise<string | null> {
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? text.trim() : null;
  } catch {
    return null;
  }
}

/** The RG DS Plus has two Battery supplies: the CW2015 fuel gauge and the
 * charger's estimate; the gauge is the one to show. */
function battery(): SystemState["battery"] {
  if (ANDROID) return androidState().battery;
  const root = "/sys/class/power_supply";
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => read(join(root, name, "type")) === "Battery");
  } catch {
    return null;
  }
  const name = names.find((n) => n.startsWith("cw2015")) ?? names[0];
  if (!name) return null;
  const percent = Number(read(join(root, name, "capacity")));
  const status = read(join(root, name, "status"));
  return Number.isFinite(percent) ? { percent, charging: status === "Charging" || status === "Full" } : null;
}

async function network(): Promise<SystemState["network"]> {
  if (ANDROID) return androidState().network;
  const devices = (await output(["nmcli", "-t", "-f", "TYPE,STATE,CONNECTION", "device", "status"])) ?? "";
  for (const kind of ["ethernet", "wifi"] as const) {
    const line = devices.split("\n").find((l) => l.startsWith(`${kind}:connected:`));
    if (!line) continue;
    const name = line.slice(`${kind}:connected:`.length).replace(/\\:/g, ":");
    if (kind === "ethernet") return { kind, name, signal: null };
    const list = (await output(["nmcli", "-t", "-f", "IN-USE,SIGNAL", "device", "wifi", "list", "--rescan", "no"])) ?? "";
    const signal = Number(list.split("\n").find((l) => l.startsWith("*:"))?.slice(2));
    return { kind, name, signal: Number.isFinite(signal) ? signal : null };
  }
  return { kind: "none", name: "", signal: null };
}

async function audio(): Promise<SystemState["audio"]> {
  if (ANDROID) return androidState().audio;
  const text = await output(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"]);
  const match = text && /Volume:\s*([\d.]+)/.exec(text);
  return match ? { volume: Math.round(Number(match[1]) * 100), muted: text.includes("[MUTED]") } : null;
}

async function bluetooth(): Promise<SystemState["bluetooth"]> {
  if (ANDROID) return androidState().bluetooth;
  const text = await output(["busctl", "--system", "get-property", "org.bluez", "/org/bluez/hci0", "org.bluez.Adapter1", "Powered"]);
  return text ? { powered: text === "b true" } : null;
}

async function proxyState(): Promise<SystemState["proxy"]> {
  if (!proxy.installed()) return null;
  const running = (await output(["systemctl", "is-active", "mihomo.service"])) === "active";
  proxy.followUnit(running);
  return { running };
}

async function systemState(): Promise<SystemState> {
  const [net, sound, bt, proxied, tailnet] = await Promise.all([network(), audio(), bluetooth(), proxyState(), tailscale.state()]);
  return {
    battery: battery(),
    network: net,
    audio: sound,
    bluetooth: bt,
    powerProfile: panels.profile(),
    proxy: proxied,
    tailscale: tailnet,
    theme: theme(),
    media,
    bar: bar.settings(),
    idle: bar.idle(),
  };
}

const bar = new Bar(HOME);
const appNet = new AppNet(HOME, RUNTIME, log);
/** what plays on this device (SystemState.media), from the Spotify service's player */
let media: SystemState["media"] = null;
appNet.onMedia = (next) => {
  media = next;
  if (state) publish({ ...state, media });
};

// ---- the volume keys (volume-keys.ts) ---------------------------------------

// on Android the app takes the volume keys (daemon/android.ts)
if (!ANDROID) watchVolumeKeys(
  volumeStepper({
    read: audio,
    set: async (volume, unmute) => {
      if (unmute && (await output(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "0"])) === null) return false;
      return (await output(["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", `${volume}%`])) !== null;
    },
    shown: (osd) => {
      broadcast({ event: "osd", osd });
      void refreshPart("audio");
    },
  }),
  log,
);

/** omarchy-theme-set keeps the current theme in ~/.local/state/omarchy/current. */
function theme(): SystemState["theme"] {
  const current = join(HOME, ".local", "state", "omarchy", "current");
  const name = read(join(current, "theme.name"));
  const toml = read(join(current, "theme", "colors.toml"));
  if (!name || !toml) return null;
  const colors: Record<string, string> = {};
  for (const line of toml.split("\n")) {
    const match = /^(\w+)\s*=\s*"(#[0-9a-fA-F]{6})"/.exec(line.trim());
    if (match) colors[match[1]!] = match[2]!.toLowerCase();
  }
  return { name, colors };
}

let state: SystemState | null = null;
let stateText = "";
let refreshing: Promise<SystemState> | null = null;

function publish(next: SystemState) {
  const text = JSON.stringify(next);
  state = next;
  if (text !== stateText) {
    stateText = text;
    broadcast({ event: "state", state: next });
  }
}

function refresh(): Promise<SystemState> {
  refreshing ??= systemState()
    .then((next) => (publish(next), next))
    .finally(() => (refreshing = null));
  return refreshing;
}

/** Reads one part of the state again after a change to it, instead of
 *  every CLI the whole state runs (nmcli alone takes a good part of a
 *  second on the RK3568). */
async function refreshPart(part: "network" | "audio" | "bluetooth" | "powerProfile" | "proxy" | "tailscale") {
  const base = state ?? (await refresh());
  const next = { ...base };
  if (part === "network") next.network = await network();
  else if (part === "audio") next.audio = await audio();
  else if (part === "bluetooth") next.bluetooth = await bluetooth();
  else if (part === "powerProfile") next.powerProfile = panels.profile();
  else if (part === "tailscale") next.tailscale = await tailscale.state();
  else next.proxy = await proxyState();
  publish(next);
}

// ---- the bridge -----------------------------------------------------------

interface Peer {
  incoming: string;
  outgoing: Buffer[];
}
const peers = new Set<Socket<Peer>>();

function write(socket: Socket<Peer>) {
  const data = socket.data;
  while (data.outgoing.length) {
    const chunk = data.outgoing[0]!;
    const n = socket.write(chunk);
    if (n < chunk.length) {
      data.outgoing[0] = chunk.subarray(n);
      return; // drain() continues
    }
    data.outgoing.shift();
  }
}

function send(socket: Socket<Peer>, message: DaemonMessage) {
  socket.data.outgoing.push(Buffer.from(JSON.stringify(message) + "\n"));
  write(socket);
}

/** A line that is not a DaemonMessage: an app's `@net` reply. */
function sendLine(socket: Socket<Peer>, line: string) {
  socket.data.outgoing.push(Buffer.from(line + "\n"));
  write(socket);
}

function broadcast(message: DaemonMessage) {
  for (const peer of peers) send(peer, message);
}

const voice = new Voice(({ state, level }) => broadcast({ event: "voice", state, level }));
voice.onLimit = () => void voice.stop().then((text) => broadcast({ event: "voiceText", text }), () => {});

async function handle(socket: Socket<Peer>, request: Request) {
  try {
    let result: unknown;
    switch (request.method) {
      case "voiceStart":
        await voice.start();
        result = null;
        break;
      case "voiceStop":
        result = await voice.stop();
        break;
      case "voiceKey": {
        const { action, press } = request;
        if (typeof press !== "string" || !press) throw new Error("missing Menu press ID");
        if (action === "start") await voice.start(press);
        else if (action === "cancel") await voice.cancel(press);
        else if (action === "stop") {
          // Release the key reader immediately, even when local recognition takes seconds.
          void voice.stop(press).then(text => {
            if (text) broadcast({ event: "voiceText", text });
          }).catch(error => log("voice key:", error));
        } else throw new Error("unknown voice key action");
        result = null;
        break;
      }
      case "voiceCancel":
        await voice.cancel();
        result = null;
        break;
      case "run":
        result = await run(request.command);
        break;
      case "conditions":
        result = await conditions(request.commands);
        break;
      case "state":
        result = state ?? (await refresh());
        break;
      case "answer":
        answered(request.call, request.handled, request.output ?? "");
        result = null;
        break;
      case "termOpen":
        result = openTerminal({ argv: request.argv?.length ? request.argv : ["bash", "-l"], title: request.title ?? "" }, false);
        break;
      case "termInput":
        terminals.get(request.sid).input(request.text);
        result = null;
        break;
      case "termKey":
        terminals.get(request.sid).key(request.key, !!request.ctrl, !!request.alt, !!request.shift);
        result = null;
        break;
      case "termPaste":
        terminals.get(request.sid).paste(request.text);
        result = null;
        break;
      case "termClose":
        terminals.get(request.sid).kill();
        result = null;
        break;
      case "termResize":
        terminals.get(request.sid).resize(request.cols, request.rows);
        result = null;
        break;
      case "termList":
        result = terminals.list();
        for (const { sid } of terminals.list()) terminals.get(sid).attach();
        break;
      case "notifyInvoke":
        notifications.invoke(request.notice, request.action);
        result = null;
        break;
      case "notifyDismiss":
        notifications.close(request.notice, CLOSED.dismissed);
        result = null;
        break;
      case "notifyList":
        result = notifications.list();
        break;
      case "wallpaper":
        result = await wallpaper(RUNTIME, HOME, request.path, request.fit, request.size);
        break;
      case "screensaver":
        result = applets.screensaverText(HOME);
        glyphs.want(result as string);
        break;
      case "systemStats":
        result = applets.systemStats();
        break;
      case "processes":
        result = await applets.processes(request.sort);
        break;
      case "pictures":
        result = applets.pictures(HOME);
        break;
      case "notes":
        result = applets.notes(HOME);
        break;
      case "noteRead":
        result = applets.noteRead(HOME, request.name);
        break;
      case "noteWrite":
        applets.noteWrite(HOME, request.name, request.text);
        result = null;
        break;
      case "network":
        result = await panels.network(!!request.rescan);
        break;
      case "wifiStatus":
        result = await panels.wifiStatus(false);
        break;
      case "wifiScan":
        result = await panels.wifiStatus(true);
        break;
      case "wifiJoin":
        await panels.wifiConnect(request.ssid, request.passphrase || undefined);
        void refreshPart("network");
        result = null;
        break;
      case "wifiConnect":
        await panels.wifiConnect(request.ssid, request.password);
        void refreshPart("network");
        result = null;
        break;
      case "wifiDisconnect":
        await panels.wifiDisconnect();
        void refreshPart("network");
        result = null;
        break;
      case "wifiForget":
        await panels.wifiForget(request.ssid);
        result = null;
        break;
      case "wifiPower":
        await panels.wifiPower(request.on);
        void refreshPart("network");
        result = null;
        break;
      case "audio":
        result = await panels.audio();
        break;
      case "audioSet":
        await panels.audioSet(request.kind, request.name, request);
        void refreshPart("audio");
        result = null;
        break;
      case "mediaToggle":
        result = await appNet.mediaToggle();
        break;
      case "power":
        result = await panels.power();
        break;
      case "proxy": {
        const panel = await proxy.proxy();
        // node names are CJK: their glyphs are baked as the panel asks
        glyphs.want(panel.groups.map((g) => `${g.name}${g.now}`).join(""));
        result = panel;
        break;
      }
      case "proxySet":
        await proxy.proxySet(request);
        void refreshPart("proxy");
        result = null;
        break;
      case "tailscale":
        result = await tailscale.tailscale();
        break;
      case "tailscaleSet":
        await tailscale.tailscaleSet(request);
        void refreshPart("tailscale");
        result = null;
        break;
      case "powerSet":
        await panels.powerSet(request);
        if (request.profile) void refreshPart("powerProfile");
        result = null;
        break;
      case "bluetooth":
        result = await panels.bluetooth(!!request.scan);
        break;
      case "bluetoothPower":
        await panels.bluetoothPower(request.on);
        void refreshPart("bluetooth");
        result = null;
        break;
      case "bluetoothConnect":
        await panels.bluetoothConnect(request.mac);
        result = null;
        break;
      case "bluetoothDisconnect":
        await panels.bluetoothDisconnect(request.mac);
        result = null;
        break;
      case "bluetoothForget":
        await panels.bluetoothForget(request.mac);
        result = null;
        break;
      case "glyphs":
        result = glyphs.want(request.text);
        break;
      case "atlases":
        result = glyphs.atlases();
        break;
      case "apps":
        result = apps(HOME);
        break;
      case "pins":
        result = readPins(HOME);
        break;
      case "pinsSet":
        writePins(HOME, request.ids);
        result = null;
        break;
      case "ime": {
        const snapshot = await ime.compose(request.keys);
        glyphs.want(snapshot.preedit + snapshot.candidates.join("") + snapshot.commit);
        result = snapshot;
        break;
      }
      case "checkPassword":
        result = await checkPassword(request.password);
        break;
      default:
        throw new Error(`unknown method ${(request as { method: string }).method}`);
    }
    send(socket, { id: request.id, ok: true, result });
  } catch (error) {
    send(socket, { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

function listen(path: string, handlers: Parameters<typeof Bun.listen<Peer>>[0]["socket"]): UnixSocketListener<Peer> {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  if (existsSync(path)) unlinkSync(path);
  // omarchy-shell's socat shuts its write side once the request is out and
  // waits for the reply on the read side. Bun keeps such a socket open only
  // with allowHalfOpen and an end handler (Bun 1.4).
  const listener = Bun.listen<Peer>({ unix: path, allowHalfOpen: true, socket: { end() {}, ...handlers } });
  chmodSync(path, 0o600);
  return listener;
}

// ---- run-time glyphs ------------------------------------------------------

/** The characters of the prompt's configuration (Omarchy's starship.toml):
 *  the run-time glyphs among them are the ones a prompt draws. */
function promptSymbols(): string {
  try {
    return readFileSync(join(HOME, ".config", "starship.toml"), "utf8");
  } catch {
    return "";
  }
}

const glyphs = new Glyphs(join(RUNTIME, "omarchy-pocket", "glyphs"), join(HOME, ".cache", "omarchy-pocket", "glyphs"), (atlases) =>
  broadcast({ event: "atlas", atlases }),
);
// once at start: the 3,755 common characters, so pinyin candidates and most
// Chinese text never wait for a bake; and what every session draws from the
// run-time slots, the prompt's symbols (starship.toml's ❯ ✗ and git marks)
// and the Network panel's lock, so a first terminal never shows them as
// boxes while a bake runs (a minute on the Duo Lite's Snapdragon 665)
glyphs.want(commonHanzi() + promptSymbols() + LOCK_ICON);

// ---- Chinese input --------------------------------------------------------

const ime = new Ime(join(HOME, ".local", "share", "omarchy-pocket", "ime"));
// build the dictionary now, not on the first keystroke
ime.prepare().catch((error) => log("ime:", error instanceof Error ? error.message : error));

// ---- terminals ------------------------------------------------------------

const terminals = new Terminals({
  want: (text) => glyphs.want(text),
  rows: (sid, rows, cursor, full) => broadcast({ event: "termRows", sid, rows, cursor, full }),
  title: (sid, title) => broadcast({ event: "termTitle", sid, title }),
  exit: (sid, code) => broadcast({ event: "termExit", sid, code }),
});

/** A new session; one some program started is announced so the shell shows it. */
function openTerminal(options: OpenOptions, announce: boolean): number {
  const sid = terminals.open({ cwd: HOME, ...options });
  if (announce) broadcast({ event: "termOpened", sid, title: terminals.get(sid).title });
  return sid;
}

// ---- notifications --------------------------------------------------------

const notifications = new Notifications({
  shown: (notice) => broadcast({ event: "notify", notice }),
  closed: (notice, reason) => broadcast({ event: "notifyClosed", notice, reason }),
});
notifications.start().catch((error) => log("notifications:", error instanceof Error ? error.message : error));
// on Android the app tells the shell when the screen goes off
if (!ANDROID) watchSleep(() => broadcast({ event: "sleep" })).catch((error) => log("logind:", error instanceof Error ? error.message : error));
else watchAndroid(() => void refresh(), log);

// ---- the uConsole's brightness, mute and power keys (uconsole.ts) -----------

if (UCONSOLE) {
  const BRIGHTNESS = "\u{f00df}";
  // the OCP8178 has ten levels: a key moves one
  const step = async (delta: number) => {
    if (panels.dark()) return dark(false);
    const now = panels.brightness() ?? 50;
    const next = Math.max(10, Math.min(100, Math.round(now / 10) * 10 + delta));
    await panels.powerSet({ brightness: next });
    broadcast({ event: "osd", osd: levelOsd(BRIGHTNESS, next) });
  };
  // the shell swallows the key that lights the panel
  const dark = (next: boolean) => {
    if (next === panels.dark()) return;
    panels.setDark(next);
    broadcast({ event: "screen", dark: next });
  };
  watchUconsoleKeys((key) => {
    switch (key) {
      case "brightness-up":
        return void step(10);
      case "brightness-down":
        return void step(-10);
      case "mute":
        return void output(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"]).then(() => refreshPart("audio")).then(() => {
          const a = state?.audio;
          if (a) broadcast({ event: "osd", osd: levelOsd(a.muted ? "\u{f075f}" : "\u{f057e}", a.muted ? 0 : a.volume) });
        });
      case "power":
        // dark and locked, the uConsole's sleep; the next press lights it
        if (panels.dark()) return dark(false);
        broadcast({ event: "sleep" });
        return dark(true);
      case "any":
        return panels.dark() ? dark(false) : undefined;
    }
  }, log);
}

listen(bridgePath, {
  open(socket) {
    socket.data = { incoming: "", outgoing: [] };
    peers.add(socket);
    log("shell connected");
    send(socket, { event: "hello" });
    if (state) send(socket, { event: "state", state });
  },
  data(socket, chunk) {
    const data = socket.data;
    data.incoming += chunk.toString("utf8");
    if (data.incoming.length > LINE_LIMIT) {
      log("bridge line exceeds 4 MiB; closing");
      socket.end();
      return;
    }
    let end: number;
    while ((end = data.incoming.indexOf("\n")) >= 0) {
      const line = data.incoming.slice(0, end);
      data.incoming = data.incoming.slice(end + 1);
      if (!line) continue;
      let request: Request | AppNetLine;
      try {
        request = JSON.parse(line);
      } catch {
        log("bridge line is not JSON");
        continue;
      }
      if (request.method === "appNet") void appNet.request(request, (reply) => sendLine(socket, reply));
      else if (request.method === "appNetCancel") appNet.cancel(request.h);
      else void handle(socket, request);
    }
  },
  drain: write,
  close(socket) {
    peers.delete(socket);
    log("shell disconnected");
  },
  error(_, error) {
    log("bridge:", error.message);
  },
});

// ---- omarchy-shell --------------------------------------------------------


interface Call {
  socket: Socket<Peer>;
  timer: ReturnType<typeof setTimeout>;
}
const calls = new Map<number, Call>();
let nextCall = 1;

function reply(socket: Socket<Peer>, text: string) {
  socket.data.outgoing.push(Buffer.from(text));
  write(socket);
  socket.end();
}

function answered(call: number, handled: boolean, text: string) {
  const pending = calls.get(call);
  if (!pending) return;
  calls.delete(call);
  clearTimeout(pending.timer);
  // SKIP makes omarchy-shell fall back to `qs ipc`, which reports the target missing
  reply(pending.socket, handled ? `OK\x1f${text}\x1e` : "SKIP\x1e");
}

function shellCall(socket: Socket<Peer>, args: string[]) {
  const [target = "", method = "", ...rest] = args;
  if (target === "shell" && method === "ping") return reply(socket, "OK\x1fpong\x1e");
  // the bar's settings live in shell.json, which the daemon reads and writes
  if ((target === "omarchy.bar" && method === "syncHidden") || (target === "shell" && method === "reloadConfig")) {
    void refresh();
    return reply(socket, "OK\x1fok\x1e");
  }
  if (target === "shell" && method === "setBarWidget") {
    let result: string;
    try {
      result = bar.set(rest[0] ?? "", rest[1] ?? "", rest[2] ?? "null");
    } catch (error) {
      result = String(error);
    }
    void refresh();
    return reply(socket, `OK\x1f${result}\x1e`);
  }
  if (target === "shell" && (method === "putBarWidget" || method === "moveBarWidget")) return reply(socket, "OK\x1fok\x1e");
  if (target === "omarchy.indicators" && method === "refresh") {
    void refresh();
    return reply(socket, "OK\x1f\x1e");
  }
  if (target === "pocket.term" && method === "open") {
    // `omarchy-pocket-term` (shim.ts), which xdg-terminal-exec runs
    try {
      const options = JSON.parse(rest[0] ?? "{}") as OpenOptions;
      if (!Array.isArray(options.argv) || !options.argv.length) options.argv = ["bash", "-l"];
      return reply(socket, `OK\x1f${openTerminal(options, true)}\x1e`);
    } catch (error) {
      log("pocket.term open:", error);
      return reply(socket, "SKIP\x1e");
    }
  }
  const shell = peers.values().next().value;
  if (!shell) return reply(socket, "SKIP\x1e");
  const call = nextCall++;
  calls.set(call, { socket, timer: setTimeout(() => answered(call, false, ""), ANSWER_TIMEOUT_MS) });
  send(shell, { event: "shell", call, target, method, args: rest });
}

listen(shellPath, {
  open(socket) {
    socket.data = { incoming: "", outgoing: [] };
  },
  data(socket, chunk) {
    socket.data.incoming += chunk.toString("utf8");
    const end = socket.data.incoming.indexOf("\x1e");
    if (end >= 0) shellCall(socket, socket.data.incoming.slice(0, end).split("\x1f"));
    else if (socket.data.incoming.length > LINE_LIMIT) socket.end();
  },
  drain: write,
  error(_, error) {
    log("omarchy-shell:", error.message);
  },
});

void refresh();
setInterval(() => void refresh(), STATE_EVERY_MS);
bar.watch(() => void refresh());
log(`bridge ${bridgePath}, omarchy-shell ${shellPath}`);
