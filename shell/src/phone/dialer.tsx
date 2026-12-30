// Phone: three pages under three tabs.
//
//   Keypad     a number by the keys on the screen or the phone's own, which
//              need no Alt: letters look for a name, and count as the digits
//              printed on them too. Enter, the green key or Call dials
//   Recents    the calls (daemon/telephony/records.ts), the same number's
//              together; the receiver at a row's end calls back
//   Contacts   the phone's address books; typing looks for a name or a
//              number, and a contact can be added, changed and deleted
//
// Left and Right go from tab to tab. A code like *100# asks the network, and
// what it says comes in a sheet.
import { createEffect, createMemo, createRoot, createSignal, For, on, Show, untrack } from "solid-js";
import { View } from "@pocketjs/framework/components";
import { request } from "../bridge.ts";
import type { KeySink } from "../keys.ts";
import { register } from "../applets/applet.ts";
import { color } from "../theme.ts";
import type { CallRecord, Contact, Ussd } from "../../../daemon/protocol.ts";
import { dialable, keysAsNumber, numberKey, sameNumber } from "../../../daemon/telephony/numbers.ts";
import { createEdit, type Edit } from "./edit.ts";
import { ICON } from "./icons.ts";
import { Badge, Button, Candidates, confirm, createScroll, Empty, Field, fieldKeys, HEAD_H, Icon, inputUp, INPUT_H, onto, Pane, PX, readable, Rows, Rule, Sheet, soft, step, T, Trouble, troubleH, useZone, type Choice } from "./kit.tsx";
import { clockTime, contactOf, contacts, contactsOff, copy, country, dayName, dial, duration, failed, follow, label, loadContacts, looksDialable, nameOf, paste, phone, pretty } from "./line.ts";
import { Keypad } from "./keypad.tsx";
import { APPS } from "./open.ts";
import { type Group, grouped } from "./recents.ts";
import { measure } from "./text.ts";

/** In a tile beside another window there is room for what matters. */
const slim = (w: number) => w < 240;

type Tab = "keypad" | "recents" | "contacts";
const TABS: { id: Tab; icon: string; title: string }[] = [
  { id: "keypad", icon: ICON.dialpad, title: "Keypad" },
  { id: "recents", icon: ICON.history, title: "Recents" },
  { id: "contacts", icon: ICON.people, title: "Contacts" },
];
const [tab, setTab] = createSignal<Tab>("keypad");
const pane = new Pane();
const [there, setThere] = createSignal(false);
export { there as phoneShown };

// ---- the keypad --------------------------------------------------------------------------

const [picked, setPicked] = createSignal(0);
const typed = createEdit(() => setPicked(0), 40);
/** the last number called from here: Call with nothing typed brings it back */
let last = "";
const letters = () => typed.chars().length > 0 && !looksDialable(typed.text());
/** What Call would dial. */
const number = () => (letters() ? (keysAsNumber(typed.text().replace(/\s/g, "")) ?? "") : dialable(typed.text()));

interface Match {
  name: string;
  number: string;
  kind: string;
}
const matches = createRoot(() =>
  createMemo((): Match[] => {
    const text = typed.text().trim().toLowerCase();
    if (!text) return [];
    const digits = letters() ? "" : dialable(text);
    const found = contacts().flatMap((c) => c.numbers.map((n) => ({ name: c.name, number: n.number, kind: n.kind }))).filter((m) => (digits ? digits.length > 1 && numberKey(m.number, country()).includes(digits.replace(/^0/, "")) : m.name.toLowerCase().includes(text)));
    const own = letters() ? keysAsNumber(text.replace(/\s/g, "")) : null;
    return own ? [...found, { name: "", number: own, kind: "" }] : found;
  }),
);

function call(to = number()) {
  if (!to) {
    if (last && !typed.chars().length) typed.set(last);
    return;
  }
  last = to;
  typed.set("");
  dial(to, told, () => !typed.chars().length && typed.set(to));
}

/** What the network said, and the way to answer it. */
function told(ussd: Ussd) {
  pane.open({
    title: "Network",
    body: ussd.text,
    rows: ussd.open ? [{ icon: ICON.close, label: "End", run: () => void request({ method: "ussd", code: null }).catch(() => {}) }] : [{ icon: ICON.copy, label: "Copy", run: () => copy(ussd.text, "Message") }, { icon: ICON.check, label: "Done", run() {} }],
    reply: ussd.open ? (text) => void request<Ussd>({ method: "ussd", code: text }).then(told, failed("Network")) : undefined,
  });
}

const press = (key: string) => typed.insert(key);

const ROW = 40;

function KeypadPage(props: { w: number; h: number; focused: boolean }) {
  const top = () => HEAD_H + troubleH();
  const h = () => props.h - top();
  const wide = () => props.w >= 300;
  return (
    <Show when={letters()} fallback={wide() ? <WidePad {...props} top={top()} h={h()} /> : <NarrowPad {...props} top={top()} h={h()} />}>
      <Matches w={props.w} h={props.h} focused={props.focused} />
    </Show>
  );
}

