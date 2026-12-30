// Phone and Messages' daemon side: numbers, the messages a text goes out in,
// the two databases and the address book's cards by themselves; then all of
// it against the simulated phone (tools/phone-sim.ts), where dbus-daemon is.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTACTS, dbusDaemon, PhoneSim } from "../tools/phone-sim.ts";
import type { Contact, Dialled, Event, Message, PhoneState, Request, RequestBody, Thread, ThreadPage } from "./protocol.ts";
import { parseCard, writeCard } from "./telephony/contacts.ts";
import { History } from "./telephony/history.ts";
import { parseLink, parseUssd, Telephony } from "./telephony/index.ts";
import { countryOf, dialable, isUssd, keysAsNumber, looksDialable, numberKey, prettyNumber, sameNumber } from "./telephony/numbers.ts";
import { roomFor, smsParts } from "./telephony/parts.ts";
import { Records } from "./telephony/records.ts";

const MINA = "+8613800000001";
const LEO = "+8613800000002";
const ADA = "+8613800000004";

describe("numbers", () => {
  test("what can be dialled of a text", () => {
    expect(dialable("tel:+86-138-0000-0001;ext=1")).toBe("+8613800000001");
    expect(dialable(" (010) 5555 0100 ")).toBe("01055550100");
    expect(dialable("*100#")).toBe("*100#");
    expect(dialable("12+3")).toBe("123");
    expect(dialable("Mina")).toBe("");
    expect(looksDialable("138 0000")).toBe(true);
    expect(looksDialable("138 Mina")).toBe(false);
    expect(isUssd("*100#")).toBe(true);
    expect(isUssd("*100")).toBe(false);
  });

  test("one form for one number", () => {
    for (const written of ["13800000001", "+86 138 0000 0001", "008613800000001", "8613800000001"]) expect(numberKey(written)).toBe(MINA);
    expect(numberKey("01055550100")).toBe("+861055550100");
    // service numbers have no country
    for (const short of ["95000", "10690000000000"]) expect(numberKey(short)).toBe(short);
    expect(numberKey("(212) 555-0100", "US")).toBe("+12125550100");
    expect(numberKey("07700 900000", "GB")).toBe("+447700900000");
    expect(sameNumber("13800000001", MINA)).toBe(true);
    expect(sameNumber("13800000001", LEO)).toBe(false);
    expect(sameNumber("", "")).toBe(true);
    expect(countryOf("46000")).toBe("CN");
    expect(countryOf("999")).toBe("");
  });

  test("written as one reads it", () => {
    expect(prettyNumber(MINA)).toBe("138 0000 0001");
    expect(prettyNumber(MINA, "GB")).toBe("+86 138 0000 0001");
    expect(prettyNumber("+12125550100", "US")).toBe("212 555 0100");
    expect(prettyNumber("01055550100")).toBe("010 5555 0100");
    expect(prettyNumber("0755 5550100")).toBe("0755 555 0100");
    expect(prettyNumber("95000")).toBe("95000");
    expect(prettyNumber("Example Shop")).toBe("Example Shop");
  });

  test("the letters of the keys with digits on them", () => {
    expect(keysAsNumber("were")).toBe("1232");
    expect(keysAsNumber("qa1")).toBe("#*1");
    expect(keysAsNumber("mina")).toBeNull();
    expect(keysAsNumber("")).toBeNull();
  });
});

