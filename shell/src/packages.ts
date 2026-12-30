// PocketJS packages in the shell's windows. A package never runs in place of
// the shell: the host program runs it beside the shell in a Runtime of its
// own (host/src/children.rs), drawing its two displays into textures, and
// the shell's window shows the top one (an applet's: its touch surface, its
// UI); the deck's pad layout is its trackpad, or shows a package's own touch
// surface. The window manager keeps the shoulders, L2/R2 and SELECT; a
// package that is not a touch app gets the other buttons. A package off the
// current workspace is paused.
import { BTN } from "@pocketjs/framework/input";
import { createSignal } from "solid-js";
import { onEvent, request } from "./bridge.ts";
import type { KeySink } from "./keys.ts";
import { watching } from "./watch.ts";
import { toast } from "./stage/toasts.tsx";
import { F9900 } from "./screen.ts";
import { phoneAppOn } from "./phone-windows.ts";
import { closeWindow, find, open, type Win, current, focus, occupied, WORKSPACES } from "./workspaces.ts";

interface AppBridge {
  openApp(path: string): number;
  resizeApp(id: number, w: number, h: number): void;
  closeApp(id: number): void;
  showApp(id: number, visible: boolean): void;
  appInput(id: number, buttons: number, contacts: number[]): void;
  /** text (a typed character, an IME commit) or an editing key name for a package's open field */
  appText(id: number, kind: "text" | "key", text: string): void;
}
const host = (globalThis as { omarchyBridge?: Partial<AppBridge> }).omarchyBridge;

