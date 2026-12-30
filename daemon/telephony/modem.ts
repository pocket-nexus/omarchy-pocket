// The phone's modem through ModemManager's D-Bus interface: the line's state,
// texts and calls. On the f9900 its own f9900-modem-manager answers under
// that name; what it does otherwise than ModemManager is handled here:
//
//   a text it could not send stays "sending": the call's error tells
//   a text it received lives in its memory alone, until Delete
//   a call's number may come after the call
//   a call that ended goes away by itself, 15 s later
import type { PhoneLine } from "../protocol.ts";
import { type Bus, plain, type Props, Variant } from "./bus.ts";

const NAME = "org.freedesktop.ModemManager1";
const ROOT = "/org/freedesktop/ModemManager1";
const MODEM = `${NAME}.Modem`;
const VOICE = `${MODEM}.Voice`;
const MESSAGING = `${MODEM}.Messaging`;
const GPP = `${MODEM}.Modem3gpp`;
const USSD = `${GPP}.Ussd`;
const SMS = `${NAME}.Sms`;
const CALL = `${NAME}.Call`;
const SIM = `${NAME}.Sim`;

/** MMModemState */
const STATE = { failed: -1, locked: 2, disabled: 3, enabling: 5, enabled: 6, registered: 8 };
const SIM_MISSING = 2;
/** MMModemLock: none, and what still asks for a code */
const UNLOCKED = new Set([0, 1, 3, 5]);
/** MMCallState */
export const CALL_STATE = { unknown: 0, dialing: 1, ringingOut: 2, ringingIn: 3, active: 4, held: 5, waiting: 6, terminated: 7 } as const;
/** seconds the modem has to take one text, and to dial */
const SEND_S = 120;
const DIAL_S = 30;

export interface ModemCall {
  path: string;
  number: string;
  incoming: boolean;
  /** MMCallState */
  state: number;
}

export interface ReceivedSms {
  path: string;
  number: string;
  text: string;
  /** seconds since 1970 */
  time: number;
}

export interface ModemEvents {
  line(): void;
  call(call: ModemCall): void;
  callGone(path: string): void;
  /** Keeps a text; the modem forgets it once this resolves. */
  sms(sms: ReceivedSms): Promise<void> | void;
}

export class Modem {
  /** "" while ModemManager has none */
  private path = "";
  private owner = "";
  private modem: Props = {};
  private gpp: Props = {};
  private sim: Props = {};
  private readonly calls = new Map<string, ModemCall>();
  /** texts being stored: a signal and the list may both name one */
  private readonly taking = new Set<string>();

  constructor(private readonly bus: Bus, private readonly events: ModemEvents, private readonly log: (...parts: unknown[]) => void) {}

  /** Done once the calls that are there are told. */
  async start() {
    const under = ROOT;
    await this.bus.on({ sender: NAME, under, interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged" }, ({ path, body }) => {
      const [iface, changed] = [String(body[0]), plain(body[1]) as Props];
      if (path === this.path) {
        if (iface === MODEM) {
          Object.assign(this.modem, changed);
          if (changed.Sim) void this.readSim();
        } else if (iface === GPP) Object.assign(this.gpp, changed);
        else return;
        this.events.line();
      } else if (iface === SIM && path === this.modem.Sim) {
        Object.assign(this.sim, changed);
        this.events.line();
      } else if (iface === CALL) this.callChanged(path, changed);
      else if (iface === SMS && changed.State === 3) void this.take(path);
    });
    await this.bus.on({ sender: NAME, under, interface: VOICE }, ({ path, member, body }) => {
      if (path !== this.path) return;
      if (member === "CallAdded") void this.addCall(String(body[0]));
      else if (member === "CallDeleted") this.dropCall(String(body[0]));
    });
    await this.bus.on({ sender: NAME, under, interface: MESSAGING, member: "Added" }, ({ path, body }) => {
      if (path === this.path && body[1] === true) void this.take(String(body[0]));
    });
    await this.bus.on({ sender: NAME, path: ROOT, interface: "org.freedesktop.DBus.ObjectManager" }, ({ body }) => {
      // a modem came or went: SIMs swapped, the service started anew
      if (String(body[0]).startsWith(`${ROOT}/Modem/`)) void this.find();
    });
    await this.bus.watchName(NAME, (owner) => {
      this.owner = owner;
      if (owner) return this.find();
      this.lost();
    });
  }

