// Fingers on the stage: the f9900's one panel takes touch, so what the
// trackball does on the uConsole a finger does there, where it lands:
//
//   a tap      a click at that point: a card's row, a workspace number, an
//              indicator's panel, a window's focus; beside the card it closes
//              it (another workspace's number goes there too), and on an
//              empty workspace it opens Omarchy's menu
//   a drag     on a card its list scrolls, and up or down on a terminal its
//              rows; a flick goes on after the lift (fling.ts) until it runs
//              out or a finger lands; on an applet it is the applet's
//              touch, and Phone, Messages and the call screen take their
//              fingers themselves; down from the bar it opens the panel of the indicator
//              there, or the menu;
//              anywhere else a sideways swipe goes to the workspace beside,
//              as its number on the bar does
//
// No pointer is drawn: the finger is one.
import { touches } from "@pocketjs/framework/input";
import { perform } from "../actions.ts";
import { appletOf, focusedApplet } from "../applets/applet.ts";
import { catchFling, fling, flingTick, flying, Speed } from "../fling.ts";
import { fieldSink } from "../keys.ts";
import { phoneAppFront, raises, raiseShell } from "../phone-windows.ts";
import { BAR_H, CARD_HEADER_H } from "../screen.ts";
import { scrollTerminal } from "../term/store.ts";
import { trackTouches, type Contact, type TouchFrame } from "../touch.ts";
import { BORDER, GAP_OUT } from "../wm.ts";
import { current, focused, focusWindow, placements, windowById } from "../workspaces.ts";
import { callShown, hideCall, knocking } from "../phone/ongoing.ts";
import { callTouch, onCall } from "./call.tsx";
import { CELL_H, CELL_W } from "../term/grid.tsx";
import { card, cardTop, cardTouch, closeCard, onCard } from "./card.tsx";
import { CARD_X } from "./geometry.ts";
import { closeSheet, sheetOpen } from "./keysheet.tsx";
import { barShown } from "./bar.tsx";
import { toggleMenu } from "./menu.tsx";
import { barPull, click, hold, movePointer, pointer, putPointer, targetAt } from "./pointer.tsx";
import { closeQr, qrOpen } from "./qrsheet.tsx";
import { screensaverActive, stopScreensaver } from "./screensaver.tsx";
import { onToast, toastTap } from "./toasts.tsx";
import { HEADER_H } from "./windows.tsx";

/** points a finger travels sideways for a swipe, and how much more than up or down */
const SWIPE = 56;
const SWIPE_SLOPE = 1.8;
/** points down from the bar for a pull */
const PULL = 28;

/** the finger an applet has, from its landing to its lift */
let onApplet: number | null = null;
/** the touch that put something away: nothing else acts until every finger lifts */
let swallow = false;
/** the finger that stopped a flick: it picks nothing, but may scroll on */
let caught = false;
/** the card at the last frame: another one takes no flick over */
let cardWas = card();

/** the finger that scrolls a terminal */
let scroll: { id: number; sid: number; col: number; row: number } | null = null;
/** points of it that are not a whole row yet */
let part = 0;
const speed = new Speed();

const inCard = (c: Contact): Contact => ({ ...c, x: c.x - CARD_X, y: c.y - cardTop(), start: { x: c.start.x - CARD_X, y: c.start.y - cardTop() } });

/** Once a frame. Returns whether a finger is on the panel (the idle timers' input). */
export function fingerTick(): boolean {
  // over one of the phone's own apps only the bar is there to touch: what the
  // finger opened comes with the shell to the front, unless it chose an app
  const chosen = phoneAppFront() ? raises() : -1;
  const frame = fingers();
  if (frame?.taps.length && chosen === raises()) raiseShell();
  return frame !== null;
}

