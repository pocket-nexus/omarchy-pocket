// The pointer on the stage, which the deck's touchpad moves (deck/touchpad.tsx),
// or the uConsole's trackball (trackball.ts).
// The stage takes no touch, so a click lands where the pointer is: on the
// card, a tap on its row (outside the card, the card closes); on the bar, a
// workspace number or an indicator's panel; on a window, focus, and for an
// applet a touch on its surface at that point (packages.ts fitSurface gives
// the scale its window draws it at).
//
// A touch held on an applet has a point of its own. A drag (the Hold key and
// a finger) moves it with the pointer; a scroll (two fingers) moves it by the
// fingers' travel while the pointer stays, so the list under the pointer
// scrolls and the pointer does not. The pointer moves on paint-only
// translates and fades in and out with the touchpad.
import { createEffect, on } from "solid-js";
import { Text, View, type NodeMirror } from "@pocketjs/framework/components";
import { glide, place } from "../motion.ts";
import { appletFit } from "../packages.ts";
import { state } from "../system.ts";
import { color } from "../theme.ts";
import type { Contact, TouchFrame } from "../touch.ts";
import { BORDER } from "../wm.ts";
import { nextPhoneApp } from "../phone-windows.ts";
import { act, current, focus, focusWindow, focused, layout, placements, windowAt, windowById, WORKSPACES } from "../workspaces.ts";
import { toggleMenu } from "./menu.tsx";
import { cardTop, card, cardTouch, closeCard, onCard } from "./card.tsx";
import { CARD_X } from "./geometry.ts";
import { barIndicators, barShown, CALL_W, LOGO_W, SLOT, STATUS_X, WS_W, WS_X } from "./bar.tsx";
import { callUnder, showCall } from "../phone/ongoing.ts";
import { perform } from "../actions.ts";
import { showPanel } from "./panels.tsx";
import { HEADER_H } from "./windows.tsx";
import { BAR_H, F9900, STAGE_H, STAGE_W } from "../screen.ts";

let x = Math.round(STAGE_W / 2);
let y = Math.round(STAGE_H / 2);
let node: NodeMirror | undefined;

export const pointer = () => ({ x, y });
/** the contact id of a pointer at rest (host/layers/pointer.ts HOVER_CONTACT) */
const HOVER_CONTACT = 15;
/** the pointer is drawn: it is the input in use */
let visible = false;

/** An applet window's touch surface on the stage: its origin, scale and size. */
interface Surface {
  app: number;
  ox: number;
  oy: number;
  k: number;
  w: number;
  h: number;
}

function surfaceOf(id: number | null): Surface | null {
  const win = id === null ? null : windowById(id);
  if (!win || win.kind !== "app" || !win.appletSurface) return null;
  const rect = placements().find((p) => p.id === id)?.rect;
  const fit = appletFit(win.app);
  if (!rect || !fit) return null;
  const cw = rect.w - 2 * BORDER;
  const ch = rect.h - 2 * BORDER - HEADER_H;
  const k = Math.min(cw / fit.w, ch / fit.h, 1);
  return { app: win.app, ox: rect.x + BORDER + (cw - fit.w * k) / 2, oy: rect.y + BORDER + HEADER_H + (ch - fit.h * k) / 2, k, w: fit.w, h: fit.h };
}

function surfaceOfApp(app: number): Surface | null {
  const at = placements().find((p) => {
    const w = windowById(p.id);
    return w?.kind === "app" && w.app === app;
  });
  return at ? surfaceOf(at.id) : null;
}

/** Where stage point (px, py) lands on an applet's surface, if on one. */
function appletPoint(px: number, py: number): { app: number; x: number; y: number } | null {
  const s = surfaceOf(windowAt(px, py));
  if (!s) return null;
  const sx = (px - s.ox) / s.k;
  const sy = (py - s.oy) / s.k;
  return sx >= 0 && sx < s.w && sy >= 0 && sy < s.h ? { app: s.app, x: sx, y: sy } : null;
}

/** The workspace number at bar x `px`, or null. */
const workspaceAt = (px: number) => {
  for (let n = 0; n < WORKSPACES; n++) if (px >= WS_X + n * WS_W && px < WS_X + (n + 1) * WS_W) return n;
  return null;
};

