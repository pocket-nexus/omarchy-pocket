// Phone's and Messages' data in the shell: the daemon's PhoneState and
// contacts (daemon/telephony), names and numbers as one reads them, and the
// clock's words for when something was. Both apps and the call screen
// (stage/call.tsx) read these signals; every change is asked of the daemon.
import { createEffect, createMemo, createRoot, createSignal, untrack } from "solid-js";
import { after } from "@pocketjs/framework/clock";
import { connected, onEvent, request, run } from "../bridge.ts";
import { F9900 } from "../screen.ts";
import { toast } from "../stage/toasts.tsx";
import type { Call, Contact, Dialled, PhoneState, RequestBody, Ussd } from "../../../daemon/protocol.ts";
import { looksDialable, numberKey, prettyNumber } from "../../../daemon/telephony/numbers.ts";
import { ICON } from "./icons.ts";

const [phone, setPhone] = createSignal<PhoneState | null>(null);
const AWAY = "Omarchy's service does not answer";
/** why the daemon does not answer, "" while it does */
const [silent, setSilent] = createSignal("");
const [contacts, setContacts] = createSignal<Contact[]>([]);
export { contacts, phone };

export const failed = (title: string) => (error: unknown) => toast({ icon: ICON.error, title, body: String(error).replace(/^(Error: )+/, ""), tone: "error" });

export const line = () => phone()?.line ?? null;
export const country = () => phone()?.country ?? "CN";
/** The calls that go on, and one that has just ended. */
export const calls = (): Call[] => phone()?.calls ?? [];
export const going = () => calls().filter((c) => c.state !== "ended");

const names = createRoot(() => createMemo(() => new Map(contacts().flatMap((c) => c.numbers.map((n) => [numberKey(n.number, country()), c.name] as const)))));
/** The contact's name for a number, "" for none. */
export const nameOf = (number: string) => (number ? (names().get(numberKey(number, country())) ?? "") : "");
export const pretty = (number: string) => (number ? prettyNumber(number, country()) : "Unknown number");
export const label = (number: string) => nameOf(number) || pretty(number);
export const contactOf = (number: string) => contacts().find((c) => c.numbers.some((n) => numberKey(n.number, country()) === numberKey(number, country())));

/** What stands in the way of a call or a text, for the line over the lists; null when nothing does. */
export function trouble(): { icon: string; text: string; bad: boolean } | null {
  if (silent()) return { icon: ICON.error, text: silent(), bad: true };
  switch (line()?.status) {
    case "no-service": return { icon: ICON.error, text: "The modem service is not running", bad: true };
    case "no-modem": return { icon: ICON.error, text: "The modem does not answer", bad: true };
    case "no-sim": return { icon: ICON.simOff, text: "No SIM card. Emergency calls only", bad: true };
    case "locked": return { icon: ICON.lock, text: "The SIM card is locked", bad: true };
    case "off": return { icon: ICON.plane, text: "The modem is off", bad: false };
    case "searching": return { icon: ICON.noSignal, text: "No network", bad: false };
    default: return null;
  }
}

/** Why there is no address book to read or to write to, "" when there is one. */
export const contactsOff = () => phone()?.problem.contacts ?? "";
export function loadContacts(): Promise<void> {
  return request<Contact[]>({ method: "contacts" }).then((list) => void setContacts(list), () => {});
}

if (F9900) {
  const start = () => {
    request<PhoneState>({ method: "phone" }).then((state) => {
      setPhone(state);
      setSilent("");
    }, (error) => setSilent(String(error).replace(/^(Error: )+/, "")));
    void loadContacts();
  };
  onEvent((event) => {
    if (event.event === "hello") start();
    else if (event.event === "phone") {
      setPhone(event.phone);
      setSilent("");
    } else if (event.event === "contacts") void loadContacts();
  });
  if (connected) after(3, () => !phone() && !silent() && setSilent(AWAY));
  else setSilent(AWAY);
}

