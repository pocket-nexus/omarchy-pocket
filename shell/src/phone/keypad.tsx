// A telephone's twelve keys, for Phone and for the tones of a call.
import { For, Show } from "solid-js";
import { View } from "@pocketjs/framework/components";
import { color } from "../theme.ts";
import { onto, type Pane, soft, T, useZone } from "./kit.tsx";

const PAD = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"] as const;
const LETTERS: Record<string, string> = { 2: "abc", 3: "def", 4: "ghi", 5: "jkl", 6: "mno", 7: "pqrs", 8: "tuv", 9: "wxyz", 0: "+" };

/** Twelve keys in a box; `down` as the finger lands, `hold` a moment after. */
export function Keypad(props: { pane: Pane; x: number; y: number; w: number; h: number; layer?: number; down?(key: string): void; tap?(key: string): void; hold?(key: string): void }) {
  const cw = () => (props.w - 8) / 3;
  const ch = () => (props.h - 12) / 4;
  return (
    <For each={PAD}>
      {(key, i) => {
        const x = () => props.x + (i() % 3) * (cw() + 4);
        const y = () => props.y + Math.floor(i() / 3) * (ch() + 4);
        const zone = useZone(props.pane, {
          get x() { return x() - 2; }, get y() { return y() - 2; }, get w() { return cw() + 4; }, get h() { return ch() + 4; }, get layer() { return props.layer; },
          down: props.down && (() => props.down!(key)), tap: () => props.tap?.(key), hold: props.hold && (() => props.hold!(key)),
        });
        const lit = () => !!props.pane.pressed(zone);
        const behind = () => (lit() ? "accent" : "lighter_background");
        const tall = () => ch() >= 38;
        const letters = LETTERS[key];
        return (
          <View class="absolute overflow-hidden rounded-sm" style={{ insetL: x(), insetT: y(), width: cw(), height: ch(), bgColor: color(behind()) }}>
            <T x={0} y={letters && tall() ? (ch() - 34) / 2 : (ch() - 20) / 2} w={letters && !tall() ? cw() * 0.45 : cw()} size="lg" align="center" tint={lit() ? onto("accent") : color("bright_foreground")}>{key}</T>
            <Show when={letters}>
              <T x={tall() ? 0 : cw() * 0.4} y={tall() ? (ch() - 34) / 2 + 18 : (ch() - 16) / 2} w={tall() ? cw() : cw() * 0.6} size="xs" align="center" tint={lit() ? onto("accent") : soft("lighter_background")}>{letters!}</T>
            </Show>
          </View>
        );
      }}
    </For>
  );
}