  private lost() {
    this.path = "";
    this.modem = {};
    this.gpp = {};
    this.sim = {};
    for (const path of [...this.calls.keys()]) this.dropCall(path);
    this.events.line();
  }

  /** The first modem, its state, and what waits on it: calls, and texts that came while nobody listened. */
  private async find() {
    let objects: Record<string, Record<string, Props>>;
    try {
      [objects] = (await this.bus.call(NAME, ROOT, "org.freedesktop.DBus.ObjectManager", "GetManagedObjects")) as [Record<string, Record<string, Props>>];
    } catch (error) {
      this.log("modem:", error instanceof Error ? error.message : error);
      return this.lost();
    }
    const modems = Object.entries(objects).filter(([, ifaces]) => MODEM in ifaces).sort(([a], [b]) => a.localeCompare(b));
    // of two SIMs' modems the one with a SIM
    const [path, ifaces] = modems.find(([, i]) => Number(i[MODEM]!.State) > STATE.locked) ?? modems[0] ?? ["", {}];
    if (!path) return this.lost();
    this.path = path;
    this.modem = ifaces[MODEM] ?? {};
    this.gpp = ifaces[GPP] ?? {};
    await this.readSim();
    this.events.line();
    const [[calls], [texts]] = (await Promise.all([
      this.bus.call(NAME, path, VOICE, "ListCalls").catch(() => [[]]),
      this.bus.call(NAME, path, MESSAGING, "List").catch(() => [[]]),
    ])) as [[string[]], [string[]]];
    for (const known of [...this.calls.keys()]) if (!calls.includes(known)) this.dropCall(known);
    for (const call of calls) await this.addCall(call);
    for (const text of texts) await this.take(text);
  }

  private async readSim() {
    const path = String(this.modem.Sim ?? "/");
    this.sim = path === "/" || path === "" ? {} : await this.bus.props(NAME, path, SIM).catch(() => ({}));
  }

  /** What the line can do now. */
  line(): PhoneLine {
    const state = Number(this.modem.State ?? 0);
    const signal = Number((this.modem.SignalQuality as unknown[] | undefined)?.[0] ?? 0);
    const base = { signal, operator: String(this.gpp.OperatorName ?? this.sim.OperatorName ?? ""), number: String((this.modem.OwnNumbers as string[] | undefined)?.[0] ?? "") };
    const status = ((): PhoneLine["status"] => {
      if (!this.owner) return "no-service";
      if (!this.path) return "no-modem";
      const lock = Number(this.modem.UnlockRequired ?? 0);
      if (state === STATE.failed) return Number(this.modem.StateFailedReason) === SIM_MISSING ? "no-sim" : "no-modem";
      if (state === STATE.locked || !UNLOCKED.has(lock)) return "locked";
      if (this.sim.Active === false || !this.modem.Sim || this.modem.Sim === "/") return "no-sim";
      if (state <= STATE.enabling) return state >= STATE.disabled ? "off" : "searching";
      return state >= STATE.registered ? "ready" : "searching";
    })();
    return { status, ...base };
  }

  /** The SIM's own network: 46000 and the like, or its IMSI, which begins the same way. */
  home = () => String(this.sim.OperatorIdentifier || this.sim.Imsi || this.gpp.OperatorCode || "");
  imei = () => String(this.modem.EquipmentIdentifier ?? "");

  /** Numbers that go through without a SIM. */
  emergencyNumbers(): string[] {
    const own = (this.sim.EmergencyNumbers as string[] | undefined) ?? [];
    return [...new Set([...own, "112", "911"])];
  }

  // ---- calls ---------------------------------------------------------------