/** Hands the fingers to what they are on; null without one. */
function fingers(): TouchFrame | null {
  const frame = trackTouches(touches());
  if (card() !== cardWas) {
    catchFling();
    scroll = null;
  }
  cardWas = card();
  if (flying() && frame.raw) {
    catchFling();
    caught = true;
  }
  flingTick();
  if (swallow) {
    swallow = frame.raw > 0;
    return frame;
  }
  if (!frame.raw && !frame.taps.length && !caught) return null;
  if (caught) {
    frame.taps = frame.taps.filter((t) => t.moved || beside(t.start));
    caught = frame.raw > 0;
  }
  if (frame.raw && (screensaverActive() || qrOpen() || sheetOpen())) {
    if (screensaverActive()) stopScreensaver();
    else if (qrOpen()) closeQr();
    else closeSheet();
    swallow = true;
    return frame;
  }
  if (callShown() && callFingers(frame)) return frame;
  if (card()) cardFingers(frame);
  else stageFingers(frame);
  return frame;
}

/** The call screen has every finger but those on the bar, which put it away. */
function callFingers(frame: TouchFrame): boolean {
  const own = (list: Contact[]) => list.filter((c) => onCall(c.start.y) && !onToast(c.start.x, c.start.y));
  callTouch({ raw: frame.raw, down: own(frame.down), presses: own(frame.presses), taps: own(frame.taps) });
  for (const t of frame.taps) if (!t.moved && toastTap(t.start.x, t.start.y)) return true;
  if (knocking() || !frame.taps.some((t) => !onCall(t.start.y))) return true;
  hideCall();
  return false;
}

/** Whether a point is off what a flick moves: the bar, or beside the card's list. */
const beside = ({ x, y }: { x: number; y: number }) =>
  card() ? !onCard(x, y) || y < cardTop() + CARD_HEADER_H : barShown() && y < BAR_H + GAP_OUT;

function cardFingers(frame: TouchFrame) {
  // a panel's password field is up: its keys are the keyboard's
  const outside = frame.taps.find((t) => !t.moved && !onCard(t.start.x, t.start.y));
  if (outside && !fieldSink()) {
    const at = targetAt(outside.x, barRow(outside.y));
    closeCard();
    // another workspace's number goes there, as Omarchy's bar does with its menu open
    if (typeof at === "object" && at.kind === "workspace" && at.ws !== current()) tap(outside.x, outside.y);
    return;
  }
  const own = (list: Contact[]) => list.filter((c) => onCard(c.start.x, c.start.y)).map(inCard);
  cardTouch({ raw: frame.raw, down: own(frame.down), presses: own(frame.presses), taps: own(frame.taps) });
}

function stageFingers(frame: TouchFrame) {
  for (const c of frame.presses) {
    if (onApplet !== null || targetAt(c.x, c.y) !== "applet") continue;
    putPointer(c.x, c.y);
    hold(true, true);
    onApplet = c.id;
  }
  if (onApplet !== null) {
    const c = frame.down.find((d) => d.id === onApplet);
    const at = pointer();
    if (c) movePointer(c.x - at.x, c.y - at.y);
    else {
      hold(false);
      frame.taps = frame.taps.filter((t) => t.id !== onApplet);
      onApplet = null;
    }
  }
  const spent = paneFingers(frame);
  frame.taps = frame.taps.filter((t) => !spent.includes(t.id));
  scrollFingers(frame);
  for (const t of frame.taps) {
    if (t.moved) swipe(t);
    else tap(t.x, t.y);
  }
}

/** the window that has the fingers which began on it, until they all lift */
let onPane: number | null = null;

/** Hands an applet that takes touch the fingers on its window, and says which it keeps:
 *  taps on it, and what it scrolls or holds. A swipe sideways goes on to the workspaces. */
