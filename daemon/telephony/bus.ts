// D-Bus as the telephony modules use it: calls by name, values without their
// variants, and signals by rule. dbus-next's proxies introspect an object
// first; the services here (ModemManager, fcitx5, evolution-data-server) have
// a fixed interface, and their objects come and go.
import dbus from "dbus-next";

const { Message, Variant, MessageType } = dbus;
const PROPERTIES = "org.freedesktop.DBus.Properties";
const MANAGER = "org.freedesktop.DBus.ObjectManager";
export { Variant };

/** seconds a service has to answer, unless the call says otherwise */
const ANSWER = 25;

/** A value out of its variants, all the way down. */
export function plain(value: unknown): unknown {
  if (value instanceof Variant) return plain(value.value);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object" && !Buffer.isBuffer(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

export type Props = Record<string, unknown>;

export interface Signal {
  path: string;
  interface: string;
  member: string;
  body: unknown[];
}

/** What an object of ours answers: its properties, each in its variant, and
 *  its methods by name; `out` is the signature of what `run` returns. */
export interface Served {
  props?: () => Record<string, InstanceType<typeof Variant>>;
  methods?: Record<string, { out?: string; run(...args: unknown[]): unknown[] | void | Promise<unknown[] | void> }>;
}
type Objects = Map<string, Record<string, Served>>;

type Handler = (signal: Signal) => void;
interface Rule {
  sender?: string;
  path?: string;
  under?: string;
  interface?: string;
  member?: string;
}

/** A connection to the session's or the system's bus, or to the one at `address`. */
export function connect(which: "session" | "system", address: string | undefined, failed: (error: Error) => void): Bus {
  const busAddress = address ?? (which === "system" ? (process.env.DBUS_SYSTEM_BUS_ADDRESS ?? "unix:path=/run/dbus/system_bus_socket") : (process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${process.env.XDG_RUNTIME_DIR ?? "/run/user/1000"}/bus`));
  // the user's own id, as everywhere; ANONYMOUS is the simulated phone's on a Mac, whose sockets carry none
  const raw = dbus.sessionBus({ busAddress, authMethods: ["EXTERNAL", "ANONYMOUS"] } as Parameters<typeof dbus.sessionBus>[0]);
  raw.on("error", failed);
  return new Bus(raw);
}

export class Bus {
  private rules: { rule: Rule; owner: string; handler: Handler }[] = [];

  /** objects of ours, by path and interface */
  private readonly served: Objects = new Map();

  constructor(readonly raw: ReturnType<typeof dbus.sessionBus>) {
    raw.addMethodHandler((msg: InstanceType<typeof Message>) => this.answer(msg));
    raw.on("message", (msg: InstanceType<typeof Message>) => {
      if (msg.type !== MessageType.SIGNAL) return;
      const signal: Signal = { path: msg.path ?? "", interface: msg.interface ?? "", member: msg.member ?? "", body: (msg.body ?? []) as unknown[] };
      for (const { rule, owner, handler } of [...this.rules]) {
        if (rule.sender && owner && msg.sender !== owner && msg.sender !== rule.sender) continue;
        if ((rule.path && rule.path !== signal.path) || (rule.under && signal.path !== rule.under && !signal.path.startsWith(`${rule.under}/`))) continue;
        if ((rule.interface && rule.interface !== signal.interface) || (rule.member && rule.member !== signal.member)) continue;
        handler(signal);
      }
    });
  }

  /** Calls a method; its answer's values, out of their variants. */
  async call(destination: string, path: string, iface: string, member: string, signature = "", body: unknown[] = [], seconds = ANSWER): Promise<unknown[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${member}: no answer from ${destination}`)), seconds * 1000);
    });
    try {
      const reply = await Promise.race([this.raw.call(new Message({ destination, path, interface: iface, member, signature, body })), late]);
      return ((reply?.body ?? []) as unknown[]).map(plain);
    } catch (error) {
      // dbus-next's DBusError has the service's own words in `text`
      const text = (error as { text?: string }).text;
      throw text ? Object.assign(new Error(text), { type: (error as { type?: string }).type }) : error;
    } finally {
      clearTimeout(timer);
    }
  }

  async props(destination: string, path: string, iface: string): Promise<Props> {
    return ((await this.call(destination, path, "org.freedesktop.DBus.Properties", "GetAll", "s", [iface]))[0] ?? {}) as Props;
  }

  /** Hears the signals a rule lets through. */
  async on(rule: Rule, handler: Handler): Promise<void> {
    const entry = { rule, owner: "", handler };
    this.rules.push(entry);
    // a signal carries its sender's number, not its name
    if (rule.sender && !rule.sender.startsWith("org.freedesktop.DBus")) await this.watchName(rule.sender, (owner) => (entry.owner = owner));
    const text = [
      "type='signal'", rule.sender && `sender='${rule.sender}'`, rule.path && `path='${rule.path}'`, rule.under && `path_namespace='${rule.under}'`,
      rule.interface && `interface='${rule.interface}'`, rule.member && `member='${rule.member}'`,
    ].filter(Boolean).join(",");
    await this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [text]);
  }

  /** Who has a name now ("" for nobody) and whenever that changes; done once `changed` is with the first. */
  async watchName(name: string, changed: (owner: string) => unknown): Promise<void> {
    const rule = { sender: "org.freedesktop.DBus", interface: "org.freedesktop.DBus", member: "NameOwnerChanged" };
    this.rules.push({ rule, owner: "", handler: ({ body }) => body[0] === name && changed(String(body[2])) });
    await this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [`type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${name}'`]);
    await changed(await this.owner(name));
  }

  async owner(name: string): Promise<string> {
    return this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetNameOwner", "s", [name]).then(([owner]) => String(owner), () => "");
  }

  // ---- objects of ours -------------------------------------------------------

  private answer(msg: InstanceType<typeof Message>): boolean {
    const path = msg.path ?? "";
    const object = this.served.get(path);
    if (!object) return false;
    const reply = (signature: string, body: unknown[]) => (this.raw.send(Message.newMethodReturn(msg, signature, body)), true);
    const [iface, member, body] = [msg.interface ?? "", msg.member ?? "", (msg.body ?? []) as unknown[]];
    if (iface === PROPERTIES) {
      const props = object[String(body[0])]?.props?.() ?? {};
      if (member === "GetAll") return reply("a{sv}", [props]);
      const value = props[String(body[1])];
      if (member === "Get" && value) return reply("v", [value]);
    }
    if (iface === MANAGER && member === "GetManagedObjects") {
      const under = [...this.served].filter(([p]) => p.startsWith(`${path}/`));
      return reply("a{oa{sa{sv}}}", [Object.fromEntries(under.map(([p, o]) => [p, this.facts(o)]))]);
    }
    const method = object[iface]?.methods?.[member];
    if (!method) return false;
    // its types have newError's arguments wrong
    const newError = Message.newError as unknown as (msg: unknown, name: string, text: string) => InstanceType<typeof Message>;
    const failed = (error: unknown) => this.raw.send(newError(msg, (error as { type?: string }).type ?? "org.freedesktop.DBus.Error.Failed", error instanceof Error ? error.message : String(error)));
    void (async () => method.run(...body.map(plain)))().then((values) => reply(method.out ?? "", values ?? []), failed);
    return true;
  }

  private facts = (object: Record<string, Served>) => Object.fromEntries(Object.entries(object).map(([iface, s]) => [iface, s.props?.() ?? {}]));

  /** Puts an object on the bus; `manager`: the ObjectManager above it that tells of it. */
  serve(path: string, object: Record<string, Served>, manager = "") {
    this.served.set(path, object);
    if (manager) this.emit(manager, MANAGER, "InterfacesAdded", "oa{sa{sv}}", [path, this.facts(object)]);
  }

  withdraw(path: string, manager = "") {
    const object = this.served.get(path);
    if (object && this.served.delete(path) && manager) this.emit(manager, MANAGER, "InterfacesRemoved", "oas", [path, Object.keys(object)]);
  }

  emit(path: string, iface: string, member: string, signature = "", body: unknown[] = []) {
    this.raw.send(Message.newSignal(path, iface, member, signature, body));
  }

  /** Tells that properties of an object of ours are now as its `props` says. */
  changed(path: string, iface: string, names: string[]) {
    const props = this.served.get(path)?.[iface]?.props?.() ?? {};
    this.emit(path, PROPERTIES, "PropertiesChanged", "sa{sv}as", [iface, Object.fromEntries(names.filter((n) => n in props).map((n) => [n, props[n]])), []]);
  }

  /** Takes a name, or waits for it behind the program that has it. */
  own = (name: string) => this.raw.requestName(name, 0);
}
