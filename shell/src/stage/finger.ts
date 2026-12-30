// Fingers on the stage: the f9900's one panel takes touch, so what the
// trackball does on the uConsole a finger does there, where it lands:
//
//   a tap      a click at that point: a card's row, a workspace number, an
//              indicator's panel, a window's focus; beside the card it closes
//              it, and on an empty workspace it opens Omarchy's menu
//   a drag     on a card its list scrolls; on an applet it is the applet's
//              touch; down from the bar it opens the panel of the indicator
//              there, or the menu;
//              anywhere else a sideways swipe goes to the workspace beside,
//              as its number on the bar does
//
// No pointer is drawn: the finger is one.
import { touches } from "@pocketjs/framework/input";
import { perform } from "../actions.ts";
import { fieldSink } from "../keys.ts";
import { phoneAppFront, raises, raiseShell } from "../phone-windows.ts";
import { BAR_H } from "../screen.ts";
import { trackTouches, type Contact, type TouchFrame } from "../touch.ts";
import { GAP_OUT } from "../wm.ts";
import { focused } from "../workspaces.ts";
import { card, cardTop, cardTouch, closeCard, onCard } from "./card.tsx";
import { CARD_X } from "./geometry.ts";
import { closeSheet, sheetOpen } from "./keysheet.tsx";
import { barShown } from "./bar.tsx";
import { toggleMenu } from "./menu.tsx";
import { barPull, click, hold, movePointer, pointer, putPointer, targetAt } from "./pointer.tsx";
import { closeQr, qrOpen } from "./qrsheet.tsx";
import { screensaverActive, stopScreensaver } from "./screensaver.tsx";
import { toastTap } from "./toasts.tsx";

/** points a finger travels sideways for a swipe, and how much more than up or down */
const SWIPE = 56;
const SWIPE_SLOPE = 1.8;
/** points down from the bar for a pull */
const PULL = 28;

/** the finger an applet has, from its landing to its lift */
let onApplet: number | null = null;
/** the touch that put something away: nothing else acts until every finger lifts */
let swallow = false;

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
  if (swallow) {
    swallow = frame.raw > 0;
    return frame;
  }
  if (!frame.raw && !frame.taps.length) return null;
  if (frame.raw && (screensaverActive() || qrOpen() || sheetOpen())) {
    if (screensaverActive()) stopScreensaver();
    else if (qrOpen()) closeQr();
    else closeSheet();
    swallow = true;
    return frame;
  }
  if (card()) cardFingers(frame);
  else stageFingers(frame);
  return frame;
}

function cardFingers(frame: TouchFrame) {
  // a panel's password field is up: its keys are the keyboard's
  const outside = frame.taps.find((t) => !t.moved && !onCard(t.start.x, t.start.y));
  if (outside && !fieldSink()) return closeCard();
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
  for (const t of frame.taps) {
    if (t.moved) swipe(t);
    else tap(t.x, t.y);
  }
}

function tap(x: number, y: number) {
  if (toastTap(x, y)) return;
  // the bar is lower than a finger: the gap under it is the bar's too
  if (barShown() && y >= BAR_H && y < BAR_H + GAP_OUT) y = BAR_H - 1;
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