/** Letters were typed: the names they are in, and the number they make. */
function Matches(props: { w: number; h: number; focused: boolean }) {
  const top = () => HEAD_H + troubleH() + 34;
  const scroll = createScroll(() => props.h - top() - (inputUp() ? INPUT_H : 0), () => matches().length * ROW);
  createEffect(on(picked, (i) => scroll.show(i * ROW, ROW), { defer: true }));
  return (
    <>
      <Field x={12} y={top() - 28} w={props.w - 60} size="lg" edit={typed} hint="" focused={props.focused} />
      <Button pane={pane} x={props.w - 44} y={top() - 32} w={40} h={30} icon={ICON.erase} size="lg" tint={soft()} tap={() => typed.key("Backspace")} hold={() => typed.set("")} />
      <Show when={matches().length} fallback={<Empty y={top()} w={props.w} h={props.h - top()} icon={ICON.search} title="Nobody by that name" hint="Digits need no Alt here: the letter keys count as them" />}>
        <Rows pane={pane} y={top()} w={props.w} h={props.h - top()} rowH={ROW} items={matches} selected={picked} scroll={scroll} pick={(i) => call(matches()[i]!.number)}>
          {(m, lit) => (
            <>
              <Badge x={6} y={6} name={m().name} icon={m().name ? undefined : ICON.dialpad} />
              <T x={42} y={2} w={props.w - 96} tint={color(lit() ? "bright_foreground" : "foreground")}>{m().name || m().number}</T>
              <T x={42} y={20} w={props.w - 96} size="xs" tint={soft(lit() ? "selection" : "background")}>{m().name ? `${pretty(m().number)}${m().kind ? ` · ${m().kind}` : ""}` : "The digits on these keys"}</T>
              <Icon x={props.w - 48} y={11} w={30} tint={readable("green", lit() ? "selection" : "background")}>{ICON.phone}</Icon>
            </>
          )}
        </Rows>
      </Show>
      <Candidates pane={pane} y={props.h - INPUT_H} w={props.w} />
    </>
  );
}

/** What is typed, whose number that is or may become, and what to do with it. */
const hint = () => (typed.chars().length ? nameOf(number()) : "Number or name");
/** The first contact whose number has what is typed so far in it. */
const guess = () => (typed.chars().length && !nameOf(number()) ? (matches()[0] ?? null) : null);

/** The guess, to tap instead of typing the rest. */
function Guess(props: { x: number; y: number; w: number; m: Match }) {
  const zone = useZone(pane, { get x() { return props.x; }, get y() { return props.y; }, get w() { return props.w; }, h: 38, tap: () => typed.set(props.m.number) });
  const behind = () => (pane.pressed(zone) ? "selection" : "background");
  return (
    <View class="absolute h-[38] overflow-hidden rounded-sm" style={{ insetL: props.x, insetT: props.y, width: props.w, bgColor: color("selection", pane.pressed(zone) ? 1 : 0) }}>
      <T x={0} y={2} w={props.w} tint={readable("accent", behind())}>{props.m.name}</T>
      <T x={0} y={20} w={props.w} size="xs" tint={soft(behind())}>{pretty(props.m.number)}</T>
    </View>
  );
}
const shownNumber = () => pretty(typed.text());

function numberMenu() {
  pane.open({
    title: typed.chars().length ? shownNumber() : "Number",
    rows: [
      ...(typed.chars().length ? [{ icon: ICON.copy, label: "Copy", run: () => copy(number(), "Number") }] : []),
      { icon: ICON.paste, label: "Paste", run: () => paste((text) => typed.set(dialable(text))) },
      ...(typed.chars().length ? [{ icon: ICON.erase, label: "Clear", run: () => typed.set("") }] : []),
    ],
  });
}

