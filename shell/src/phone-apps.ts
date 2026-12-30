// The phone's own apps on Omarchy's workspaces (the f9900). An app is a window
// of the phone's desktop, over the shell's, so no layout holds it: it only has
// a workspace, the one shown when it opened. As with any window in Omarchy
//
//   going to a workspace   shows what was in front there last, an app or the
//                          shell's own windows; the bare shell gives way to an app
//   an app coming forward  (from the menu, a call) goes to its workspace
//   an app closing         stays on the workspace, with the app used before it
//   SUPER + Shift + 1-5    takes the app in front along
//   a card over an app     (the menu, a panel) has the shell in front while it
//                          is up, and the app comes back after it, unless
//                          what the card did put something else in front
//
// phone-windows.ts wires this to the host program, which knows the windows
// (host/src/window/apps.rs). An app is its number there; 0 is the shell.

/** Seconds the desktop has to bring forward what was asked for. */
const SETTLE = 0.5;
/** Seconds after its start in which the shell hears of the apps that were open before. */
const KEPT = 5;

export interface Report {
  open: number[];
  /** what each is, by its desktop file's name */
  names: string[];
  /** null: neither an app nor the shell, as under the lock */
  front: number | null;
}

export interface Desk {
  /** the workspace shown */
  current(): number;
  go(ws: number): void;
  /** whether the shell has windows of its own on that workspace */
  own(ws: number): boolean;
  raise(app: number): void;
  later(seconds: number, then: () => void): void;
  /** `front` or `places` changed */
  changed(): void;
}

export class PhoneApps {
  /** each open app's workspace, in the order they opened */
  readonly places = new Map<number, number>();
  front = 0;
  /** how often something was asked to the front */
  raises = 0;
  /** apps by their last use, the latest last */
  private recent: number[] = [];
  /** what was in front on each workspace when it was last shown */
  private fore = new Map<number, number>();
  private asked: number | null = null;
  private last: Report | null = null;
  private names = new Map<number, string>();
  /** the app a card lies over, and `raises` as the card came up */
  private under: { app: number; raises: number } | null = null;

  /** `kept`: name and workspace of the apps that were open when the shell last ran */
  constructor(private desk: Desk, private kept: [string, number][] = []) {
    // an app that opens later is a new one
    if (kept.length) desk.later(KEPT, () => (this.kept = []));
  }

  /** What the desktop says is open and in front. */
  report(report: Report) {
    this.last = report;
    const open = new Set(report.open);
    for (const app of [...this.places.keys()]) if (!open.has(app)) this.places.delete(app);
    this.names = new Map(report.open.map((app, i) => [app, report.names[i] ?? ""]));
    for (const app of report.open) if (!this.places.has(app)) this.places.set(app, this.placeOf(app));
    this.recent = this.recent.filter((app) => open.has(app));
    if (this.front && !open.has(this.front)) {
      // the desktop brings any other app forward, from whichever workspace
      this.front = 0;
      this.show();
    } else if (report.front !== null && (this.asked === null || this.asked === report.front)) {
      this.asked = null;
      this.arrive(report.front);
    }
    this.desk.changed();
  }

  /** Brings forward what the current workspace shows. */
  show() {
    const ws = this.desk.current();
    if (this.fore.get(ws) === 0 && this.desk.own(ws)) return this.raise(0);
    const here = this.recent.filter((app) => this.places.get(app) === ws);
    this.raise(here.at(-1) ?? this.on(ws).at(-1) ?? 0);
  }

  /** The current workspace's next app, and the shell's own windows there after the last. */
  next() {
    const ws = this.desk.current();
    const here = this.desk.own(ws) ? [...this.on(ws), 0] : this.on(ws);
    const at = here.indexOf(this.front);
    if (at < 0) this.show();
    else this.raise(here[(at + 1) % here.length]!);
  }

  /** Brings an app forward, or the shell (0). */
  raise(app: number) {
    const turn = ++this.raises;
    this.asked = app;
    this.desk.raise(app);
    // until it is there, a report is about what was asked before
    this.desk.later(SETTLE, () => {
      if (turn !== this.raises || this.asked === null) return;
      this.asked = null;
      if (this.last) this.report(this.last);
    });
  }

  /** Takes the app in front to workspace `ws`, and goes there with it. */
  carry(ws: number) {
    if (!this.places.has(this.front) || ws === this.places.get(this.front)) return;
    this.places.set(this.front, ws);
    this.fore.set(ws, this.front);
    this.desk.go(ws);
    this.desk.changed();
  }

  /** A card of the shell's came up. */
  cover() {
    if (!this.front) return;
    const app = this.front;
    if (this.asked !== 0) this.raise(0);
    this.under = { app, raises: this.raises };
  }

  /** The card is gone: back to the app under it, if nothing went to the front since. */
  uncover() {
    const under = this.under;
    this.under = null;
    if (!under || under.raises !== this.raises || (this.front && this.front !== under.app)) return;
    if (this.places.get(under.app) === this.desk.current()) this.raise(under.app);
  }

  /** The shell has something to show in its own place: no way back from the card. */
  stay() {
    this.under = null;
  }

  /** A new window of the shell's: it is in front, as any new window is. */
  opened() {
    this.under = null;
    this.fore.set(this.desk.current(), 0);
    if (this.front) this.raise(0);
  }

  /** The open apps' names and workspaces, for `kept`. */
  keep(): [string, number][] {
    return [...[...this.places].map(([app, ws]): [string, number] => [this.names.get(app) ?? "", ws]), ...this.kept];
  }

  /** The apps on a workspace. */
  on(ws: number): number[] {
    return [...this.places].filter(([, place]) => place === ws).map(([app]) => app);
  }

  private placeOf(app: number): number {
    const at = this.kept.findIndex(([name]) => name === this.names.get(app));
    return at < 0 ? this.desk.current() : this.kept.splice(at, 1)[0]![1];
  }

  private arrive(app: number) {
    const came = app !== this.front;
    this.front = app;
    if (!app) {
      // under a card it is still the app's place
      if (!this.under) this.fore.set(this.desk.current(), 0);
      return;
    }
    this.recent = [...this.recent.filter((other) => other !== app), app];
    const ws = this.places.get(app);
    if (ws !== undefined) this.fore.set(ws, app);
    if (came && ws !== undefined && ws !== this.desk.current()) this.desk.go(ws);
  }
}
