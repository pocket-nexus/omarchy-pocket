// Messages: the phone's texts (daemon/telephony/history.ts keeps them where
// the phone's former app did). One window with four pages:
//
//   the list       the conversations, the latest first; typing looks for a
//                  name, a number or a word in them; archived and blocked
//                  ones are behind the last rows
//   a conversation its texts, newest at the bottom, and the field to write in
//   someone new    a name or a number to write to
//
// Enter (and the middle key) opens or sends, Back goes back, and the phone's
// Menu key has the choices for what is before one, as on the BlackBerrys the
// phone takes after. A text that did not go out says why and can go again.
import { createEffect, createMemo, createRoot, createSignal, For, on, Show, untrack } from "solid-js";
import { View, type NodeMirror } from "@pocketjs/framework/components";
import { after } from "@pocketjs/framework/clock";
import { request, run } from "../bridge.ts";
import type { KeySink, Mods } from "../keys.ts";
import { register } from "../applets/applet.ts";
import { color } from "../theme.ts";
import type { Message, Thread, ThreadPage } from "../../../daemon/protocol.ts";
import { dialable, keysAsNumber, numberKey, sameNumber } from "../../../daemon/telephony/numbers.ts";
import { roomFor, smsParts } from "../../../daemon/telephony/parts.ts";
import { createEdit } from "./edit.ts";
import { ICON } from "./icons.ts";
import { panel, toggleInput } from "./input.ts";
import {
  areaRows, Area, Badge, Button, Candidates, confirm, createScroll, Empty, Field, fieldKeys, HEAD_H, HeadButton, Icon, inputUp, INPUT_H, onto, Pane, readable, Rows, Rule, Sheet, soft, step, T, Trouble, troubleH, useZone, type Choice,
} from "./kit.tsx";
import { askNow, clockTime, contactOf, contacts, contactsOff, copy, country, dayName, dial, failed, follow, label, paste, phone, pretty, quoted, whenShort } from "./line.ts";
import { APPS } from "./open.ts";
import { caretAt, findings, measure, wrap } from "./text.ts";

type Page = { kind: "list" } | { kind: "thread"; id: number } | { kind: "new" };
type Kept = Thread["kept"];

const pane = new Pane();
const [size, setSize] = createSignal({ w: 344, h: 212 });
const [page, setPage] = createSignal<Page>({ kind: "list" });

// ---- the list --------------------------------------------------------------------------

const [threads, setThreads] = createSignal<Thread[] | null>(null);
const [problem, setProblem] = createSignal("");
const [kept, setKept] = createSignal<Kept>("shown");
const [chosen, setChosen] = createSignal(0);
const query = createEdit(() => (setChosen(0), load()), 60);

let asked = 0;
/** the conversation one comes back from */
let left = 0;
function load() {
  const mine = ++asked;
  request<Thread[]>({ method: "threads", query: query.text() }).then(
    (list) => {
      if (mine !== asked) return;
      setProblem("");
      // the same one stays chosen where others come before it; the first place stays the first
      const row = untrack(chosen) ? untrack(rows)[untrack(chosen)] : undefined;
      const id = left || (row && "thread" in row ? row.thread.id : 0);
      left = 0;
      setThreads(list);
      const at = untrack(rows).findIndex((r) => "thread" in r && r.thread.id === id);
      if (at >= 0) setChosen(at);
    },
    (error) => mine === asked && setProblem(String(error).replace(/^(Error: )+/, "")),
  );
}

type Row = { thread: Thread } | { behind: Kept; count: number };
const VIEWS: Record<Kept, string> = { shown: "Messages", archived: "Archived", blocked: "Blocked" };
const SIGNS: Record<Kept, string> = { shown: ICON.inbox, archived: ICON.archive, blocked: ICON.block };
const rows = createRoot(() =>
  createMemo((): Row[] => {
    const all = threads() ?? [];
    // a search goes through all of them
    if (query.chars().length) return all.map((thread) => ({ thread }));
    const list: Row[] = all.filter((t) => t.kept === kept()).map((thread) => ({ thread }));
    if (kept() !== "shown") return list;
    for (const behind of ["archived", "blocked"] as const) {
      const count = all.filter((t) => t.kept === behind).length;
      if (count) list.push({ behind, count });
    }
    return list;
  }),
);
createRoot(() => createEffect(() => chosen() >= rows().length && setChosen(Math.max(0, rows().length - 1))));

