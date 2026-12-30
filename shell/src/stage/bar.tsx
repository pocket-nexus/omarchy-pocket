// Omarchy's bar along the top of the stage, laid out like Omarchy 4's: the
// logo and the workspaces on the left (the current one's number on a rounded square,
// empty ones dimmed), the clock in the middle, and on the right the chord
// layer while a shoulder is held (otherwise the workspace's layout) before
// the Bluetooth, network, audio and power indicators from omarchy-pocketd's
// SystemState, and mihomo's while it is installed. The indicator whose panel
// is open on the stage's card is drawn in the accent. The bar follows Omarchy's shell.json: the clock's format, hidden
// (bar-off), at the top or bottom, and an opaque, glassy or clear background.
// The layer titles are mounted together and shown by opacity, so a shoulder
// press repaints the bar without a relayout.
import { createEffect, createRoot, For, on, Show, untrack } from "solid-js";
import { Text, View, type NodeMirror } from "@pocketjs/framework/components";
import { glide, place } from "../motion.ts";
import { HELD_LAYERS, LAYER_TITLE } from "../chords.ts";
import { C } from "../classes.ts";
import { formatClock } from "../clock-format.ts";
import { heldLayer as layer } from "../held.ts";
import { audioGlyph, batteryGlyph, cellularGlyph, bluetoothGlyph, networkGlyph } from "../indicators.ts";
import { phoneAppOn } from "../phone-windows.ts";
import { ICON } from "../phone/icons.ts";
import { onto } from "../phone/kit.tsx";
import { talked } from "../phone/line.ts";
import { callUnder, mainCall } from "../phone/ongoing.ts";
import { state } from "../system.ts";
import type { SystemState } from "../../../daemon/protocol.ts";
import type { PanelName } from "./panels.tsx";
import { color } from "../theme.ts";
import { current, fullscreen, layout, occupied, WORKSPACES } from "../workspaces.ts";
import { BAR_H as H, F9900, STAGE_H, STAGE_W } from "../screen.ts";

const NUMBERS = Array.from({ length: WORKSPACES }, (_, i) => i);
/** The indicators from the right edge: Omarchy's order, Bluetooth leftmost. */
export const SLOT = F9900 ? 25 : 20;
/** where the bar's parts lie: the logo's share of the left edge, the first
 *  workspace number and each one's width, and the margin at the right edge */
export const LOGO_W = F9900 ? 32 : 20;
export const WS_X = F9900 ? 32 : 22;
export const WS_W = F9900 ? 22 : 14;
export const STATUS_X = F9900 ? 5 : 8;
/** the text's top, and the size: the f9900's bar is read at arm's length and tapped */
const TEXT_T = F9900 ? 5 : 2;
const TEXT = F9900 ? "absolute font-mono text-sm leading-[16]" : C.barText;
const ALPHA: Record<string, number> = { opaque: 1, glassy: 0.75, none: 0 };

let marker: NodeMirror | undefined;
// The current workspace's square glides to its number. On the f9900 it is there
// in the frame that answers the finger: behind an app, where the host ticks at
// 10 Hz (host/src/f9900.rs, Pace), the glide's ten ticks took 0.64 s on the phone.
const mark = (ws: number) => (F9900 ? place(marker, "translateX", ws * WS_W) : glide(marker, "translateX", ws * WS_W, 160));
createRoot(() => createEffect(on(current, mark, { defer: true })));

/** The indicators drawn, from the right edge: the four Omarchy ones, then
 *  the proxy and Tailscale while each is installed, dimmed while stopped. */
export function barIndicators(s: SystemState | null): { name: PanelName; glyph: string; off?: boolean }[] {
  return [
    { name: "power" as const, glyph: batteryGlyph(s?.battery ?? null) },
    { name: "audio" as const, glyph: audioGlyph(s?.audio ?? null) },
    { name: "network" as const, glyph: networkGlyph(s?.network) },
    { name: "network" as const, glyph: s?.cellular ? cellularGlyph(s.cellular) : "" },
    { name: "bluetooth" as const, glyph: bluetoothGlyph(s?.bluetooth ?? null) },
    { name: "proxy" as const, glyph: s?.proxy ? "\u{f0582}" : "", off: s?.proxy?.running === false },
    { name: "tailscale" as const, glyph: s?.tailscale ? "\u{f0318}" : "", off: s?.tailscale ? s.tailscale.state !== "Running" : false },
  ].filter((i) => i.glyph);
}

