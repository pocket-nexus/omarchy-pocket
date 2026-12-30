// The call screen: a card over the stage, as Omarchy's own, for a call that
// comes in, the ones that go on, and the moment after. Its buttons lie as
// the phone's keys do: the green one left, the red one right.
//
//   green key     answers; in a call it puts the screen away and back
//   red key       declines, hangs up
//   volume keys   silence the ringing, as Back does, which also puts it away
//   digits        tones, by the keys on the screen or the phone's own (no Alt)
//   arrows        choose a button, and the middle key presses it
import { createEffect, createMemo, createSignal, For, on, onMount, Show } from "solid-js";
import { View, type NodeMirror } from "@pocketjs/framework/components";
import { request } from "../bridge.ts";
import type { KeySink } from "../keys.ts";
import { glide, place } from "../motion.ts";
import { phoneAppFront, raiseShell } from "../phone-windows.ts";
import { BAR_H, STAGE_H, STAGE_W } from "../screen.ts";
import { state } from "../system.ts";
import { color } from "../theme.ts";
import type { Contact, TouchFrame } from "../touch.ts";
import { closeCard } from "./card.tsx";
import type { Call } from "../../../daemon/protocol.ts";
import { keysAsNumber } from "../../../daemon/telephony/numbers.ts";
import { Keypad } from "../phone/keypad.tsx";
import { ICON } from "../phone/icons.ts";
import { Badge, Button, Icon, onto, Pane, PX, readable, soft, T, useZone } from "../phone/kit.tsx";
import { failed, label, phone, pretty, talked } from "../phone/line.ts";
import { callAct, callShown, hideCall, knocking, mainCall, mainId, otherCall } from "../phone/ongoing.ts";
import { APPS } from "../phone/open.ts";
import { measure } from "../phone/text.ts";

const pane = new Pane();
const EDGE = 6;
const LINE = 2;
const W = STAGE_W - 2 * (EDGE + LINE);
const H = STAGE_H - BAR_H - 2 * (EDGE + LINE);
/** its top on the stage: clear of the bar, wherever that is */
const top = () => (state()?.bar?.position === "bottom" ? 0 : BAR_H) + EDGE;

const [pad, setPad] = createSignal(false);
const [tones, setTones] = createSignal("");
/** the button the arrows are at, -1 before they were pressed */
const [at, setAt] = createSignal(-1);

/** The tones go one after another. */
let sending: Promise<unknown> = Promise.resolve();
function tone(key: string) {
  const call = mainCall();
  if (call?.state !== "active") return;
  setTones((t) => t + key);
  sending = sending.then(() => request({ method: "callDtmf", call: call.id, tones: key })).catch(failed("No tone"));
}

const audio = (what: { muted?: boolean; speaker?: boolean }) => void request({ method: "callAudio", ...what }).catch(failed("Sound"));

function answerByText(call: Call) {
  callAct(call, "hangup");
  hideCall();
  APPS.writeTo(call.number);
}

interface Act {
  icon: string;
  label: string;
  fill?: string;
  on?: boolean;
  off?: boolean;
  /** its part of the row, against the others' */
  part?: number;
  run(): void;
}

/** The screen's buttons in the arrows' order; a call that comes in has one row of them, one that goes on two. */
const acts = (): { tools: Act[]; main: Act[] } => {
  const call = mainCall();
  if (!call) return { tools: [], main: [] };
  if (knocking()) {
    const other = otherCall();
    return {
      tools: [],
      main: [
        { icon: ICON.phone, label: other ? "Take It" : "Answer", fill: "green", part: 2, run: () => callAct(call, "accept") },
        ...(call.number ? [{ icon: ICON.message, label: "", fill: "lighter_background", run: () => answerByText(call) }] : []),
        { icon: ICON.hangup, label: "Decline", fill: "red", part: 2, run: () => callAct(call, "hangup") },
      ],
    };
  }
  const off = call.state === "ended";
  const p = phone();
  return {
    tools: [
      ...(p?.muted == null ? [] : [{ icon: p.muted ? ICON.micOff : ICON.mic, label: p.muted ? "Muted" : "Mute", on: p.muted, off, run: () => audio({ muted: !p.muted }) }]),
      ...(p?.speaker == null ? [] : [{ icon: ICON.speaker, label: "Speaker", on: p.speaker, off, run: () => audio({ speaker: !p.speaker }) }]),
      { icon: ICON.dialpad, label: "Keypad", on: pad(), off: off || call.state !== "active", run: () => setPad((shown) => !shown) },
      ...(otherCall() || call.state === "held" ? [{ icon: ICON.swap, label: otherCall() ? "Swap" : "Resume", off, run: () => callAct(call, "swap") }] : []),
      { icon: ICON.hide, label: "Hide", off, run: hideCall },
    ],
    main: [{ icon: ICON.hangup, label: "Hang Up", fill: "red", off, run: () => callAct(call, "hangup") }],
  };
};

const SAYS: Record<Call["state"], string> = { dialing: "Calling...", ringing: "Ringing...", incoming: "Incoming call", waiting: "Another call", active: "", held: "On hold", ended: "Call ended" };

