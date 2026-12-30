// The phone's own apps (phone-apps.ts) between the host program, which knows
// the phone's windows, and the workspaces. On a device without them the host
// has no `phoneApp`, and nothing here does anything.
import { createSignal } from "solid-js";
import { after } from "@pocketjs/framework/clock";
import { onEvent } from "./bridge.ts";
import { PhoneApps } from "./phone-apps.ts";
import { act, current, occupied, onArrive } from "./workspaces.ts";

const raise = (globalThis as { omarchyBridge?: { phoneApp?(app: number): void } }).omarchyBridge?.phoneApp;
const [rev, setRev] = createSignal(0);

const apps = new PhoneApps({
  current,
  // not `focus`: the app is in front already
  go: (ws) => act((m) => m.switchWs(ws)),
  own: occupied,
  raise: (app) => raise?.(app),
  later: after,
  changed: () => setRev((r) => r + 1),
});

/** Whether one of the phone's apps is on workspace `ws`. */
export const phoneAppOn = (ws: number) => (rev(), apps.on(ws).length > 0);
/** The phone's app over the shell; 0 without one. */
export const phoneAppFront = () => (rev(), apps.front);
export const raises = () => apps.raises;
export const raiseShell = () => raise && apps.raise(0);
/** Brings forward the current workspace's next app. */
export const nextPhoneApp = () => raise && apps.next();

if (raise) {
  onArrive(() => apps.show());
  onEvent((event) => {
    if (event.event === "phoneApps") apps.report(event);
  });
}
