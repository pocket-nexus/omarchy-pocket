// The uConsole's keyboard. The host program sends its keys as PocketJS text
// events (host/src/uconsole.rs): a character as a commit, an editing key or a
// chord as a key named as KeyboardEvent.key names it (Enter, Control+c,
// Meta+w), and the modifiers' own presses and releases. The D-pad's arrows
// are the gamepad's D-pad buttons (app.tsx) unless Control, Alt or Cmd is held.
//
// Without SUPER (super.ts: START or Cmd held) the keys go where the deck's
// keys go (focus.ts keySink): the terminal, the card, Notes, a text field.
// With it they are Omarchy's own SUPER bindings, the ones its Hyprland binds
// (default/hypr/bindings/tiling.lua and utilities.lua):
//
//   Return terminal      Space menu        W, Q close       F fullscreen
//   J split              L layout          K key sheet      Escape the System menu
//   arrows focus         1-5 workspace     Tab, ] next      Shift+Tab, [ previous
//   - = resize
//   with Shift: arrows swap, 1-5 and { } carry the window, Return opens
//   another, Space hides or shows the bar
//
// A key SUPER does not bind does nothing while SUPER is held.
import { after } from "@pocketjs/framework/clock";
import { onTextEvent, type TextEvent } from "@pocketjs/framework/input";
import { perform } from "./actions.ts";
import type { Action } from "./chords.ts";
import { parseKey, superAction } from "./superkeys.ts";
import { keySink } from "./focus.ts";
import { frontKey, Held, isFront, type Place } from "./frontkeys.ts";
import { fieldSink } from "./keys.ts";
import { appletTyping, pressApplet, pressBack } from "./packages.ts";
import { appletOf } from "./applets/applet.ts";
import { callShown, endKey, hideCall } from "./phone/ongoing.ts";
import { locked } from "./stage/lock.tsx";
import { showMenu, showOpenApps } from "./stage/menu.tsx";
import { closeQr, qrOpen } from "./stage/qrsheet.tsx";
import { closeSheet, sheetOpen } from "./stage/keysheet.tsx";
import { screensaverActive, stopScreensaver } from "./stage/screensaver.tsx";
import { closeHelp, keyboardMods, panelDark, setModifier, superLayer, used } from "./super.ts";
import { openTerminal } from "./term/store.ts";
import { act, current, focus, focused, WORKSPACES } from "./workspaces.ts";
import { carryPhoneApp, closePhoneApp, nextPhoneApp, phoneAppFront } from "./phone-windows.ts";
import { serve } from "./system.ts";
import { F9900 } from "./screen.ts";
import { card, closeCard } from "./stage/card.tsx";

let typedHook: () => void = () => {};
/** A key was typed on the keyboard: the pointer steps aside, as a laptop's does. */
export const onHardKey = (hook: () => void) => (typedHook = hook);
/** Any key at all, for the idle timers. */
let inputHook: () => void = () => {};
export const onHardInput = (hook: () => void) => (inputHook = hook);

/** Runs a SUPER binding; false when the key has none. */
function superKey(key: string, shift: boolean): boolean {
  const action = superAction(key, shift);
  if (!action) return false;
  if (action === "terminal") openTerminal();
  else if (action === "system") showMenu("system");
  else if (/^ws\d$/.test(action)) focus(Number(action.slice(2)));
  else if (/^carry\d$/.test(action)) {
    const target = Number(action.slice(5));
    act((m) => m.carry(target - m.active));
  } else perform(action as Action);
  return true;
}

/** SUPER with a key while one of the phone's own apps is in front, where the
 *  phone's desktop hears it (f9900/phosh): the app is the window it is about. */
function superOverApp(key: string, shift: boolean) {
  const action = superAction(key, shift);
  if (!action) return;
  const beside = current() + (key === "Left" ? -1 : 1);
  const target = /^(ws|carry)\d$/.test(action) ? Number(action.slice(-1)) : beside;
  const there = target >= 0 && target < WORKSPACES;
  if (/^(ws\d|focus\.(left|right))$/.test(action)) {
    // the number of the workspace shown is its next app, as on the bar
    if (there) target === current() ? nextPhoneApp() : focus(target);
  } else if (/^(carry\d|swap\.(left|right))$/.test(action)) {
    if (there) carryPhoneApp(target);
  } else if (action === "close") closePhoneApp();
  else {
    // the menu and the key sheet lie over it (followCards)
    if (action === "system") showMenu("system");
    else perform(action as Action);
  }
}