function WidePad(props: { w: number; h: number; top: number; focused: boolean }) {
  const gridW = () => Math.round(props.w * 0.55);
  const x = () => gridW() + 12;
  const w = () => props.w - x() - 6;
  const third = () => (w() - 8) / 3;
  const big = () => measure(shownNumber(), PX.lg) <= w() - 2;
  // the last of it, when all of it is too long
  const shown = () => {
    const room = Math.floor((w() - 2) / measure("0", PX.sm));
    return big() || shownNumber().length <= room ? shownNumber() : `…${shownNumber().slice(1 - room)}`;
  };
  const px = () => (big() ? PX.lg : PX.sm);
  const end = () => props.top + props.h;
  return (
    <>
      <Keypad pane={pane} x={6} y={props.top + 5} w={gridW()} h={props.h - 11} tap={press} hold={(key) => press(key === "0" ? "+" : key)} />
      <NumberZone x={x()} y={props.top} w={w()} h={36} />
      <T x={x()} y={props.top + (big() ? 9 : 10)} w={w()} size={big() ? "lg" : "sm"} tint={color("bright_foreground")}>{typed.chars().length ? shown() : ""}</T>
      <Show when={props.focused}>
        <View class="absolute w-[2] h-[18]" style={{ insetL: Math.min(x() + w() - 2, x() + 1 + (typed.chars().length ? measure(shown(), px()) : 0)), insetT: props.top + 10, bgColor: color("accent") }} />
      </Show>
      <Show when={guess()} fallback={<T x={x()} y={props.top + 38} w={w()} tint={typed.chars().length ? readable("accent") : soft()}>{hint()}</T>}>
        {(m) => <Guess x={x()} y={props.top + 36} w={w()} m={m()} />}
      </Show>
      <Button pane={pane} x={x()} y={end() - 92} w={third()} h={36} icon={ICON.message} size="lg" fill="lighter_background" off={!number()} tap={() => APPS.writeTo(number())} />
      <Button pane={pane} x={x() + third() + 4} y={end() - 92} w={third()} h={36} icon={ICON.addPerson} size="lg" fill="lighter_background" off={!number() || !!contactsOff() || !!contactOf(number())} tap={() => addContact(number())} />
      <Button pane={pane} x={x() + 2 * (third() + 4)} y={end() - 92} w={third()} h={36} icon={ICON.erase} size="lg" fill="lighter_background" off={!typed.chars().length} tap={() => typed.key("Backspace")} hold={() => typed.set("")} />
      <Button pane={pane} x={x()} y={end() - 50} w={w()} h={44} icon={ICON.phone} label="Call" size="lg" fill="green" tap={() => call()} />
    </>
  );
}

function NumberZone(props: { x: number; y: number; w: number; h: number }) {
  useZone(pane, { get x() { return props.x; }, get y() { return props.y; }, get w() { return props.w; }, get h() { return props.h; }, tap: numberMenu });
  return null;
}

function NarrowPad(props: { w: number; h: number; top: number; focused: boolean }) {
  const end = () => props.top + props.h;
  return (
    <>
      <NumberZone x={0} y={props.top} w={props.w - 40} h={30} />
      <Show when={typed.chars().length} fallback={<T x={8} y={props.top + 6} w={props.w - 16} size="xs" tint={soft()}>{hint()}</T>}>
        <T x={8} y={props.top + 5} w={props.w - 44} tint={color("bright_foreground")}>{shownNumber()}</T>
        <Button pane={pane} x={props.w - 34} y={props.top + 1} w={32} h={28} icon={ICON.erase} tint={soft()} tap={() => typed.key("Backspace")} hold={() => typed.set("")} />
      </Show>
      <Keypad pane={pane} x={5} y={props.top + 30} w={props.w - 10} h={props.h - 30 - 42} tap={press} hold={(key) => press(key === "0" ? "+" : key)} />
      <Button pane={pane} x={5} y={end() - 38} w={props.w - 10} h={33} icon={ICON.phone} label="Call" fill="green" tap={() => call()} />
    </>
  );
}

// ---- recents ---------------------------------------------------------------------------------

const [records, setRecords] = createSignal<CallRecord[] | null>(null);
const [problem, setProblem] = createSignal("");
const [recent, setRecent] = createSignal(0);
function loadRecords() {
  request<CallRecord[]>({ method: "callRecords" }).then((list) => (setProblem(""), setRecords(list)), (error) => setProblem(String(error).replace(/^(Error: )+/, "")));
}

const groups = createRoot(() => createMemo(() => grouped(records() ?? [], (a, b) => sameNumber(a, b, country()), dayName)));

const KIND: Record<CallRecord["kind"], { icon: string; word: string }> = {
  out: { icon: ICON.outgoing, word: "Outgoing" },
  in: { icon: ICON.incoming, word: "Incoming" },
  missed: { icon: ICON.missed, word: "Missed" },
};
const said = (r: CallRecord, narrow: boolean) => `${narrow ? "" : `${KIND[r.kind].word} · `}${dayName(r.time) === "Today" ? "" : `${dayName(r.time)} `}${clockTime(r.time)}${r.seconds ? ` · ${duration(r.seconds)}` : r.kind === "out" && !r.answered ? " · no answer" : ""}`;

