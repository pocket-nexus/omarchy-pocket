// The Omarchy bridge protocol between the shell (a PocketJS realm in
// omarchy-pocket-host) and omarchy-pocketd: one JSON object per line over
// $XDG_RUNTIME_DIR/omarchy-pocket/bridge.sock. Both processes run as the
// Omarchy user. The shell sends requests; the daemon sends one reply per
// request (matched by id) and events whenever it has them.

import type { Run } from "../vendor/pocket-term/shared/protocol.ts";
import type { ImeSnapshot } from "../vendor/pocketjs/contracts/spec/ime.ts";

export type { ImeSnapshot, Run };

export const BRIDGE_DIRECTORY = "omarchy-pocket";
export const BRIDGE_SOCKET = "bridge.sock";

/** Every terminal's grid: the top panel below the bar, in 6.4 x 14-point
 *  cells of the 12 px mono face. 80 columns, the width full-screen TUIs
 *  (btop) require. */
export const TERM_COLS = 80;
export const TERM_ROWS = 26;

/** Column, row, 1 when visible. */
export type Cursor = [number, number, number];
/** A row index and its runs (Pocket Term's Run: col, text, fg, bg, ...). */
export type TermRow = [number, Run[]];

export type Request =
  /** Runs `bash -c command` with Omarchy's environment and replies with its
   *  exit code and output once it exits. */
  | { id: number; method: "run"; command: string }
  /** Runs each command; true where it exits 0. The Omarchy menu's `when`,
   *  `checked` and `disabled` fields are such commands. */
  | { id: number; method: "conditions"; commands: string[] }
  /** The current SystemState; the daemon also pushes it as `state` events. */
  | { id: number; method: "state" }
  /** Opens the microphone; `voice` events follow. */
  | { id: number; method: "voiceStart" }
  /** Closes the microphone and replies with what was said ("" for nothing). */
  | { id: number; method: "voiceStop" }
  /** Closes the microphone and forgets what it heard. */
  | { id: number; method: "voiceCancel" }
  /** A physical Menu gesture. Its release or cancellation applies only to that press. */
  | { id: number; method: "voiceKey"; action: "start" | "stop" | "cancel"; press: string }
  /** The shell's answer to a `shell` event: whether it ran the call, and
   *  what the call printed. */
  | { id: number; method: "answer"; call: number; handled: boolean; output?: string }
  /** Starts a terminal session; replies with its sid. No argv: a login shell. */
  | { id: number; method: "termOpen"; argv?: string[]; title?: string }
  /** Text typed into a session, as is. */
  | { id: number; method: "termInput"; sid: number; text: string }
  /** A named key (Enter, Up, F5, ...) or one character with modifiers. */
  | { id: number; method: "termKey"; sid: number; key: string; ctrl?: boolean; alt?: boolean; shift?: boolean }
  /** Text pasted as one block (bracketed when the program asked for it). */
  | { id: number; method: "termPaste"; sid: number; text: string }
  /** Ends a session (SIGHUP to its process). */
  | { id: number; method: "termClose"; sid: number }
  /** the session's grid, at most TERM_COLS x TERM_ROWS */
  | { id: number; method: "termResize"; sid: number; cols: number; rows: number }
  /** A finger scrolls the session by `rows`, towards what came before when
   *  positive; `col`, `row`: the cell under it. Replies whether that moved it. */
  | { id: number; method: "termScroll"; sid: number; rows: number; col: number; row: number }
  /** The open sessions; each also sends a full snapshot as `termRows`. */
  | { id: number; method: "termList" }
  /** Runs a notification's command (action -1) or one of its actions, and closes it. */
  | { id: number; method: "notifyInvoke"; notice: number; action: number }
  | { id: number; method: "notifyDismiss"; notice: number }
  /** Recent notifications, newest first. */
  | { id: number; method: "notifyList" }
  /** Omarchy's current background (or `path`) as wallpaper textures; `fit`
   *  letterboxes the whole image instead of cropping it to the panel;
   *  `size` is the panel's pixels (1024 x 768 when absent). */
  | { id: number; method: "wallpaper"; path?: string; fit?: boolean; size?: [number, number] }
  /** Omarchy's screensaver text (~/.config/omarchy/branding/screensaver.txt) */
  | { id: number; method: "screensaver" }
  | { id: number; method: "systemStats" }
  | { id: number; method: "processes"; sort?: "cpu" | "mem" }
  | { id: number; method: "pictures" }
  | { id: number; method: "notes" }
  | { id: number; method: "noteRead"; name: string }
  | { id: number; method: "noteWrite"; name: string; text: string }
  | { id: number; method: "network"; rescan?: boolean }
  /** PocketJS's system.wifi for the device program's provider (host/src/system.rs),
   *  which sends these with ids "system:<n>": the WifiStatus of
   *  vendor/pocketjs/contracts/spec/wifi.ts, read again, or after a rescan */
  | { id: string; method: "wifiStatus" }
  | { id: string; method: "wifiScan" }
  /** join a network with its passphrase ("" for an open one, or one NetworkManager saved) */
  | { id: string; method: "wifiJoin"; ssid: string; passphrase: string }
  | { id: number | string; method: "wifiConnect"; ssid: string; password?: string }
  | { id: number | string; method: "wifiDisconnect" }
  | { id: number | string; method: "wifiForget"; ssid: string }
  | { id: number | string; method: "wifiPower"; on: boolean }
  | { id: number; method: "audio" }
  | { id: number; method: "audioSet"; kind: "sink" | "source"; name: string; volume?: number; muted?: boolean; current?: boolean }
  | { id: number; method: "power" }
  /** mihomo's unit, mode and groups (daemon/proxy.ts) */
  | { id: number; method: "proxy" }
  | { id: number; method: "proxySet"; running?: boolean; mode?: string; group?: string; node?: string; test?: string }
  /** tailscaled's unit, the node and its peers (daemon/tailscale.ts) */
  | { id: number; method: "tailscale" }
  | { id: number; method: "tailscaleSet"; running?: boolean; up?: boolean; logout?: boolean }
  | { id: number; method: "powerSet"; profile?: string; brightness?: number }
  /** pause what plays on this device, or play it again (SystemState.media) */
  | { id: number; method: "mediaToggle" }
  | { id: number; method: "bluetooth"; scan?: boolean }
  | { id: number; method: "bluetoothPower"; on: boolean }
  | { id: number; method: "bluetoothConnect"; mac: string }
  | { id: number; method: "bluetoothDisconnect"; mac: string }
  | { id: number; method: "bluetoothForget"; mac: string }
  /** Desktop entries that run in a terminal, for the Apps menu. */
  | { id: number; method: "apps" }
  /** The apps pinned under the Home map (daemon/pins.ts): ids, or null while nothing has been chosen. */
  | { id: number; method: "pins" }
  | { id: number; method: "pinsSet"; ids: string[] }
  /** Evaluates a pinyin key transcript (PocketJS IME key codes). */
  | { id: number; method: "ime"; keys: number[] }
  /** The Omarchy user's password, for the lock screen. */
  | { id: number; method: "checkPassword"; password: string }
  // Phone and Messages on a phone (daemon/telephony), which has them alone
  /** PhoneState now; the daemon also pushes it as `phone` events. */
  | { id: number; method: "phone" }
  /** What the user has before them: a conversation (0 for none), the call
   *  list. What comes there needs no notification and counts as seen. */
  | { id: number; method: "phoneWatch"; thread: number; records: boolean }
  /** Thread[], the latest first; `query`: those with it in a name, a number or a text */
  | { id: number; method: "threads"; query?: string }
  /** A page of a conversation: the last messages, or those before message `before` */
  | { id: number; method: "thread"; thread: number; before?: number }
  /** The conversation with a number: its Thread, a new one if there is none */
  | { id: number; method: "threadFor"; number: string }
  | { id: number; method: "threadSet"; thread: number; kept?: Thread["kept"]; unread?: boolean; draft?: string }
  | { id: number; method: "threadDelete"; thread: number }
  /** Sends a text; replies with its Message once it is on its way, not once it is sent.
   *  `asked`: when, ms since 1970. What the shell asks while the daemon is away waits
   *  for it (host/src/bridge.rs), and nobody expects a text or a call minutes later: an
   *  old one is refused */
  | { id: number; method: "smsSend"; thread: number; text: string; asked: number }
  | { id: number; method: "smsRetry"; message: number }
  | { id: number; method: "smsDelete"; message: number }
  | { id: number; method: "callRecords" }
  | { id: number; method: "callDelete"; records: number[] }
  /** Calls a number, or asks the network (*100#): Dialled */
  | { id: number; method: "callDial"; number: string; asked: number }
  | { id: number; method: "callAct"; call: string; act: "accept" | "hangup" | "swap" | "silence" }
  | { id: number; method: "callDtmf"; call: string; tones: string }
  | { id: number; method: "callAudio"; muted?: boolean; speaker?: boolean }
  /** An answer in a conversation with the network, or its end without one */
  | { id: number; method: "ussd"; code: string | null }
  | { id: number; method: "contacts" }
  /** Without `contact`, a new one */
  | { id: number; method: "contactSave"; contact?: string; name: string; numbers: Contact["numbers"] }
  | { id: number; method: "contactDelete"; contact: string }
  /** The phone's input method (fcitx5) for a text field: whether it took the
   *  key. Its text comes as an `input` event before that answer, its window as one when it likes. */
  | { id: number; method: "fcitx"; act: "key"; key: string; shift?: boolean }
  | { id: number; method: "fcitx"; act: "toggle" | "leave" }
  | { id: number; method: "fcitx"; act: "pick" | "page"; n: number };