serve("pocket.keys", {
  super: (key = "", shift = "") => {
    inputHook();
    if (locked()) return;
    if (phoneAppFront()) superOverApp(key, shift === "shift");
    else superKey(key, shift === "shift");
  },
});

const summonRoot = () => perform("menu");

/** What has the keys, for the f9900's front row. */
function place(): Place {
  if (callShown()) return "page";
  if (fieldSink()) return "field";
  if (card()) return "card";
  const w = focused();
  if (!w) return "nothing";
  if (w.kind === "terminal") return "text";
  if (w.kind === "app") return appletTyping(w.app) ? "field" : "app";
  const applet = appletOf(w);
  return applet?.place ?? (applet?.keys?.() ? "text" : "applet");
}

const middle = new Held(after);
/** Another key or a finger came after the middle key: its press comes first. */
export const settleMiddle = () => middle.up();

function press(key: string) {
  const at = place();
  const does = frontKey(key, at);
  if (does === "menu") summonRoot();
  else if (does === "close") closeCard();
  else if (does === "press") pressApplet();
  else if (does === "back") pressBack();
  else if (does) keySink().key(key === "Tab" && at === "applet" ? (appletOf(focused()!)?.middle ?? does.key) : does.key, { ctrl: false, alt: false, shift: false });
}

/** The middle key, Back or the red key of the f9900, by themselves. */
function front(key: string, repeat: boolean) {
  // the red key ends a call, whatever is on the screen
  if (key === "End" && !repeat && endKey()) return;
  if (sheetOpen()) return closeSheet();
  // held, Back and the red key go on in text alone; the middle key is held once
  if (repeat) return key !== "Tab" && place() === "text" ? press(key) : undefined;
  if (key !== "Tab" || ((card() || fieldSink()) && !callShown())) return press(key);
  middle.down(() => press(key), () => (hideCall(), showOpenApps()));
}

/** Seconds a tap of sym may last. */
const SYM = 0.4;
/** when sym went down with no other key since, 0 for no tap */
let sym = 0;
/** sym is the keyboard's Shift, held for the signs on its keys. Tapped by itself it is
 *  the field's: the phone's input method on or off (phone/input.ts). */
function symKey(down: boolean) {
  if (down) sym = Date.now();
  else {
    if (sym && Date.now() - sym < SYM * 1000 && !locked() && !panelDark()) keySink().sym?.();
    sym = 0;
  }
}

/** One text event from the keyboard. */
export function hardKey(event: TextEvent) {
  inputHook();
  if (F9900 && (event.kind === "commit" || (event.kind === "key" && (event.pressed ? !event.repeat : /(^|\+)Tab$/.test(event.key))))) settleMiddle();
  if (event.kind === "key" && ["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
    setModifier(event.key, event.pressed);
    if (F9900 && event.key === "Shift" && !(event.pressed && event.repeat)) symKey(event.pressed);
    return;
  }
  sym = 0;
  if (event.kind === "key" && !event.pressed) return;
  if (event.kind !== "key" && event.kind !== "commit") return;
  // the key that lights a dark panel only lights it
  if (panelDark()) return;
  if (screensaverActive()) return stopScreensaver();
  if (qrOpen()) return closeQr();
  const { key, mods } = event.kind === "commit" ? { key: event.text, mods: { ctrl: false, alt: false, shift: false, meta: false } } : parseKey(event.key);
  // a commit's Shift is in its character: keep the held one for the layer
  const shift = mods.shift || keyboardMods().shift;
  if (locked()) {
    if (event.kind === "commit") keySink().text(key);
    else keySink().key(key, mods);
    return;
  }
  if (closeHelp() && key === "Escape") return;
  if (sheetOpen() && key === "Escape") return closeSheet();
  if (superLayer() !== "plain" && !mods.ctrl && !mods.alt) {
    // START's release after this is no tap; a key SUPER does not bind does nothing
    used();
    superKey(key, shift);
    return;
  }
  typedHook();
  // the f9900's Menu key sends Escape: with nothing on the stage to take it, Omarchy's menu
  if (F9900 && key === "Escape" && !focused() && !card() && !callShown()) return summonRoot();
  if (F9900 && event.kind === "key" && isFront(key) && !mods.ctrl && !mods.alt && !shift) return front(key, event.repeat);
  const sink = keySink();
  if (event.kind === "commit") {
    for (const ch of key) sink.text(ch);
    return;
  }
  sink.key(key, { ctrl: mods.ctrl, alt: mods.alt, shift: mods.shift });
}

onTextEvent((event: TextEvent) => {
  hardKey(event);
  return true;
});