describe("a text in parts", () => {
  test("the room depends on the alphabet", () => {
    expect(roomFor("Hello @ £5")).toBe(160);
    expect(roomFor("你好")).toBe(70);
    expect(roomFor("tab\u2019s")).toBe(70);
  });

  test("nothing is lost, and every part fits", () => {
    const texts = ["short", "word ".repeat(80).trim(), "长".repeat(200), "a".repeat(400), `${"x".repeat(150)} ${"好".repeat(80)}`, "👍".repeat(60), `${"line\n".repeat(60)}`];
    for (const text of texts) {
      const parts = smsParts(text);
      for (const part of parts) expect(part.length).toBeLessThanOrEqual(roomFor(part));
      expect(parts.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
      // no character is cut in half
      for (const part of parts) expect(part).toBe(part.toWellFormed());
    }
    expect(smsParts("short")).toEqual(["short"]);
    expect(smsParts("word ".repeat(80).trim())).toHaveLength(3);
    expect(smsParts("")).toEqual([]);
  });
});

describe("the messages' database", () => {
  test("a conversation, its unread mark and its draft", () => {
    const h = new History(":memory:");
    const got = h.receive("13800000001", "Hello", 1000)!;
    expect(got).toMatchObject({ out: false, state: "received", text: "Hello", time: 1000 });
    // the modem gives one twice when the daemon died in between
    expect(h.receive(MINA, "Hello", 1000)).toBeNull();
    h.receive(MINA, "There?", 1001);
    const id = got.thread;
    expect(h.find("+86 138 0000 0001")).toBe(id);
    expect(h.threads()).toMatchObject([{ id, numbers: [MINA], unread: 2, draft: "", kept: "shown", last: { text: "There?" } }]);
    expect(h.read(id)).toBe(true);
    expect(h.read(id)).toBe(false);
    expect(h.threads()[0]!.unread).toBe(0);
    h.unread(id);
    expect(h.threads()[0]!.unread).toBe(1);
    h.draft(id, "On my w");
    h.draft(id, "On my way");
    expect(h.threads()[0]).toMatchObject({ draft: "On my way", last: { text: "There?" } });
    expect(h.messages(id, 10).messages).toHaveLength(2);
    h.draft(id, "");
    expect(h.threads()[0]!.draft).toBe("");
    h.close();
  });

  test("a sent text is not sent until it is", () => {
    const h = new History(":memory:");
    const id = h.open(MINA);
    const m = h.compose(id, "Hi", 2000);
    expect(h.get(m.id)!.state).toBe("failed");
    h.settle(m.id, true);
    expect(h.get(m.id)!.state).toBe("sent");
    h.close();
  });

  test("pages go back, archived ones come back, blocked ones stay away", () => {
    const h = new History(":memory:");
    for (let i = 0; i < 25; i++) h.receive(MINA, `m${i}`, 3000 + Math.floor(i / 2));
    const id = h.find(MINA);
    const last = h.messages(id, 10);
    expect(last.more).toBe(true);
    expect(last.messages.map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 15}`));
    const before = h.messages(id, 20, last.messages[0]!.id);
    expect(before.more).toBe(false);
    expect(before.messages.map((m) => m.text)).toEqual(Array.from({ length: 15 }, (_, i) => `m${i}`));
    h.keep(id, "archived");
    h.receive(MINA, "new", 9000);
    expect(h.threads()[0]!.kept).toBe("shown");
    h.keep(id, "blocked");
    h.receive(MINA, "again", 9001);
    expect(h.threads()[0]!.kept).toBe("blocked");
    expect(h.blocks("13800000001")).toBe(true);
    expect(h.search("AGAIN")).toEqual([id]);
    expect(h.search("100%")).toEqual([]);
    h.deleteThread(id);
    expect(h.threads()).toEqual([]);
    h.close();
  });

  test("deleting the first unread message leaves the next one unread", () => {
    const h = new History(":memory:");
    const a = h.receive(MINA, "a", 1)!;
    h.receive(MINA, "b", 2);
    h.deleteMessage(a.id);
    expect(h.threads()[0]!.unread).toBe(1);
    h.close();
  });

  test("another version's file is left alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "history-"));
    const file = join(dir, "h.db");
    const db = new Database(file, { create: true });
    db.exec("PRAGMA user_version = 9; CREATE TABLE threads (x)");
    db.close();
    expect(() => new History(file)).toThrow("version 9");
    rmSync(dir, { recursive: true });
  });
});

test("the call list", () => {
  const r = new Records(":memory:");
  const out = r.begin(MINA, false, 10_000);
  r.answered(out, 15_000);
  r.end(out, 47_400);
  const missed = r.begin("", true, 60_000);
  r.number(missed, LEO);
  expect(r.unfinished(LEO)).toEqual({ id: missed, answered: 0 });
  r.end(missed, 70_000);
  expect(r.unfinished(LEO)).toBeNull();
  expect(r.list()).toEqual([
    { id: missed, number: LEO, kind: "missed", time: 60, seconds: 0, answered: false },
    { id: out, number: MINA, kind: "out", time: 10, seconds: 32, answered: true },
  ]);
  expect(r.missedAfter(0)).toBe(1);
  expect(r.missedAfter(0, [missed])).toBe(0);
  expect(r.missedAfter(r.last())).toBe(0);
  r.delete([missed]);
  expect(r.list()).toHaveLength(1);
  r.close();
});

test("a contact's card keeps what is not edited", () => {
  const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:Mina\\, Park\r\nN:Park;Mina;;;\r\nNOTE:likes long\r\n  walks\r\nitem1.TEL;TYPE=CELL:138 0000 0001\r\nTEL;TYPE=\"voice,home\":010 5555 0100\r\nEMAIL:mina@example.org\r\nEND:VCARD";
  const contact = parseCard(card, "book")!;
  expect(contact).toEqual({ id: "book\nu1", name: "Mina, Park", numbers: [{ number: "138 0000 0001", kind: "mobile" }, { number: "010 5555 0100", kind: "home" }] });
  const next = writeCard(card, "Mina Park", [{ number: LEO, kind: "work" }]);
  expect(parseCard(next, "book")).toEqual({ id: "book\nu1", name: "Mina Park", numbers: [{ number: LEO, kind: "work" }] });
  expect(next).toContain("EMAIL:mina@example.org");
  expect(next).toContain("NOTE:likes long walks");
  expect(next.match(/BEGIN:VCARD/g)).toHaveLength(1);
  expect(writeCard("", "林小满", [{ number: MINA, kind: "" }])).toContain("N:林;小满;;;");
  expect(parseCard("BEGIN:VCARD\r\nUID:x\r\nEND:VCARD", "b")).toBeNull();
});

test("links and the network's answers", () => {
  expect(parseLink("sms:+8613800000001?body=On%20my%20way")).toEqual({ number: MINA, text: "On my way" });
  expect(parseLink("tel:138-0000-0001")).toEqual({ number: "13800000001", text: "" });
  expect(parseLink("")).toEqual({ number: "", text: "" });
  expect(parseUssd('+CUSD: 1,"Balance\n1 More",15')).toEqual({ text: "Balance\n1 More", open: true });
  expect(parseUssd('+CUSD: 0,"4F59989D",72')).toEqual({ text: "余额", open: false });
  expect(parseUssd("OK").text).toContain("did not answer");
});

// ---- with the simulated phone -------------------------------------------------------------

const until = async <T>(what: () => T | null | undefined | false, ms = 4000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const got = what();
    if (got) return got;
    if (Date.now() > end) throw new Error(`did not happen: ${what}`);
    await Bun.sleep(10);
  }
};

describe.skipIf(!dbusDaemon())("on the simulated phone", () => {
  const dir = mkdtempSync(join(tmpdir(), "telephony-"));
  const sim = new PhoneSim({ rings: 20, sends: 20 });
  const events: Event[] = [];
  const shell = { there: true, lit: true, shown: 0 };
  let tel: Telephony;
  let phone: PhoneState;
  const ask = <T = null>(body: RequestBody) => tel.handle({ id: 1, ...body } as Request) as Promise<T>;
  const say = (thread: Thread | null | undefined) => thread?.last?.text;
  const thread = async (number: string) => (await ask<Thread[]>({ method: "threads" })).find((t) => t.numbers[0] === numberKey(number));

  beforeAll(async () => {
    await sim.start(dir);
    tel = new Telephony({
      home: dir, session: sim.addresses.session, system: sim.addresses.system,
      broadcast: (event) => {
        events.push(event);
        if (event.event === "phone") phone = event.phone;
      },
      shell: () => shell.there, lit: () => shell.lit, show: () => shell.shown++, audible: async () => sim.pulse.output, log: () => {},
    });
    await tel.start();
    phone = tel.state();
    await until(() => phone.line.status === "ready");
  });
  afterAll(() => {
    tel.close();
    sim.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the line and the contacts", async () => {
    expect(phone).toMatchObject({ line: { status: "ready", operator: "Example Mobile", signal: 72 }, calls: [], country: "CN", problem: { messages: "", calls: "", contacts: "" } });
    expect(phone.emergency).toContain("110");
    expect(await ask<Contact[]>({ method: "contacts" })).toHaveLength(CONTACTS.length);
  });

  test("a text comes in: a notification, unread, and the modem forgets it", async () => {
    sim.receive("13800000001", "Can you <let> me in?");
    const notice = await until(() => [...sim.notices.entries()].find(([, n]) => n.title === "Mina Park"));
    expect(notice[1]).toMatchObject({ body: "Can you &lt;let&gt; me in?", category: "x-phosh.sms.received", entry: "sm.puri.Chatty" });
    await until(() => sim.texts.size === 0);
    const t = (await thread(MINA))!;
    expect(t).toMatchObject({ name: "Mina Park", unread: 1 });
    expect(phone.unread).toBe(1);
    // tapped, it opens the conversation; read there, nothing is unread
    sim.tap(notice[0]);
    await until(() => events.some((e) => e.event === "phoneOpen" && e.thread === t.id));
    await ask({ method: "phoneWatch", thread: t.id, records: false });
    expect(phone.unread).toBe(0);
    // what comes while it is open needs no notification
    sim.receive(MINA, "Never mind");
    await until(() => sim.log.includes("feedback message-new-sms"));
    expect(sim.notices.size).toBe(0);
    expect((await thread(MINA))!.unread).toBe(0);
    // with the display off it does
    shell.lit = false;
    sim.receive(MINA, "Hello?");
    await until(() => sim.notices.size === 1);
    shell.lit = true;
    await ask({ method: "phoneWatch", thread: t.id, records: false });
    await until(() => sim.notices.size === 0);
    await ask({ method: "phoneWatch", thread: 0, records: false });
  });

  test("a text goes out", async () => {
    const t = await ask<Thread>({ method: "threadFor", number: "138 0000 0002" });
    expect(t).toMatchObject({ name: "Leo Fischer", numbers: [LEO], last: null });
    await ask({ method: "threadSet", thread: t.id, draft: "On my" });
    const m = await ask<Message>({ method: "smsSend", thread: t.id, text: "On my way", asked: Date.now() });
    expect(m).toMatchObject({ out: true, state: "sending" });
    await until(() => sim.log.includes(`send ${LEO}: On my way`));
    await Bun.sleep(60);
    const page = await ask<ThreadPage>({ method: "thread", thread: t.id });
    expect(page).toMatchObject({ more: false, thread: { draft: "" }, messages: [{ text: "On my way", state: "sent" }] });
    expect(page.messages[0]!.error).toBeUndefined();
  });

  test("one that fails says why, and is sent again from where it stopped", async () => {
    const t = (await thread(LEO))!;
    const long = `${"one ".repeat(39).trim()} ${"two ".repeat(39).trim()}`;
    const [first, second] = smsParts(long);
    await ask({ method: "smsSend", thread: t.id, text: long, asked: Date.now() });
    await until(() => sim.log.includes(`send ${LEO}: ${first}`));
    sim.failing = 1; // the first part is out already: the second fails, or the first if the bus was slow
    const failed = await until(() => sim.failing === 0 && events.length);
    expect(failed).toBeGreaterThan(0);
    await Bun.sleep(80);
    const m = (await ask<ThreadPage>({ method: "thread", thread: t.id })).messages.at(-1)!;
    expect(m).toMatchObject({ state: "failed", error: "+CMS ERROR: 38 (network out of order)" });
    await until(() => [...sim.notices.values()].some((n) => n.title === "Message not sent" && n.body === "To Leo Fischer"));
    const sent = sim.log.length;
    await ask({ method: "smsRetry", message: m.id });
    await until(() => sim.log.includes(`send ${LEO}: ${second}`));
    await Bun.sleep(80);
    expect((await ask<ThreadPage>({ method: "thread", thread: t.id })).messages.at(-1)!.state).toBe("sent");
    // both parts arrived once
    const tries = [first, second].map((part) => sim.log.filter((l) => l === `send ${LEO}: ${part}`).length);
    expect(tries.reduce((a, b) => a + b)).toBe(3);
    expect(sim.log.length).toBeGreaterThan(sent);
  });

  test("a call out: rings, is answered, tones, ends", async () => {
    const { call } = (await ask<Dialled>({ method: "callDial", number: "13800000001", asked: Date.now() })) as { call: string };
    expect(sim.log).toContain("dial 13800000001");
    await until(() => phone.calls[0]?.state === "ringing");
    expect(phone.calls[0]).toMatchObject({ id: call, name: "Mina Park", incoming: false, since: 0 });
    expect(sim.audio.mode).toBe(1);
    expect(sim.inhibited.size).toBe(1);
    sim.answer();
    await until(() => phone.calls[0]?.state === "active" && phone.calls[0].since > 0);
    await ask({ method: "callAudio", muted: true });
    await ask({ method: "callAudio", speaker: true });
    await until(() => phone.muted === true && phone.speaker === true);
    await ask({ method: "callDtmf", call, tones: "5#x" });
    expect(sim.log).toContain("dtmf 5#");
    await expect(ask({ method: "callDial", number: "", asked: Date.now() })).rejects.toThrow("no number");
    // one that waited for the daemon is not dialled now
    await expect(ask({ method: "callDial", number: MINA, asked: Date.now() - 60_000 })).rejects.toThrow("Try again");
    await ask({ method: "callAct", call, act: "hangup" });
    await until(() => phone.calls[0]?.state === "ended");
    await until(() => sim.audio.mode === 0 && sim.audio.speaker === 0 && sim.audio.mic === 1);
    await until(() => sim.inhibited.size === 0);
    await until(() => phone.calls.length === 0);
    expect((await ask<{ kind: string; answered: boolean }[]>({ method: "callRecords" }))[0]).toMatchObject({ kind: "out", answered: true });
  });

  test("a ringing that is silenced: the call is still there", async () => {
    sim.ring(ADA);
    await until(() => sim.ringing === "phone-incoming-call");
    await ask({ method: "callAct", call: phone.calls[0]!.id, act: "silence" });
    await until(() => sim.ringing === null);
    expect(phone.calls[0]!.state).toBe("incoming");
    await ask({ method: "callAct", call: phone.calls[0]!.id, act: "hangup" });
    await until(() => phone.calls.length === 0);
  });

  test("a call in: rings until it is answered, and Phosh sees it", async () => {
    shell.there = false;
    const shown = shell.shown;
    sim.ring(LEO);
    await until(() => sim.ringing === "phone-incoming-call");
    expect(shell.shown).toBe(shown + 1);
    shell.there = true;
    expect(phone.calls[0]).toMatchObject({ state: "incoming", name: "Leo Fischer", incoming: true });
    // what the lock screen asks
    const objects = async () => Object.entries((await sim.session.call("org.gnome.Calls", "/org/gnome/Calls", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects"))[0] as Record<string, Record<string, unknown>>);
    const [[path, ifaces]] = (await objects()) as [[string, Record<string, unknown>]];
    expect(path).toStartWith("/org/gnome/Calls/Call/");
    expect(ifaces["org.gnome.Calls.Call"]).toEqual({ Inbound: true, State: 5, Id: LEO, DisplayName: "Leo Fischer", ImagePath: "", Protocol: "tel", Encrypted: false, CanDtmf: true });
    // and answers there
    await sim.session.call("org.gnome.Calls", path, "org.gnome.Calls.Call", "Accept");
    await until(() => phone.calls[0]?.state === "active" && sim.ringing === null);
    // a second one knocks, and is taken: the first is held
    sim.ring(MINA);
    await until(() => phone.calls.length === 2 && phone.calls[1]!.state === "waiting");
    await ask({ method: "callAct", call: phone.calls[1]!.id, act: "accept" });
    await until(() => phone.calls.map((c) => c.state).join() === "held,active");
    await ask({ method: "callAct", call: phone.calls[1]!.id, act: "swap" });
    await until(() => phone.calls.map((c) => c.state).join() === "active,held");
    for (const { id } of phone.calls) await ask({ method: "callAct", call: id, act: "hangup" });
    await until(() => phone.calls.length === 0);
    expect(await objects()).toEqual([]);
    expect(phone.missed).toBe(0);
  });

  test("a missed call is news until the list is seen; a declined one is none", async () => {
    sim.ring(MINA);
    await until(() => phone.calls[0]?.state === "incoming");
    sim.hang();
    const [id, notice] = await until(() => [...sim.notices.entries()].find(([, n]) => n.title === "Missed call"));
    expect(notice).toMatchObject({ body: "Mina Park", category: "call.unanswered", entry: "org.gnome.Calls" });
    expect(phone.missed).toBe(1);
    sim.ring(LEO);
    await until(() => phone.calls[0]?.state === "incoming");
    await ask({ method: "callAct", call: phone.calls[0]!.id, act: "hangup" });
    await until(() => phone.calls.length === 0);
    expect(phone.missed).toBe(1);
    events.length = 0;
    sim.tap(id, "0");
    expect(await until(() => events.find((e) => e.event === "phoneOpen"))).toEqual({ event: "phoneOpen", app: "phone", number: MINA });
    await ask({ method: "phoneWatch", thread: 0, records: true });
    await until(() => phone.missed === 0);
    await ask({ method: "phoneWatch", thread: 0, records: false });
  });

  test("a blocked number neither rings nor notifies", async () => {
    const t = (await thread(MINA))!;
    await ask({ method: "threadSet", thread: t.id, kept: "blocked" });
    sim.log.length = 0;
    sim.receive(MINA, "Hello again");
    sim.ring(MINA);
    await until(() => sim.log.includes(`hangup ${MINA}`));
    await until(() => sim.texts.size === 0);
    await Bun.sleep(50);
    expect(sim.notices.size).toBe(0);
    expect(sim.log.some((l) => l.startsWith("feedback"))).toBe(false);
    await ask({ method: "threadSet", thread: t.id, kept: "shown" });
  });

  test("the network's own services", async () => {
    expect(await ask<Dialled>({ method: "callDial", number: "*100#", asked: Date.now() })).toMatchObject({ ussd: { open: true } });
    expect(await ask({ method: "ussd", code: "1" })).toMatchObject({ open: false });
    expect(await ask({ method: "ussd", code: null })).toBeNull();
    expect(await ask<Dialled>({ method: "callDial", number: "*#06#", asked: Date.now() })).toEqual({ ussd: { text: "IMEI 000000000000000", open: false } });
  });

  test("without a SIM only an emergency number is dialled", async () => {
    sim.set("sim", false);
    await until(() => phone.line.status === "no-sim");
    await expect(ask({ method: "callDial", number: MINA, asked: Date.now() })).rejects.toThrow("no SIM");
    const t = (await thread(LEO))!;
    await ask({ method: "smsSend", thread: t.id, text: "Lost", asked: Date.now() });
    await until(() => [...sim.notices.values()].some((n) => n.title === "Message not sent"));
    expect((await ask<ThreadPage>({ method: "thread", thread: t.id })).messages.at(-1)).toMatchObject({ state: "failed", error: "There is no SIM card" });
    sim.set("sim", true);
    await until(() => phone.line.status === "ready");
    for (const [what, status] of [["radio", "off"], ["network", "searching"]] as const) {
      sim.set(what, false);
      await until(() => phone.line.status === status);
      sim.set(what, true);
    }
    await sim.service(false);
    await until(() => phone.line.status === "no-service");
    await sim.service(true);
    await until(() => phone.line.status === "ready");
  });

  test("contacts are written, and calls and texts take their names", async () => {
    const id = await ask<string>({ method: "contactSave", name: "New Neighbour", numbers: [{ number: "13800000009", kind: "mobile" }] });
    const added = (await ask<Contact[]>({ method: "contacts" })).find((c) => c.name === "New Neighbour")!;
    expect(added.numbers).toEqual([{ number: "13800000009", kind: "mobile" }]);
    expect(added.id).toBe(id);
    expect(await ask<Thread>({ method: "threadFor", number: "+8613800000009" })).toMatchObject({ name: "New Neighbour" });
    await ask({ method: "contactSave", contact: added.id, name: "Neighbour", numbers: added.numbers });
    await ask({ method: "contactDelete", contact: added.id });
    expect(await ask<Contact[]>({ method: "contacts" })).toHaveLength(CONTACTS.length);
    await expect(ask({ method: "contactSave", name: "Nobody", numbers: [] })).rejects.toThrow("a number");
  });

  test("a phone whose address book is off says so, and has it back once it is on", async () => {
    await sim.book(false);
    await expect(ask({ method: "contacts" })).rejects.toThrow("not provided");
    expect(phone.problem.contacts).toBe("The address book is switched off on this phone");
    await sim.book(true);
    expect(await ask<Contact[]>({ method: "contacts" })).toHaveLength(CONTACTS.length);
    expect(phone.problem.contacts).toBe("");
  });

  test("Chinese input goes through the phone's input method", async () => {
    const input = () => events.flatMap((e) => (e.event === "input" ? [e] : []));
    const panel = () => input().findLast((e) => e.panel)?.panel;
    const key = (key: string) => ask<boolean>({ method: "fcitx", act: "key", key });
    expect(await key("n")).toBe(false);
    expect(await ask<boolean>({ method: "fcitx", act: "toggle" })).toBe(true);
    expect(panel()).toMatchObject({ method: "Pinyin" });
    expect(await key("n")).toBe(true);
    await key("i");
    await until(() => panel()?.preedit === "ni");
    expect(panel()).toMatchObject({ candidates: ["你", "泥", "拟", "尼", "逆"], selected: 0 });
    await ask({ method: "fcitx", act: "pick", n: 1 });
    expect(input().findLast((e) => e.commit)?.commit).toBe("泥");
    await until(() => panel()?.preedit === "" && panel()?.candidates.length === 0);
    expect(await key("Enter")).toBe(false);
    await key("h");
    await until(() => panel()?.preedit === "h");
    await ask({ method: "fcitx", act: "leave" });
    expect(panel()).toMatchObject({ preedit: "", method: "Pinyin" });
    await ask({ method: "fcitx", act: "toggle" });
    expect(panel()).toMatchObject({ method: "" });
  });

  test("a link opens the app, at once or when a shell comes", async () => {
    events.length = 0;
    await sim.session.call("sm.puri.Chatty", "/sm/puri/Chatty", "org.freedesktop.Application", "Open", "asa{sv}", [["sms:13800000002?body=Hi"], {}]);
    expect(events.at(-1)).toEqual({ event: "phoneOpen", app: "messages", number: "13800000002", text: "Hi" });
    shell.there = false;
    await sim.session.call("org.gnome.Calls", "/org/gnome/Calls", "org.freedesktop.Application", "Open", "asa{sv}", [["tel:13800000001"], {}]);
    shell.there = true;
    const got: Event[] = [];
    tel.shellReady((event) => got.push(event));
    expect(got.map((e) => e.event)).toEqual(["phone", "phoneOpen"]);
    // an emergency call from the lock screen, and nothing else from there
    await expect(sim.session.call("org.gnome.Calls", "/org/gnome/Calls", "org.gnome.Calls.EmergencyCalls", "CallEmergencyContact", "s", [MINA])).rejects.toThrow("Not an emergency");
    const [numbers] = await sim.session.call("org.gnome.Calls", "/org/gnome/Calls", "org.gnome.Calls.EmergencyCalls", "GetEmergencyContacts");
    expect((numbers as string[][]).map(([n]) => n)).toContain("110");
  });
});

// The order of 30 December 2026 on the f9900: the desktop crashed, the session bus was started anew with it, and
// PulseAudio was not. It had its output until the next call switched the card, and could make no other from then on.
describe.skipIf(!dbusDaemon())("sound after the desktop came back", () => {
  const RESTART = "restart pulseaudio.service";
  const stops: (() => void)[] = [];
  afterEach(() => stops.splice(0).forEach((stop) => stop()));

  /** A phone to which `before` happened, and the daemon that starts on it then. */
  const start = async (before: (sim: PhoneSim) => unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "telephony-"));
    const sim = new PhoneSim({ rings: 10, answers: 10 });
    await sim.start(dir);
    await before(sim);
    const got = { calls: [] as PhoneState["calls"] };
    const tel = new Telephony({
      home: dir, session: sim.addresses.session, system: sim.addresses.system,
      broadcast: (event) => void (event.event === "phone" && (got.calls = event.phone.calls)),
      shell: () => true, lit: () => true, show: () => {}, log: () => {},
      audible: async () => sim.pulse.output, soundWait: 200,
    });
    stops.push(() => (tel.close(), sim.stop(), rmSync(dir, { recursive: true, force: true })));
    await tel.start();
    const over = () => until(() => got.calls.length === 0);
    return {
      sim, got, over,
      restarts: () => sim.log.filter((line) => line === RESTART).length,
      /** A call out that is answered and ends. */
      call: async () => {
        await tel.handle({ id: 1, method: "callDial", number: MINA, asked: Date.now() } as Request);
        await until(() => got.calls[0]?.state === "active");
        sim.hang();
        await until(() => sim.audio.mode === 0);
        await over();
      },
    };
  };

  test("PulseAudio is started anew before a call needs it, and once", async () => {
    const { sim, call, restarts } = await start((s) => s.desktopAnew());
    // the output it still has is no sign that all is well
    expect(sim.pulse.ready).toBeLessThan(sim.pulse.bus);
    await until(() => sim.pulse.connected, 500).catch(() => {});
    await call();
    expect(sim.pulse.output).toBe(true);
    expect(restarts()).toBe(1);
    expect(sim.notices.size).toBe(0);
  });

  test("not while there is a call: after it", async () => {
    const { sim, got, over, restarts } = await start(async (s) => (await s.desktopAnew(), s.ring(MINA)));
    await until(() => got.calls[0]?.state === "incoming");
    await Bun.sleep(200);
    expect(restarts()).toBe(0);
    await sim.system.call("org.freedesktop.ModemManager1", [...sim.calls.keys()][0]!, "org.freedesktop.ModemManager1.Call", "Accept");
    await until(() => sim.audio.mode === 1);
    await Bun.sleep(200);
    expect(restarts()).toBe(0);
    // it switched the card, and the sound was gone
    expect(sim.pulse.output).toBe(false);
    sim.hang();
    await over();
    await until(() => sim.pulse.output);
    expect(restarts()).toBe(1);
  });

  test("when that does not help it is said, and not tried again", async () => {
    const { sim, call, restarts } = await start((s) => (Object.assign(s.pulse, { works: false }), s.desktopAnew()));
    const notice = await until(() => [...sim.notices.values()][0]);
    expect(notice).toMatchObject({ title: "No sound", entry: "org.gnome.Calls" });
    await call();
    await Bun.sleep(300);
    expect(restarts()).toBe(1);
    expect(sim.notices.size).toBe(1);
  });

  test("a missing output alone is no reason, nor a PulseAudio that is newer than the bus", async () => {
    const one = await start((s) => void (s.pulse.output = false));
    const other = await start(async (s) => (await s.desktopAnew(), (s.pulse.ready = s.pulse.bus + 1)));
    await Bun.sleep(300);
    expect([one.restarts(), other.restarts()]).toEqual([0, 0]);
  });
});
