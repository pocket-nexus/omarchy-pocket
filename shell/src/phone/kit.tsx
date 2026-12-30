// What Phone, Messages and the call screen are made of, so that they look
// alike and like the rest of Omarchy: mono type, the theme's colours at run
// time, rows and rules as the menu's, square corners a little rounded.
//
// A Pane is one surface with fingers and keys on it: an applet's window or
// the call screen. What can be touched on it is a zone, a rectangle in the
// pane's own points; the header's zones reach up into the window's title
// (y < 0), so a target is never smaller than a fingertip though the picture
// is. A Scroll moves by points under the finger and goes on after a flick
// (fling.ts); a Sheet of choices lies over the pane, as the menu does over
// the stage.
import { createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { Text, View, type NodeMirror } from "@pocketjs/framework/components";
import { catchFling, fling, Speed } from "../fling.ts";
import { inkShift } from "../ink.ts";
import { keyRepeating, type KeySink } from "../keys.ts";
import { glide, place } from "../motion.ts";
import { color } from "../theme.ts";
import type { TouchFrame } from "../touch.ts";
import { createEdit, type Edit } from "./edit.ts";
import { ICON } from "./icons.ts";
import { composing, leaveInput, panel, pick, through, toggleInput, turn } from "./input.ts";
import { caretAt, fit, measure, wrap } from "./text.ts";
import { trouble } from "./line.ts";

export const HEAD_H = 30;
export const BANNER_H = 20;
/** the window's title above a pane, which its header's zones take in */
const TITLE_H = 16;

// ---- colours ----------------------------------------------------------------------

const parts = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mixed = (under: string, over: string, t: number) => `#${parts(under).map((u, i) => Math.round(u + (parts(over)[i]! - u) * t).toString(16).padStart(2, "0")).join("")}`;
const luminance = (hex: string) => {
  const [r, g, b] = parts(hex).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
};
/** Text of the second rank. Omarchy's own dark_foreground is too faint to
 *  read small in a good half of its themes, so this is the foreground, a
 *  part of the way to what is behind it. */
export const soft = (behind = "background") => mixed(color(behind), color("foreground"), 0.72);
/** Text on a button of a theme's colour. */
export function onto(name: string): string {
  const under = color(name);
  const own = [color("background"), color("bright_foreground")].sort((a, b) => contrast(b, under) - contrast(a, under))[0]!;
  return contrast(own, under) >= 4 ? own : contrast("#000000", under) > contrast("#ffffff", under) ? "#000000" : "#ffffff";
}
/** A theme's colour as text, moved towards the foreground until it can be read there. */
export function readable(name: string, behind = "background"): string {
  const [under, full] = [color(behind), color(name)];
  for (let t = 0; t < 0.8; t += 0.1) if (contrast(mixed(full, color("foreground"), t), under) >= 4) return mixed(full, color("foreground"), t);
  return color("foreground");
}

// ---- type -------------------------------------------------------------------------

/** The mono face's sizes. The package has no larger one: an atlas of it costs every device megabytes. */
export const PX = { xs: 12, sm: 14, lg: 16 } as const;
export type Size = keyof typeof PX;
const LINE_H = { xs: 16, sm: 18, lg: 20 } as const;
const LEFT = {
  xs: "absolute h-[16] overflow-hidden font-mono text-xs leading-[16]", sm: "absolute h-[18] overflow-hidden font-mono text-sm leading-[18]",
  lg: "absolute h-[20] overflow-hidden font-mono text-base leading-[20]",
} as const;
const CENTER = {
  xs: "absolute h-[16] overflow-hidden text-center font-mono text-xs leading-[16]", sm: "absolute h-[18] overflow-hidden text-center font-mono text-sm leading-[18]",
  lg: "absolute h-[20] overflow-hidden text-center font-mono text-base leading-[20]",
} as const;
const RIGHT = {
  xs: "absolute h-[16] overflow-hidden text-right font-mono text-xs leading-[16]", sm: "absolute h-[18] overflow-hidden text-right font-mono text-sm leading-[18]",
  lg: "absolute h-[20] overflow-hidden text-right font-mono text-base leading-[20]",
} as const;

/** One line of text, cut with an ellipsis where it does not fit. */
export function T(props: { x: number; y: number; w: number; size?: Size; align?: "center" | "right"; tint: string; children: string }) {
  const size = props.size ?? "sm";
  const cls = (props.align === "center" ? CENTER : props.align === "right" ? RIGHT : LEFT)[size];
  return <Text class={cls} style={{ insetL: props.x, insetT: props.y, width: Math.max(0, props.w), textColor: props.tint }}>{fit(props.children, props.w, PX[size])}</Text>;
}

/** Icons are larger than the text beside them, and there is one more size. */
const ICON_PX = { xs: 12, sm: 14, lg: 18, xl: 24 } as const;
export type IconSize = keyof typeof ICON_PX;
const ICON_H = { xs: 16, sm: 18, lg: 24, xl: 32 } as const;
const ICONS = { xs: CENTER.xs, sm: CENTER.sm, lg: "absolute h-[24] overflow-hidden text-center text-lg leading-[24]", xl: "absolute h-[32] overflow-hidden text-center text-2xl leading-[32]" } as const;

/** An icon with its ink in the middle of a box `w` wide. */
export function Icon(props: { x: number; y: number; w: number; size?: IconSize; tint: string; children: string }) {
  const size = props.size ?? "sm";
  return <Text class={ICONS[size]} style={{ insetL: props.x - inkShift(props.children, ICON_PX[size]), insetT: props.y, width: props.w, textColor: props.tint }}>{props.children}</Text>;
}

export const Rule = (props: { x?: number; y: number; w: number }) => <View class="absolute h-[1]" style={{ insetL: props.x ?? 0, insetT: props.y, width: props.w, bgColor: color("muted") }} />;

// ---- scrolling ----------------------------------------------------------------------

/** points a row of what is drawn is ahead of the scroll: `at` moves in these steps */
const STEP = 24;

export interface Scroll {
  /** where it is, in steps: what is in view follows this */
  at: () => number;
  exact: () => number;
  by(d: number): boolean;
  to(y: number, ms?: number): void;
  /** brings [y, y + h) into view */
  show(y: number, h: number): void;
  end(): void;
  atEnd(): boolean;
  bind(node: NodeMirror): void;
}

/** `view`: the height it shows, `content`: all there is; `sticky`: it stays at the end while more is added there. */
export function createScroll(view: () => number, content: () => number, sticky = false): Scroll {
  const [at, setAt] = createSignal(0);
  let y = 0;
  let node: NodeMirror | undefined;
  let ended = true;
  const max = () => Math.max(0, untrack(content) - untrack(view));
  const put = (next: number, ms = 0) => {
    y = Math.max(0, Math.min(max(), next));
    ended = y >= max() - 2;
    if (ms) glide(node, "translateY", -y, ms);
    else place(node, "translateY", -y);
    setAt(Math.round(y / STEP) * STEP);
  };
  createEffect(on([view, content], () => put(sticky && ended ? max() : y)));
  return {
    at,
    exact: () => y,
    by(d) {
      const before = y;
      put(y + d);
      return y !== before;
    },
    to: (next, ms) => (catchFling(), put(next, ms)),
    show(top, h) {
      if (top < y) this.to(top, 110);
      else if (top + h > y + untrack(view)) this.to(top + h - untrack(view), 110);
    },
    end: () => (catchFling(), put(max())),
    atEnd: () => ended,
    bind(n) {
      node = n;
      place(node, "translateY", -y);
    },
  };
}

// ---- the pane ---------------------------------------------------------------------------

export interface Zone {
  x: number;
  y: number;
  w: number;
  h: number;
  /** a sheet's lie over the page's */
  layer?: number;
  tap?(x: number, y: number): void;
  /** held down for HOLD frames */
  hold?(x: number, y: number): void;
  /** acts as the finger lands: a keypad's tone */
  down?(): void;
  scroll?: Scroll;
}

export interface Choice {
  icon: string;
  label: string;
  tone?: "red";
  run(): void;
}
export interface SheetSpec {
  title: string;
  /** what is said over the choices */
  body?: string;
  rows: Choice[];
  /** a line to type an answer in, and what takes it */
  reply?(text: string): void;
}

const HOLD = 26;

export class Pane {
  private zones: Zone[] = [];
  private scrolling: { id: number; scroll: Scroll } | null = null;
  private spent = new Set<number>();
  private readonly speed = new Speed();
  private readonly press = createSignal<{ zone: Zone; x: number; y: number } | null>(null);
  private readonly sheetSignal = createSignal<SheetSpec | null>(null);
  readonly row = createSignal(0);
  readonly answer: Edit = createEdit();

  add(zone: Zone): () => void {
    this.zones.push(zone);
    return () => {
      this.zones = this.zones.filter((z) => z !== zone);
      if (untrack(this.press[0])?.zone === zone) this.press[1](null);
    };
  }

  /** The finger's place on a zone while it rests there; null without one. */
  pressed = (zone: Zone) => {
    const p = this.press[0]();
    return p?.zone === zone ? p : null;
  };

  private at(x: number, y: number, want: (z: Zone) => boolean = () => true): Zone | undefined {
    const top = Math.max(0, ...this.zones.map((z) => z.layer ?? 0));
    return this.zones.filter((z) => (z.layer ?? 0) === top && x >= z.x && x < z.x + z.w && y >= z.y && y < z.y + z.h && want(z)).at(-1);
  }

  /** Fingers on the pane. Returns those that scroll or held something: their lift is no swipe. */
  touch(frame: TouchFrame): number[] {
    const taken: number[] = [];
    for (const c of frame.presses) this.at(c.start.x, c.start.y)?.down?.();
    const first = frame.down.find((c) => !c.moved && !this.spent.has(c.id));
    const under = first && this.at(first.start.x, first.start.y);
    if (first && under && (under.tap || under.down)) {
      const p = untrack(this.press[0]);
      if (p?.zone !== under) this.press[1]({ zone: under, x: first.start.x - under.x, y: first.start.y - under.y });
      if (first.frames === HOLD && under.hold) {
        this.spent.add(first.id);
        this.press[1](null);
        under.hold(first.start.x - under.x, first.start.y - under.y);
      }
    } else if (untrack(this.press[0])) this.press[1](null);
    // a drag up or down scrolls what it began on
    const s = this.scrolling;
    const c = s ? frame.down.find((d) => d.id === s.id) : frame.down.find((d) => d.moved && !this.spent.has(d.id) && Math.abs(d.y - d.start.y) > Math.abs(d.x - d.start.x) && this.at(d.start.x, d.start.y, (z) => !!z.scroll));
    if (s && !c) {
      this.scrolling = null;
      taken.push(s.id);
      const v = this.speed.lift();
      if (v) fling(v, (d) => s.scroll.by(-d));
    } else if (c) {
      if (!s) this.scrolling = { id: c.id, scroll: this.at(c.start.x, c.start.y, (z) => !!z.scroll)!.scroll! };
      this.speed.add(c.dy);
      this.scrolling!.scroll.by(-c.dy);
      taken.push(c.id);
    }
    for (const t of frame.taps) {
      if (this.spent.delete(t.id)) taken.push(t.id);
      else if (!t.moved && !taken.includes(t.id)) {
        const z = this.at(t.start.x, t.start.y);
        z?.tap?.(t.start.x - z.x, t.start.y - z.y);
      }
    }
    if (!frame.raw) this.spent.clear();
    return taken;
  }

  // ---- its sheet ----

  sheet = () => this.sheetSignal[0]();
  open(sheet: SheetSpec) {
    this.answer.set("");
    this.row[1](0);
    this.sheetSignal[1](sheet);
  }
  close = () => this.sheetSignal[1](null);
  choose(index: number) {
    const spec = untrack(this.sheet);
    const row = spec?.rows[index];
    this.close();
    row?.run();
  }
  private send() {
    const spec = untrack(this.sheet);
    const text = this.answer.text().trim();
    if (!spec?.reply || !text) return;
    this.close();
    spec.reply(text);
  }
  /** The keys while a sheet is up. */
  readonly sheetKeys: KeySink = {
    text: (ch) => untrack(this.sheet)?.reply && this.answer.insert(ch),
    key: (name) => {
      const spec = untrack(this.sheet);
      if (!spec) return;
      const n = spec.rows.length;
      if (name === "Escape" || name === "Back") return this.close();
      if (spec.reply && this.answer.key(name)) return;
      if (name === "Enter") return spec.reply && this.answer.text() ? this.send() : n ? this.choose(untrack(this.row[0])) : this.close();
      if (n && (name === "Up" || name === "Down")) this.row[1]((r) => step(r, name === "Up" ? -1 : 1, n));
    },
  };
}

/** The next row of `n`: past an end it goes round, a held key stops there. */
export function step(at: number, delta: number, n: number): number {
  if (!n) return 0;
  return keyRepeating() ? Math.max(0, Math.min(n - 1, at + delta)) : (at + delta + n) % n;
}

/** Puts a zone on a pane for as long as the component is there. */
export function useZone(pane: Pane, zone: Zone): Zone {
  onCleanup(pane.add(zone));
  return zone;
}

// ---- buttons --------------------------------------------------------------------------------

export interface ButtonProps {
  pane: Pane;
  x: number;
  y: number;
  w: number;
  h: number;
  icon?: string;
  label?: string;
  /** its colour: a theme's name for a filled one, none for a bare icon */
  fill?: string;
  tint?: string;
  /** its icon's; the word beside it stays the same */
  size?: IconSize;
  on?: boolean;
  off?: boolean;
  layer?: number;
  /** points its zone reaches past it: up, right, down, left */
  reach?: readonly [number, number, number, number];
  tap(): void;
  hold?(): void;
}

/** Icon, label or both in the middle of a box that lights up under the finger. */
export function Button(props: ButtonProps) {
  const reach = props.reach ?? [0, 0, 0, 0];
  const zone = useZone(props.pane, {
    get x() { return props.x - reach[3]; }, get y() { return props.y - reach[0]; }, get w() { return props.w + reach[1] + reach[3]; }, get h() { return props.h + reach[0] + reach[2]; },
    get layer() { return props.layer; },
    tap: () => !props.off && props.tap(),
    hold: props.hold && (() => !props.off && props.hold!()),
  });
  const down = () => !props.off && !!props.pane.pressed(zone);
  const fill = () => (props.on ? "accent" : props.fill);
  const tint = () => (props.off ? mixed(color("background"), color("foreground"), 0.4) : fill() ? onto(fill()!) : (props.tint ?? color("foreground")));
  const size = props.size ?? "sm";
  const label = () => fit(props.label ?? "", props.w - (props.icon ? ICON_PX[size] + 14 : 8), PX.sm);
  const iconW = ICON_PX[size] + 4;
  const total = () => (props.icon ? iconW : 0) + (props.icon && label() ? 4 : 0) + measure(label(), PX.sm);
  const left = () => (props.w - total()) / 2;
  const middle = (h: number) => (props.h - h) / 2;
  return (
    <View
      class="absolute overflow-hidden rounded-sm"
      style={{ insetL: props.x, insetT: props.y, width: props.w, height: props.h, bgColor: props.off ? color("lighter_background", fill() ? 1 : 0) : fill() ? (down() ? mixed(color(fill()!), color("foreground"), 0.3) : color(fill()!)) : color("selection", down() ? 1 : 0) }}
    >
      <Show when={props.icon}>
        <Icon x={left()} y={middle(ICON_H[size])} w={iconW} size={size} tint={tint()}>{props.icon!}</Icon>
      </Show>
      <Show when={label()}>
        <T x={left() + (props.icon ? iconW + 4 : 0)} y={middle(18)} w={measure(label(), PX.sm) + 2} tint={tint()}>{label()}</T>
      </Show>
    </View>
  );
}

/** A button of a pane's header: bare, and as tall as a finger. */
export const HeadButton = (props: Omit<ButtonProps, "y" | "h" | "reach">) => <Button {...props} y={0} h={HEAD_H - 1} reach={[TITLE_H, 0, 0, 0]} />;

/** The square before a name: its first letter, or a sign for a number without a name. */
export function Badge(props: { x: number; y: number; name: string; icon?: string; lit?: boolean; large?: boolean }) {
  const side = () => (props.large ? 48 : 28);
  const letter = () => [...props.name.trim()][0]?.toUpperCase() ?? "";
  const back = () => (props.lit ? "accent" : "lighter_background");
  const tint = () => (props.lit ? onto("accent") : readable("accent", "lighter_background"));
  return (
    <View class="absolute overflow-hidden rounded-sm" style={{ insetL: props.x, insetT: props.y, width: side(), height: side(), bgColor: color(back()) }}>
      <Show when={letter() && !props.icon} fallback={<Icon x={0} y={props.large ? 8 : 5} w={side()} size={props.large ? "xl" : "sm"} tint={tint()}>{props.icon ?? ICON.person}</Icon>}>
        <T x={0} y={props.large ? 14 : 5} w={side()} size={props.large ? "lg" : "sm"} align="center" tint={tint()}>{letter()}</T>
      </Show>
    </View>
  );
}

// ---- rows --------------------------------------------------------------------------------------

/** Rows of one height that scroll; the selected one is lit as in the menu. */
export function Rows<Item>(props: {
  pane: Pane;
  y: number;
  w: number;
  h: number;
  rowH: number;
  items: () => readonly Item[];
  selected: () => number;
  scroll: Scroll;
  pick(index: number, x: number): void;
  hold?(index: number): void;
  children: (item: () => Item, lit: () => boolean) => JSX.Element;
}) {
  const index = (y: number) => {
    const i = Math.floor((y + props.scroll.exact()) / props.rowH);
    return i >= 0 && i < untrack(props.items).length ? i : -1;
  };
  const zone = useZone(props.pane, {
    x: 0, get y() { return props.y; }, get w() { return props.w; }, get h() { return props.h; },
    scroll: props.scroll,
    tap: (x, y) => index(y) >= 0 && props.pick(index(y), x),
    hold: props.hold && ((_, y) => index(y) >= 0 && props.hold!(index(y))),
  });
  const under = () => {
    const p = props.pane.pressed(zone);
    return p ? index(p.y) : -1;
  };
  // as many views as rows fit; each one takes the next row as another leaves
  const count = createMemo(() => Math.ceil(props.h / props.rowH) + 3);
  const first = createMemo(() => Math.max(0, Math.floor(props.scroll.at() / props.rowH) - 1));
  return (
    <View class="absolute left-0 overflow-hidden contain-strict" style={{ insetT: props.y, width: props.w, height: props.h }}>
      <View class="absolute left-0 top-0" style={{ width: props.w, height: Math.max(1, props.items().length * props.rowH) }} ref={(n: NodeMirror) => props.scroll.bind(n)}>
        <Index each={Array.from({ length: count() }, (_, n) => n)}>
          {(_, n) => {
            const i = createMemo(() => first() + ((((n - first()) % count()) + count()) % count()));
            const item = () => props.items()[i()];
            const lit = () => props.selected() === i() || under() === i();
            return (
              <Show when={item() !== undefined}>
                <View class="absolute overflow-hidden rounded-sm" style={{ insetL: 4, insetT: i() * props.rowH, width: props.w - 8, height: props.rowH, bgColor: color("selection", lit() ? 1 : 0) }}>
                  {props.children(() => item()!, lit)}
                </View>
              </Show>
            );
          }}
        </Index>
      </View>
    </View>
  );
}

// ---- fields --------------------------------------------------------------------------------------

/** One line to type in, scrolled so that the caret is in it. */
export function Field(props: { x: number; y: number; w: number; edit: Edit; hint: string; size?: Size; focused: boolean }) {
  const size = props.size ?? "sm";
  const room = () => props.w - 4;
  const view = createMemo(() => {
    const chars = props.edit.chars();
    const at = props.edit.cursor();
    let start = 0;
    while (measure(chars.slice(start, at).join(""), PX[size]) > room() - 2) start++;
    let end = start;
    let w = 0;
    while (end < chars.length && (w += measure(chars[end]!, PX[size])) <= room()) end++;
    return { text: chars.slice(start, end).join(""), caret: measure(chars.slice(start, at).join(""), PX[size]) };
  });
  return (
    <>
      <Show when={props.edit.chars().length} fallback={<T x={props.x + 3} y={props.y} w={props.w} size={size} tint={soft()}>{props.hint}</T>}>
        <Text class={LEFT[size]} style={{ insetL: props.x, insetT: props.y, width: props.w, textColor: color("bright_foreground") }}>{view().text}</Text>
      </Show>
      <Show when={props.focused}>
        <View class="absolute w-[2]" style={{ insetL: props.x + view().caret, insetT: props.y + 1, height: LINE_H[size] - 2, bgColor: color("accent") }} />
      </Show>
    </>
  );
}

/** Several lines to type in, the ones around the caret when it has more. */
export function Area(props: { x: number; y: number; w: number; rows: number; edit: Edit; hint: string; focused: boolean }) {
  const lines = createMemo(() => wrap(props.edit.chars(), props.w - 4, PX.sm));
  const caret = createMemo(() => caretAt(lines(), props.edit.cursor()));
  let from = 0;
  const first = createMemo(() => {
    from = Math.max(0, Math.min(from, lines().length - props.rows, caret().row));
    if (caret().row >= from + props.rows) from = caret().row - props.rows + 1;
    return from;
  });
  return (
    <>
      <Show when={props.edit.chars().length} fallback={<T x={props.x + 3} y={props.y} w={props.w} tint={soft()}>{props.hint}</T>}>
        <Index each={lines().slice(first(), first() + props.rows)}>
          {(line, i) => <Text class={LEFT.sm} style={{ insetL: props.x, insetT: props.y + i * 18, width: props.w, textColor: color("bright_foreground") }}>{line().text}</Text>}
        </Index>
      </Show>
      <Show when={props.focused}>
        <View class="absolute w-[2] h-[16]" style={{ insetL: props.x + caret().x, insetT: props.y + 1 + (caret().row - first()) * 18, bgColor: color("accent") }} />
      </Show>
    </>
  );
}
/** How many lines a text takes in an Area `w` wide. */
export const areaRows = (edit: Edit, w: number) => wrap(edit.chars(), w - 4, PX.sm).length;

/** The keys of a page with a field: text and the input method go to it, what it does not take to the page. */
export function fieldKeys(edit: () => Edit, page: (name: string, mods: { ctrl: boolean; alt: boolean; shift: boolean }) => void): KeySink {
  return {
    text: (ch) => through(ch, false, edit().insert, () => edit().insert(ch)),
    key: (name, mods) => through(name, mods.shift, edit().insert, () => {
      if (!mods.ctrl && !mods.alt && !(name === "Enter" && !mods.shift) && edit().key(name)) return;
      page(name, mods);
    }),
    sym: () => toggleInput(edit().insert),
  };
}

export const INPUT_H = 26;
/** The input method's candidates over a field: tap one, or its number. */
export function Candidates(props: { pane: Pane; y: number; w: number }) {
  onCleanup(leaveInput);
  const places = createMemo(() => {
    let x = 6 + Math.min(120, measure(panel().preedit, PX.sm) + 14);
    return panel().candidates.map((word, i) => {
      const w = measure(word, PX.sm) + 26;
      const at = { word, i, x, w };
      x += w;
      return at;
    }).filter((c) => c.x + c.w <= props.w - (panel().next || panel().prev ? 52 : 0));
  });
  return (
    <Show when={composing()}>
      <View class="absolute left-0 overflow-hidden" style={{ insetT: props.y, width: props.w, height: INPUT_H, bgColor: color("darker_background") }} />
      <T x={8} y={props.y + 4} w={120} tint={readable("accent", "darker_background")}>{panel().preedit}</T>
      <For each={places()}>
        {(c) => (
          <>
            <Button pane={props.pane} x={c.x} y={props.y} w={c.w} h={INPUT_H} reach={[6, 0, 4, 0]} fill={c.i === panel().selected ? "selection" : undefined} tap={() => pick(c.i)} />
            <T x={c.x + 4} y={props.y + 4} w={10} size="xs" tint={soft("darker_background")}>{String(c.i + 1)}</T>
            <T x={c.x + 14} y={props.y + 4} w={c.w} tint={color("bright_foreground")}>{c.word}</T>
          </>
        )}
      </For>
      <Show when={panel().prev || panel().next}>
        <Button pane={props.pane} x={props.w - 50} y={props.y} w={24} h={INPUT_H} icon={"‹"} off={!panel().prev} tap={() => turn(-1)} />
        <Button pane={props.pane} x={props.w - 26} y={props.y} w={24} h={INPUT_H} icon={"›"} off={!panel().next} tap={() => turn(1)} />
      </Show>
    </Show>
  );
}
/** Whether the candidates take room now. */
export const inputUp = composing;

// ---- words where there is nothing -----------------------------------------------------------------

/** What is wrong with the line, under a header. */
export function Trouble(props: { y: number; w: number }) {
  return (
    <Show when={trouble()}>
      {(t) => (
        <View class="absolute left-0 overflow-hidden" style={{ insetT: props.y, width: props.w, height: BANNER_H, bgColor: color("lighter_background") }}>
          <Icon x={8} y={2} w={18} size="xs" tint={readable(t().bad ? "red" : "yellow", "lighter_background")}>{t().icon}</Icon>
          <T x={30} y={2} w={props.w - 36} size="xs" tint={color("foreground")}>{t().text}</T>
        </View>
      )}
    </Show>
  );
}
export const troubleH = () => (trouble() ? BANNER_H : 0);

/** A page with nothing in it: what it is, and what to do. */
export function Empty(props: { y: number; w: number; h: number; icon: string; title: string; hint: string; tint?: string }) {
  const lines = () => wrap([...props.hint], props.w - 32, PX.xs);
  const top = () => props.y + Math.max(4, (props.h - 58 - lines().length * 16) / 2);
  return (
    <>
      <Icon x={0} y={top()} w={props.w} size="xl" tint={props.tint ?? soft()}>{props.icon}</Icon>
      <T x={8} y={top() + 36} w={props.w - 16} align="center" tint={color("bright_foreground")}>{props.title}</T>
      <For each={lines()}>{(line, i) => <T x={8} y={top() + 56 + i() * 16} w={props.w - 16} size="xs" align="center" tint={soft()}>{line.text}</T>}</For>
    </>
  );
}

// ---- the sheet ------------------------------------------------------------------------------------------

const SHEET_ROW = 30;
const SHEET_LAYER = 10;

/** The pane's sheet, from its bottom edge; beside it a tap closes it. */
export function Sheet(props: { pane: Pane; w: number; h: number }) {
  return (
    <Show when={props.pane.sheet()} keyed>
      {(spec) => <SheetBody pane={props.pane} spec={spec} w={props.w} h={props.h} />}
    </Show>
  );
}

function SheetBody(props: { pane: Pane; spec: SheetSpec; w: number; h: number }) {
  let node: NodeMirror | undefined;
  const { pane, spec } = props;
  const body = createMemo(() => (spec.body ? wrap([...spec.body], props.w - 24, PX.sm) : []));
  const all = spec.rows.length * SHEET_ROW;
  /** the title, the answer's line and the margin */
  const rest = 26 + (spec.reply ? 36 : 0) + 6;
  const bodyRows = () => Math.min(body().length, Math.max(1, Math.floor((props.h - rest - all - 8) / 18)));
  const bodyH = () => (body().length ? bodyRows() * 18 + 6 : 0);
  const rowsH = () => {
    const room = props.h - rest - bodyH();
    // half a row at the edge says that there are more
    return all > room ? (Math.floor(room / SHEET_ROW - 0.5) + 0.5) * SHEET_ROW : all;
  };
  const height = () => rest + bodyH() + rowsH();
  const top = () => props.h - height();
  const bodyScroll = createScroll(() => bodyRows() * 18, () => body().length * 18);
  const rowScroll = createScroll(rowsH, () => spec.rows.length * SHEET_ROW);
  useZone(pane, { x: 0, y: -TITLE_H, get w() { return props.w; }, get h() { return top() + TITLE_H; }, layer: SHEET_LAYER, tap: pane.close });
  useZone(pane, { x: 0, get y() { return top() + 24; }, get w() { return props.w; }, get h() { return bodyH(); }, layer: SHEET_LAYER, scroll: bodyScroll });
  const rows = useZone(pane, {
    x: 0, get y() { return top() + 26 + bodyH(); }, get w() { return props.w; }, get h() { return rowsH(); },
    layer: SHEET_LAYER, scroll: rowScroll, tap: (_, y) => pane.choose(Math.floor((y + rowScroll.exact()) / SHEET_ROW)),
  });
  const under = () => {
    const p = pane.pressed(rows);
    return p ? Math.floor((p.y + rowScroll.exact()) / SHEET_ROW) : -1;
  };
  createEffect(on(pane.row[0], (r) => rowScroll.show(r * SHEET_ROW, SHEET_ROW), { defer: true }));
  onMount(() => {
    place(node, "translateY", 14);
    place(node, "opacity", 0);
    glide(node, "translateY", 0, 140);
    glide(node, "opacity", 1, 120);
  });
  return (
    <>
      <View class="absolute left-0 top-0" style={{ width: props.w, height: props.h, bgColor: color("background", 0.6) }} />
      <View class="absolute left-0 overflow-hidden" style={{ insetT: top(), width: props.w, height: height(), bgColor: color("darker_background") }} ref={(n: NodeMirror) => (node = n)}>
        <View class="absolute left-0 top-0 h-[2]" style={{ width: props.w, bgColor: color("accent") }} />
        <T x={12} y={6} w={props.w - 24} tint={readable("accent", "darker_background")}>{spec.title}</T>
        <View class="absolute left-0 overflow-hidden" style={{ insetT: 26, width: props.w, height: bodyRows() * 18 }}>
          <View class="absolute left-0 top-0" style={{ width: props.w, height: body().length * 18 }} ref={(n: NodeMirror) => bodyScroll.bind(n)}>
            <For each={body()}>{(line, i) => <T x={12} y={i() * 18} w={props.w - 20} tint={color("foreground")}>{line.text}</T>}</For>
          </View>
        </View>
        <Show when={spec.reply}>
          <View class="absolute rounded-sm border-[1]" style={{ insetL: 8, insetT: 26 + bodyH() + rowsH() + 4, width: props.w - 16, height: 28, bgColor: color("background"), borderColor: color("accent") }} />
          <Field x={16} y={26 + bodyH() + rowsH() + 9} w={props.w - 32} edit={pane.answer} hint="Answer, then Enter" focused={true} />
        </Show>
        <View class="absolute left-0 overflow-hidden" style={{ insetT: 26 + bodyH(), width: props.w, height: rowsH() }}>
          <View class="absolute left-0 top-0" style={{ width: props.w, height: spec.rows.length * SHEET_ROW }} ref={(n: NodeMirror) => rowScroll.bind(n)}>
            <Index each={spec.rows}>
              {(row, i) => {
                const lit = () => pane.row[0]() === i || under() === i;
                const behind = () => (lit() ? "selection" : "darker_background");
                return (
                  <View class="absolute rounded-sm" style={{ insetL: 6, insetT: i * SHEET_ROW, width: props.w - 12, height: SHEET_ROW, bgColor: color("selection", lit() ? 1 : 0) }}>
                    <Icon x={6} y={6} w={20} tint={row().tone ? readable("red", behind()) : lit() ? readable("accent", behind()) : soft(behind())}>{row().icon}</Icon>
                    <T x={34} y={6} w={props.w - 52} tint={row().tone ? readable("red", behind()) : color(lit() ? "bright_foreground" : "foreground")}>{row().label}</T>
                  </View>
                );
              }}
            </Index>
          </View>
        </View>
      </View>
    </>
  );
}

/** Asks before something that cannot be undone. */
export function confirm(pane: Pane, title: string, body: string, yes: string, run: () => void) {
  pane.open({ title, body, rows: [{ icon: ICON.close, label: "Cancel", run() {} }, { icon: ICON.remove, label: yes, tone: "red", run }] });
}
