// Phone and Messages on a phone (the f9900): what the shell's two apps ask
// for, over what the phone has for it.
//
//   the modem        ModemManager's D-Bus interface (modem.ts)
//   texts and calls  the databases of the apps these two replace (history.ts,
//                    records.ts): nothing is converted, and nothing is lost
//                    when Omarchy is turned off
//   contacts         evolution-data-server's address books (contacts.ts)
//   sound            feedbackd and callaudiod (sound.ts)
//   the desktop      Phosh: lock screen, notifications (desktop.ts)
//
// Every state of a call and of a text is kept here. The shell shows it and
// asks for changes; it may come and go, and a call goes on without it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Call, CallRecord, Contact, Dialled, Event, Message, PhoneState, Request, Thread, ThreadPage, Ussd } from "../protocol.ts";
import { connect } from "./bus.ts";
import { Contacts } from "./contacts.ts";
import { type AppName, Desktop } from "./desktop.ts";
import { Fcitx } from "./fcitx.ts";
import { History } from "./history.ts";
import { CALL_STATE, Modem, type ModemCall, type ReceivedSms } from "./modem.ts";
import { countryOf, dialable, isUssd, numberKey, prettyNumber } from "./numbers.ts";
import { smsParts } from "./parts.ts";
import { Records } from "./records.ts";
import { Sound } from "./sound.ts";

/** messages in one page of a conversation */
const PAGE = 40;
/** how long a call that is over stays on the screen, ms */
const ENDED_MS = 1800;
/** a text in a notification: what its three lines hold */
const NOTICE_TEXT = 240;
/** a code phones answer themselves: the IMEI */
const IMEI = "*#06#";

export interface TelephonyOptions {
  home: string;
  /** the buses' addresses, for a test; the phone's own without them */
  session?: string;
  system?: string;
  broadcast(event: Event): void;
  /** whether a shell is connected, and in front of a lit display */
  shell(): boolean;
  lit(): boolean;
  /** brings Omarchy to the front, and up when it is down */
  show(): void;
  /** whether PulseAudio has an output of the phone's, and how long it may take to have one again (sound.ts) */
  audible(): Promise<boolean>;
  soundWait?: number;
  log(...parts: unknown[]): void;
}

interface Live extends Call {
  /** its row in the call list; 0 when there is none */
  record: number;
  /** the user hung up or declined it, so it was not missed */
  ours: boolean;
  /** it goes on ringing there, and is still here */
  quiet: boolean;
}

/** ms after which nobody waits for a call or a text any more */
const LATE_MS = 10_000;
function inTime(asked: number) {
  if (Date.now() - asked > LATE_MS) throw new Error("Omarchy's service was away for a while. Try again");
}

/** What the network says to a USSD request: the modem manager hands over the modem's own line, +CUSD: 1,"text",15 */
export function parseUssd(answer: string): Ussd {
  const line = /\+CUSD:\s*(\d)(?:,"([\s\S]*?)"(?:,(\d+))?)?\s*$/m.exec(answer);
  if (!line) {
    const text = answer.replace(/^(OK|AT.*)$/gm, "").trim();
    return { text: text || "The network did not answer.", open: false };
  }
  let text = line[2] ?? "";
  // UCS-2 as hex digits
  if (/^(?:[0-9A-Fa-f]{4})+$/.test(text) && text.length >= 8) text = text.match(/.{4}/g)!.map((h) => String.fromCharCode(parseInt(h, 16))).join("");
  return { text: text.trim() || "Done.", open: line[1] === "1" };
}