  private async addCall(path: string) {
    if (this.calls.has(path)) return;
    const props = await this.bus.props(NAME, path, CALL).catch(() => null);
    if (!props || this.calls.has(path)) return;
    const call: ModemCall = { path, number: String(props.Number ?? ""), incoming: Number(props.Direction) === 1, state: Number(props.State ?? 0) };
    // one that is over is nothing to show
    if (call.state === CALL_STATE.terminated) return;
    this.calls.set(path, call);
    this.events.call({ ...call });
  }

  private callChanged(path: string, changed: Props) {
    const call = this.calls.get(path);
    // its first signal may come before CallAdded was answered
    if (!call) return void this.addCall(path);
    if (changed.Number !== undefined) call.number = String(changed.Number);
    if (changed.State !== undefined) call.state = Number(changed.State);
    if (call.state === CALL_STATE.terminated) return this.dropCall(path);
    this.events.call({ ...call });
  }

  private dropCall(path: string) {
    if (this.calls.delete(path)) this.events.callGone(path);
  }

  async dial(number: string): Promise<string> {
    const [path] = (await this.voice("CreateCall", "a{sv}", [{ number: new Variant("s", number) }])) as [string];
    await this.addCall(path);
    try {
      await this.bus.call(NAME, path, CALL, "Start", "", [], DIAL_S);
    } catch (error) {
      this.dropCall(path);
      throw error;
    }
    return path;
  }

  accept = (path: string) => this.bus.call(NAME, path, CALL, "Accept");
  hangup = (path: string) => this.bus.call(NAME, path, CALL, "Hangup");
  dtmf = (path: string, tones: string) => this.bus.call(NAME, path, CALL, "SendDtmf", "s", [tones]);
  /** Of two calls the one held and the one talked to change places; a waiting one is taken. */
  swap = () => this.voice("HoldAndAccept");

  private voice(member: string, signature = "", body: unknown[] = []) {
    if (!this.path) throw new Error("The modem is not there");
    return this.bus.call(NAME, this.path, VOICE, member, signature, body);
  }

  // ---- texts ---------------------------------------------------------------

  /** Sends one message; resolves once the network took it. */
  async send(number: string, text: string) {
    if (!this.path) throw new Error("The modem is not there");
    const [path] = (await this.bus.call(NAME, this.path, MESSAGING, "Create", "a{sv}", [{ number: new Variant("s", number), text: new Variant("s", text) }])) as [string];
    try {
      await this.bus.call(NAME, path, SMS, "Send", "", [], SEND_S);
    } finally {
      this.forget(path);
    }
  }

  /** Stores a text the modem received, and then has the modem forget it. */
  private async take(path: string) {
    if (this.taking.has(path)) return;
    this.taking.add(path);
    try {
      const props = await this.bus.props(NAME, path, SMS);
      // received, whole, and a message rather than a report on one sent
      if (Number(props.State) !== 3 || Number(props.PduType ?? 1) === 3) return;
      const at = Date.parse(String(props.Timestamp ?? "").replace(/([+-]\d\d)$/, "$1:00"));
      await this.events.sms({ path, number: String(props.Number ?? ""), text: String(props.Text ?? ""), time: Math.floor((Number.isFinite(at) && at > 0 ? at : Date.now()) / 1000) });
      this.forget(path);
    } catch (error) {
      // it stays with the modem, and is looked for again when the daemon starts
      this.log("text not stored:", error instanceof Error ? error.message : error);
    } finally {
      this.taking.delete(path);
    }
  }

  private forget(path: string) {
    if (this.path) void this.bus.call(NAME, this.path, MESSAGING, "Delete", "o", [path]).catch(() => {});
  }

  // ---- the network's own services ----------------------------------------------

  /** A code like *100#: the network's answer. */
  async ussd(code: string, again = false): Promise<string> {
    if (!this.path) throw new Error("The modem is not there");
    const [answer] = (await this.bus.call(NAME, this.path, USSD, again ? "Respond" : "Initiate", "s", [code], 60)) as [string];
    return answer;
  }
  ussdEnd = () => (this.path ? this.bus.call(NAME, this.path, USSD, "Cancel").catch(() => []) : []);
}