function pickRow(index: number) {
  const row = rows()[index];
  if (!row) return;
  setChosen(index);
  if ("thread" in row) return openThread(row.thread.id);
  setKept(row.behind);
  setChosen(0);
}

const set = (thread: number, change: { kept?: Kept; unread?: boolean; draft?: string }) => request({ method: "threadSet", thread, ...change }).catch(failed("Messages"));

/** What can be done with a conversation, from the list or from inside it. */
function threadChoices(t: Thread, inside: boolean): Choice[] {
  const number = t.numbers[0]!;
  const out: Choice[] = [];
  const away = () => untrack(page).kind === "thread" && back();
  if (!inside) out.push({ icon: ICON.message, label: "Open", run: () => openThread(t.id) });
  if (!t.group && dialable(number)) out.push({ icon: ICON.phone, label: `Call ${t.name || pretty(number)}`, run: () => dial(number) });
  if (inside && !t.group && t.kept !== "blocked") out.push({ icon: ICON.paste, label: "Paste", run: () => paste(draft.insert) });
  if (!t.group && dialable(number)) {
    if (!contactOf(number) && !contactsOff()) out.push({ icon: ICON.addPerson, label: "Add to Contacts", run: () => APPS.addContact(number) });
    out.push({ icon: ICON.copy, label: "Copy Number", run: () => copy(number, "Number") });
  }
  if (inside || !t.unread) out.push({ icon: ICON.unread, label: "Mark as Unread", run: () => (away(), void set(t.id, { unread: true })) });
  else out.push({ icon: ICON.check, label: "Mark as Read", run: () => void set(t.id, { unread: false }) });
  if (t.kept === "archived") out.push({ icon: ICON.restore, label: "Move to Messages", run: () => void set(t.id, { kept: "shown" }) });
  else if (t.kept === "shown") out.push({ icon: ICON.archive, label: "Archive", run: () => (away(), void set(t.id, { kept: "archived" })) });
  if (t.kept === "blocked") out.push({ icon: ICON.restore, label: "Unblock", run: () => void set(t.id, { kept: "shown" }) });
  else if (!t.group)
    out.push({ icon: ICON.block, label: "Block", tone: "red", run: () => confirm(pane, `Block ${t.name || pretty(number)}?`, "Their texts come without a notice, and their calls are declined.", "Block", () => (away(), void set(t.id, { kept: "blocked" }))) });
  out.push({ icon: ICON.remove, label: "Delete Conversation", tone: "red", run: () => confirm(pane, "Delete this conversation?", `Every message with ${t.name || t.numbers.map(pretty).join(", ")} is deleted from this phone.`, "Delete", () => (drop(), away(), void request({ method: "threadDelete", thread: t.id }).catch(failed("Not deleted")))) });
  return out;
}
const threadMenu = (t: Thread, inside: boolean) => pane.open({ title: t.name || t.numbers.map(pretty).join(", "), rows: threadChoices(t, inside) });

const LIST_ROW = 44;

function ListPage(props: { w: number; h: number; focused: boolean }) {
  const top = () => HEAD_H + troubleH();
  const scroll = createScroll(() => props.h - top() - (inputUp() ? INPUT_H : 0), () => rows().length * LIST_ROW);
  createEffect(on(chosen, (i) => scroll.show(i * LIST_ROW, LIST_ROW), { defer: true }));
  return (
    <>
      <SearchHead w={props.w} focused={props.focused} hint={kept() === "shown" ? (props.w < 240 ? "Search" : "Type to search") : VIEWS[kept()]} back={kept() !== "shown"} />
      <Trouble y={HEAD_H} w={props.w} />
      <Show when={rows().length} fallback={<NoThreads y={top()} w={props.w} h={props.h - top()} />}>
        <Rows pane={pane} y={top()} w={props.w} h={props.h - top()} rowH={LIST_ROW} items={rows} selected={chosen} scroll={scroll} pick={pickRow} hold={(i) => {
          const row = rows()[i];
          if (row && "thread" in row) threadMenu(row.thread, false);
        }}>
          {(row, lit) => <ListRow row={row()} lit={lit()} w={props.w - 8} />}
        </Rows>
      </Show>
      <Candidates pane={pane} y={props.h - INPUT_H} w={props.w} />
    </>
  );
}

