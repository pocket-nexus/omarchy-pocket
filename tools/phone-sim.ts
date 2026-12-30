#!/usr/bin/env bun
// A phone for Phone and Messages to run against without one: two private
// buses with a simulated modem (as the f9900's modem manager answers), call
// audio, ringing, notifications, address book and input method, and the two
// apps' databases with invented people in them. Nothing leaves the computer.
//
//   bun tools/phone-sim.ts [--home DIR]     starts it; prints the environment for omarchy-pocketd
//   bun tools/phone-sim.ts call NUMBER      a call comes in (no number: withheld)
//   bun tools/phone-sim.ts answer | hang    the other side answers, hangs up
//   bun tools/phone-sim.ts text NUMBER TEXT a text comes in
//   bun tools/phone-sim.ts fail N           the next N texts are refused by the network
//   bun tools/phone-sim.ts sim | radio | network | service | book on|off
//   bun tools/phone-sim.ts desktop          the desktop crashes and comes back; PulseAudio loses the session bus
//   bun tools/phone-sim.ts log              what was asked of the phone so far
//
// It needs dbus-daemon: $DBUS_DAEMON, or the one on PATH.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Bus, connect, type Served, Variant } from "../daemon/telephony/bus.ts";
import { CALL_STATE } from "../daemon/telephony/modem.ts";
import { History } from "../daemon/telephony/history.ts";
import { Records } from "../daemon/telephony/records.ts";

const MM = "org.freedesktop.ModemManager1";
const ROOT = "/org/freedesktop/ModemManager1";
const MODEM_PATH = `${ROOT}/Modem/0`;
const SIM_PATH = `${ROOT}/SIM/0`;
const EDS = "org.gnome.evolution.dataserver";
const PULSE = "org.pulseaudio.Server";
const SYSTEMD = "org.freedesktop.systemd1";
const NO_OBJECT = "/";

export const dbusDaemon = (): string | null => process.env.DBUS_DAEMON || Bun.which("dbus-daemon");

const v = (signature: string, value: unknown) => new Variant(signature, value);
const text = (value: unknown) => v("s", value);

