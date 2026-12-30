// Phone and Messages towards the phone's own desktop, Phosh. It knows the
// apps they replace by name, so the daemon answers under those names:
//
//   org.gnome.Calls        its calls as objects, which Phosh's lock screen
//                          shows, answers and hangs up, and by which it turns
//                          the display off at the ear; the emergency numbers
//                          its lock screen can call; Activate and Open, for
//                          a tel: link
//   sm.puri.Chatty         Activate and Open, for an sms: link; and with the
//                          name taken, D-Bus starts neither app by itself
//
// Its notifications are Phosh's too, and it is asked to keep the display and
// the session awake during a call.
import type { Call } from "../protocol.ts";
import { type Bus, type Served, Variant } from "./bus.ts";

const CALLS = "org.gnome.Calls";
const CALLS_PATH = "/org/gnome/Calls";
const CHATTY = "sm.puri.Chatty";
const CHATTY_PATH = "/sm/puri/Chatty";
const NOTIFY = ["org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications"] as const;
const SESSION = ["org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager"] as const;
/** GsmInhibitorFlag: logout, switching user, suspend, idle */
const AWAKE = 1 | 2 | 4 | 8;
/** CallsCallState, as Phosh reads it; a second call that knocks comes to it as one that rings */
const STATE: Record<Call["state"], number> = { active: 1, held: 2, dialing: 3, ringing: 3, incoming: 5, waiting: 5, ended: 7 };

/** Phosh reads a notification's body as Pango markup. */
const markup = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type AppName = "phone" | "messages";

export interface DesktopActions {
  accept(call: string): Promise<unknown>;
  hangup(call: string): Promise<unknown>;
  dtmf(call: string, tones: string): Promise<unknown>;
  emergency(): string[];
  dialEmergency(number: string): Promise<unknown>;
  /** A tel: or sms: link, or the app itself without one. */
  open(app: AppName, uri: string): void;
}

export interface NoticeOptions {
  app: AppName;
  title: string;
  body: string;
  category: string;
  /** what tapping it does, and its buttons */
  open(): void;
  actions?: { label: string; run(): void }[];
}

export class Desktop {
  /** a call's object, by the call's id */
  private readonly exported = new Map<string, { path: string; call: Call; label: string }>();
  private nextCall = 1;
  /** notifications of ours that are up, by what they are about */
  private readonly notices = new Map<string, { id: number; options: NoticeOptions }>();
  private cookie: Promise<number | null> | null = null;

  constructor(private readonly bus: Bus, private readonly actions: DesktopActions, private readonly log: (...parts: unknown[]) => void) {}

  async start() {
    const application = (app: AppName): Served => ({
      methods: {
        Activate: { run: () => this.actions.open(app, "") },
        Open: { run: (uris) => this.actions.open(app, (uris as string[])[0] ?? "") },
        ActivateAction: { run: () => this.actions.open(app, "") },
      },
    });
    this.bus.serve(CALLS_PATH, {
      "org.freedesktop.DBus.ObjectManager": {},
      "org.freedesktop.Application": application("phone"),
      "org.gnome.Calls.EmergencyCalls": {
        methods: {
          GetEmergencyContacts: { out: "a(ssia{sv})", run: () => [this.actions.emergency().map((number) => [number, number, 0, {}])] },
          CallEmergencyContact: { run: async (id) => void (await this.actions.dialEmergency(String(id))) },
        },
      },
    });
    this.bus.serve(CHATTY_PATH, { "org.freedesktop.Application": application("messages") });
    await this.bus.on({ sender: NOTIFY[0], path: NOTIFY[1], interface: NOTIFY[2] }, ({ member, body }) => {
      const entry = [...this.notices].find(([, n]) => n.id === body[0]);
      if (!entry) return;
      const [about, { options }] = entry;
      if (member === "NotificationClosed") this.notices.delete(about);
      else if (member === "ActionInvoked") {
        this.notices.delete(about);
        if (body[1] === "default") options.open();
        else options.actions?.[Number(body[1])]?.run();
      }
    });
    for (const name of [CALLS, CHATTY]) if ((await this.bus.own(name)) === 2) this.log(`${name} is still running: its name is taken once it stops`);
  }