function recordMenu(g: Group) {
  const n = g.record.number;
  const rows: Choice[] = [];
  if (n) {
    rows.push({ icon: ICON.phone, label: `Call ${label(n)}`, run: () => dial(n, told) }, { icon: ICON.message, label: "Write a Message", run: () => APPS.writeTo(n) });
    const c = contactOf(n);
    if (c) rows.push({ icon: ICON.person, label: "Show Contact", run: () => showContact(c) });
    else if (!contactsOff()) rows.push({ icon: ICON.addPerson, label: "Add to Contacts", run: () => addContact(n) });
    rows.push({ icon: ICON.copy, label: "Copy Number", run: () => copy(n, "Number") });
  }
  rows.push({ icon: ICON.remove, label: g.ids.length > 1 ? `Delete ${g.ids.length} Calls` : "Delete", tone: "red", run: () => void request({ method: "callDelete", records: g.ids }).catch(failed("Not deleted")) });
  rows.push({ icon: ICON.remove, label: "Delete All Calls", tone: "red", run: () => confirm(pane, "Delete all calls?", "The whole list is deleted from this phone.", "Delete", () => void request({ method: "callDelete", records: (records() ?? []).map((r) => r.id) }).catch(failed("Not deleted"))) });
  pane.open({ title: label(n), rows });
}

function RecentsPage(props: { w: number; h: number }) {
  const top = () => HEAD_H + troubleH();
  const RECENT = 44;
  const scroll = createScroll(() => props.h - top(), () => groups().length * RECENT);
  createEffect(on(recent, (i) => scroll.show(i * RECENT, RECENT), { defer: true }));
  createEffect(() => recent() >= groups().length && setRecent(Math.max(0, groups().length - 1)));
  /** where a row's receiver begins, from the right, and its text, from the left */
  const side = () => (slim(props.w) ? 36 : 56);
  const text = () => (slim(props.w) ? 30 : 42);
  const pick = (i: number, x: number) => {
    setRecent(i);
    const g = groups()[i]!;
    if (x > props.w - side() && g.record.number) dial(g.record.number, told);
    else recordMenu(g);
  };
  return (
    <Show when={groups().length} fallback={
      <Empty y={top()} w={props.w} h={props.h - top()} icon={problem() ? ICON.error : ICON.history} tint={problem() ? readable("red") : undefined} title={problem() ? "No call list" : records() ? "No calls yet" : "Recents"} hint={problem() || (records() ? "Calls made and received show here" : "Loading...")} />
    }>
      <Rows pane={pane} y={top()} w={props.w} h={props.h - top()} rowH={RECENT} items={groups} selected={recent} scroll={scroll} pick={pick} hold={(i) => (setRecent(i), recordMenu(groups()[i]!))}>
        {(g, lit) => {
          const r = () => g().record;
          const behind = () => (lit() ? "selection" : "background");
          const missed = () => r().kind === "missed";
          return (
            <>
              <Icon x={0} y={13} w={text() - 2} tint={missed() ? readable("red", behind()) : r().kind === "in" ? readable("accent", behind()) : soft(behind())}>{KIND[r().kind].icon}</Icon>
              <T x={text()} y={4} w={props.w - text() - side() - 4} tint={missed() ? readable("red", behind()) : color(lit() ? "bright_foreground" : "foreground")}>{`${label(r().number)}${g().ids.length > 1 ? ` (${g().ids.length})` : ""}`}</T>
              <T x={text()} y={23} w={props.w - text() - side() - 2} size="xs" tint={soft(behind())}>{said(r(), slim(props.w))}</T>
              <Show when={r().number}>
                <Icon x={props.w - side() - 4} y={13} w={side() - 8} tint={readable("green", behind())}>{ICON.phone}</Icon>
              </Show>
            </>
          );
        }}
      </Rows>
    </Show>
  );
}

// ---- contacts ---------------------------------------------------------------------------------

type Book = { kind: "list" } | { kind: "one"; id: string } | { kind: "edit"; id: string | null };
const [book, setBook] = createSignal<Book>({ kind: "list" });
const [person, setPerson] = createSignal(0);
const search = createEdit(() => setPerson(0), 60);
const people = createRoot(() =>
  createMemo(() => {
    const words = search.text().trim().toLowerCase();
    const digits = dialable(words);
    return contacts().filter((c) => !words || c.name.toLowerCase().includes(words) || (digits && c.numbers.some((n) => dialable(n.number).includes(digits))));
  }),
);
const one = () => {
  const b = book();
  return b.kind === "one" ? (contacts().find((c) => c.id === b.id) ?? null) : null;
};

function showContact(c: Contact) {
  setTab("contacts");
  setLine(0);
  setBook({ kind: "one", id: c.id });
}

const PERSON = 40;

function ContactsPage(props: { w: number; h: number; focused: boolean }) {
  return (
    <>
      <Show when={book().kind === "list"}><PeoplePage {...props} /></Show>
      <Show when={book().kind === "one"}><PersonPage {...props} /></Show>
      <Show when={book().kind === "edit"}><EditPage {...props} /></Show>
    </>
  );
}