function SearchHead(props: { w: number; focused: boolean; hint: string; back: boolean }) {
  const wide = () => props.w >= 260;
  return (
    <>
      <Show when={props.back} fallback={<Icon x={8} y={6} w={20} tint={soft()}>{ICON.search}</Icon>}>
        <HeadButton pane={pane} x={0} w={34} icon={ICON.back} size="lg" tap={back} />
      </Show>
      <Field x={34} y={6} w={props.w - 42 - (wide() ? 72 : 40)} edit={query} hint={props.hint} focused={props.focused && query.chars().length > 0} />
      <HeadButton pane={pane} x={props.w - (wide() ? 72 : 40)} w={wide() ? 70 : 38} icon={ICON.compose} label={wide() ? "New" : ""} tint={readable("accent")} tap={() => newMessage()} />
      <Rule y={HEAD_H - 1} w={props.w} />
    </>
  );
}

function NoThreads(props: { y: number; w: number; h: number }) {
  return (
    <Show when={!problem()} fallback={<Empty {...props} icon={ICON.error} tint={readable("red")} title="No messages can be read" hint={problem()} />}>
      <Show when={threads()} fallback={<Empty {...props} icon={ICON.message} title="Messages" hint="Loading..." />}>
        <Show when={!query.chars().length} fallback={<Empty {...props} icon={ICON.search} title="Nothing found" hint={`No name, number or text has "${query.text()}"`} />}>
          <Empty {...props} icon={SIGNS[kept()]} title={kept() === "shown" ? "No messages" : `Nothing ${kept()}`} hint={kept() === "shown" ? "Tap New to write one" : "Back goes to your messages"} />
        </Show>
      </Show>
    </Show>
  );
}

/** What a list says of a conversation's last text. */
function summary(t: Thread): { text: string; tint: string; icon: string } {
  if (t.draft) return { text: `Draft: ${t.draft}`, tint: "yellow", icon: ICON.edit };
  const m = t.last;
  if (!m) return { text: "", tint: "", icon: "" };
  if (m.state === "failed") return { text: `Not sent: ${m.text}`, tint: "red", icon: ICON.error };
  if (m.state === "sending") return { text: `Sending: ${m.text}`, tint: "", icon: "" };
  return { text: m.out ? `You: ${m.text}` : m.text, tint: "", icon: "" };
}

function ListRow(props: { row: Row; lit: boolean; w: number }) {
  const behind = () => (props.lit ? "selection" : "background");
  return (
    <Show when={"thread" in props.row ? props.row.thread : null} fallback={
      <>
        <Icon x={6} y={13} w={28} tint={soft(behind())}>{"behind" in props.row ? SIGNS[props.row.behind] : ""}</Icon>
        <T x={42} y={13} w={props.w - 90} tint={color("foreground")}>{"behind" in props.row ? VIEWS[props.row.behind] : ""}</T>
        <T x={props.w - 48} y={13} w={40} align="right" tint={soft(behind())}>{"behind" in props.row ? String(props.row.count) : ""}</T>
      </>
    }>
      {(t) => {
        const name = () => t().name || t().numbers.map(pretty).join(", ");
        const said = () => summary(t());
        const when = () => whenShort(t().time);
        const whenW = () => measure(when(), 12) + 2;
        const badge = () => (t().unread > 99 ? "99+" : String(t().unread));
        const badgeW = () => (t().unread ? Math.max(18, measure(badge(), 12) + 10) : 0);
        return (
          <>
            <Badge x={6} y={8} name={t().name} icon={t().group ? ICON.people : undefined} lit={t().unread > 0} />
            <T x={42} y={4} w={props.w - 56 - whenW()} tint={color(t().unread || props.lit ? "bright_foreground" : "foreground")}>{name()}</T>
            <T x={props.w - 8 - whenW()} y={5} w={whenW()} size="xs" align="right" tint={t().unread ? readable("accent", behind()) : soft(behind())}>{when()}</T>
            <T x={42} y={23} w={props.w - 52 - (badgeW() ? badgeW() + 6 : 0)} size="xs" tint={said().tint ? readable(said().tint, behind()) : t().unread ? color("foreground") : soft(behind())}>{said().text}</T>
            <Show when={t().unread}>
              <View class="absolute h-[16] rounded-sm" style={{ insetL: props.w - 8 - badgeW(), insetT: 23, width: badgeW(), bgColor: color("accent") }}>
                <T x={0} y={0} w={badgeW()} size="xs" align="center" tint={onto("accent")}>{badge()}</T>
              </View>
            </Show>
          </>
        );
      }}
    </Show>
  );
}

// ---- a conversation ------------------------------------------------------------------------

