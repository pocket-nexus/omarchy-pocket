// The phone's own apps on Omarchy's workspaces (the f9900). An app is a window
// of the phone's desktop, over the shell's, so no layout holds it: it only has
// a workspace, the one shown when it opened. As with any window in Omarchy
//
//   going to a workspace   shows the app used last on it; without one, the shell
//   an app coming forward  (from the menu, a call) goes to its workspace
//   an app closing         stays on the workspace, with the app used before it
//
// phone-windows.ts wires this to the host program, which knows the windows
// (host/src/window/apps.rs). An app is its number there; 0 is the shell.

/** Seconds the desktop has to bring forward what was asked for. */
const SETTLE = 0.5;

export interface Report {
  open: number[];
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
  private asked: number | null = null;
  private last: Report | null = null;

  constructor(private desk: Desk) {}

  /** What the desktop says is open and in front. */
  report(report: Report) {
    this.last = report;
    const open = new Set(report.open);
    for (const app of [...this.places.keys()]) if (!open.has(app)) this.places.delete(app);
    for (const app of report.open) if (!this.places.has(app)) this.places.set(app, this.desk.current());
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
    const here = this.recent.filter((app) => this.places.get(app) === this.desk.current());
    this.raise(here.at(-1) ?? this.on(this.desk.current()).at(-1) ?? 0);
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

  /** The apps on a workspace. */
  on(ws: number): number[] {
    return [...this.places].filter(([, place]) => place === ws).map(([app]) => app);
  }

  private arrive(app: number) {
    const came = app !== this.front;
    this.front = app;
    if (!app) return;
    this.recent = [...this.recent.filter((other) => other !== app), app];
    const ws = this.places.get(app);
    if (came && ws !== undefined && ws !== this.desk.current()) this.desk.go(ws);
  }
}