/** A bus of its own. */
async function startBus(dir: string, name: string): Promise<{ address: string; stop(): void }> {
  const address = `unix:path=${join(dir, name)}`;
  const config = join(dir, `${name}.conf`);
  await Bun.write(
    config,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>${address}</listen><auth>EXTERNAL</auth><auth>ANONYMOUS</auth><allow_anonymous/>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`,
  );
  const child = Bun.spawn([dbusDaemon()!, `--config-file=${config}`, "--nofork"], { stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100 && !existsSync(join(dir, name)); i++) await Bun.sleep(20);
  return { address, stop: () => child.kill() };
}

async function ready(address: string): Promise<Bus> {
  const bus = connect("session", address, () => {});
  await new Promise<void>((resolve) => bus.raw.once("connect", () => resolve()));
  return bus;
}

interface SimCall {
  number: string;
  incoming: boolean;
  state: number;
}

/** Words the invented input method knows. */
const PINYIN: Record<string, string[]> = {
  ni: ["你", "泥", "拟", "尼", "逆"], nihao: ["你好", "你", "拟好", "泥", "尼"], hao: ["好", "号", "浩", "毫", "豪"], wo: ["我", "握", "窝", "卧", "沃"],
  wanshang: ["晚上", "完", "玩", "晚", "万"], jian: ["见", "间", "件", "减", "剪"], zai: ["在", "再", "载", "仔", "宰"], ma: ["吗", "妈", "马", "嘛", "码"],
};

export interface SimOptions {
  /** ms until the other side rings, and until it answers a call (0: only when told to) */
  rings?: number;
  answers?: number;
  /** ms a text takes */
  sends?: number;
  contacts?: { uid: string; name: string; numbers: [string, string][] }[];
}

export class PhoneSim {
  readonly log: string[] = [];
  readonly notices = new Map<number, { title: string; body: string; actions: string[]; category: string; entry: string }>();
  readonly calls = new Map<string, SimCall>();
  readonly texts = new Map<string, { number: string; text: string; state: number; time: string }>();
  readonly inhibited = new Set<number>();
  ringing: string | null = null;
  failing = 0;
  audio = { mode: 0, speaker: 0, mic: 1 };
  /** PulseAudio: when it was ready and the session bus began, whether it is on that bus, has an output, and will find one when it starts */
  pulse = { ready: 2, bus: 1, connected: true, output: true, works: true };
  private state = { sim: true, radio: true, network: true, signal: 72 };
  private next = 1;
  private buffer = "";
  private chinese = false;
  private cards = new Map<string, string>();
  private stops: (() => void)[] = [];
  system!: Bus;
  session!: Bus;
  addresses = { session: "", system: "" };

  constructor(private readonly o: SimOptions = {}) {}

  async start(dir: string) {
    const [session, system] = await Promise.all([startBus(dir, "session"), startBus(dir, "system")]);
    this.stops.push(session.stop, system.stop);
    this.addresses = { session: session.address, system: system.address };
    [this.session, this.system] = await Promise.all([ready(session.address), ready(system.address)]);
    for (const c of this.o.contacts ?? CONTACTS) this.cards.set(c.uid, card(c));
    this.serveModem();
    this.serveSession();
    await this.system.own(MM);
    for (const name of ["org.sigxcpu.Feedback", "org.mobian_project.CallAudio", "org.freedesktop.Notifications", "org.gnome.SessionManager", `${EDS}.Sources5`, `${EDS}.AddressBook10`, "org.fcitx.Fcitx5", PULSE, SYSTEMD]) await this.session.own(name);
  }

  stop() {
    this.session?.raw.disconnect();
    this.system?.raw.disconnect();
    for (const stop of this.stops) stop();
  }

  // ---- the modem ---------------------------------------------------------------

  private modemState = () => (!this.state.sim ? -1 : !this.state.radio ? 3 : this.state.network ? 8 : 7);

  private serveModem() {
    const sms = (path: string): Served => {
      const m = this.texts.get(path)!;
      return {
        props: () => ({ State: v("u", m.state), PduType: v("u", 1), Number: text(m.number), Text: text(m.text), Data: v("ay", Buffer.alloc(0)), Timestamp: text(m.time) }),
        methods: {
          Send: {
            run: async () => {
              this.log.push(`send ${m.number}: ${m.text}`);
              await Bun.sleep(this.o.sends ?? 400);
              if (this.failing > 0) {
                this.failing--;
                throw new Error("+CMS ERROR: 38 (network out of order)");
              }
              m.state = 5;
            },
          },
        },
      };
    };
    this.system.serve(ROOT, { "org.freedesktop.DBus.ObjectManager": {} });
    this.system.serve(SIM_PATH, {
      [`${MM}.Sim`]: { props: () => ({ Active: v("b", this.state.sim), Imsi: text("460990000000001"), OperatorIdentifier: text("46099"), OperatorName: text("Example Mobile"), EmergencyNumbers: v("as", ["110", "119", "120"]) }) },
    });
    this.system.serve(MODEM_PATH, {
      [`${MM}.Modem`]: {
        props: () => ({
          State: v("i", this.modemState()), StateFailedReason: v("u", this.state.sim ? 0 : 2), UnlockRequired: v("u", 1), Sim: v("o", this.state.sim ? SIM_PATH : NO_OBJECT),
          SignalQuality: v("(ub)", [this.modemState() === 8 ? this.state.signal : 0, true]), OwnNumbers: v("as", []), EquipmentIdentifier: text("000000000000000"),
        }),
      },
      [`${MM}.Modem.Modem3gpp`]: { props: () => ({ OperatorName: text(this.modemState() === 8 ? "Example Mobile" : ""), OperatorCode: text("46099"), RegistrationState: v("u", this.modemState() === 8 ? 1 : 2) }) },
      [`${MM}.Modem.Modem3gpp.Ussd`]: {
        methods: {
          Initiate: { out: "s", run: async (code) => (this.log.push(`ussd ${code}`), await Bun.sleep(300), ['+CUSD: 1,"Balance: 42.00\n1 Data left\n2 Recent payments\n0 End",15']) },
          Respond: { out: "s", run: async (code) => (this.log.push(`ussd answer ${code}`), await Bun.sleep(300), ['+CUSD: 0,"3.2 GB until the end of the month.",15']) },
          Cancel: { run: () => {} },
        },
      },
      [`${MM}.Modem.Messaging`]: {
        methods: {
          List: { out: "ao", run: () => [[...this.texts.keys()]] },
          Create: {
            out: "o",
            run: (facts) => {
              const { number, text } = facts as { number: string; text: string };
              const path = `${ROOT}/SMS/${this.next++}`;
              this.texts.set(path, { number, text, state: 1, time: "" });
              this.system.serve(path, { [`${MM}.Sms`]: sms(path) });
              return [path];
            },
          },
          Delete: { run: (path) => (this.texts.delete(String(path)), this.system.withdraw(String(path))) },
        },
      },
      [`${MM}.Modem.Voice`]: {
        methods: {
          ListCalls: { out: "ao", run: () => [[...this.calls.keys()]] },
          CreateCall: { out: "o", run: (facts) => [this.addCall((facts as { number: string }).number, false, CALL_STATE.unknown)] },
          HoldAndAccept: {
            run: () => {
              for (const [path, call] of this.calls) {
                if (call.state === CALL_STATE.active) this.callState(path, CALL_STATE.held);
                else if (call.state === CALL_STATE.held || call.state === CALL_STATE.waiting) this.callState(path, CALL_STATE.active);
              }
            },
          },
        },
      },
    });
    this.receive = (number, body, time = new Date()) => {
      const path = `${ROOT}/SMS/${this.next++}`;
      this.texts.set(path, { number, text: body, state: 3, time: time.toISOString().replace(/\.\d+Z$/, "+00") });
      this.system.serve(path, { [`${MM}.Sms`]: sms(path) });
      this.system.emit(MODEM_PATH, `${MM}.Modem.Messaging`, "Added", "ob", [path, true]);
    };
  }

  receive!: (number: string, body: string, time?: Date) => void;

  private addCall(number: string, incoming: boolean, state: number): string {
    const path = `${ROOT}/Call/${this.next++}`;
    this.calls.set(path, { number, incoming, state });
    this.system.serve(path, {
      [`${MM}.Call`]: {
        props: () => {
          const call = this.calls.get(path)!;
          return { State: v("i", call.state), StateReason: v("i", 0), Direction: v("i", incoming ? 1 : 2), Number: text(number), Multiparty: v("b", false) };
        },
        methods: {
          Start: {
            run: () => {
              this.log.push(`dial ${number}`);
              this.callState(path, CALL_STATE.dialing);
              setTimeout(() => this.calls.get(path)?.state === CALL_STATE.dialing && this.callState(path, CALL_STATE.ringingOut), this.o.rings ?? 700);
              if (this.o.answers) setTimeout(() => this.calls.get(path)?.state === CALL_STATE.ringingOut && this.callState(path, CALL_STATE.active), (this.o.rings ?? 700) + this.o.answers);
            },
          },
          Accept: { run: () => (this.log.push(`accept ${number}`), this.callState(path, CALL_STATE.active)) },
          Hangup: { run: () => (this.log.push(`hangup ${number}`), this.callState(path, CALL_STATE.terminated)) },
          SendDtmf: { run: (tones) => void this.log.push(`dtmf ${tones}`) },
        },
      },
    });
    this.system.emit(MODEM_PATH, `${MM}.Modem.Voice`, "CallAdded", "o", [path]);
    return path;
  }

  private callState(path: string, state: number) {
    const call = this.calls.get(path);
    if (!call) return;
    call.state = state;
    this.system.changed(path, `${MM}.Call`, ["State"]);
    if (state !== CALL_STATE.terminated) return;
    this.calls.delete(path);
    this.system.withdraw(path);
    this.system.emit(MODEM_PATH, `${MM}.Modem.Voice`, "CallDeleted", "o", [path]);
  }

  // ---- what happens to the phone ---------------------------------------------------

  /** A call comes in; a second one knocks. */
  ring(number: string) {
    return this.addCall(number, true, [...this.calls.values()].some((c) => c.state === CALL_STATE.active) ? CALL_STATE.waiting : CALL_STATE.ringingIn);
  }
  /** The other side answers the call that rings there. */
  answer() {
    for (const [path, call] of this.calls) if (!call.incoming && call.state !== CALL_STATE.active) this.callState(path, CALL_STATE.active);
  }
  /** The other side hangs up. */
  hang() {
    const last = [...this.calls.keys()].pop();
    if (last) this.callState(last, CALL_STATE.terminated);
  }

  set(what: "sim" | "radio" | "network", on: boolean) {
    this.state[what] = on;
    this.system.changed(MODEM_PATH, `${MM}.Modem`, ["State", "StateFailedReason", "Sim", "SignalQuality"]);
    this.system.changed(MODEM_PATH, `${MM}.Modem.Modem3gpp`, ["OperatorName", "RegistrationState"]);
  }
  signal(percent: number) {
    this.state.signal = percent;
    this.system.changed(MODEM_PATH, `${MM}.Modem`, ["SignalQuality"]);
  }
  service(on: boolean) {
    return on ? this.system.own(MM) : this.system.raw.releaseName(MM);
  }
  /** The address book's service, which some phones have switched off. */
  book(on: boolean) {
    return on ? this.session.own(`${EDS}.Sources5`) : this.session.raw.releaseName(`${EDS}.Sources5`);
  }

  /** The desktop crashes and comes back, and the session bus with it. PulseAudio plays on, without a bus. */
  desktopAnew() {
    this.pulse.bus = this.pulse.ready + 1;
    this.pulse.connected = false;
    return this.session.raw.releaseName(PULSE);
  }

  /** The user taps a notification, or one of its buttons. */
  tap(id: number, action = "default") {
    this.notices.delete(id);
    this.session.emit("/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked", "us", [id, action]);
    this.session.emit("/org/freedesktop/Notifications", "org.freedesktop.Notifications", "NotificationClosed", "uu", [id, 2]);
  }

  // ---- the session's services ---------------------------------------------------------

  private serveSession() {
    const s = this.session;
    s.serve("/org/sigxcpu/Feedback", {
      "org.sigxcpu.Feedback": {
        methods: {
          TriggerFeedback: { out: "u", run: (_app, event, _hints, timeout) => (this.log.push(`feedback ${event}`), timeout === 0 && (this.ringing = String(event)), [this.next++]) },
          EndFeedback: { run: () => ((this.ringing = null), this.log.push("feedback ends"), undefined) },
        },
      },
    });
    const AUDIO = ["/org/mobian_project/CallAudio", "org.mobian_project.CallAudio"] as const;
    const audio = (key: "mode" | "speaker" | "mic", prop: string, word: string) => ({
      out: "b",
      run: (value: unknown) => {
        // another profile of the card: PulseAudio drops the output it had, and makes one only when it is on the bus
        if (key === "mode" && this.audio.mode !== Number(value)) this.pulse.output = this.pulse.connected;
        this.audio[key] = key === "mic" ? (value ? 0 : 1) : Number(value);
        this.log.push(`${word} ${Number(value)}`);
        s.changed(...AUDIO, [prop]);
        return [true];
      },
    });
    s.serve(AUDIO[0], {
      [AUDIO[1]]: {
        props: () => ({ AudioMode: v("u", this.audio.mode), SpeakerState: v("u", this.audio.speaker), MicState: v("u", this.audio.mic) }),
        methods: { SelectMode: audio("mode", "AudioMode", "audio mode"), EnableSpeaker: audio("speaker", "SpeakerState", "speaker"), MuteMic: audio("mic", "MicState", "mute") },
      },
    });
    s.serve("/org/freedesktop/Notifications", {
      "org.freedesktop.Notifications": {
        methods: {
          Notify: {
            out: "u",
            run: (_app, replaces, _icon, title, body, actions, hints) => {
              const id = Number(replaces) || this.next++;
              const facts = hints as Record<string, string>;
              this.notices.set(id, { title: String(title), body: String(body), actions: actions as string[], category: facts.category ?? "", entry: facts["desktop-entry"] ?? "" });
              return [id];
            },
          },
          CloseNotification: { run: (id) => (this.notices.delete(Number(id)), s.emit("/org/freedesktop/Notifications", "org.freedesktop.Notifications", "NotificationClosed", "uu", [id, 3])) },
        },
      },
    });
    s.serve("/org/gnome/SessionManager", {
      "org.gnome.SessionManager": {
        methods: {
          Inhibit: { out: "u", run: () => (this.inhibited.add(this.next), [this.next++]) },
          Uninhibit: { run: (cookie) => void this.inhibited.delete(Number(cookie)) },
        },
      },
    });
    this.serveSystemd();
    this.serveContacts();
    this.serveInput();
  }

  private serveSystemd() {
    const s = this.session;
    const path = "/org/freedesktop/systemd1";
    const unit = (times: () => [began: number, ready: number]): Record<string, Served> => ({
      [`${SYSTEMD}.Unit`]: { props: () => ({ ActiveState: text("active"), InactiveExitTimestampMonotonic: v("t", BigInt(times()[0])), ActiveEnterTimestampMonotonic: v("t", BigInt(times()[1])) }) },
    });
    s.serve(`${path}/unit/dbus_2eservice`, unit(() => [this.pulse.bus, this.pulse.bus]));
    s.serve(`${path}/unit/pulseaudio_2eservice`, unit(() => [this.pulse.ready, this.pulse.ready]));
    s.serve(path, {
      [`${SYSTEMD}.Manager`]: {
        methods: {
          RestartUnit: {
            out: "o",
            run: (name) => {
              this.log.push(`restart ${name}`);
              setTimeout(async () => {
                Object.assign(this.pulse, { ready: this.pulse.bus + 1, connected: true, output: this.pulse.works });
                await s.own(PULSE);
              }, 20);
              return [`${path}/job/1`];
            },
          },
        },
      },
    });
  }

  private serveContacts() {
    const s = this.session;
    const path = "/org/gnome/evolution/dataserver";
    s.serve(`${path}/SourceManager`, { "org.freedesktop.DBus.ObjectManager": {} });
    s.serve(`${path}/SourceManager/Source_1`, { [`${EDS}.Source`]: { props: () => ({ UID: text("system-address-book"), Data: text("[Data Source]\nDisplayName=Personal\nEnabled=true\n\n[Address Book]\nBackendName=local\n") }) } });
    const book = `${path}/AddressBook/1`;
    let revision = 1;
    const changed = () => (revision++, s.changed(book, `${EDS}.AddressBook`, ["Revision"]));
    s.serve(`${path}/AddressBookFactory`, { [`${EDS}.AddressBookFactory`]: { methods: { OpenAddressBook: { out: "ss", run: () => [book, `${EDS}.AddressBook10`] } } } });
    const uid = (vcard: string) => /^UID:(.*)$/m.exec(vcard)?.[1]?.trim();
    s.serve(book, {
      [`${EDS}.AddressBook`]: {
        props: () => ({ Revision: text(String(revision)), Writable: v("b", true) }),
        methods: {
          Open: { out: "as", run: () => [[]] },
          GetContactList: { out: "as", run: () => [[...this.cards.values()]] },
          CreateContacts: {
            out: "as",
            run: (cards) => {
              const ids = (cards as string[]).map((c) => {
                const id = `sim-${this.next++}`;
                this.cards.set(id, c.replace("END:VCARD", `UID:${id}\r\nEND:VCARD`));
                return id;
              });
              changed();
              return [ids];
            },
          },
          ModifyContacts: { run: (cards) => ((cards as string[]).forEach((c) => this.cards.set(uid(c)!, c)), changed()) },
          RemoveContacts: { run: (ids) => ((ids as string[]).forEach((id) => this.cards.delete(id)), changed()) },
        },
      },
    });
  }

  private serveInput() {
    const s = this.session;
    const IFACE = "org.fcitx.Fcitx.InputContext1";
    const path = "/org/freedesktop/portal/inputcontext/1";
    // as fcitx does: after its answer to the key
    const show = () => void setTimeout(draw, 2);
    const draw = () => {
      const words = PINYIN[this.buffer] ?? (this.buffer ? [this.buffer] : []);
      const line = this.buffer ? [[this.buffer, 0]] : [];
      s.emit(path, IFACE, "UpdateClientSideUI", "a(si)ia(si)a(si)a(ss)iibb", [line, this.buffer.length, [], [], words.map((w, i) => [`${i + 1} `, w]), words.length ? 0 : -1, 0, false, words.length > 4]);
    };
    const commit = (word: string) => {
      s.emit(path, IFACE, "CommitString", "s", [word]);
      this.buffer = "";
      show();
    };
    s.serve("/org/freedesktop/portal/inputmethod", { "org.fcitx.Fcitx.InputMethod1": { methods: { CreateInputContext: { out: "oay", run: () => [path, Buffer.alloc(16)] } } } });
    s.serve(path, {
      [IFACE]: {
        methods: {
          SetCapability: { run: () => {} },
          FocusIn: { run: () => {} },
          FocusOut: { run: () => {} },
          Reset: { run: () => ((this.buffer = ""), show()) },
          SelectCandidate: { run: (i) => commit((PINYIN[this.buffer] ?? [this.buffer])[Number(i)] ?? "") },
          NextPage: { run: () => {} },
          PrevPage: { run: () => {} },
          ProcessKeyEvent: {
            out: "b",
            run: (sym, _code, _state, release) => {
              if (release) return [false];
              const key = Number(sym);
              if (key === 0xff31) {
                this.chinese = !this.chinese;
                s.emit(path, IFACE, "CurrentIM", "sss", this.chinese ? ["Pinyin", "pinyin", "zh_CN"] : ["Keyboard", "keyboard-us", "en"]);
                return [true];
              }
              if (!this.chinese) return [false];
              if (key >= 0x61 && key <= 0x7a) return (this.buffer += String.fromCharCode(key)), show(), [true];
              if (!this.buffer) return [false];
              if (key === 0xff08) this.buffer = this.buffer.slice(0, -1), show();
              else if (key === 0x20) commit((PINYIN[this.buffer] ?? [this.buffer])[0]!);
              else if (key === 0xff0d) commit(this.buffer);
              else if (key >= 0x31 && key <= 0x35) commit((PINYIN[this.buffer] ?? [this.buffer])[key - 0x31] ?? this.buffer);
              else return [false];
              return [true];
            },
          },
        },
      },
    });
  }

  /** One command of the CLI. */
  async command(words: string[]): Promise<string> {
    const [name = "", ...rest] = words;
    const on = rest[0] !== "off";
    switch (name) {
      case "call": this.ring(rest[0] ?? ""); break;
      case "answer": this.answer(); break;
      case "hang": this.hang(); break;
      case "text": this.receive(rest[0]!, rest.slice(1).join(" ")); break;
      case "fail": this.failing = Number(rest[0] ?? 1); break;
      case "signal": this.signal(Number(rest[0])); break;
      case "sim": case "radio": case "network": this.set(name, on); break;
      case "service": await this.service(on); break;
      case "book": await this.book(on); break;
      case "desktop": await this.desktopAnew(); break;
      case "tap": this.tap([...this.notices.keys()].pop() ?? 0, rest[0]); break;
      case "notices": return JSON.stringify([...this.notices.values()], null, 1);
      case "log": return this.log.join("\n");
      default: return `no command ${name}`;
    }
    return "ok";
  }
}

const card = (c: { uid: string; name: string; numbers: [string, string][] }) =>
  ["BEGIN:VCARD", "VERSION:3.0", `UID:${c.uid}`, `FN:${c.name}`, ...c.numbers.map(([number, kind]) => `TEL;TYPE=${kind}:${number}`), "END:VCARD"].join("\r\n");

// ---- invented people, their texts and calls -------------------------------------------

const PEOPLE = { mina: "+8613800000001", leo: "+8613800000002", lin: "+8613800000003", ada: "+8613800000004", shop: "+861055550100", bank: "95000", unknown: "+8613800000009" };
export const CONTACTS: NonNullable<SimOptions["contacts"]> = [
  { uid: "sim-ada", name: "Ada Winter", numbers: [["138 0000 0004", "CELL"]] },
  { uid: "sim-shop", name: "Corner Bakery", numbers: [["010 5555 0100", "WORK"]] },
  { uid: "sim-leo", name: "Leo Fischer", numbers: [["+86 138 0000 0002", "CELL"], ["010 5555 0102", "HOME"]] },
  { uid: "sim-mina", name: "Mina Park", numbers: [["13800000001", "CELL"]] },
  { uid: "sim-lin", name: "林小满", numbers: [["13800000003", "CELL"]] },
];

/** Texts and calls to look at, written as the two apps write them. */
export function seed(home: string) {
  const now = Math.floor(Date.now() / 1000);
  const [minute, hour, day] = [60, 3600, 86400];
  const history = new History(join(home, ".purple", "chatty", "db", "chatty-history.db"));
  const say = (number: string, lines: [ago: number, out: boolean, text: string, failed?: boolean][]) => {
    let thread = history.open(number);
    for (const [ago, out, text, failed] of lines) {
      if (!out) thread = history.receive(number, text, now - ago)?.thread ?? thread;
      else history.settle(history.compose(thread, text, now - ago).id, !failed);
    }
    return thread;
  };
  const read = (thread: number) => void history.read(thread);
  read(say(PEOPLE.bank, [[9 * day, false, "Your card ending 0000 was used for 12.50 at CORNER BAKERY."], [2 * day, false, "Your statement for this month is ready. Reply STOP to end these messages."]]));
  read(say(PEOPLE.shop, [[3 * day, false, "Your order 00417 is ready for pickup until 18:00."], [3 * day - hour, true, "Thanks, I'll be there at five."]]));
  read(say(PEOPLE.ada, [[day + 3 * hour, true, "Did the parcel arrive?"], [day + 2 * hour, false, "Yes, this morning. The box was a bit dented but everything inside is fine."], [day + hour, true, "Great, call you tomorrow", true]]));
  say(PEOPLE.lin, [[5 * hour, true, "周六的票买好了吗？"], [4 * hour, false, "买好了，下午三点那场，座位在第六排。"], [4 * hour - 4 * minute, false, "晚上一起吃饭？"]]);
  read(say(PEOPLE.leo, [
    [2 * day, false, "Hey, are you still up for the ride on Sunday?"], [2 * day - 5 * minute, true, "Yes! What time?"], [2 * day - 6 * minute, false, "Nine at the north gate. Bring a jacket, it gets cold by the river."],
    [2 * day - 9 * minute, true, "Will do"], [50 * minute, false, "Change of plan: rain until noon, so we start at one instead. Same place."], [46 * minute, true, "One works better for me anyway. Should I bring the pump?"], [44 * minute, false, "Please do 👍"],
  ]));
  say(PEOPLE.mina, [[3 * hour, true, "Here is the address: 12 Harbour Road, third floor"], [6 * minute, false, "Got it, thanks!"], [5 * minute, false, "I'm on the tram, there in about ten minutes. Can you let me in?"]]);
  const draft = history.open(PEOPLE.unknown);
  history.receive(PEOPLE.unknown, "Hi, is the bike still for sale?", now - 26 * hour);
  read(draft);
  history.draft(draft, "Yes, it is. Do you want to");
  history.close();

  const records = new Records(join(home, ".local", "share", "calls", "records.db"));
  const call = (number: string, ago: number, incoming: boolean, talked: number) => {
    const at = (now - ago) * 1000;
    const id = records.begin(number, incoming, at);
    if (talked) records.answered(id, at + 8000);
    records.end(id, at + 8000 + talked * 1000);
  };
  call(PEOPLE.shop, 6 * day, false, 95);
  call(PEOPLE.unknown, 2 * day, true, 0);
  call(PEOPLE.ada, day + 2 * hour, false, 0);
  call(PEOPLE.lin, day, true, 1325);
  call(PEOPLE.leo, 7 * hour, false, 214);
  call(PEOPLE.mina, 2 * hour, true, 0);
  call(PEOPLE.mina, 2 * hour - 3 * minute, true, 0);
  call(PEOPLE.mina, 100 * minute, false, 42);
  call(PEOPLE.leo, 30 * minute, true, 0);
  records.close();
}

// ---- the command --------------------------------------------------------------------------

if (import.meta.main) {
  const socket = process.env.PHONE_SIM ?? join(tmpdir(), "phone-sim.sock");
  const args = process.argv.slice(2);
  if (args.length && args[0] !== "--home") {
    let answer = "";
    await new Promise<void>((resolve, reject) => {
      Bun.connect({ unix: socket, socket: { open: (s) => void s.write(`${JSON.stringify(args)}\n`), data: (_, chunk) => void (answer += chunk), close: () => resolve(), connectError: (_, error) => reject(error) } }).catch(reject);
    });
    console.log(answer);
  } else {
    if (!dbusDaemon()) throw new Error("dbus-daemon is not on PATH, and DBUS_DAEMON is not set");
    const dir = mkdtempSync(join(tmpdir(), "phone-sim-"));
    const home = args[1];
    if (home && !existsSync(join(home, ".purple"))) mkdirSync(home, { recursive: true }), seed(home);
    const sim = new PhoneSim({ answers: 2500 });
    await sim.start(dir);
    rmSync(socket, { force: true });
    Bun.listen({ unix: socket, socket: { data: (s, chunk) => void sim.command(JSON.parse(chunk.toString()) as string[]).then((answer) => (s.write(answer), s.end())) } });
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => (sim.stop(), rmSync(dir, { recursive: true, force: true }), rmSync(socket, { force: true }), process.exit(0)));
    console.log(`export DBUS_SESSION_BUS_ADDRESS='${sim.addresses.session}' DBUS_SYSTEM_BUS_ADDRESS='${sim.addresses.system}'`);
  }
}