const [open, setOpen] = createSignal<Thread | null>(null);
const [messages, setMessages] = createSignal<readonly Message[]>([]);
const [older, setOlder] = createSignal(false);
/** what the open conversation's draft was when it was last stored */
let stored = "";
let typing = 0;
const draft = createEdit(() => {
  const at = ++typing;
  after(1.5, () => at === typing && keepDraft());
}, 1600, (ch) => ch >= " " || ch === "\n");

function keepDraft() {
  const t = untrack(open);
  if (!t || draft.text() === stored) return;
  stored = draft.text();
  void set(t.id, { draft: stored });
}
/** The draft goes with its conversation. */
function drop() {
  draft.set("");
  stored = "";
}

function openThread(id: number, text = "") {
  keepDraft();
  setMessages([]);
  setOlder(false);
  setOpen(threads()?.find((t) => t.id === id) ?? null);
  setPage({ kind: "thread", id });
  drop();
  request<ThreadPage>({ method: "thread", thread: id }).then(
    (got) => {
      if (!isOpen(id)) return;
      show(got);
      if (draft.chars().length) return;
      stored = got.thread.draft;
      draft.set(text || got.thread.draft);
    },
    (error) => (failed("Messages")(error), isOpen(id) && back()),
  );
}
const isOpen = (id: number) => {
  const p = untrack(page);
  return p.kind === "thread" && p.id === id;
};

/** Takes a page over what is shown: the same message stays the same object, so its bubble stays. */
function show(got: ThreadPage) {
  const known = new Map(untrack(messages).map((m) => [m.id, m]));
  const first = got.messages[0];
  const before = first ? untrack(messages).filter((m) => m.time < first.time || (m.time === first.time && m.id < first.id)) : [];
  const same = (m: Message) => {
    const old = known.get(m.id);
    return old && old.state === m.state && old.error === m.error ? old : m;
  };
  setOpen(got.thread);
  if (!before.length) setOlder(got.more);
  setMessages([...before, ...got.messages.map(same)]);
}

function reload(id: number) {
  request<ThreadPage>({ method: "thread", thread: id }).then((got) => isOpen(id) && show(got), () => isOpen(id) && back());
}

let loading = false;
function loadOlder() {
  const t = open();
  const first = messages()[0];
  if (!t || !first || loading || !older()) return;
  loading = true;
  request<ThreadPage>({ method: "thread", thread: t.id, before: first.id }).then((got) => {
    loading = false;
    if (!isOpen(t.id)) return;
    setOlder(got.more);
    setMessages((list) => [...got.messages, ...list]);
  }, (error) => ((loading = false), failed("Messages")(error)));
}

function send() {
  const t = open();
  const text = draft.text().trim();
  if (!t || !text || t.group || t.kept === "blocked") return;
  drop();
  askNow<Message>({ method: "smsSend", thread: t.id, text, asked: Date.now() }).then(
    (m) => isOpen(t.id) && setMessages((list) => (list.some((x) => x.id === m.id) ? list : [...list, m])),
    (error) => {
      failed("Not sent")(error);
      if (isOpen(t.id) && !draft.chars().length) draft.set(text);
    },
  );
}
const retry = (m: Message) => void askNow({ method: "smsRetry", message: m.id }).catch(failed("Not sent"));