function barClick(px: number) {
  // Omarchy's logo opens its menu, as the function row's does
  if (px < LOGO_W) return toggleMenu();
  if (callUnder() && Math.abs(px - STAGE_W / 2) < CALL_W / 2) return showCall();
  const n = workspaceAt(px);
  // the number of the workspace shown: the next of the phone's apps on it
  if (n !== null) return n === current() ? nextPhoneApp() : focus(n);
  const indicators = barIndicators(state());
  const at = Math.floor((STAGE_W - STATUS_X - px) / SLOT);
  if (F9900 && px >= STAGE_W - STATUS_X) return showPanel(indicators[0]!.name);
  if (px < STAGE_W - STATUS_X && at >= 0 && at < indicators.length) return showPanel(indicators[at]!.name);
  if (F9900) return; // no layout name on its bar
  // the layout's name, right-aligned before the indicators (bar.tsx): dwindle or scroll
  const right = STAGE_W - 16 - SLOT * indicators.length;
  if (px >= right - layout().length * MONO_XS - 6 && px < right + 4) perform("layout");
}

/** JetBrains Mono's advance at text-xs (12 points) */
const MONO_XS = 7.2;

/** A finger pulled down from the bar at `px`: the panel of the indicator there, else the menu. */
export function barPull(px: number) {
  const at = Math.floor((STAGE_W - STATUS_X - px) / SLOT);
  const indicator = barIndicators(state())[Math.max(at, 0)];
  if (indicator) showPanel(indicator.name);
  else toggleMenu();
}

const onBar = (py: number) => {
  const top = state()?.bar?.position === "bottom" ? STAGE_H - BAR_H : 0;
  return barShown() && py >= top && py < top + BAR_H;
};

export type Target = "applet" | "bar" | "wallpaper" | { kind: "workspace"; ws: number } | { kind: "window"; id: number };

/** What lies at stage point (px, py) under the card: the bar (a workspace
 *  number on it), an applet's touch surface, another window, or the bare
 *  wallpaper. */
export function targetAt(px: number, py: number): Target {
  if (onBar(py)) {
    const n = workspaceAt(px);
    return n === null ? "bar" : { kind: "workspace", ws: n };
  }
  if (appletPoint(px, py)) return "applet";
  const id = windowAt(px, py);
  return id === null ? "wallpaper" : { kind: "window", id };
}

/** The focused window to workspace `ws`, followed there (R on its number). */
export function carryWindowTo(ws: number) {
  if (!focused()) return;
  act((m) => m.carry(ws - m.active));
}

/** A touch the pointer holds on an applet at stage point `at`: down while
 *  `frames` last (a click) or while held (a drag, `follow`ing the pointer,
 *  or a scroll, moved by the fingers). */
let touch: { app: number; frames: number; held: boolean; follow: boolean; at: { x: number; y: number } } | null = null;

/** The pointer at (px, py) at once: where a finger landed (finger.ts). */
export function putPointer(px: number, py: number) {
  x = Math.max(0, Math.min(STAGE_W - 1, px));
  y = Math.max(0, Math.min(STAGE_H - 1, py));
}

export function movePointer(dx: number, dy: number) {
  const nx = Math.max(0, Math.min(STAGE_W - 1, x + dx));
  const ny = Math.max(0, Math.min(STAGE_H - 1, y + dy));
  if (touch?.held && touch.follow) {
    touch.at.x += nx - x;
    touch.at.y += ny - y;
  }
  x = nx;
  y = ny;
  place(node, "translateX", x);
  place(node, "translateY", y);
}

/** A scroll's travel: the held touch moves, the pointer stays. */
export function scrollBy(dx: number, dy: number) {
  if (touch?.held && !touch.follow) {
    touch.at.x += dx;
    touch.at.y += dy;
  }
}

/** A pinch's state: the fingers' distance as a ratio of what it was when
 *  the pair formed. Past PINCH_SLOP either way a second contact appears on
 *  the applet, SPREAD * ratio points right of the held one, and follows the
 *  ratio until the fingers lift; the applet's pinch recognizer reads the
 *  span (maps). The held contact stays put, so a pure pinch pans nothing. */
const PINCH_SLOP = 1.15;
const SPREAD = 80;
let spread = 0;

export function pinchTo(ratio: number) {
  if (!touch?.held || touch.follow) return;
  if (spread === 0 && ratio < PINCH_SLOP && ratio > 1 / PINCH_SLOP) return;
  spread = Math.max(12, Math.min(360, SPREAD * ratio));
}