/** An icon over its word, for the row of a call's switches. */
function Tool(props: { act: Act; x: number; y: number; w: number; h: number; chosen: boolean }) {
  const zone = useZone(pane, { get x() { return props.x - 2; }, get y() { return props.y; }, get w() { return props.w + 4; }, get h() { return props.h; }, tap: () => !props.act.off && props.act.run() });
  const behind = () => (props.act.on ? "accent" : pane.pressed(zone) || props.chosen ? "selection" : "lighter_background");
  const tint = () => (props.act.on ? onto("accent") : props.act.off ? color("muted") : color(props.chosen ? "bright_foreground" : "foreground"));
  return (
    <View class="absolute overflow-hidden rounded-sm" style={{ insetL: props.x, insetT: props.y, width: props.w, height: props.h, bgColor: color(behind()) }}>
      <Icon x={0} y={5} w={props.w} size="lg" tint={tint()}>{props.act.icon}</Icon>
      <T x={0} y={props.h - 20} w={props.w} size="xs" align="center" tint={tint()}>{props.act.label}</T>
    </View>
  );
}

const GAP = 6;
/** The big buttons in their row, each as wide as its part of it. */
function Mains(props: { x: number; y: number; w: number; h: number; from: number }) {
  const places = createMemo(() => {
    const list = acts().main;
    const parts = list.reduce((sum, a) => sum + (a.part ?? 1), 0);
    const one = (props.w - GAP * (list.length - 1)) / parts;
    let x = props.x;
    return list.map((act, i) => {
      const w = one * (act.part ?? 1);
      const place = { act, i, x, w };
      x += w + GAP;
      return place;
    });
  });
  return (
    <For each={places()}>
      {(p) => (
        <>
          <Show when={at() === props.from + p.i}>
            <View class="absolute rounded-sm" style={{ insetL: p.x - 2, insetT: props.y - 2, width: p.w + 4, height: props.h + 4, bgColor: color("bright_foreground") }} />
          </Show>
          <Button pane={pane} x={p.x} y={props.y} w={p.w} h={props.h} icon={p.act.icon} label={p.act.label} size="lg" fill={p.act.fill} off={p.act.off} tap={p.act.run} />
        </>
      )}
    </For>
  );
}

/** Who it is: their square, and beside it the name and the number. */
function Who(props: { call: Call; y: number }) {
  const name = () => label(props.call.number);
  const under = () => (props.call.name ? pretty(props.call.number) : props.call.number ? "Not in your contacts" : "Their number is withheld");
  const w = () => Math.min(W - 24 - 60, Math.max(measure(name(), PX.lg), measure(under(), PX.sm)) + 2);
  const x = () => (W - 60 - w()) / 2;
  return (
    <>
      <Badge x={x()} y={props.y} name={props.call.name} large lit />
      <T x={x() + 60} y={props.y + 3} w={w()} size="lg" tint={color("bright_foreground")}>{name()}</T>
      <T x={x() + 60} y={props.y + 26} w={w()} tint={soft("darker_background")}>{under()}</T>
    </>
  );
}

/** What goes on: the time of a call that is talked on, else a word. */
function Says(props: { call: Call; x: number; y: number; w: number; align?: "center" }) {
  const icon = () => ({ dialing: ICON.outgoing, ringing: ICON.outgoing, incoming: ICON.ringing, waiting: ICON.ringing, active: ICON.phone, held: ICON.held, ended: ICON.hangup })[props.call.state];
  const text = () => (props.call.state === "active" ? talked(props.call) : props.call.state === "ended" && props.call.since ? `Call ended  ${talked(props.call)}` : SAYS[props.call.state]);
  const tint = () => readable(props.call.state === "ended" ? "red" : props.call.state === "held" ? "yellow" : props.call.state === "active" || knocking() ? "green" : "accent", "darker_background");
  const left = () => (props.align ? props.x + (props.w - 24 - measure(text(), 14)) / 2 : props.x);
  return (
    <>
      <Icon x={left()} y={props.y} w={18} tint={tint()}>{icon()}</Icon>
      <T x={left() + 24} y={props.y} w={props.w - 24} tint={tint()}>{text()}</T>
    </>
  );
}

/** The other call, in a line of its own. */
function Other(props: { y: number }) {
  return (
    <Show when={otherCall()}>
      {(other) => <T x={12} y={props.y} w={W - 24} size="xs" align="center" tint={readable("yellow", "darker_background")}>{knocking() ? `${label(other().number)} will wait on hold` : `${label(other().number)}  ${other().state === "held" ? "on hold" : talked(other())}`}</T>}
    </Show>
  );
}

function Incoming(props: { call: Call }) {
  return (
    <>
      <Says call={props.call} x={0} y={18} w={W} align="center" />
      <Who call={props.call} y={56} />
      <Other y={116} />
      <Button pane={pane} x={W - 44} y={4} w={40} h={36} icon={ICON.silence} size="lg" tint={soft("darker_background")} tap={() => callAct(props.call, "silence")} />
      <Mains x={10} y={H - 80} w={W - 20} h={70} from={0} />
    </>
  );
}