/** A request without its id, as the shell's bridge.request() takes it. */
/** An app's HTTP request and its cancellation, from the host program
 *  (host/src/net.rs), not the shell; the reply is an `@net` line
 *  (daemon/companion.ts), never a JSON message. */
export type AppNetLine = { method: "appNet"; h: number; package: string; meta: string; body: string } | { method: "appNetCancel"; h: number };

export type RequestBody = Request extends infer R ? (R extends { id: number } ? Omit<R, "id"> : never) : never;

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** A request's answer; the device program's own requests carry string ids
 *  ("system:<n>", host/src/system.rs) and their answers never reach the shell. */
export type Reply = { id: number | string; ok: true; result: unknown } | { id: number | string; ok: false; error: string };

/** Activity's figures (daemon/applets.ts). */
export interface SystemStats {
  /** percent of all cores, then each core */
  cpu: number;
  cores: number[];
  mhz: number;
  /** kB */
  memTotal: number;
  memUsed: number;
  temps: { name: string; celsius: number }[];
  /** bytes per second, all interfaces but lo */
  rx: number;
  tx: number;
  uptime: number;
  load: string;
}

export interface Process {
  pid: number;
  cpu: number;
  rssKb: number;
  name: string;
}

export interface Picture {
  name: string;
  path: string;
  /** Pictures or Backgrounds */
  group: string;
}