/** The pointer's button: A, pressed while a finger is on the trackpad
 *  (app.tsx). Down, the pointer holds what is under it; the finger then drags
 *  it, and A's release lets go. Pressed and released without travel, that is
 *  a click. It is the one thing A does while a finger rests on the trackpad;
 *  with no finger there A is the pad's own. */
let button = false;
export const pointerButton = () => button;
/** A went down with a finger on the trackpad. On an applet the hold starts
 *  (the trackpad sees `pointerButton` and holds, as it does for its Hold
 *  key); anywhere else on the stage a press is a click. */
export function pressPointer() {
  button = true;
  if (card() || onBar(y) || !appletPoint(x, y)) click();
}
export function releasePointer() {
  button = false;
}

/** A click at the pointer. */
export function click() {
  if (card()) {
    if (!onCard(x, y)) return closeCard();
    const at: Contact = { id: 1, x: x - CARD_X, y: y - cardTop(), frames: 2, start: { x: x - CARD_X, y: y - cardTop() }, dx: 0, dy: 0, moved: false };
    return cardTouch({ raw: 0, down: [], presses: [], taps: [at] } satisfies TouchFrame);
  }
  if (onBar(y)) return barClick(x);
  const id = windowAt(x, y);
  if (id === null) return;
  focusWindow(id);
  const target = appletPoint(x, y);
  if (target) touch = { app: target.app, frames: 3, held: false, follow: false, at: { x, y } };
}

/** A drag (`follow`: the touch moves with the pointer) or a scroll (the
 *  fingers move it) starts at the pointer (true), or ends. */
export function hold(down: boolean, follow = true) {
  spread = 0;
  if (!down) {
    if (touch?.held) touch = null;
    return;
  }
  const id = windowAt(x, y);
  if (id !== null) focusWindow(id);
  const target = appletPoint(x, y);
  touch = target ? { app: target.app, frames: 0, held: true, follow, at: { x, y } } : null;
}

/** This frame's contacts [id, x, y] for applet `app` from the pointer. A held
 *  touch stays on the surface it began on, at its edge when it travels past. */
export function pointerContacts(app: number, hover = false): number[] {
  if (!touch || touch.app !== app) {
    // The pointer rests over the applet without pressing. An applet that reads
    // a pointer is told where, as a contact with the hover id: the host program
    // passes an applet's frame no pointer argument, so touch facts are the only
    // channel a window's applet has, and the applet's bundle carries
    // host/layers/pointer.ts, which turns that contact back into the frame's
    // pointer (PocketJS pointer()). A press replaces it.
    if (!hover || !visible || touch) return [];
    const s = surfaceOfApp(app);
    if (!s) return [];
    const hx = (x - s.ox) / s.k;
    const hy = (y - s.oy) / s.k;
    return hx >= 0 && hy >= 0 && hx < s.w && hy < s.h ? [HOVER_CONTACT, hx, hy] : [];
  }
  if (!touch.held && --touch.frames < 0) {
    touch = null;
    return [];
  }
  const s = surfaceOfApp(app);
  if (!s) return [];
  const sx = Math.max(0, Math.min(s.w - 1, (touch.at.x - s.ox) / s.k));
  const sy = Math.max(0, Math.min(s.h - 1, (touch.at.y - s.oy) / s.k));
  if (spread > 0 && touch.held) return [1, sx, sy, 2, Math.max(0, Math.min(s.w - 1, sx + spread / s.k)), sy];
  return [1, sx, sy];
}

export function Pointer(props: { shown: () => boolean }) {
  createEffect(() => {
    visible = props.shown();
  });
  createEffect(on(props.shown, (shown) => glide(node, "opacity", shown ? 1 : 0, 140), { defer: true }));
  return (
    <View class="absolute left-0 top-0 w-[20] h-[24]" style={{ translateX: x, translateY: y, opacity: 0 }} ref={(n: NodeMirror) => (node = n)}>
      <Text class="absolute left-[-3] top-[-2] text-xl leading-[24]" style={{ textColor: color("background") }}>{"\u{f01c0}"}</Text>
      <Text class="absolute left-[-3] top-[-2] text-xl leading-[24]" style={{ textColor: color("bright_foreground") }}>{"\u{f01bf}"}</Text>
    </View>
  );
}
