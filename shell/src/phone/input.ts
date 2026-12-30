// The phone's input method (fcitx5, daemon/telephony/fcitx.ts) for the
// fields of Phone and Messages. While it is on, every key goes to it first,
// one at a time: what it does not take, the field does. The sym key, tapped,
// turns it on and off, as in the phone's own apps.
import { createSignal } from "solid-js";
import { onEvent, request } from "../bridge.ts";
import type { InputPanel, RequestBody } from "../../../daemon/protocol.ts";
import { failed } from "./line.ts";

const NONE: InputPanel = { preedit: "", candidates: [], selected: -1, prev: false, next: false, method: "" };
const [panel, setPanel] = createSignal<InputPanel>(NONE);
export { panel };
export const composing = () => panel().preedit !== "" || panel().candidates.length > 0;

type Insert = (text: string) => void;
/** the field that gets its text */
let into: Insert | null = null;
let chain: Promise<unknown> | null = null;

onEvent((event) => {
  if (event.event === "hello") setPanel(NONE);
  if (event.event !== "input") return;
  if (event.panel) setPanel(event.panel);
  if (event.commit) into?.(event.commit);
});

/** After what is under way. */
function next(step: () => Promise<unknown> | void) {
  const mine: Promise<unknown> = (chain ?? Promise.resolve()).then(step).catch(() => {});
  chain = mine;
  void mine.then(() => chain === mine && (chain = null));
}

const ask = (body: RequestBody) => request<boolean>(body);

/** A key for the field: `pass` is what it does there when the input method does not take it. */
export function through(key: string, shift: boolean, insert: Insert, pass: () => void) {
  into = insert;
  if (!panel().method && !chain) return pass();
  next(() => (panel().method ? ask({ method: "fcitx", act: "key", key, shift }).then((taken) => void (taken || pass()), pass) : pass()));
}

export function toggleInput(insert: Insert) {
  into = insert;
  next(() => ask({ method: "fcitx", act: "toggle" }).catch(failed("Chinese input is not there")));
}
export function pick(n: number) {
  next(() => ask({ method: "fcitx", act: "pick", n }));
}
export function turn(n: number) {
  next(() => ask({ method: "fcitx", act: "page", n }));
}
/** The field is gone, and what was being composed in it. */
export function leaveInput() {
  into = null;
  if (panel().method || chain) next(() => ask({ method: "fcitx", act: "leave" }));
}