function PeoplePage(props: { w: number; h: number; focused: boolean }) {
  const top = () => HEAD_H + troubleH() + HEAD_H;
  const scroll = createScroll(() => props.h - top() - (inputUp() ? INPUT_H : 0), () => people().length * PERSON);
  createEffect(on(person, (i) => scroll.show(i * PERSON, PERSON), { defer: true }));
  const wide = () => props.w >= 260;
  const beside = () => (contactsOff() ? 0 : wide() ? 72 : 40);
  // it may have been switched on since
  if (untrack(contactsOff)) void loadContacts();
  const none = () => {
    if (search.chars().length && !contactsOff()) return { icon: ICON.people, title: "Nobody by that name", hint: "Back takes the search away" };
    return contactsOff() ? { icon: ICON.error, title: "No contacts can be read", hint: contactsOff() } : { icon: ICON.people, title: "No contacts", hint: "Tap New to add one" };
  };
  return (
    <>
      <Icon x={8} y={top() - 24} w={20} tint={soft()}>{ICON.search}</Icon>
      <Field x={34} y={top() - 24} w={props.w - 42 - beside()} edit={search} hint={slim(props.w) ? "Search" : "Type to search"} focused={props.focused && search.chars().length > 0} />
      <Show when={!contactsOff()}>
        <Button pane={pane} x={props.w - beside()} y={top() - HEAD_H} w={beside() - 2} h={HEAD_H - 1} icon={ICON.addPerson} label={wide() ? "New" : ""} tint={readable("accent")} tap={() => addContact()} />
      </Show>
      <Rule y={top() - 1} w={props.w} />
      <Show when={people().length} fallback={<Empty y={top()} w={props.w} h={props.h - top()} {...none()} tint={contactsOff() ? readable("red") : undefined} />}>
        <Rows pane={pane} y={top()} w={props.w} h={props.h - top()} rowH={PERSON} items={people} selected={person} scroll={scroll} pick={(i, x) => {
          setPerson(i);
          const c = people()[i]!;
          if (x > props.w - 56 && c.numbers.length === 1 && !slim(props.w)) dial(c.numbers[0]!.number, told);
          else showContact(c);
        }}>
          {(c, lit) => {
            const behind = () => (lit() ? "selection" : "background");
            return (
              <>
                <Badge x={6} y={6} name={c().name} />
                <T x={42} y={2} w={props.w - (slim(props.w) ? 54 : 106)} tint={color(lit() ? "bright_foreground" : "foreground")}>{c().name}</T>
                <T x={42} y={20} w={props.w - (slim(props.w) ? 54 : 106)} size="xs" tint={soft(behind())}>{c().numbers.length > 1 ? `${c().numbers.length} numbers` : c().numbers.length ? pretty(c().numbers[0]!.number) : "No number"}</T>
                <Show when={c().numbers.length === 1 && !slim(props.w)}>
                  <Icon x={props.w - 56} y={11} w={40} tint={readable("green", behind())}>{ICON.phone}</Icon>
                </Show>
              </>
            );
          }}
        </Rows>
      </Show>
      <Candidates pane={pane} y={props.h - INPUT_H} w={props.w} />
    </>
  );
}

/** the number the keys are at on a contact's page */
const [lineAt, setLine] = createSignal(0);

function PersonPage(props: { w: number; h: number }) {
  const top = () => HEAD_H + troubleH();
  const scroll = createScroll(() => props.h - top() - 44, () => (one()?.numbers.length ?? 0) * 44);
  return (
    <Show when={one()} fallback={<Empty y={top()} w={props.w} h={props.h - top()} icon={ICON.person} title="This contact is gone" hint="Back goes to the others" />}>
      {(c) => (
        <>
          <Button pane={pane} x={0} y={top() + 4} w={34} h={36} icon={ICON.back} size="lg" tap={backInBook} />
          <Show when={!slim(props.w)}><Badge x={36} y={top() + 8} name={c().name} lit /></Show>
          <T x={slim(props.w) ? 32 : 72} y={top() + 13} w={props.w - (slim(props.w) ? 32 : 72) - 84} tint={color("bright_foreground")}>{c().name}</T>
          <Button pane={pane} x={props.w - 82} y={top() + 4} w={40} h={36} icon={ICON.edit} tap={() => editContact(c())} />
          <Button pane={pane} x={props.w - 42} y={top() + 4} w={40} h={36} icon={ICON.remove} tint={readable("red")} tap={() => askDelete(c())} />
          <Rule y={top() + 43} w={props.w} />
          <Show when={c().numbers.length} fallback={<Empty y={top() + 44} w={props.w} h={props.h - top() - 44} icon={ICON.phone} title="No number" hint="Edit adds one" />}>
            <Rows pane={pane} y={top() + 44} w={props.w} h={props.h - top() - 44} rowH={44} items={() => c().numbers} selected={lineAt} scroll={scroll} pick={(i, x) => {
              const n = c().numbers[i]!.number;
              setLine(i);
              if (x > props.w - (slim(props.w) ? 40 : 56)) APPS.writeTo(n);
              else dial(n, told);
            }}>
              {(n, lit) => {
                const behind = () => (lit() ? "selection" : "background");
                return (
                  <>
                    <Show when={!slim(props.w)}><Icon x={4} y={13} w={32} tint={readable("green", behind())}>{ICON.phone}</Icon></Show>
                    <T x={slim(props.w) ? 6 : 42} y={4} w={props.w - (slim(props.w) ? 46 : 106)} tint={color(lit() ? "bright_foreground" : "foreground")}>{pretty(n().number)}</T>
                    <T x={slim(props.w) ? 6 : 42} y={23} w={props.w - (slim(props.w) ? 46 : 106)} size="xs" tint={soft(behind())}>{n().kind || "number"}</T>
                    <Icon x={props.w - (slim(props.w) ? 40 : 56)} y={13} w={slim(props.w) ? 28 : 40} tint={readable("accent", behind())}>{ICON.message}</Icon>
                  </>
                );
              }}
            </Rows>
          </Show>
        </>
      )}
    </Show>
  );
}