function messageMenu(m: Message) {
  const found = findings(m.text);
  const day = `${dayName(m.time)} ${clockTime(m.time)}`;
  pane.open({
    title: m.state === "failed" ? "Not sent" : m.out ? `Sent ${day}` : `Received ${day}`,
    body: m.state === "failed" ? sentence(m.error ? reason(m.error) : "the network did not take it") : undefined,
    rows: [
      ...(m.state === "failed" ? [{ icon: ICON.retry, label: "Send Again", run: () => retry(m) }] : []),
      ...found.codes.map((code) => ({ icon: ICON.copy, label: `Copy ${code}`, run: () => copy(code, "Code") })),
      ...(m.text ? [{ icon: ICON.copy, label: "Copy Text", run: () => copy(m.text, "Text") }] : []),
      ...found.links.map((link) => ({ icon: ICON.link, label: link.replace(/^https?:\/\//, ""), run: () => void run(`xdg-open ${quoted(link)}`).catch(failed("Not opened")) })),
      ...found.numbers.map((number) => ({ icon: ICON.phone, label: `Call ${pretty(number)}`, run: () => dial(number) })),
      { icon: ICON.remove, label: "Delete", tone: "red" as const, run: () => confirm(pane, "Delete this message?", "It is deleted from this phone only.", "Delete", () => void request({ method: "smsDelete", message: m.id }).catch(failed("Not deleted"))) },
    ],
  });
}

interface Block {
  y: number;
  h: number;
  day?: string;
  message?: Message;
  lines?: string[];
  /** the bubble's width and height; under it goes its foot */
  w: number;
  bubble: number;
  foot: string;
  who: string;
}
/** The modem's words without its codes: "+CMS ERROR: 38 (network out of order)". */
const reason = (error: string) => /^\+CM[SE] ERROR.*\((.+)\)$/.exec(error)?.[1] ?? error;
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\.$/, "")}.`;

const LINE = 18;
/** minutes between texts that stand together */
const TOGETHER = 5;

function blocksOf(list: readonly Message[], w: number, group: boolean): { blocks: Block[]; height: number } {
  const blocks: Block[] = [];
  const room = Math.min(300, Math.floor(w * 0.8)) - 18;
  let y = 6;
  let lastDay = "";
  list.forEach((m, i) => {
    const day = dayName(m.time);
    if (day !== lastDay) {
      blocks.push({ y, h: 22, day, w: 0, bubble: 0, foot: "", who: "" });
      y += 22;
      lastDay = day;
    }
    const next = list[i + 1];
    const said = m.text.trim() || (m.attachments ? "" : "(no text)");
    const lines = [...(said ? wrap([...said], room, 14).map((l) => l.text) : []), ...(m.attachments ? [`${ICON.clip} ${m.attachments === 1 ? "attachment" : `${m.attachments} attachments`}`] : [])];
    const together = next && next.out === m.out && next.sender === m.sender && next.time - m.time < TOGETHER * 60 && dayName(next.time) === day && m.state !== "failed" && m.state !== "sending" && next.state !== "failed";
    const foot = m.state === "failed" ? `Not sent${m.error ? `: ${reason(m.error)}` : ""}` : m.state === "sending" ? "Sending..." : together ? "" : `${clockTime(m.time)}${m.state === "delivered" ? " · delivered" : ""}`;
    const before = list[i - 1];
    const who = group && !m.out && m.sender && (before?.sender !== m.sender || before.out) ? label(m.sender) : "";
    const bubble = lines.length * LINE + 10;
    const h = (who ? 16 : 0) + bubble + (foot ? 18 : 0) + (together ? 3 : 7);
    blocks.push({ y, h, message: m, lines, w: Math.min(room, Math.max(...lines.map((l) => measure(l, 14)))) + 18, bubble, foot, who });
    y += h;
  });
  return { blocks, height: y + 2 };
}

const AREA_ROWS = 4;

function ThreadPageView(props: { w: number; h: number; focused: boolean }) {
  const t = () => open();
  const canWrite = () => !!t() && !t()!.group && t()!.kept !== "blocked";
  const wide = () => props.w >= 240;
  const fieldX = () => (wide() ? 34 : 10);
  const areaW = () => props.w - fieldX() - 50;
  const areaH = () => Math.min(AREA_ROWS, areaRows(draft, areaW())) * LINE;
  const footH = () => (canWrite() ? areaH() + 18 : 34) + (inputUp() ? INPUT_H : 0);
  const top = () => HEAD_H + troubleH();
  const viewH = () => Math.max(20, props.h - top() - footH());
  const laid = createMemo(() => blocksOf(messages(), props.w, !!t()?.group));
  const height = () => Math.max(laid().height, viewH());
  // a short conversation stands at the bottom, over the field
  const pad = () => height() - laid().height;
  const scroll = createScroll(viewH, height, true);
  threadScroll = scroll;
  // older ones come in above: what is read stays where it is
  let was = { first: 0, height: 0 };
  createEffect(on(laid, (now) => {
    const first = messages()[0]?.id ?? 0;
    if (was.first && first !== was.first && messages().some((m) => m.id === was.first)) scroll.to(scroll.exact() + now.height - was.height);
    was = { first, height: now.height };
  }));
  // the one just written is seen
  createEffect(on(createMemo(() => messages().at(-1)?.id), () => messages().at(-1)?.out && scroll.end(), { defer: true }));
  createEffect(() => scroll.at() < 60 && untrack(() => messages().length) && loadOlder());
  const seen = createMemo(() => {
    const from = scroll.at() - 60 - pad();
    return laid().blocks.filter((b) => b.y + b.h > from && b.y < from + viewH() + 120);
  });
  const zone = useZone(pane, {
    x: 0, get y() { return top(); }, get w() { return props.w; }, get h() { return viewH(); },
    scroll, tap: (_, y) => {
      const at = y + scroll.exact() - pad();
      const m = laid().blocks.find((b) => at >= b.y && at < b.y + b.h)?.message;
      if (m) messageMenu(m);
    },
  });
  const under = () => {
    const p = pane.pressed(zone);
    return p ? p.y + scroll.exact() - pad() : -1;
  };
  const parts = createMemo(() => smsParts(draft.text()));
  const counter = () => {
    const text = draft.text();
    const room = roomFor(text);
    return parts().length > 1 ? `${parts().length} texts` : text.length > room - 30 ? String(room - text.length) : "";
  };
  return (
    <>
      <HeadButton pane={pane} x={0} w={36} icon={ICON.back} size="lg" tap={back} />
      <T x={38} y={6} w={props.w - 38 - 82} tint={color("bright_foreground")}>{t() ? t()!.name || t()!.numbers.map(pretty).join(", ") : ""}</T>
      <Show when={t() && !t()!.group && dialable(t()!.numbers[0]!)}>
        <HeadButton pane={pane} x={props.w - 80} w={40} icon={ICON.phone} tint={readable("green")} tap={() => dial(t()!.numbers[0]!)} />
      </Show>
      <HeadButton pane={pane} x={props.w - 40} w={38} icon={ICON.more} size="lg" off={!t()} tap={() => threadMenu(t()!, true)} />
      <Rule y={HEAD_H - 1} w={props.w} />
      <Trouble y={HEAD_H} w={props.w} />
      <View class="absolute left-0 overflow-hidden contain-strict" style={{ insetT: top(), width: props.w, height: viewH() }}>
        <View class="absolute left-0 top-0" style={{ width: props.w, height: height() }} ref={(n: NodeMirror) => scroll.bind(n)}>
          <For each={seen()}>
            {(b) => (
              <Show when={b.message} fallback={<T x={0} y={pad() + b.y + 3} w={props.w} size="xs" align="center" tint={soft()}>{b.day!}</T>}>
                <Bubble b={b} y={pad() + b.y} w={props.w} pressed={under() >= b.y && under() < b.y + b.h} />
              </Show>
            )}
          </For>
        </View>
      </View>
      <Show when={t() && !messages().length && !t()!.last}>
        <Empty y={top()} w={props.w} h={viewH()} icon={ICON.message} title="A new conversation" hint="Write below; Enter sends it" />
      </Show>
      <Candidates pane={pane} y={props.h - footH()} w={props.w} />
      <Rule y={props.h - footH() + (inputUp() ? INPUT_H : 0)} w={props.w} />
      <Show when={canWrite()} fallback={
        <Show when={t()}>
          <T x={10} y={props.h - 25} w={props.w - (t()!.kept === "blocked" ? 100 : 20)} size="xs" tint={soft()}>{t()!.kept === "blocked" ? "Blocked: no notices, no calls" : "Group messages are MMS, which this phone cannot send"}</T>
          <Show when={t()!.kept === "blocked"}>
            <Button pane={pane} x={props.w - 88} y={props.h - 30} w={82} h={26} label="Unblock" fill="selection" tap={() => void set(t()!.id, { kept: "shown" })} />
          </Show>
        </Show>
      }>
        <Show when={wide()}>
          <Button pane={pane} x={2} y={props.h - 32} w={28} h={28} reach={[4, 0, 4, 2]} label={panel().method ? "中" : "A"} tint={panel().method ? readable("accent") : soft()} tap={() => toggleInput(draft.insert)} />
        </Show>
        <Area x={fieldX()} y={props.h - areaH() - 9} w={areaW()} rows={AREA_ROWS} edit={draft} hint="Message" focused={props.focused} />
        <Show when={counter() && areaH() > LINE}>
          <T x={props.w - 50} y={props.h - areaH() - 12} w={48} size="xs" align="center" tint={soft()}>{counter()}</T>
        </Show>
        <Button pane={pane} x={props.w - 44} y={props.h - 32} w={40} h={28} reach={[4, 4, 4, 4]} icon={ICON.send} fill="accent" off={!draft.text().trim()} tap={send} />
      </Show>
    </>
  );
}

function Bubble(props: { b: Block; y: number; w: number; pressed: boolean }) {
  const { b } = props;
  const m = b.message!;
  const bad = m.state === "failed";
  const left = () => (m.out ? props.w - 8 - b.w : 8);
  const head = b.who ? 16 : 0;
  const back = () => (props.pressed ? "muted" : m.out ? "selection" : "lighter_background");
  return (
    <>
      <Show when={b.who}>
        <T x={10} y={props.y} w={props.w - 20} size="xs" tint={readable("accent")}>{b.who}</T>
      </Show>
      <View class="absolute overflow-hidden rounded-md" style={{ insetL: left(), insetT: props.y + head, width: b.w, height: b.bubble, bgColor: color(back()) }}>
        <View class="absolute top-0 w-[2]" style={{ insetL: m.out ? b.w - 2 : 0, height: b.bubble, bgColor: color(bad ? "red" : m.out ? "accent" : "muted") }} />
        <For each={b.lines}>{(text, i) => <T x={9} y={5 + i() * LINE} w={b.w - 10} tint={color(m.out ? "bright_foreground" : "foreground")}>{text}</T>}</For>
      </View>
      <Show when={b.foot}>
        <T x={10} y={props.y + head + b.bubble + 1} w={props.w - 20} size="xs" align={m.out ? "right" : undefined} tint={bad ? readable("red") : soft()}>{b.foot}</T>
      </Show>
    </>
  );
}
let threadScroll: ReturnType<typeof createScroll> | null = null;

/** Up and Down go through a long draft's lines, and past them through the texts. */
function lineOrScroll(delta: number) {
  const w = size().w - (size().w >= 240 ? 34 : 10) - 50;
  const lines = wrap(draft.chars(), w - 4, 14);
  const at = caretAt(lines, draft.cursor());
  const to = lines[at.row + delta];
  if (!to || lines.length < 2) return threadScroll?.to(threadScroll.exact() + delta * 54, 110);
  let column = 0;
  while (column < to.xs.length - 1 && to.xs[column + 1]! <= at.x + 2) column++;
  draft.move(to.start + Math.min(column, [...to.text].length));
}

// ---- someone new ---------------------------------------------------------------------------

const [suggested, setSuggested] = createSignal(0);
const to = createEdit(() => setSuggested(0), 60);

interface Target {
  name: string;
  number: string;
  kind: string;
}
const targets = createRoot(() =>
  createMemo((): Target[] => {
    const typed = to.text().trim();
    const words = typed.toLowerCase();
    const digits = dialable(typed);
    const known = contacts().flatMap((c) => c.numbers.map((n) => ({ name: c.name, number: n.number, kind: n.kind })));
    if (!typed) return known;
    const found = known.filter((t) => t.name.toLowerCase().includes(words) || (digits && dialable(t.number).includes(digits)));
    // the number as typed, or as the keys under the letters have it
    const number = /[a-z]/i.test(typed) ? (found.length ? null : keysAsNumber(typed)) : digits;
    return [...(number && !found.some((t) => sameNumber(t.number, number, country())) ? [{ name: "", number, kind: "" }] : []), ...found];
  }),
);

export function newMessage(number = "", text = "") {
  keepDraft();
  if (number) return writeTo(number, text);
  to.set("");
  setPage({ kind: "new" });
}

function writeTo(number: string, text = "") {
  const known = threads()?.find((t) => !t.group && numberKey(t.numbers[0]!, country()) === numberKey(number, country()));
  if (known) return openThread(known.id, text);
  request<Thread>({ method: "threadFor", number }).then((t) => {
    openThread(t.id, text);
    setOpen(t);
  }, failed("Messages"));
}

const TARGET_ROW = 40;

function NewPage(props: { w: number; h: number; focused: boolean }) {
  const top = () => HEAD_H + troubleH();
  const scroll = createScroll(() => props.h - top() - (inputUp() ? INPUT_H : 0), () => targets().length * TARGET_ROW);
  createEffect(on(suggested, (i) => scroll.show(i * TARGET_ROW, TARGET_ROW), { defer: true }));
  return (
    <>
      <HeadButton pane={pane} x={0} w={36} icon={ICON.back} size="lg" tap={back} />
      <T x={38} y={6} w={30} tint={readable("accent")}>To:</T>
      <Field x={66} y={6} w={props.w - 76} edit={to} hint="Name or number" focused={props.focused} />
      <Rule y={HEAD_H - 1} w={props.w} />
      <Trouble y={HEAD_H} w={props.w} />
      <Show when={targets().length} fallback={<Empty y={top()} w={props.w} h={props.h - top()} icon={ICON.people} title={to.text() ? "Nobody by that name" : "No contacts"} hint="Type a number to write to" />}>
        <Rows pane={pane} y={top()} w={props.w} h={props.h - top()} rowH={TARGET_ROW} items={targets} selected={suggested} scroll={scroll} pick={(i) => writeTo(targets()[i]!.number)}>
          {(t, lit) => (
            <>
              <Badge x={6} y={6} name={t().name} />
              <T x={42} y={2} w={props.w - 58} tint={color(lit() ? "bright_foreground" : "foreground")}>{t().name || pretty(t().number)}</T>
              <T x={42} y={20} w={props.w - 58} size="xs" tint={soft(lit() ? "selection" : "background")}>{t().name ? `${pretty(t().number)}${t().kind ? ` · ${t().kind}` : ""}` : "Write to this number"}</T>
            </>
          )}
        </Rows>
      </Show>
      <Candidates pane={pane} y={props.h - INPUT_H} w={props.w} />
    </>
  );
}

// ---- the window ---------------------------------------------------------------------------------

function back() {
  const p = untrack(page);
  if (p.kind === "list") {
    if (query.chars().length) return query.set("");
    setKept("shown");
    return setChosen(0);
  }
  if (p.kind === "thread") {
    keepDraft();
    drop();
    setOpen(null);
    left = p.id;
  }
  setPage({ kind: "list" });
  load();
}

const listKeys = fieldKeys(() => query, (name) => {
  if (name === "Enter") pickRow(chosen());
  else if (name === "Up" || name === "Down") setChosen((i) => step(i, name === "Up" ? -1 : 1, rows().length));
  else if (name === "Back" || name === "Backspace") back();
  else if (name === "Escape") {
    const row = rows()[chosen()];
    if (row && "thread" in row) threadMenu(row.thread, false);
    else newMessage();
  }
});
const threadKeys = fieldKeys(() => draft, (name, mods: Mods) => {
  if (name === "Enter") mods.shift ? draft.insert("\n") : send();
  else if (name === "Up" || name === "Down") lineOrScroll(name === "Up" ? -1 : 1);
  else if (name === "PageUp" || name === "PageDown") threadScroll?.to(threadScroll.exact() + (name === "PageUp" ? -120 : 120), 110);
  else if (name === "Back") back();
  else if (name === "Escape" && open()) threadMenu(open()!, true);
  else if (name === "v" && mods.ctrl) paste(draft.insert);
});
const newKeys = fieldKeys(() => to, (name) => {
  if (name === "Enter") {
    const t = targets()[suggested()];
    if (t) writeTo(t.number);
  } else if (name === "Up" || name === "Down") setSuggested((i) => step(i, name === "Up" ? -1 : 1, targets().length));
  else if (name === "Back" || name === "Escape" || name === "Backspace") back();
});

const keys = (): KeySink => (pane.sheet() ? pane.sheetKeys : { list: listKeys, thread: threadKeys, new: newKeys }[page().kind]);

function Stage(props: { w: number; h: number; focused: boolean }) {
  createEffect(() => setSize({ w: props.w, h: props.h }));
  const focused = () => props.focused && !pane.sheet();
  return (
    <>
      <Show when={page().kind === "list"}><ListPage w={props.w} h={props.h} focused={focused()} /></Show>
      <Show when={page().kind === "thread"}><ThreadPageView w={props.w} h={props.h} focused={focused()} /></Show>
      <Show when={page().kind === "new"}><NewPage w={props.w} h={props.h} focused={focused()} /></Show>
      <Sheet pane={pane} w={props.w} h={props.h} />
    </>
  );
}

export { there as messagesShown };
/** The conversation on the screen, 0 for none (the daemon sends no notice of its texts). */
const [there, setThere] = createSignal(false);
export const openedThread = () => {
  const p = page();
  return there() && p.kind === "thread" ? p.id : 0;
};

/** Messages at a conversation, by its id or its number. */
export function showMessages(at: { thread?: number; number?: string; text?: string }) {
  pane.close();
  if (at.thread) openThread(at.thread, at.text);
  else if (at.number) newMessage(at.number, at.text);
}

export function registerMessages() {
  follow(["threads"], (event) => {
    load();
    const p = untrack(page);
    if (p.kind === "thread" && (!event?.thread || event.thread === p.id)) reload(p.id);
  });
  register({
    id: "messages",
    title: "Messages",
    icon: ICON.message,
    alone: true,
    place: "page",
    Stage,
    keys,
    touch: (frame) => pane.touch(frame),
    shown: () => (setThere(true), load()),
    hidden: () => (setThere(false), keepDraft()),
  });
}
/** Unread conversations, for the Apps list. */
export const unread = () => phone()?.unread ?? 0;