/** What a tel: or sms: link asks for. */
export function parseLink(uri: string): { number: string; text: string } {
  const [address = "", query = ""] = uri.split("?");
  const number = dialable(decodeURIComponent(address).split(",")[0]!);
  let text = "";
  try {
    text = new URLSearchParams(query).get("body") ?? "";
  } catch {}
  return { number, text };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const seconds = () => Math.floor(Date.now() / 1000);

export class Telephony {
  private readonly modem: Modem;
  private readonly contacts: Contacts;
  private readonly sound: Sound;
  private readonly desktop: Desktop;
  private readonly fcitx: Fcitx;
  private history: History | null = null;
  private records: Records | null = null;
  private readonly problem = { messages: "", calls: "", contacts: "" };
  private readonly calls = new Map<string, Live>();
  /** names by number (numberKey) */
  private names = new Map<string, string>();
  /** texts on their way: how many of their parts went out already */
  private readonly sending = new Set<number>();
  private readonly partsSent = new Map<number, number>();
  private readonly errors = new Map<number, string>();
  /** texts go out one after another */
  private queue: Promise<unknown> = Promise.resolve();
  private watching = { thread: 0, records: false };
  private country = "CN";
  /** the last call the user has seen in the list, and calls declined since, which are no news either */
  private seen = { last: 0, declined: [] as number[] };
  private readonly seenFile: string;
  /** what asked to be opened while no shell was there */
  private pending: Extract<Event, { event: "phoneOpen" }> | null = null;
  private stateText = "";

  constructor(private readonly o: TelephonyOptions) {
    const session = connect("session", o.session, (error) => o.log("session bus:", error.message));
    const system = connect("system", o.system, (error) => o.log("system bus:", error.message));
    this.modem = new Modem(system, { line: () => this.lineChanged(), call: (call) => this.callChanged(call), callGone: (path) => this.callEnded(path), sms: (sms) => this.received(sms) }, o.log);
    this.contacts = new Contacts(session, () => this.contactsChanged(), o.log);
    this.sound = new Sound(session, () => this.publish(), { audible: o.audible, log: o.log, wait: o.soundWait });
    this.fcitx = new Fcitx(session, (what) => o.broadcast({ event: "input", ...what }));
    this.desktop = new Desktop(
      session,
      { accept: (id) => this.act(id, "accept"), hangup: (id) => this.act(id, "hangup"), dtmf: (id, tones) => this.modem.dtmf(id, tones), emergency: () => this.modem.emergencyNumbers(), dialEmergency: (n) => this.dialEmergency(n), open: (app, uri) => this.openLink(app, uri) },
      o.log,
    );
    this.seenFile = join(o.home, ".local", "state", "omarchy", "phone-seen.json");
  }

  async start() {
    try {
      this.history = new History(join(this.o.home, ".purple", "chatty", "db", "chatty-history.db"));
    } catch (error) {
      this.problem.messages = message(error);
      this.o.log("messages:", this.problem.messages);
    }
    try {
      this.records = new Records(join(this.o.home, ".local", "share", "calls", "records.db"));
      try {
        this.seen = { ...this.seen, ...JSON.parse(readFileSync(this.seenFile, "utf8")) };
      } catch {
        // the first start: what the former app had is not news
        this.see();
      }
    } catch (error) {
      this.problem.calls = message(error);
      this.o.log("call list:", this.problem.calls);
    }
    // each does without the others: a phone without contacts still calls
    const failed = (what: string) => (error: unknown) => this.o.log(`${what}:`, message(error));
    await Promise.all([this.desktop.start().catch(failed("desktop")), this.sound.start().catch(failed("sound")), this.modem.start().catch(failed("modem")), this.readContacts().catch(() => {})]);
    // the modem has told its calls by now
    if (!this.calls.size) this.mendSound();
  }

  close() {
    this.history?.close();
    this.records?.close();
  }

  // ---- state -----------------------------------------------------------------

  state(): PhoneState {
    const threads = this.history?.threads() ?? [];
    return {
      line: this.modem.line(),
      calls: [...this.calls.values()].map(({ record: _, ours: __, quiet: ___, ...call }) => call),
      muted: this.sound.muted,
      speaker: this.sound.speaker,
      unread: threads.filter((t) => t.unread > 0 && t.kept !== "blocked").length,
      missed: this.missed(),
      emergency: this.modem.emergencyNumbers(),
      country: this.country,
      problem: { ...this.problem },
    };
  }

  private publish() {
    const phone = this.state();
    const text = JSON.stringify(phone);
    if (text === this.stateText) return;
    this.stateText = text;
    this.o.broadcast({ event: "phone", phone });
  }

  private emergencyText = "";
  private lineChanged() {
    const country = countryOf(this.modem.home());
    if (country && country !== this.country) {
      this.country = country;
      if (this.history) this.history.country = country;
      this.nameNumbers();
    }
    const numbers = this.modem.emergencyNumbers().join();
    if (numbers !== this.emergencyText) {
      this.emergencyText = numbers;
      this.desktop.emergencyChanged();
    }
    this.publish();
  }

  /** A shell connected: what was asked for while there was none. */
  shellReady(send: (event: Event) => void) {
    send({ event: "phone", phone: this.state() });
    if (this.pending) send(this.pending);
    this.pending = null;
  }

  shellGone() {
    this.watching = { thread: 0, records: false };
  }

  // ---- names -------------------------------------------------------------------

  private nameNumbers() {
    this.names = new Map(this.contacts.known().flatMap((c) => c.numbers.map((n) => [numberKey(n.number, this.country), c.name] as const)));
  }

  /** Reads the contacts; why there are none is told once, not at every look. */
  private async readContacts(): Promise<Contact[]> {
    let why = "";
    try {
      return await this.contacts.load();
    } catch (error) {
      why = message(error);
      throw error;
    } finally {
      const problem = / is masked|was not provided/.test(why) ? "The address book is switched off on this phone" : why;
      if (problem !== this.problem.contacts) {
        this.problem.contacts = problem;
        if (why) this.o.log("contacts:", why);
        this.publish();
      }
    }
  }

  private contactsChanged() {
    this.nameNumbers();
    for (const call of this.calls.values()) call.name = this.name(call.number);
    this.o.broadcast({ event: "contacts" });
    this.o.broadcast({ event: "threads", thread: 0 });
    this.callsChanged();
  }

  private name = (number: string) => (number && this.names.get(numberKey(number, this.country))) || "";
  private label = (number: string) => this.name(number) || (number ? prettyNumber(number, this.country) : "Unknown number");

  // ---- opening the apps ------------------------------------------------------------

  private openLink(app: AppName, uri: string) {
    const { number, text } = parseLink(uri);
    this.open(/^(sms|mms)/i.test(uri) || app === "messages" ? { event: "phoneOpen", app: "messages", ...(number ? { number, text } : {}) } : { event: "phoneOpen", app: "phone", ...(number ? { number } : {}) });
  }

  /** `omarchy-pocket-open phone|messages [link]` (main.ts) */
  open(event: Extract<Event, { event: "phoneOpen" }>) {
    if (this.o.shell()) this.o.broadcast(event);
    else this.pending = event;
    this.o.show();
  }

  // ---- texts --------------------------------------------------------------------

  private store(): History {
    if (!this.history) throw new Error(this.problem.messages || "The messages cannot be read");
    return this.history;
  }

  private received(sms: ReceivedSms) {
    const history = this.store();
    const stored = history.receive(sms.number, sms.text, sms.time);
    if (!stored) return;
    const thread = stored.thread;
    const watched = this.watching.thread === thread && this.o.shell() && this.o.lit();
    if (watched) history.read(thread);
    this.o.broadcast({ event: "threads", thread });
    this.publish();
    if (history.isBlocked(thread)) return;
    if (watched) return this.sound.event("message-new-sms");
    const text = sms.text.trim();
    void this.desktop.notify(`thread ${thread}`, {
      app: "messages",
      title: this.label(sms.number),
      body: text.length > NOTICE_TEXT ? `${text.slice(0, NOTICE_TEXT)}…` : text,
      category: "x-phosh.sms.received",
      open: () => this.open({ event: "phoneOpen", app: "messages", thread }),
      actions: [{ label: "Mark as Read", run: () => this.markRead(thread) }],
    });
  }

  private markRead(thread: number) {
    for (const about of ["thread", "failed"]) this.desktop.close(`${about} ${thread}`);
    if (!this.store().read(thread)) return;
    this.o.broadcast({ event: "threads", thread });
    this.publish();
  }

  /** A message with what only the running daemon knows of it. */
  private live = (m: Message): Message => ({ ...m, ...(this.sending.has(m.id) ? { state: "sending" as const } : m.state === "failed" && this.errors.has(m.id) ? { error: this.errors.get(m.id) } : {}) });
  private named = (t: Thread): Thread => ({ ...t, name: t.group ? t.name || t.numbers.map(this.label).join(", ") : this.name(t.numbers[0]!) || t.name, last: t.last && this.live(t.last) });

  threads(query = ""): Thread[] {
    const history = this.store();
    const list = history.threads().map(this.named);
    const words = query.trim().toLowerCase();
    if (!words) return list;
    const texts = new Set(history.search(query.trim()));
    const digits = dialable(words);
    return list.filter((t) => t.name.toLowerCase().includes(words) || (digits.length > 0 && t.numbers.some((n) => n.includes(digits))) || texts.has(t.id));
  }

  private thread(id: number): Thread {
    const history = this.store();
    const known = history.threads().find((t) => t.id === id);
    if (known) return this.named(known);
    // one without a message yet is in no list
    const numbers = history.numbers(id);
    if (!numbers.length) throw new Error("This conversation is gone");
    return this.named({ id, numbers, name: "", last: null, time: 0, draft: "", unread: 0, kept: history.isBlocked(id) ? "blocked" : "shown", group: numbers.length > 1 });
  }

  private page(id: number, before = 0): ThreadPage {
    const { messages, more } = this.store().messages(id, PAGE, before);
    return { thread: this.thread(id), messages: messages.map(this.live), more };
  }

  private send(thread: number, text: string): Message {
    const history = this.store();
    if (!text.trim()) throw new Error("There is nothing to send");
    if (history.numbers(thread).length !== 1) throw new Error("A group's messages are MMS, which this phone's modem service cannot send");
    const stored = history.compose(thread, text, seconds());
    history.draft(thread, "");
    this.dispatch(stored);
    return this.live(stored);
  }

  /** Puts a stored text in the queue. One in several parts goes on from the part that failed. */
  private dispatch(m: Message) {
    const history = this.store();
    const [number = ""] = history.numbers(m.thread);
    this.sending.add(m.id);
    this.errors.delete(m.id);
    this.desktop.close(`failed ${m.thread}`);
    const changed = () => {
      this.o.broadcast({ event: "threads", thread: m.thread });
      this.publish();
    };
    changed();
    this.queue = this.queue.then(async () => {
      try {
        const refused = this.refusal();
        if (refused) throw new Error(refused);
        const parts = smsParts(m.text);
        for (let i = this.partsSent.get(m.id) ?? 0; i < parts.length; i++) {
          await this.modem.send(number, parts[i]!);
          this.partsSent.set(m.id, i + 1);
        }
        this.partsSent.delete(m.id);
        history.settle(m.id, true);
      } catch (error) {
        this.errors.set(m.id, message(error));
        this.o.log("text not sent:", message(error));
        if (!(this.watching.thread === m.thread && this.o.shell() && this.o.lit()))
          void this.desktop.notify(`failed ${m.thread}`, { app: "messages", title: "Message not sent", body: `To ${this.label(number)}`, category: "im.error", open: () => this.open({ event: "phoneOpen", app: "messages", thread: m.thread }) });
      } finally {
        this.sending.delete(m.id);
        changed();
      }
    });
  }

  /** Why nothing can be sent or called now; "" when it can. */
  private refusal(): string {
    switch (this.modem.line().status) {
      case "ready": return "";
      case "no-service": return "The modem service is not running";
      case "no-modem": return "The modem is not there";
      case "no-sim": return "There is no SIM card";
      case "locked": return "The SIM card is locked";
      case "off": return "The modem is off";
      case "searching": return "There is no network";
    }
  }

  // ---- calls -----------------------------------------------------------------------

  private static readonly STATES: Partial<Record<number, Call["state"]>> = {
    [CALL_STATE.dialing]: "dialing", [CALL_STATE.ringingOut]: "ringing", [CALL_STATE.ringingIn]: "incoming", [CALL_STATE.active]: "active", [CALL_STATE.held]: "held", [CALL_STATE.waiting]: "waiting",
  };

  private callChanged(m: ModemCall) {
    const state = Telephony.STATES[m.state] ?? (m.incoming ? "incoming" : "dialing");
    let call = this.calls.get(m.path);
    if (!call) {
      const old = state === "active" || state === "held" ? this.records?.unfinished(m.number) : null;
      call = { id: m.path, number: m.number, name: this.name(m.number), incoming: m.incoming, state, since: old?.answered ?? 0, until: 0, record: old?.id ?? 0, ours: false, quiet: false };
      if (!old) call.record = this.records?.begin(m.number, m.incoming, Date.now()) ?? 0;
      this.calls.set(m.path, call);
      this.o.broadcast({ event: "callRecords" });
      if (m.incoming && m.number && this.history?.blocks(m.number)) {
        // it stays in the list as a missed call, and nothing more
        call.state = "ended";
        call.ours = true;
        void this.modem.hangup(m.path).catch(() => {});
        return this.callsChanged();
      }
      // no Omarchy on the display: bring it
      if (!this.o.shell()) this.o.show();
    }
    if (call.state === "ended") return;
    if (m.number && m.number !== call.number) {
      call.number = m.number;
      call.name = this.name(m.number);
      this.records?.number(call.record, m.number);
    }
    call.state = state;
    if (state === "active" && !call.since) {
      call.since = Date.now();
      this.records?.answered(call.record, call.since);
    }
    this.callsChanged();
  }

  private callEnded(path: string) {
    const call = this.calls.get(path);
    if (!call || call.until) return;
    call.until = Date.now();
    this.records?.end(call.record, call.until);
    const missed = call.incoming && !call.since && !call.ours;
    if (call.since) this.sound.event("phone-hangup");
    call.state = "ended";
    if (this.watching.records && this.o.shell() && this.o.lit()) this.see();
    else if (call.incoming && !call.since && call.ours) {
      this.seen.declined.push(call.record);
      this.saveSeen();
    }
    this.o.broadcast({ event: "callRecords" });
    this.callsChanged();
    // a declined or blocked one goes at once
    setTimeout(() => {
      if (!this.calls.delete(path)) return;
      this.callsChanged();
      if (!this.calls.size) this.mendSound();
    }, missed || (call.incoming && !call.since) ? 0 : ENDED_MS);
    if (missed) this.missedNotice(call);
  }

  private missedNotice({ number }: Live) {
    const count = this.missed();
    if (!count) return;
    void this.desktop.notify("missed", {
      app: "phone",
      title: count > 1 ? `${count} missed calls` : "Missed call",
      body: this.label(number),
      category: "call.unanswered",
      open: () => this.open({ event: "phoneOpen", app: "phone", records: true }),
      actions: number ? [{ label: "Call Back", run: () => this.open({ event: "phoneOpen", app: "phone", number }) }] : [],
    });
  }

  /** With no call there, sees to it that the next one is heard. */
  private mendSound() {
    this.sound.mend(() => !this.calls.size).then(
      (well) => {
        if (well) return;
        void this.desktop.notify("sound", { app: "phone", title: "No sound", body: "The phone's sound did not come back, so calls may not ring. Restarting the phone should help.", category: "device.error", open: () => this.open({ event: "phoneOpen", app: "phone" }) });
      },
      (error) => this.o.log("sound:", message(error)),
    );
  }

  private callsChanged() {
    const live = [...this.calls.values()];
    const going = live.filter((c) => c.state !== "ended");
    const busy = going.some((c) => c.state !== "incoming" && c.state !== "waiting");
    const rings = going.some((c) => (c.state === "incoming" || c.state === "waiting") && !c.quiet);
    void this.sound.ring(rings ? (busy ? "knock" : "ring") : null);
    void this.sound.call(busy);
    this.desktop.calls(going, (call) => this.label(call.number));
    this.publish();
  }

  /** What a call that is there can be asked; the modem's next signal tells what came of it. */
  private async act(id: string, act: "accept" | "hangup" | "swap" | "silence") {
    const call = this.calls.get(id);
    if (!call || call.state === "ended") throw new Error("The call is over");
    if (act === "silence") {
      call.quiet = true;
      return this.callsChanged();
    }
    if (act === "swap" || (act === "accept" && call.state === "waiting")) return this.modem.swap();
    if (act === "accept") {
      void this.sound.ring(null);
      return this.modem.accept(id);
    }
    call.ours = true;
    await this.modem.hangup(id);
  }

  private async dial(text: string): Promise<Dialled> {
    const number = dialable(text);
    if (!number) throw new Error("There is no number to call");
    if (number === IMEI) return { ussd: { text: this.modem.imei() ? `IMEI ${this.modem.imei()}` : "The modem has not told its IMEI", open: false } };
    if (!this.modem.emergencyNumbers().includes(number)) {
      const refused = this.refusal();
      if (refused) throw new Error(refused);
    }
    if (isUssd(number)) return { ussd: parseUssd(await this.modem.ussd(number)) };
    const going = [...this.calls.values()].filter((c) => c.state !== "ended");
    if (going.some((c) => c.state !== "active" && c.state !== "held")) throw new Error("There is a call already");
    if (going.length > 1) throw new Error("There are two calls already");
    return { call: await this.modem.dial(number) };
  }

  /** Phosh's lock screen calls these alone. */
  private async dialEmergency(number: string) {
    if (!this.modem.emergencyNumbers().includes(number)) throw new Error("Not an emergency number");
    await this.modem.dial(number);
  }

  /** The call list was looked at. */
  private see() {
    if (!this.records) return;
    this.seen = { last: this.records.last(), declined: [] };
    this.desktop.close("missed");
    this.saveSeen();
  }

  private missed = () => this.records?.missedAfter(this.seen.last, this.seen.declined) ?? 0;

  private saveSeen() {
    mkdirSync(dirname(this.seenFile), { recursive: true });
    writeFileSync(`${this.seenFile}.tmp`, JSON.stringify(this.seen));
    renameSync(`${this.seenFile}.tmp`, this.seenFile);
  }

  // ---- the shell's requests -------------------------------------------------------------

  /** Answers a request; undefined for one that is not for this. */
  async handle(request: Request): Promise<unknown> {
    switch (request.method) {
      case "phone":
        return this.state();
      case "phoneWatch": {
        this.watching = { thread: request.thread, records: request.records };
        if (request.thread) this.markRead(request.thread);
        if (request.records) {
          this.see();
          this.publish();
        }
        return null;
      }
      case "threads":
        return this.threads(request.query);
      case "thread":
        return this.page(request.thread, request.before);
      case "threadFor": {
        const number = dialable(request.number) || request.number.trim();
        if (!number) throw new Error("There is no number to write to");
        return this.thread(this.store().open(number));
      }
      case "threadSet": {
        const history = this.store();
        if (request.draft !== undefined) history.draft(request.thread, request.draft);
        if (request.kept) history.keep(request.thread, request.kept);
        if (request.unread) history.unread(request.thread);
        else if (request.unread === false) this.markRead(request.thread);
        this.o.broadcast({ event: "threads", thread: request.thread });
        this.publish();
        return null;
      }
      case "threadDelete":
        this.store().deleteThread(request.thread);
        this.desktop.close(`thread ${request.thread}`);
        this.o.broadcast({ event: "threads", thread: request.thread });
        this.publish();
        return null;
      case "smsSend":
        inTime(request.asked);
        return this.send(request.thread, request.text);
      case "smsRetry": {
        const m = this.store().get(request.message);
        if (!m) throw new Error("This message is gone");
        if (!this.sending.has(m.id) && m.state === "failed") this.dispatch(m);
        return null;
      }
      case "smsDelete": {
        const m = this.store().get(request.message);
        if (!m) return null;
        if (this.sending.has(m.id)) throw new Error("This message is being sent");
        this.store().deleteMessage(m.id);
        this.partsSent.delete(m.id);
        this.errors.delete(m.id);
        this.o.broadcast({ event: "threads", thread: m.thread });
        this.publish();
        return null;
      }
      case "callRecords": {
        if (!this.records) throw new Error(this.problem.calls || "The call list cannot be read");
        // a call that goes on is not in it yet
        const going = new Set([...this.calls.values()].filter((c) => c.state !== "ended").map((c) => c.record));
        return this.records.list().filter((r) => !going.has(r.id)) satisfies CallRecord[];
      }
      case "callDelete":
        this.records?.delete(request.records);
        this.o.broadcast({ event: "callRecords" });
        this.publish();
        return null;
      case "callDial":
        inTime(request.asked);
        return this.dial(request.number);
      case "callAct":
        await this.act(request.call, request.act);
        return null;
      case "callDtmf": {
        const tones = request.tones.replace(/[^\d*#A-D]/g, "");
        if (tones) await this.modem.dtmf(request.call, tones);
        return null;
      }
      case "callAudio":
        if (request.muted !== undefined) await this.sound.mute(request.muted);
        if (request.speaker !== undefined) await this.sound.loud(request.speaker);
        return null;
      case "ussd":
        if (request.code !== null) return parseUssd(await this.modem.ussd(request.code, true));
        await this.modem.ussdEnd();
        return null;
      case "contacts":
        return this.readContacts();
      case "contactSave": {
        const numbers = request.numbers.filter((n) => dialable(n.number));
        if (!request.name.trim() || !numbers.length) throw new Error("A contact has a name and a number");
        return await this.contacts.save({ id: request.contact, name: request.name.trim(), numbers });
      }
      case "contactDelete":
        await this.contacts.remove(request.contact);
        return null;
      case "fcitx":
        switch (request.act) {
          case "key": return this.fcitx.key(request.key, request.shift);
          case "toggle": return this.fcitx.toggle();
          case "pick": return this.fcitx.pick(request.n).then(() => null);
          case "page": return this.fcitx.page(request.n).then(() => null);
          case "leave": return this.fcitx.leave().then(() => null);
        }
    }
    return undefined;
  }
}