  // ---- calls ----------------------------------------------------------------

  /** The calls as they are now; `label` is a caller as one reads it. */
  calls(calls: Call[], label: (call: Call) => string) {
    for (const [id, { path }] of [...this.exported]) {
      if (calls.some((c) => c.id === id && c.state !== "ended")) continue;
      // Phosh takes the call off the lock screen by its state, and the object by its removal
      this.exported.get(id)!.call.state = "ended";
      this.bus.changed(path, "org.gnome.Calls.Call", ["State"]);
      this.bus.withdraw(path, CALLS_PATH);
      this.exported.delete(id);
    }
    for (const call of calls) {
      if (call.state === "ended") continue;
      const known = this.exported.get(call.id);
      if (known) {
        const names = [STATE[known.call.state] !== STATE[call.state] && "State", known.call.number !== call.number && "Id", known.label !== label(call) && "DisplayName"].filter((n): n is string => !!n);
        known.call = { ...call };
        known.label = label(call);
        if (names.length) this.bus.changed(known.path, "org.gnome.Calls.Call", names);
        continue;
      }
      const entry = { path: `${CALLS_PATH}/Call/${this.nextCall++}`, call: { ...call }, label: label(call) };
      this.exported.set(call.id, entry);
      this.bus.serve(entry.path, {
        "org.gnome.Calls.Call": {
          props: () => ({
            Inbound: new Variant("b", entry.call.incoming),
            State: new Variant("u", STATE[entry.call.state]),
            Id: new Variant("s", entry.call.number),
            DisplayName: new Variant("s", entry.label),
            ImagePath: new Variant("s", ""),
            Protocol: new Variant("s", "tel"),
            Encrypted: new Variant("b", false),
            CanDtmf: new Variant("b", true),
          }),
          methods: {
            Accept: { run: async () => void (await this.actions.accept(call.id)) },
            Hangup: { run: async () => void (await this.actions.hangup(call.id)) },
            SendDtmf: { run: async (tones) => void (await this.actions.dtmf(call.id, String(tones))) },
          },
        },
      }, CALLS_PATH);
    }
    this.awake(this.exported.size > 0);
  }

  emergencyChanged() {
    this.bus.emit(CALLS_PATH, "org.gnome.Calls.EmergencyCalls", "EmergencyNumbersChanged");
  }

  private awake(on: boolean) {
    if (on === (this.cookie !== null)) return;
    if (on) {
      this.cookie = this.bus.call(...SESSION, "Inhibit", "susu", [CALLS, 0, "In a call", AWAKE]).then(([cookie]) => Number(cookie), () => null);
      return;
    }
    const held = this.cookie!;
    this.cookie = null;
    void held.then(async (cookie) => {
      if (cookie !== null) await this.bus.call(...SESSION, "Uninhibit", "u", [cookie]);
    }).catch(() => {});
  }

  // ---- notifications ------------------------------------------------------------

  /** Shows a notification; one about the same thing is replaced. */
  async notify(about: string, options: NoticeOptions) {
    const actions = ["default", "Open", ...(options.actions ?? []).flatMap((a, i) => [String(i), a.label])];
    const hints = { category: new Variant("s", options.category), "desktop-entry": new Variant("s", options.app === "phone" ? CALLS : CHATTY), urgency: new Variant("y", 1) };
    try {
      const [id] = (await this.bus.call(...NOTIFY, "Notify", "susssasa{sv}i", [options.app === "phone" ? "Phone" : "Messages", this.notices.get(about)?.id ?? 0, "", options.title, markup(options.body), actions, hints, -1])) as [number];
      this.notices.set(about, { id, options });
    } catch (error) {
      this.log("notification:", error instanceof Error ? error.message : error);
    }
  }

  close(about: string) {
    const notice = this.notices.get(about);
    if (!notice) return;
    this.notices.delete(about);
    void this.bus.call(...NOTIFY, "CloseNotification", "u", [notice.id]).catch(() => {});
  }
}