/** each package window's textures, top display then touch surface, once booted */
const [textures, setTextures] = createSignal<Record<number, number[]>>({});
export const appTextures = (id: number) => textures()[id] ?? null;
/** packages whose media player streams (`{"event":"app","media":true}`) */
const [playing, setPlaying] = createSignal<Set<number>>(new Set());
/** A package plays media: the idle timer holds, as for a film on a desktop. */
export const mediaPlaying = () => playing().size > 0;
/** packages with a text field's keyboard session open (`{"event":"app","typing":true}`) */
const [typing, setTyping] = createSignal<Set<number>>(new Set());
export const appletTyping = (id: number) => typing().has(id);
const ARROWS: Record<string, string> = { Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight" };
/** The keys of a package whose field is open: characters and the IME's
 *  commits go in as text, editing keys by KeyboardEvent.key names. */
export function appletKeys(id: number): KeySink {
  return {
    text: (ch) => {
      if (watching()) console.log(`app ${id} text ${JSON.stringify(ch)}`);
      host?.appText?.(id, "text", ch);
    },
    key: (name) => {
      if (watching()) console.log(`app ${id} key ${ARROWS[name] ?? name}`);
      host?.appText?.(id, "key", ARROWS[name] ?? name);
    },
    close: () => host?.appText?.(id, "key", "Escape"),
    hint: () => "types into the window above · × closes its field",
  };
}

/** What an applet's manifest says its window may be given (daemon App):
 *  `pad`, the pad's plain buttons, for an applet with a presentation driven
 *  by buttons alone, which so has a way through its pages by the pad
 *  (app.tsx feed); `hover`, where the stage pointer rests over it, for one
 *  that lists `pointer` among its services (stage/pointer.tsx).
 *  The window carries them when what opened it had the daemon's entry for
 *  the package (the menu, a name, the store). A window opened by a path
 *  alone (`pocket.window app`) asks the daemon once; until the answer it
 *  hears Back and the pointer's presses alone. */
export interface AppletTraits {
  pad: boolean;
  hover: boolean;
}
const [learned, setLearned] = createSignal<ReadonlyMap<string, AppletTraits>>(new Map());
export const appletPad = (w: { path: string; pad: boolean }) => w.pad || learned().get(w.path)?.pad === true;
export const appletHover = (w: { path: string; hover: boolean }) => w.hover || learned().get(w.path)?.hover === true;
const fileOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
function learnTraits(path: string) {
  void request<{ applet?: string; pad?: boolean; hover?: boolean }[]>({ method: "apps" }).then(
    (apps) => {
      // the daemon's path for the package, or the one package of that file name when the two
      // spell the directory differently (another HOME, a symlink)
      const same = apps.filter((app) => app.applet === path);
      const named = same.length > 0 ? same : apps.filter((app) => app.applet && fileOf(app.applet) === fileOf(path));
      if (named.length === 1) setLearned(new Map([...learned(), [path, { pad: named[0]!.pad === true, hover: named[0]!.hover === true }]]));
    },
    () => toast({ icon: ERROR, title: fileOf(path), body: "The pad is off in this window: the daemon did not answer", tone: "error" }),
  );
}

/** The function row's Back: the focused touch app hears Cross for PRESS_FRAMES
 *  frames; the f9900's middle key is its Circle. */
const PRESS_FRAMES = 3;
let pressFor = 0;
let pressed = 0;
const pressButton = (button: number) => {
  pressed = button;
  pressFor = PRESS_FRAMES;
};
export const pressBack = () => pressButton(BTN.CROSS);
export const pressApplet = () => pressButton(BTN.CIRCLE);
/** Once per frame: the buttons a touch app hears from these. */
export function touchAppButtons(): number {
  if (pressFor === 0) return 0;
  pressFor--;
  return pressed;
}

/** An applet's touch surface in its window: its size in logical points and
 *  the scale the window draws it at. */
export interface Fit {
  w: number;
  h: number;
  scale: number;
}
/** The applets' baseline surface (PocketJS contracts/spec/applet.ts: the 3DS
 *  touch screen) and their adaptive maximum. */
const BASELINE = [320, 240] as const;
const MAX = [640, 720] as const;
/** The smallest scale a window draws an applet at; a smaller tile refuses it. */
const MIN_SCALE = 0.6;

/** How a tile of w x h shows an applet: at its size when it holds the
 *  baseline; else at the baseline's scale with the tile's shape (a narrow
 *  tile gets a portrait layout); null below MIN_SCALE. */
export function fitSurface(w: number, h: number): Fit | null {
  if (w >= BASELINE[0] && h >= BASELINE[1]) return { w: Math.min(MAX[0], Math.floor(w)), h: Math.min(MAX[1], Math.floor(h)), scale: 1 };
  const scale = Math.min(w / BASELINE[0], h / BASELINE[1]);
  if (scale < MIN_SCALE) return null;
  return { w: Math.min(MAX[0], Math.round(w / scale)), h: Math.min(MAX[1], Math.round(h / scale)), scale };
}

/** the surface size each applet was last given; absent: refused (too small) or not yet sized */
const [sized, setSized] = createSignal<Record<number, Fit | null>>({});
export const appletFit = (id: number) => sized()[id];
/** An applet whose tile refuses it is paused, as one off the workspace is. */
export const appletRefused = (id: number) => sized()[id] === null;

/** Gives applet `id` the surface its tile fits; the host lays it out again. */
export function sizeApplet(id: number, fit: Fit | null) {
  const last = sized()[id];
  if (fit && last && fit.w === last.w && fit.h === last.h) return;
  if (fit === null && last === null) return;
  setSized((s) => ({ ...s, [id]: fit }));
  if (fit) host?.resizeApp?.(id, fit.w, fit.h);
}

const ERROR = "\u{f015a}";
const isApp = (id: number) => (w: Win) => w.kind === "app" && w.app === id;

/** Opens the package at `path` in a window beside the focused one. An
 *  applet's window shows its touch surface, and the deck becomes its pad
 *  (focus.ts). */
export function openPackage(path: string, title: string, aux: boolean, applet = false, traits?: AppletTraits) {
  const id = host?.openApp?.(path) ?? -1;
  if (id < 0) return toast({ icon: ERROR, title, body: "This host cannot run packages", tone: "error" });
  // half of the f9900's stage is too narrow for an applet (MIN_SCALE): it gets a workspace of its own
  const taken = (ws: number) => occupied(ws) || phoneAppOn(ws);
  if (F9900 && applet && taken(current())) {
    const empty = Array.from({ length: WORKSPACES }, (_, ws) => ws).find((ws) => !taken(ws));
    if (empty !== undefined) focus(empty);
  }
  open({ kind: "app", app: id, path, title, aux, appletSurface: applet, pad: applet && traits?.pad === true, hover: applet && traits?.hover === true });
  if (applet && traits === undefined) learnTraits(path);
}

/** Ends the package; its window closes now. */
export function closePackage(id: number) {
  host?.closeApp?.(id);
  const w = find(isApp(id));
  if (w) closeWindow(w.id);
  setTextures(({ [id]: _, ...rest }) => rest);
  setSized(({ [id]: _, ...rest }) => rest);
}

export function showPackage(id: number, visible: boolean) {
  host?.showApp?.(id, visible);
}

/** What the package gets this frame: buttons, and contacts [id, x, y, ...] on its touch surface. */
export function feedPackage(id: number, buttons: number, contacts: number[]) {
  host?.appInput?.(id, buttons, contacts);
}

onEvent((event) => {
  if (event.event === "app") {
    if (event.textures) setTextures((t) => ({ ...t, [event.id]: event.textures! }));
    else if (typeof event.media === "boolean") {
      setPlaying((set) => {
        const next = new Set(set);
        if (event.media) next.add(event.id);
        else next.delete(event.id);
        return next;
      });
    } else if (typeof event.typing === "boolean") {
      setTyping((set) => {
        const next = new Set(set);
        if (event.typing) next.add(event.id);
        else next.delete(event.id);
        return next;
      });
    } else {
      const w = find(isApp(event.id));
      toast({ icon: ERROR, title: w?.kind === "app" ? w.title : "Package", body: event.error ?? "did not start", tone: "error" });
      if (w) closeWindow(w.id);
    }
  } else if (event.event === "appExit") {
    const w = find(isApp(event.id));
    toast({ icon: ERROR, title: w?.kind === "app" ? `${w.title} stopped` : "Package stopped", body: event.error, tone: "error" });
    if (w) closeWindow(w.id);
    setTextures(({ [event.id]: _, ...rest }) => rest);
    setPlaying((set) => {
      const next = new Set(set);
      next.delete(event.id);
      return next;
    });
    setTyping((set) => {
      const next = new Set(set);
      next.delete(event.id);
      return next;
    });
  }
});