function paneFingers(frame: TouchFrame): number[] {
  const on = (c: Contact) => {
    if (onToast(c.start.x, c.start.y) || (barShown() && c.start.y < BAR_H + GAP_OUT)) return null;
    const at = targetAt(c.start.x, c.start.y);
    return typeof at === "object" && at.kind === "window" && appletOf(windowById(at.id))?.touch ? at.id : null;
  };
  if (onPane === null) {
    for (const c of [...frame.down, ...frame.taps]) onPane ??= on(c);
    if (onPane === null) return [];
  }
  const id = onPane;
  if (!frame.raw) onPane = null;
  const rect = placements().find((p) => p.id === id)?.rect;
  const applet = appletOf(windowById(id));
  if (!rect || !applet?.touch) return [];
  const [dx, dy] = [rect.x + BORDER, rect.y + BORDER + HEADER_H];
  const own = (list: Contact[]) => list.filter((c) => on(c) === id).map((c) => ({ ...c, x: c.x - dx, y: c.y - dy, start: { x: c.start.x - dx, y: c.start.y - dy } }));
  const mine = { raw: frame.raw, down: own(frame.down), presses: own(frame.presses), taps: own(frame.taps) };
  if (mine.taps.some((t) => !t.moved) && focusedApplet() !== applet) focusWindow(id);
  return [...applet.touch(mine), ...mine.taps.filter((t) => !t.moved).map((t) => t.id)];
}

/** A finger that goes up or down on a terminal scrolls it. */
function scrollFingers(frame: TouchFrame) {
  const c = scroll ? frame.down.find((d) => d.id === scroll!.id) : frame.down.find(upDown);
  if (scroll && !c) {
    const { id, ...on } = scroll;
    scroll = null;
    frame.taps = frame.taps.filter((t) => t.id !== id);
    const v = speed.lift();
    let more = true;
    if (v) fling(v, (d) => (scrollRows(on, d, () => (more = false)), more));
    return;
  }
  if (!c) return;
  if (!scroll) {
    const at = targetAt(c.start.x, c.start.y);
    const w = typeof at === "object" && at.kind === "window" ? windowById(at.id) : null;
    if (w?.kind !== "terminal") return;
    const cell = cellAt(w.id, c.start.x, c.start.y);
    scroll = { id: c.id, sid: w.sid, ...cell };
    part = 0;
  }
  speed.add(c.dy);
  scrollRows(scroll, c.dy);
}

/** The cell of a terminal's window at stage point (x, y). */
function cellAt(id: number, x: number, y: number) {
  const rect = placements().find((p) => p.id === id)?.rect ?? { x: 0, y: 0 };
  return { col: Math.floor((x - rect.x - BORDER) / CELL_W), row: Math.floor((y - rect.y - BORDER - HEADER_H) / CELL_H) };
}

const upDown = (c: Contact) =>
  c.moved && c.id !== onApplet && Math.abs(c.y - c.start.y) > Math.abs(c.x - c.start.x) && !(barShown() && c.start.y < BAR_H + GAP_OUT);

function scrollRows(on: { sid: number; col: number; row: number }, points: number, end = () => {}) {
  part += points;
  const rows = Math.trunc(part / CELL_H);
  if (!rows) return;
  part -= rows * CELL_H;
  scrollTerminal(on.sid, rows, on.col, on.row, end);
}

/** The bar is lower than a finger: the gap under it is the bar's too. */
const barRow = (y: number) => (barShown() && y >= BAR_H && y < BAR_H + GAP_OUT ? BAR_H - 1 : y);

function tap(x: number, y: number) {
  if (toastTap(x, y)) return;
  y = barRow(y);
  putPointer(x, y);
  if (targetAt(x, y) === "wallpaper" && !focused()) return toggleMenu();
  click();
}

function swipe(c: Contact) {
  const dx = c.x - c.start.x;
  const dy = c.y - c.start.y;
  if (barShown() && c.start.y < BAR_H + GAP_OUT && dy >= PULL && dy > Math.abs(dx)) return barPull(c.start.x);
  if (Math.abs(dx) >= SWIPE && Math.abs(dx) >= SWIPE_SLOPE * Math.abs(dy)) perform(dx < 0 ? "ws.next" : "ws.prev");
}