/** seconds between looks at whether the daemon is there, and what it has to answer */
const [LOOK, PATIENCE] = [6, 3];
/** While `shown`, a daemon that went away is noticed: it says nothing as it goes. */
export function watchDaemon(shown: () => boolean) {
  let running = false;
  let waiting = false;
  onEvent((event) => event.event === "hello" && (waiting = false));
  const look = () => {
    running = untrack(shown);
    if (!running) return;
    if (!waiting) {
      waiting = true;
      request<PhoneState>({ method: "phone" }).then((state) => ((waiting = false), setPhone(state), setSilent("")), () => (waiting = false));
      after(PATIENCE, () => waiting && setSilent(AWAY));
    }
    after(LOOK, look);
  };
  createRoot(() => createEffect(() => shown() && !running && look()));
}

/** Whether something of the daemon's is to be read again: runs `load` now and at each such event. */
export function follow(events: string[], load: (event?: { thread?: number }) => void) {
  onEvent((event) => {
    if (event.event === "hello" || events.includes(event.event)) load(event as { thread?: number });
  });
}

// ---- when -------------------------------------------------------------------------

const [today, setToday] = createSignal(0);
const day = (ms: number) => {
  const d = new Date(ms);
  return Math.round(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86400_000);
};
if (F9900) {
  const tick = () => {
    setToday(day(Date.now()));
    after(20, tick);
  };
  tick();
}
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");

export const clockTime = (seconds: number) => {
  const d = new Date(seconds * 1000);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};
/** The day of `seconds` (since 1970) as one says it. */
export function dayName(seconds: number): string {
  const d = new Date(seconds * 1000);
  const ago = today() - day(seconds * 1000);
  if (ago <= 0) return "Today";
  if (ago === 1) return "Yesterday";
  if (ago < 7) return WEEKDAYS[d.getDay()]!;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${new Date().getFullYear() === d.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
}
/** In a list: the time today, the day before that. */
export const whenShort = (seconds: number) => (!seconds ? "" : today() - day(seconds * 1000) <= 0 ? clockTime(seconds) : dayName(seconds));

/** 0:42, 1:02:03 */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

const [now, setNow] = createSignal(Date.now());
/** the second hand runs while there is a call */
if (F9900) {
  let running = false;
  const tick = () => {
    setNow(Date.now());
    if (calls().length) after(0.25, tick);
    else running = false;
  };
  createRoot(() =>
    createEffect(() => {
      if (!calls().length || running) return;
      running = true;
      tick();
    }),
  );
}
/** How long a call has been talked on. */
export const talked = (call: Call) => duration(((call.until || now()) - (call.since || call.until || now())) / 1000);

// ---- what both apps do ----------------------------------------------------------------

/** What the daemon has to do now or not at all. */
export function askNow<T>(body: RequestBody): Promise<T> {
  return untrack(silent) ? Promise.reject(new Error(untrack(silent))) : request<T>(body);
}

/** Calls a number, or asks the network; `told` has what it said, `not` runs when it did not come to a call. */
export function dial(number: string, told: (ussd: Ussd) => void = () => {}, not = () => {}) {
  askNow<Dialled>({ method: "callDial", number, asked: Date.now() }).then(
    (answer) => "ussd" in answer && told(answer.ussd),
    (error) => (not(), failed("Not called")(error)),
  );
}

export const quoted = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
export function copy(text: string, what: string) {
  run(`printf %s ${quoted(text)} | wl-copy`).then((r) => (r.code === 0 ? toast({ icon: ICON.copy, title: `${what} copied`, body: "", tone: "info" }, 1.8) : failed("Not copied")(r.stderr.trim() || "wl-copy failed")), failed("Not copied"));
}
export function paste(into: (text: string) => void) {
  run("wl-paste --no-newline --type text").then((r) => (r.code === 0 && r.stdout ? into(r.stdout) : toast({ icon: ICON.info, title: "Nothing to paste", body: "", tone: "info" }, 1.8)), failed("Not pasted"));
}

export { looksDialable };