const askDelete = (c: Contact) => confirm(pane, `Delete ${c.name}?`, "The contact is deleted from this phone's address book.", "Delete", () => {
  setBook({ kind: "list" });
  void request({ method: "contactDelete", contact: c.id }).catch(failed("Not deleted"));
});

// a contact as it is written: a name and up to MAX_NUMBERS numbers, a spare line under them
const MAX_NUMBERS = 6;
const KINDS = ["mobile", "home", "work", "main"];
interface NumberLine {
  edit: Edit;
  kind: string;
}
const nameEdit = createEdit(() => {}, 80);
const [numberLines, setNumberLines] = createSignal<readonly NumberLine[]>([]);
const [editing, setEditing] = createSignal(0);
const [saving, setSaving] = createSignal(false);
const numberLine = (number = "", kind = "mobile"): NumberLine => {
  // a number typed in the last line brings another one
  const edit = createEdit(() => {
    const lines = untrack(numberLines);
    if (edit.chars().length && lines.at(-1)?.edit === edit && lines.length < MAX_NUMBERS) setNumberLines([...lines, numberLine()]);
  }, 40, (ch) => /[\d+*#\-() ]/.test(ch));
  if (number) edit.set(number);
  return { edit, kind };
};

function edit(id: string | null, name: string, numbers: Contact["numbers"]) {
  nameEdit.set(name);
  setNumberLines([...numbers.slice(0, MAX_NUMBERS).map((n) => numberLine(n.number, n.kind || "mobile")), ...(numbers.length < MAX_NUMBERS ? [numberLine()] : [])]);
  setEditing(0);
  setSaving(false);
  setTab("contacts");
  setBook({ kind: "edit", id });
}
export const addContact = (number = "") => edit(null, "", number ? [{ number, kind: "mobile" }] : []);
const editContact = (c: Contact) => edit(c.id, c.name, c.numbers);

const written = () => numberLines().map((l) => ({ number: l.edit.text().trim(), kind: l.kind })).filter((n) => dialable(n.number));
const complete = () => nameEdit.text().trim() !== "" && written().length > 0;

function save() {
  const b = untrack(book);
  if (b.kind !== "edit" || !complete() || saving()) return;
  setSaving(true);
  request<string>({ method: "contactSave", contact: b.id ?? undefined, name: nameEdit.text(), numbers: written() }).then(
    async (id) => {
      await loadContacts();
      setLine(0);
      setBook({ kind: "one", id });
      if (!b.id) search.set("");
    },
    (error) => (setSaving(false), failed("Not saved")(error)),
  );
}

function EditPage(props: { w: number; h: number; focused: boolean }) {
  const top = () => HEAD_H + troubleH();
  const EDIT = 36;
  const view = () => props.h - top() - 34 - (inputUp() ? INPUT_H : 0);
  const count = () => numberLines().length + 1;
  /** where the fields begin, after their labels */
  const label = () => (slim(props.w) ? 50 : 78);
  // the line being written is kept in view
  const from = createMemo(() => Math.max(0, Math.min(editing() - Math.floor(view() / EDIT) + 1, count() - 1)));
  const lines = createMemo(() => [{ edit: nameEdit, kind: "" }, ...numberLines()].map((l, i) => ({ ...l, i })));
  return (
    <>
      <Button pane={pane} x={0} y={top()} w={34} h={33} icon={ICON.back} size="lg" tap={backInBook} />
      <T x={slim(props.w) ? 32 : 38} y={top() + 8} w={props.w - 110} tint={color("bright_foreground")}>{`${(book() as { id?: string | null }).id ? "Edit" : "New"}${slim(props.w) ? "" : " Contact"}`}</T>
      <Button pane={pane} x={props.w - 76} y={top() + 4} w={70} h={26} reach={[4, 4, 4, 4]} label={saving() ? "Saving" : "Save"} fill="accent" off={!complete() || saving()} tap={save} />
      <Rule y={top() + 33} w={props.w} />
      <For each={lines().slice(from(), from() + Math.floor(view() / EDIT))}>
        {(l) => {
          const y = () => top() + 38 + (l.i - from()) * EDIT;
          const on = () => editing() === l.i;
          return (
            <>
              <LineZone y={y()} w={props.w} h={EDIT} tap={(x) => (setEditing(l.i), l.i > 0 && x < label() && turnKind(l.i - 1))} />
              <View class="absolute overflow-hidden rounded-sm border-[1]" style={{ insetL: label(), insetT: y(), width: props.w - label() - 8, height: EDIT - 6, bgColor: color("background"), borderColor: color(on() ? "accent" : "muted") }} />
              <T x={slim(props.w) ? 4 : 10} y={y() + 6} w={label() - 6} size="xs" tint={on() ? readable("accent") : soft()}>{l.i ? l.kind : "Name"}</T>
              <Field x={label() + 8} y={y() + 6} w={props.w - label() - 24} edit={l.edit} hint={l.i ? (l.i === 1 ? "Number" : "Another number") : "Name"} focused={props.focused && on()} />
            </>
          );
        }}
      </For>
      <Candidates pane={pane} y={props.h - INPUT_H} w={props.w} />
    </>
  );
}

function LineZone(props: { y: number; w: number; h: number; tap(x: number): void }) {
  useZone(pane, { x: 0, get y() { return props.y - 2; }, get w() { return props.w; }, get h() { return props.h; }, tap: (x) => props.tap(x) });
  return null;
}

/** The kind of a number, by a tap on it: mobile, home, work, main, and round again. */
const turnKind = (i: number) => setNumberLines((list) => list.map((l, n) => (n === i ? { ...l, kind: KINDS[(KINDS.indexOf(l.kind) + 1) % KINDS.length]! } : l)));

function backInBook() {
  const b = untrack(book);
  if (b.kind === "edit") return setBook(b.id ? { kind: "one", id: b.id } : { kind: "list" });
  if (b.kind === "one") return setBook({ kind: "list" });
  if (search.chars().length) return search.set("");
}

// ---- the window ------------------------------------------------------------------------------------

function turnTab(delta: number) {
  const at = TABS.findIndex((t) => t.id === tab()) + delta;
  if (at >= 0 && at < TABS.length) setTab(TABS[at]!.id);
}

function Tabs(props: { w: number }) {
  const w = () => props.w / TABS.length;
  return (
    <>
      <For each={TABS}>
        {(t, i) => {
          const on = () => tab() === t.id;
          const zone = useZone(pane, { get x() { return i() * w(); }, y: -16, get w() { return w(); }, h: HEAD_H + 16, tap: () => (on() && t.id === "contacts" ? setBook({ kind: "list" }) : setTab(t.id)) });
          const text = () => (props.w >= 300 ? t.title : "");
          const missed = () => (t.id === "recents" && !on() ? (phone()?.missed ?? 0) : 0);
          const left = () => (w() - (text() ? 24 + measure(text(), 14) : 18)) / 2;
          return (
            <View class="absolute top-0 overflow-hidden" style={{ insetL: i() * w(), width: w(), height: HEAD_H - 1, bgColor: color("selection", pane.pressed(zone) ? 1 : 0) }}>
              <Icon x={left()} y={6} w={18} tint={on() ? readable("accent") : soft()}>{t.icon}</Icon>
              <T x={left() + 24} y={6} w={w() - left() - 24} tint={on() ? color("bright_foreground") : soft()}>{text()}</T>
              <Show when={missed()}>
                <View class="absolute top-[3] h-[14] rounded-sm" style={{ insetL: left() + 12, width: 14, bgColor: color("red") }}>
                  <T x={0} y={-1} w={14} size="xs" align="center" tint={onto("red")}>{missed() > 9 ? "+" : String(missed())}</T>
                </View>
              </Show>
            </View>
          );
        }}
      </For>
      <Rule y={HEAD_H - 1} w={props.w} />
      <View class="absolute h-[2]" style={{ insetL: TABS.findIndex((t) => t.id === tab()) * w() + 6, insetT: HEAD_H - 2, width: w() - 12, bgColor: color("accent") }} />
    </>
  );
}

const keypadKeys = fieldKeys(() => typed, (name, mods) => {
  if (name === "Enter") letters() ? call(matches()[picked()]?.number ?? "") : call();
  else if (name === "Up" || name === "Down") setPicked((i) => step(i, name === "Up" ? -1 : 1, matches().length));
  else if (name === "Left" || name === "Right") !typed.chars().length && turnTab(name === "Left" ? -1 : 1);
  else if (name === "Back") typed.chars().length && typed.set("");
  else if (name === "Escape") numberMenu();
  else if (name === "v" && mods.ctrl) paste((text) => typed.set(dialable(text)));
});
const recentsKeys: KeySink = {
  // typing here is a number or a name to call
  text(ch) {
    if (ch === " ") return;
    setTab("keypad");
    typed.set("");
    keypadKeys.text(ch);
  },
  key(name) {
    if (name === "Up" || name === "Down") setRecent((i) => step(i, name === "Up" ? -1 : 1, groups().length));
    else if (name === "Left" || name === "Right") turnTab(name === "Left" ? -1 : 1);
    else if ((name === "Enter" || name === "Escape") && groups()[recent()]) recordMenu(groups()[recent()]!);
    else if (name === "Back") setTab("keypad");
  },
};
const peopleKeys = fieldKeys(() => search, (name) => {
  if (name === "Up" || name === "Down") setPerson((i) => step(i, name === "Up" ? -1 : 1, people().length));
  else if (name === "Left") turnTab(-1);
  else if (name === "Enter" && people()[person()]) showContact(people()[person()]!);
  else if (name === "Escape" && !contactsOff()) addContact();
  else if (name === "Back") search.chars().length ? search.set("") : setTab("keypad");
});
const personKeys: KeySink = {
  text() {},
  key(name) {
    const c = one();
    if (name === "Back" || name === "Backspace") return backInBook();
    if (!c) return;
    if (name === "Up" || name === "Down") setLine((i) => step(i, name === "Up" ? -1 : 1, c.numbers.length));
    else if (name === "Enter" && c.numbers[lineAt()]) dial(c.numbers[lineAt()]!.number, told);
    else if (name === "Left") turnTab(-1);
    else if (name === "Escape")
      pane.open({
        title: c.name,
        rows: [
          ...(c.numbers.length ? [{ icon: ICON.message, label: "Write a Message", run: () => APPS.writeTo(c.numbers[lineAt()]!.number) }, { icon: ICON.copy, label: "Copy Number", run: () => copy(c.numbers[lineAt()]!.number, "Number") }] : []),
          { icon: ICON.edit, label: "Edit", run: () => editContact(c) },
          { icon: ICON.remove, label: "Delete", tone: "red" as const, run: () => askDelete(c) },
        ],
      });
  },
};
const editKeys = fieldKeys(() => (editing() ? (numberLines()[editing() - 1]?.edit ?? nameEdit) : nameEdit), (name) => {
  const n = numberLines().length + 1;
  if (name === "Enter") editing() < n - 1 && !(editing() > 0 && !numberLines()[editing() - 1]!.edit.chars().length) ? setEditing(editing() + 1) : save();
  else if (name === "Up" || name === "Down") setEditing((i) => step(i, name === "Up" ? -1 : 1, n));
  else if (name === "Back" || name === "Escape") backInBook();
});

const keys = (): KeySink => {
  if (pane.sheet()) return pane.sheetKeys;
  if (tab() === "keypad") return keypadKeys;
  if (tab() === "recents") return recentsKeys;
  return { list: peopleKeys, one: personKeys, edit: editKeys }[book().kind];
};

function Stage(props: { w: number; h: number; focused: boolean }) {
  const focused = () => props.focused && !pane.sheet();
  return (
    <>
      <Tabs w={props.w} />
      <Trouble y={HEAD_H} w={props.w} />
      <Show when={tab() === "keypad"}><KeypadPage w={props.w} h={props.h} focused={focused()} /></Show>
      <Show when={tab() === "recents"}><RecentsPage w={props.w} h={props.h} /></Show>
      <Show when={tab() === "contacts"}><ContactsPage w={props.w} h={props.h} focused={focused()} /></Show>
      <Sheet pane={pane} w={props.w} h={props.h} />
    </>
  );
}

/** Whether the call list is on the screen: a missed call in it is seen. */
export const listsCalls = () => there() && tab() === "recents";

/** Phone with a number ready to call, at its call list, or as it was. */
export function showPhone(at: { number?: string; records?: boolean }) {
  pane.close();
  if (at.records) {
    setRecent(0);
    setTab("recents");
  } else if (at.number) {
    setTab("keypad");
    typed.set(at.number);
  }
}

export function registerPhone() {
  follow(["callRecords"], loadRecords);
  register({
    id: "phone",
    title: "Phone",
    icon: ICON.phone,
    alone: true,
    place: "page",
    Stage,
    keys,
    touch: (frame) => pane.touch(frame),
    // the phone's green key, with a number there
    start: () => tab() === "keypad" && !pane.sheet() && number() !== "" && (call(letters() ? (matches()[picked()]?.number ?? number()) : number()), true),
    shown: () => (setThere(true), loadRecords()),
    hidden: () => setThere(false),
  });
}