/** Omarchy's idle settings (shell.json `idle`, seconds) and its toggles. */
export interface IdleSettings {
  screensaver: number;
  lock: number;
  /** ~/.local/state/omarchy/toggles/screensaver-off */
  screensaverOff: boolean;
  /** the Stay Awake indicator: no idle actions */
  stayAwake: boolean;
}

/** An application the Apps menu can start (daemon/apps.ts). */
export interface App {
  /** one of a phone's first apps (the f9900): right after the terminal in the list */
  first?: boolean;
  id: string;
  name: string;
  /** a shell command (terminal applications) */
  command: string;
  /** a PocketJS package, run in a window of the shell (host/src/children.rs) */
  applet?: string;
  /** the package draws a touch surface (app.surfaces.auxiliary), shown on the deck */
  aux?: boolean;
  /** a Pocket applet (manifest `applet`): its UI is its touch surface, which
   *  its window shows too; its top display is the system's */
  appletSurface?: boolean;
  /** the applet declares a presentation driven by buttons alone (Pocket
   *  Shell docs/APPLETS.md, the full screen), so it has a way through its pages by
   *  the pad, and its window hears the pad's plain buttons. Not every control
   *  need answer them: what an applet puts on the shoulders stays the window
   *  manager's, and its legend may be hidden where there is touch */
  pad?: boolean;
  /** the applet reads a pointer (`input.pointer`, or `pointer` among its
   *  services): its window is told where the stage pointer rests over it, as
   *  a contact with the hover id that host/layers/pointer.ts in its bundle
   *  turns into the frame's pointer, so what is under the pointer can show it */
  hover?: boolean;
}

