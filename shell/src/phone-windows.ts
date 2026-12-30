// The phone's own apps (phone-apps.ts) between the host program, which knows
// the phone's windows, and the workspaces. On a device without them the host
// has no `phoneApp`, and nothing here does anything.
import { createEffect, createRoot, createSignal } from "solid-js";
import { after } from "@pocketjs/framework/clock";
import { onEvent } from "./bridge.ts";
import { PhoneApps } from "./phone-apps.ts";
import { act, current, occupied, onArrive, revision, windowsOn, WORKSPACES } from "./workspaces.ts";

interface Host {
  phoneApp?(app: number): void;
  phoneAppClose?(): void;
  /** what `keepPlaces` was last given, by this shell or the one before it */
  places?: string;
  keepPlaces?(text: string): void;
}
const host = (globalThis as { omarchyBridge?: Host }).omarchyBridge;
const raise = host?.phoneApp;

/** Where things were when the shell last ran. The phone's apps and the
 *  daemon's terminals outlive it: each comes back to its workspace. */
interface Places {
  shown: number;
  apps: [string, number][];
  /** by session */
  terminals: [number, number][];
}
const before: Places = { shown: 0, apps: [], terminals: [] };
try {
  Object.assign(before, JSON.parse(host?.places || "{}"));
} catch {}
const terminals = new Map(before.terminals);

const [rev, setRev] = createSignal(0);

const apps = new PhoneApps(
  {
    current,
    // not `focus`: the app is in front already
    go: (ws) => act((m) => m.switchWs(ws)),
    own: occupied,
    raise: (app) => raise?.(app),
    later: after,
    changed: () => setRev((r) => r + 1),
  },
  before.apps,
);

/** Whether one of the phone's apps is on workspace `ws`. */
export const phoneAppOn = (ws: number) => (rev(), apps.on(ws).length > 0);
/** Whether any of the phone's apps is open. */
export const phoneAppsOpen = () => (rev(), apps.places.size > 0);
/** The phone's app over the shell; 0 without one. */
export const phoneAppFront = () => (rev(), apps.front);
export const raises = () => apps.raises;
export const raiseShell = () => raise && apps.raise(0);
/** Brings forward the current workspace's next app. */
export const nextPhoneApp = () => raise && apps.next();
export const carryPhoneApp = (ws: number) => apps.carry(ws);
export const closePhoneApp = () => host?.phoneAppClose?.();
/** The workspace a terminal was on before the shell started anew. */
export const terminalPlace = (sid: number) => terminals.get(sid);

/** the menu runs something that may yet show a card or a window */
let running = 0;
let covered = () => false;
const uncover = () => after(0.05, () => !running && !covered() && apps.uncover());
export const stayOnShell = () => apps.stay();

/** The menu runs `work`: the app under it comes back when that went well, else
 *  the shell stays, with its notice of what went wrong. */
export function whileRunning(work: Promise<{ code: number | null }>) {
  if (!raise) return;
  running++;
  const done = (well: boolean) => {
    running--;
    if (!well) apps.stay();
    else if (!covered()) uncover();
  };
  work.then((result) => done(result.code === 0), () => done(false));
}

/** `shown`: whether something of the shell's lies over the whole stage. */
export function followCards(shown: () => boolean) {
  if (!raise) return;
  covered = shown;
  createEffect(() => (shown() ? apps.cover() : uncover()));
}

if (raise) {
  if (before.shown > 0 && before.shown < WORKSPACES) act((m) => m.switchWs(before.shown));
  onArrive(() => apps.show());
  onEvent((event) => {
    if (event.event === "phoneApps") apps.report(event);
  });
  const all = () => Array.from({ length: WORKSPACES }, (_, ws) => windowsOn(ws).map((w) => ({ ...w, ws }))).flat();
  createRoot(() => {
    let newest = 0;
    createEffect(() => {
      revision();
      const last = Math.max(0, ...all().map((w) => w.id));
      if (last > newest) apps.opened();
      newest = Math.max(newest, last);
    });
    let kept = host?.places;
    createEffect(() => {
      rev();
      const now: Places = { shown: current(), apps: apps.keep(), terminals: all().flatMap((w) => (w.kind === "terminal" ? [[w.sid, w.ws] as [number, number]] : [])) };
      const text = JSON.stringify(now);
      if (text !== kept) host?.keepPlaces?.((kept = text));
    });
  });
}
