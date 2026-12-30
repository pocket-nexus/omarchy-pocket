// The calls that go on, for the call screen (stage/call.tsx), the bar's chip
// and the keys. The screen comes up with a call and lies over everything the
// shell has; put away, the call goes on, and the bar's green time or the
// phone's green key bring it back. A call that comes in brings it back too.
import { createEffect, createMemo, createRoot, createSignal, on } from "solid-js";
import { request } from "../bridge.ts";
import type { Call } from "../../../daemon/protocol.ts";
import { calls, failed, going } from "./line.ts";

const knocks = (c: Call) => c.state === "incoming" || c.state === "waiting";

/** The call the screen is about: one that comes in, else the one talked on. */
export const mainCall = (): Call | null => {
  const list = calls();
  return list.find(knocks) ?? list.find((c) => c.state === "active" || c.state === "dialing" || c.state === "ringing") ?? list.find((c) => c.state === "held") ?? list[0] ?? null;
};
// Every change of the phone's state brings the calls anew. What effects follow
// are memos, so that they run when the thing itself changed.
/** Which call that is, "" for none. */
export const mainId = createRoot(() => createMemo(() => mainCall()?.id ?? ""));
/** Someone calls. */
export const knocking = createRoot(() => createMemo(() => {
  const c = mainCall();
  return c !== null && knocks(c);
}));
/** The other call there is beside the main one. */
export const otherCall = () => going().find((c) => c !== mainCall()) ?? null;

const [away, setAway] = createSignal(false);
/** The call screen is up. */
export const callShown = createRoot(() => createMemo(() => mainCall() !== null && !away()));
/** A call goes on under what the shell shows: the bar says so. */
export const callUnder = () => away() && going().length > 0;
/** Puts the screen away while there is a call; the next one shows. */
export const hideCall = () => setAway(calls().length > 0);
export const showCall = () => setAway(false);

createRoot(() => {
  // each call that comes in is shown, and so is the first of the user's own
  createEffect(on(createMemo(() => calls().filter(knocks).map((c) => c.id).join()), (ids) => ids && setAway(false)));
  createEffect(on(createMemo(() => calls().length), (n) => !n && setAway(false)));
});

export const callAct = (call: Call, act: "accept" | "hangup" | "swap" | "silence") => void request({ method: "callAct", call: call.id, act }).catch(failed(act === "accept" ? "Not answered" : act === "hangup" ? "Not hung up" : "Not done"));

/** The phone's green key: answers, or puts the call screen away and brings it back. False without a call. */
export function callKey(): boolean {
  const c = mainCall();
  if (!c || c.state === "ended") return false;
  if (!knocks(c)) return setAway((a) => !a), true;
  setAway(false);
  callAct(c, "accept");
  return true;
}
/** The red key: declines or hangs up, whatever is on the screen. False without a call. */
export function endKey(): boolean {
  const c = mainCall();
  if (!c || c.state === "ended") return false;
  callAct(c, "hangup");
  return true;
}