/** Whether a code point is outside every range the shell package bakes for all
 *  text (ASCII, Latin-1, general punctuation, arrows, box drawing and blocks,
 *  Braille). Such a character comes from the system font (host/src/font.rs).
 *  The Nerd Font icons in the private use areas count too: the package bakes
 *  only the menu's. */
export function outsidePackage(cp: number): boolean {
  if (cp <= 0x7e || (cp >= 0xa0 && cp <= 0xff)) return false;
  if ((cp >= 0x2010 && cp <= 0x205e) || (cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x2500 && cp <= 0x259f) || (cp >= 0x2800 && cp <= 0x28ff)) return false;
  return cp >= 0x100;
}

/** One wallpaper texture: a raw RGBA8888 file of w x h pixels (powers of
 *  two) at (x, y) on the top panel's pixels (1024 x 768 unless the request
 *  names a size). */
export interface WallTile {
  file: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WifiNetwork {
  ssid: string;
  signal: number;
  secure: boolean;
  active: boolean;
  /** NetworkManager has a saved connection for it */
  known: boolean;
}

export interface NetworkPanel {
  enabled: boolean;
  /** the connected one first, then by signal */
  networks: WifiNetwork[];
  address: string;
}

export interface AudioDevice {
  name: string;
  label: string;
  volume: number;
  muted: boolean;
  /** the default sink or source */
  current: boolean;
}

export interface AudioPanel {
  outputs: AudioDevice[];
  inputs: AudioDevice[];
}

export interface BluetoothDevice {
  mac: string;
  name: string;
  paired: boolean;
  connected: boolean;
}

export interface BluetoothPanel {
  /** a controller is attached (rgds-bluetooth.service) */
  adapter: boolean;
  powered: boolean;
  devices: BluetoothDevice[];
}

/** mihomo, the proxy (daemon/proxy.ts): its unit, its mode and its selector groups. */
export interface ProxyPanel {
  installed: boolean;
  running: boolean;
  /** rule, global or direct */
  mode: string;
  groups: { name: string; now: string; all: string[]; delay: number | null }[];
}

/** tailscaled (daemon/tailscale.ts): its unit, the node's state and the tailnet's peers. */
export interface TailscalePanel {
  installed: boolean;
  running: boolean;
  /** tailscaled's BackendState: NoState, NeedsLogin, NeedsMachineAuth, Stopped, Starting, Running */
  state: string;
  /** the login link while a login waits (state NeedsLogin) */
  authUrl: string;
  self: { name: string; ip: string; dns: string } | null;
  tailnet: string;
  peers: { name: string; ip: string; online: boolean; os: string }[];
}

export interface PowerPanel {
  profiles: string[];
  profile: string;
  /** percent of both panels' backlights */
  brightness: number | null;
}

/** A desktop notification (org.freedesktop.Notifications Notify). */
export interface Notice {
  id: number;
  app: string;
  summary: string;
  body: string;
  /** Omarchy's omarchy-glyph hint: one Nerd Font glyph */
  glyph: string;
  icon: string;
  /** 0 low, 1 normal, 2 critical */
  urgency: number;
  /** labels of the actions, in order */
  actions: string[];
}

/** Omarchy's bar settings (shell.json and the bar-off toggle). */
export interface BarSettings {
  position: string;
  /** opaque, glassy or none */
  background: string;
  /** the clock's Qt date format, e.g. "dddd HH:mm" */
  clock: string;
  hidden: boolean;
}

/** A track playing or paused on this device (SystemState.media). */
export interface Media {
  playing: boolean;
  title: string;
  artist: string;
}

/** Omarchy's OSD payload, as `omarchy-shell osd show <json>` takes it. */
export interface OsdPayload {
  icon: string;
  value?: number;
  max?: number;
  progressText?: string;
  message?: string;
}

/** The Sound panel's and the volume keys' range: 0 to 100%, and a boost to 150%. */
export const VOLUME_MAX = 150;

/** A level's OSD (a volume, a brightness): its bar spans 100%, and a boost
 *  range past 100 only once the value is in it. */
export function levelOsd(icon: string, value: number, max = 100, text = `${Math.round(value)}%`): OsdPayload {
  return { icon, value, max: max > 100 && value <= 100 ? 100 : max, progressText: text };
}

export interface SystemState {
  battery: { percent: number; charging: boolean } | null;
  network: { kind: "wifi" | "ethernet" | "none"; name: string; signal: number | null };
  audio: { volume: number; muted: boolean } | null;
  bluetooth: { powered: boolean } | null;
  /** a phone's modem (the f9900): signal 0 to 100, registered on a network, the operator */
  cellular?: { signal: number; connected: boolean; name: string } | null;
  powerProfile: string | null;
  /** mihomo, when it is installed */
  proxy: { running: boolean } | null;
  /** tailscaled, when it is installed: its BackendState and the node's address */
  tailscale: { state: string; ip: string } | null;
  /** Omarchy's current theme: its name and colors.toml */
  theme: { name: string; colors: Record<string, string> } | null;
  /** what Spotify's Soloist plays on this device, playing or paused; null when nothing does, and with librespot as the speaker */
  media: Media | null;
  bar: BarSettings;
  idle: IdleSettings;
}

// ---- Phone and Messages (daemon/telephony) ------------------------------------

/** What the phone's line can do. */
export interface PhoneLine {
  /** no-service: nothing drives the modem; no-modem: there is none, or it is
   *  broken; locked: the SIM waits for its PIN; off: flight mode */
  status: "no-service" | "no-modem" | "no-sim" | "locked" | "off" | "searching" | "ready";
  /** 0 to 100 */
  signal: number;
  operator: string;
  /** the phone's own number, when the SIM knows it */
  number: string;
}

export interface Call {
  id: string;
  number: string;
  /** the contact's name, "" for none */
  name: string;
  incoming: boolean;
  /** dialing: the network has not rung there yet; waiting: a second call that
   *  knocks; ended: over, shown a moment longer */
  state: "dialing" | "ringing" | "incoming" | "waiting" | "active" | "held" | "ended";
  /** when it was answered (ms since 1970), 0 before */
  since: number;
  /** when it ended, 0 before */
  until: number;
}

export interface PhoneState {
  line: PhoneLine;
  calls: Call[];
  /** null where the phone cannot */
  muted: boolean | null;
  speaker: boolean | null;
  /** conversations with unread texts, and calls missed since the list was looked at */
  unread: number;
  missed: number;
  /** numbers that can be called without a SIM */
  emergency: string[];
  /** ISO country of the SIM, for how numbers are written */
  country: string;
  /** why there are no messages, no call list or no contacts; "" when there are */
  problem: { messages: string; calls: string; contacts: string };
}

export type MessageState = "received" | "sending" | "sent" | "delivered" | "failed";

export interface Message {
  id: number;
  thread: number;
  out: boolean;
  text: string;
  /** seconds since 1970 */
  time: number;
  state: MessageState;
  /** files that came with it, which Messages cannot show */
  attachments: number;
  /** why it was not sent */
  error?: string;
  /** who wrote it, in a group */
  sender?: string;
}

export interface Thread {
  id: number;
  numbers: string[];
  /** the contact's name, "" for none */
  name: string;
  last: Message | null;
  time: number;
  draft: string;
  unread: number;
  kept: "shown" | "archived" | "blocked";
  group: boolean;
}

export interface ThreadPage {
  thread: Thread;
  /** oldest first */
  messages: Message[];
  /** there are older ones */
  more: boolean;
}

export interface CallRecord {
  id: number;
  number: string;
  kind: "out" | "in" | "missed";
  time: number;
  /** of conversation */
  seconds: number;
  answered: boolean;
}

export interface Contact {
  id: string;
  name: string;
  /** kind: mobile, home, work, ... or "" */
  numbers: { number: string; kind: string }[];
}

/** callDial's answer: the call that began, or what the network said. */
export type Dialled = { call: string } | { ussd: Ussd };
export interface Ussd {
  text: string;
  /** the network waits for an answer */
  open: boolean;
}

/** The input method's window over a text field. */
export interface InputPanel {
  preedit: string;
  candidates: string[];
  /** the candidate Space takes; -1 for none */
  selected: number;
  prev: boolean;
  next: boolean;
  /** the input method's name, "" for the plain keyboard */
  method: string;
}

export type Event =
  /** Voice input's state; `level` is the microphone's peak, 0 to 1, while listening. */
  | { event: "voice"; state: "listening" | "decoding" | "idle"; level: number }
  /** Recognized text from the physical Menu key or a recording that reached its limit. */
  | { event: "voiceText"; text: string }
  /** Sent first on every bridge connection: what the shell knew of an
   *  earlier daemon (terminals) may be gone. */
  | { event: "hello" }
  | { event: "state"; state: SystemState }
  /** An `omarchy-shell <target> <method> [args...]` call from Omarchy's CLI.
   *  The shell answers it with an `answer` request carrying `call`. */
  | { event: "shell"; call: number; target: string; method: string; args: string[] }
  /** A terminal some program started (xdg-terminal-exec runs Pocket Term). */
  | { event: "termOpened"; sid: number; title: string }
  /** Rows that changed (every row when full), and the cursor. */
  | { event: "termRows"; sid: number; rows: TermRow[]; cursor: Cursor; full: boolean }
  | { event: "termTitle"; sid: number; title: string }
  | { event: "termExit"; sid: number; code: number | null }
  /** from the host program, not the daemon: a package window's app booted
   *  (its displays' texture handles, top then touch surface) or failed */
  | { event: "app"; id: number; textures?: number[]; error?: string; /** its media player streams */ media?: boolean; /** a text field's keyboard session is open */ typing?: boolean }
  /** a package window's app stopped */
  | { event: "appExit"; id: number; error: string }
  /** from the host program: the phone's own apps that are open, and the one
   *  in front; 0 is the shell, null neither (host/src/window/apps.rs) */
  | { event: "phoneApps"; open: number[]; names: string[]; front: number | null }
  /** The uConsole's panel went dark (its power key) or lit again: the key
   *  that lights it does nothing else (daemon/uconsole.ts). */
  | { event: "screen"; dark: boolean }
  /** logind is about to suspend: the shell locks first. */
  | { event: "sleep" }
  | { event: "notify"; notice: Notice }
  /** Omarchy's on-screen display, as `omarchy-shell osd show <json>` takes it (a volume key's step) */
  | { event: "osd"; osd: OsdPayload }
  /** reason: 1 expired, 2 dismissed, 3 closed by the program */
  | { event: "notifyClosed"; notice: number; reason: number }
  /** Phone's and Messages' state changed; each list is asked for again. */
  | { event: "phone"; phone: PhoneState }
  | { event: "threads"; thread: number }
  | { event: "callRecords" }
  | { event: "contacts" }
  /** The phone's input method has text for the field, or its window changed. */
  | { event: "input"; commit?: string; panel?: InputPanel }
  /** Something asks for Phone or Messages: a notification, a tel: or sms: link. */
  | { event: "phoneOpen"; app: "phone" | "messages"; thread?: number; number?: string; text?: string; records?: boolean };

export type DaemonMessage = Reply | Event;