/** A call that goes on under what is shown, in the clock's place: its time, or that it rings. */
const callText = () => {
  const call = mainCall();
  return call?.state === "active" ? talked(call) : call?.state === "held" ? "On hold" : call?.incoming ? "Ringing" : "Calling";
};
export const CALL_W = 64;

/** The bar is drawn: Omarchy's bar-off toggle hides it, and a fullscreen
 *  window (SUPER + F, not maximize) covers it, as on Omarchy's Hyprland. */
export const barShown = () => !state()?.bar?.hidden && fullscreen()?.mode !== "full";

export function Bar(props: { now: () => Date; focused: () => string | null }) {
  const settings = () => state()?.bar;
  const clock = () => {
    const format = settings()?.clock ?? "dddd HH:mm";
    // the f9900's bar has room for the time alone
    return formatClock(F9900 && format.length > 8 ? (/AP|ap/.test(format) ? "h:mm AP" : "HH:mm") : format, props.now());
  };
  const top = () => (settings()?.position === "bottom" ? STAGE_H - H : 0);
  const indicators = () => barIndicators(state());
  const statusRight = () => STAGE_W - STATUS_X - SLOT * indicators().length - 8;
  return (
    <Show when={barShown()}>
      <View class={C.bar} style={{ width: STAGE_W, height: H, insetT: top(), bgColor: color("background", ALPHA[settings()?.background ?? "opaque"] ?? 1) }}>
        {/* centred on the bar's middle (9): Omarchy's logo sits high in its em, 2 points down; the digits half a point */}
        <Text class={TEXT} style={{ insetL: F9900 ? 9 : 6, insetT: TEXT_T + 2, textColor: color("foreground") }}>{"\u{e900}"}</Text>
        <View
          class="absolute rounded-sm"
          style={{ insetL: WS_X + (F9900 ? 3 : 1.5), insetT: F9900 ? 4 : 2, width: F9900 ? 16 : 12, height: H - (F9900 ? 8 : 4), translateX: untrack(current) * WS_W, bgColor: color("bright_foreground") }}
          ref={(n: NodeMirror) => (marker = n)}
        />
        <For each={NUMBERS}>
          {(n) => (
            <Text class={TEXT} style={{ insetL: WS_X + n * WS_W + (F9900 ? 6.8 : 4), insetT: TEXT_T + 0.5, textColor: color(current() === n ? "background" : occupied(n) || phoneAppOn(n) ? "foreground" : "muted") }}>
              {String(n + 1)}
            </Text>
          )}
        </For>
        <Text class={F9900 ? "absolute left-0 text-center font-mono text-sm leading-[16]" : C.barCenter} style={{ width: STAGE_W, insetT: TEXT_T, textColor: color(F9900 && layer() !== "plain" ? "accent" : "foreground") }}>
          {F9900 && layer() !== "plain" ? LAYER_TITLE[layer()] : callUnder() ? "" : clock()}
        </Text>
        <Show when={F9900 && layer() === "plain" && callUnder()}>
          <View class="absolute top-[3] h-[20] overflow-hidden rounded-sm" style={{ insetL: (STAGE_W - CALL_W) / 2, width: CALL_W, bgColor: color("green") }}>
            <Text class="absolute left-0 top-[2] text-center font-mono text-sm leading-[16]" style={{ width: CALL_W, textColor: onto("green") }}>{callText().length > 5 ? callText() : `${ICON.phone} ${callText()}`}</Text>
          </View>
        </Show>
        <Show when={!F9900}>
        <Text class="absolute top-[2] text-right font-mono text-xs leading-[14]" style={{ insetL: statusRight() - 160, width: 160, opacity: layer() === "plain" ? 1 : 0, textColor: color("dark_foreground") }}>
          {layout()}
        </Text>
        <For each={HELD_LAYERS}>
          {(l) => (
            <Text class="absolute top-[2] text-right font-mono text-xs leading-[14]" style={{ insetL: statusRight() - 160, width: 160, opacity: layer() === l ? 1 : 0, textColor: color("accent") }}>
              {LAYER_TITLE[l]}
            </Text>
          )}
        </For>
        </Show>
        <For each={indicators()}>
          {(i, n) => (
            <Text class={TEXT} style={{ insetL: STAGE_W - STATUS_X - SLOT * (n() + 1) + (F9900 ? 6 : 4), insetT: TEXT_T, textColor: color(props.focused() === i.name ? "accent" : "off" in i && i.off ? "muted" : "foreground") }}>
              {i.glyph}
            </Text>
          )}
        </For>
      </View>
    </Show>
  );
}