function Going(props: { call: Call }) {
  const tools = () => acts().tools;
  const w = () => (W - 20 - GAP * (tools().length - 1)) / tools().length;
  return (
    <>
      <Says call={props.call} x={0} y={10} w={W} align="center" />
      <Who call={props.call} y={35} />
      <Other y={86} />
      <For each={tools()}>{(act, i) => <Tool act={act} x={10 + i() * (w() + GAP)} y={H - 124} w={w()} h={52} chosen={at() === i()} />}</For>
      <Mains x={10} y={H - 62} w={W - 20} h={52} from={tools().length} />
    </>
  );
}

function Dialling(props: { call: Call }) {
  const x = 208;
  const w = W - x - 10;
  return (
    <>
      <Keypad pane={pane} x={6} y={6} w={x - 16} h={H - 12} down={tone} />
      <Says call={props.call} x={x} y={12} w={w} />
      <T x={x} y={34} w={w} tint={color("bright_foreground")}>{label(props.call.number)}</T>
      {/* the last ones, as many as fit */}
      <T x={x} y={62} w={w} size="lg" tint={readable("accent", "darker_background")}>{tones().slice(-Math.floor(w / measure("0", PX.lg)))}</T>
      <Button pane={pane} x={x} y={H - 108} w={w} h={42} icon={ICON.hide} label="Keypad" fill="lighter_background" tap={() => setPad(false)} />
      <Button pane={pane} x={x} y={H - 60} w={w} h={54} icon={ICON.hangup} label="End" size="lg" fill="red" tap={() => callAct(props.call, "hangup")} />
    </>
  );
}

function Screen() {
  let card: NodeMirror | undefined;
  onMount(() => {
    place(card, "opacity", 0);
    place(card, "translateY", 10);
    glide(card, "opacity", 1, 150);
    glide(card, "translateY", 0, 170);
  });
  const page = createMemo(() => (knocking() ? "in" : pad() && mainCall()?.state === "active" ? "pad" : "on"));
  return (
    <>
      <View class="absolute left-0" style={{ insetT: top() - EDGE, width: STAGE_W, height: STAGE_H - BAR_H, bgColor: color("background", 0.6) }} />
      <View class="absolute overflow-hidden rounded-md" style={{ insetL: EDGE, insetT: top(), width: W + 2 * LINE, height: H + 2 * LINE, bgColor: color(knocking() ? "green" : "accent") }} ref={(n: NodeMirror) => (card = n)}>
        <View class="absolute left-[2] top-[2] overflow-hidden rounded-sm" style={{ width: W, height: H, bgColor: color("darker_background") }}>
          <Show when={mainCall()}>
            {(call) => (
              <>
                <Show when={page() === "in"}><Incoming call={call()} /></Show>
                <Show when={page() === "on"}><Going call={call()} /></Show>
                <Show when={page() === "pad"}><Dialling call={call()} /></Show>
              </>
            )}
          </Show>
        </View>
      </View>
    </>
  );
}

export function CallScreen() {
  // each call begins with its first page
  createEffect(on(mainId, () => (setPad(false), setTones(""), setAt(-1))));
  createEffect(on(knocking, () => setAt(-1), { defer: true }));
  // the menu goes, and one of the phone's own apps that is in front: a call is over them
  createEffect(on(callShown, (shown) => {
    if (!shown) return;
    closeCard();
    if (phoneAppFront()) raiseShell();
  }, { defer: true }));
  return <Show when={callShown()}><Screen /></Show>;
}

/** Whether a point of the stage is the screen's: all but the bar. */
export const onCall = (y: number) => y >= top() - EDGE && y < top() - EDGE + STAGE_H - BAR_H;

export function callTouch(frame: TouchFrame) {
  const dy = top() + LINE;
  const own = (list: Contact[]) => list.map((c) => ({ ...c, x: c.x - EDGE - LINE, y: c.y - dy, start: { x: c.start.x - EDGE - LINE, y: c.start.y - dy } }));
  pane.touch({ raw: frame.raw, down: own(frame.down), presses: own(frame.presses), taps: own(frame.taps) });
}

/** The keys while the call screen is up. */
export const callKeys: KeySink = {
  text(ch) {
    // what is printed on the key, with Alt or without
    const key = keysAsNumber(ch);
    if (!key || key === "+" || mainCall()?.state !== "active") return;
    setPad(true);
    tone(key);
  },
  key(name) {
    const call = mainCall();
    if (!call) return;
    if (knocking() && (name === "Up" || name === "Down" || name === "Back" || name === "Escape")) {
      callAct(call, "silence");
      if (name === "Back" || name === "Escape") hideCall();
      return;
    }
    const all = [...acts().tools, ...acts().main];
    if (name === "Back" || name === "Escape" || name === "Backspace") pad() ? setPad(false) : hideCall();
    else if (pad()) return;
    else if (name === "Left" || name === "Up") setAt((i) => (i <= 0 ? all.length : i) - 1);
    else if (name === "Right" || name === "Down") setAt((i) => (i + 1) % all.length);
    else if (name === "Enter" && all[at()] && !all[at()]!.off) all[at()]!.run();
  },
};
