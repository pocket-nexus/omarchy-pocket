// Terminals for the shell. Each session is a PTY (Bun.Terminal) and Pocket
// Term's terminal authority: libghostty's VT core (@wterm/ghostty) parses
// what the program writes, and Pocket Term's grid code (vendor/pocket-term,
// host/grid.ts) turns each screen row into runs of same-coloured text. The
// shell holds a replica: the rows that changed, at most once per FLUSH_MS,
// and a full snapshot when it asks (after it reconnects). Keys arrive as names and are encoded
// here (host/keys.ts), beside the terminal modes that decide the bytes.
import { GhosttyCore } from "@wterm/ghostty";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveCell, rowKey, rowRuns, type Cell } from "../vendor/pocket-term/host/grid.ts";
import { encodeKey } from "../vendor/pocket-term/host/keys.ts";
import { outsidePackage, TERM_COLS, TERM_ROWS, type Cursor, type Run, type TermRow } from "./protocol.ts";

// Rows kept above the screen, for a finger to scroll back to: the f9900 asks
// for them (main.ts). The other devices' shells have no scroll-back view, so
// there a session keeps none, and its output goes to the core as it comes.
// The core would reflow its history into the screen when a window narrows,
// and draw rows a clear (Ctrl+L) had removed back above the prompt: before a
// resize the session takes them over (`keep`), as they were drawn.
export const SCROLLBACK = 1000;
/** rows of a scroll that make one turn of a mouse wheel, for a program that reads the mouse */
const WHEEL_ROWS = 3;
/** a program that takes the whole screen, whose history is not there meanwhile */
const FULL_SCREEN = /\x1b\[\?(?:1049|1047|47)h/;
/** what a program sends to forget the history: `clear`, `reset` */
const FORGET = /\x1b\[3J|\x1bc/;
/** An escape sequence the output stops in, which draws nothing yet: it waits
 *  for its rest, so the core is never inside one when `keep` writes to it. */
const UNFINISHED = /\x1b(?:[\[(][0-?]*[ -\/]*|[\]P_^X][^\x07\x1b]*\x1b?)?$/;
const HELD_LIMIT = 64 * 1024;
const FLUSH_MS = 16;
const BACKLOG_LIMIT = 1024 * 1024;

/** The VT core loads its WASM through fetch, so it gets the module as a data
 *  URL: read once, beside the bundled daemon (tools/build.ts copies it) or
 *  from node_modules when the daemon runs from source. */
let wasmUrl: string | null = null;
function ghosttyWasm(): string {
  if (wasmUrl) return wasmUrl;
  const beside = join(import.meta.dir, "ghostty-vt.wasm");
  let bytes: Buffer;
  try {
    bytes = readFileSync(beside);
  } catch {
    bytes = readFileSync(join(import.meta.dir, "node_modules", "@wterm", "ghostty", "wasm", "ghostty-vt.wasm"));
  }
  wasmUrl = `data:application/wasm;base64,${bytes.toString("base64")}`;
  return wasmUrl;
}

export interface TermEvents {
  rows(sid: number, rows: TermRow[], cursor: Cursor, full: boolean): void;
  title(sid: number, title: string): void;
  exit(sid: number, code: number | null): void;
}

export interface OpenOptions {
  argv: string[];
  title?: string;
  cwd?: string;
  env?: Record<string, string>;
}

/** Pocket Term's mark for a run in a font slot of its own. Here it says that
 *  the shell places each character by itself (shell/src/term/grid.tsx). */
const PLACED = 1;

/** A row's cells. A character the package has no glyph for (CJK, Cyrillic,
 *  an icon, an emoji) is placed by itself, since the system font's advance is
 *  not the grid's; a wide one spans two cells and its continuation cell stays
 *  empty. */
function cellsOf(cols: number, at: (x: number) => Parameters<typeof resolveCell>[0]): Cell[] {
  const cells: Cell[] = [];
  for (let x = 0; x < cols; x++) {
    const cell = resolveCell(at(x));
    const cp = cell.ch.codePointAt(0);
    if (cell.width === 2 || (cp !== undefined && outsidePackage(cp))) cell.slot = PLACED;
    cells.push(cell);
  }
  return cells;
}

class Session {
  readonly sid: number;
  title: string;
  core: GhosttyCore | null = null;
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly decoder = new TextDecoder();
  private backlog: string[] = [];
  private sent: string[] = [];
  private cursorKey = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlush = 0;
  /** the grid, at most TERM_COLS x TERM_ROWS: the shell's window size */
  cols = TERM_COLS;
  rows = TERM_ROWS;
  closed = false;
  /** rows above the core's own history, oldest first */
  private past: Run[][] = [];
  /** rows the view is above the end */
  private back = 0;
  /** rows of a scroll that made no turn of the wheel yet */
  private wheel = 0;
  /** output held back (UNFINISHED) */
  private held = "";
  /** the opening's milestones, for one journal line at the first rows */
  private readonly opened = performance.now();
  private marks: string[] = [];

  private mark(what: string) {
    this.marks.push(`${what} ${(performance.now() - this.opened).toFixed(0)}`);
  }

  constructor(sid: number, options: OpenOptions, private readonly events: TermEvents, private readonly scrollback: number) {
    this.sid = sid;
    this.title = options.title || options.argv[0]!.split("/").pop()!;
    this.proc = Bun.spawn(options.argv, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      terminal: {
        cols: TERM_COLS,
        rows: TERM_ROWS,
        data: (_, data) => {
          if (this.marks.length === 1) this.mark("output");
          this.parse(this.decoder.decode(data, { stream: true }));
        },
      },
    });
    this.mark("spawned");
    void this.proc.exited.then((code) => this.close(code));
    void GhosttyCore.load({ wasmPath: ghosttyWasm(), scrollbackLimit: this.scrollback }).then(
      (core) => {
        if (this.closed) return;
        this.mark("core");
        core.init(this.cols, this.rows);
        this.core = core;
        const waiting = this.backlog;
        this.backlog = [];
        for (const chunk of waiting) this.parse(chunk);
        this.schedule();
      },
      (error) => {
        console.error(`omarchy-pocketd: terminal #${sid}: VT core failed to load: ${error}`);
        this.kill();
      },
    );
  }

  private parse(data: string) {
    if (this.closed || !data) return;
    const core = this.core;
    if (!core) {
      if (this.backlog.reduce((n, s) => n + s.length, 0) + data.length > BACKLOG_LIMIT) return this.kill();
      this.backlog.push(data);
      return;
    }
    if (this.scrollback) {
      data = this.held + data;
      const cut = data.search(UNFINISHED);
      this.held = cut >= 0 && data.length - cut <= HELD_LIMIT ? data.slice(cut) : "";
      if (this.held) data = data.slice(0, cut);
      // its history cannot be taken over while a program has the whole screen
      const full = core.usingAltScreen() ? -1 : data.search(FULL_SCREEN);
      if (full >= 0) {
        this.write(core, data.slice(0, full));
        this.keep();
        data = data.slice(full);
      }
      this.write(core, data);
    } else core.writeString(data);
    // the core composes replies to the program's queries (DA, DSR, colours)
    for (let guard = 0; guard < 16; guard++) {
      const response = core.getResponse();
      if (!response) break;
      this.proc.terminal?.write(response);
    }
    const explicit = core.getTitle()?.trim();
    if (explicit && explicit !== this.title) {
      this.title = explicit.slice(0, 48);
      this.events.title(this.sid, this.title);
    }
    this.schedule();
  }

  private write(core: GhosttyCore, data: string) {
    if (!data) return;
    const above = core.getScrollbackCount() + core.getScrollbackDiscardedCount();
    core.writeString(data);
    if (FORGET.test(data)) this.past = [];
    // who reads what came before keeps the place while the program writes on
    const more = core.getScrollbackCount() + core.getScrollbackDiscardedCount() - above;
    if (this.back) this.back = Math.min(this.history(), this.back + Math.max(0, more));
  }

  /** Rows above the screen. */
  private history(): number {
    return this.core && !this.core.usingAltScreen() ? this.past.length + this.core.getScrollbackCount() : 0;
  }

  /** Takes the core's history over. */
  private keep() {
    const core = this.core;
    if (!core || core.usingAltScreen()) return;
    const count = Math.min(this.scrollback, core.getScrollbackCount());
    if (!count) return;
    for (let offset = count - 1; offset >= 0; offset--) this.past.push(rowRuns(cellsOf(this.cols, (x) => core.getScrollbackCell(offset, x))));
    this.past = this.past.slice(-this.scrollback);
    core.writeString("\x1b[3J");
  }

  /** The runs of row `y` of the view. */
  private row(core: GhosttyCore, y: number, above: number): Run[] {
    const at = above - this.back + y;
    if (at >= above) return rowRuns(cellsOf(this.cols, (x) => core.getCell(at - above, x)));
    if (at < this.past.length) return this.past[at]!;
    return rowRuns(cellsOf(this.cols, (x) => core.getScrollbackCell(above - 1 - at, x)));
  }

  /** A finger moves the view by `rows`, back when positive. A program that
   *  has the whole screen, or reads the mouse, scrolls itself: it gets arrow
   *  keys, or a wheel at the cell under the finger. */
  scroll(rows: number, col: number, row: number): boolean {
    const core = this.core;
    if (!core || !rows) return false;
    if (core.mouseTracking()) {
      this.wheel += rows;
      const turns = Math.trunc(this.wheel / WHEEL_ROWS);
      this.wheel -= turns * WHEEL_ROWS;
      const button = turns > 0 ? 64 : 65;
      const x = Math.max(1, Math.min(this.cols, col + 1));
      const y = Math.max(1, Math.min(this.rows, row + 1));
      const turn = core.mouseSgr() ? `\x1b[<${button};${x};${y}M` : `\x1b[M${String.fromCharCode(32 + button, 32 + x, 32 + y)}`;
      this.input(turn.repeat(Math.abs(turns)));
      return true;
    }
    if (core.usingAltScreen()) {
      this.input(encodeKey(rows > 0 ? "Up" : "Down", false, false, core.cursorKeysApp(), false).repeat(Math.abs(rows)));
      return true;
    }
    const back = Math.max(0, Math.min(this.history(), this.back + rows));
    if (back === this.back) return false;
    this.back = back;
    this.schedule();
    return true;
  }

  private schedule() {
    if (this.timer) return;
    const wait = Math.max(0, this.lastFlush + FLUSH_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush(false);
    }, wait);
  }

  /** Sends the rows that changed since the last flush (all of them when full). */
  flush(full: boolean) {
    const core = this.core;
    if (!core || this.closed) return;
    this.lastFlush = Date.now();
    if (full) this.sent = [];
    const rows: TermRow[] = [];
    const above = this.history();
    this.back = Math.min(this.back, above);
    for (let y = 0; y < this.rows; y++) {
      const runs = this.row(core, y, above);
      const key = rowKey(runs);
      if (this.sent[y] !== key) {
        this.sent[y] = key;
        rows.push([y, runs]);
      }
    }
    const c = core.getCursor();
    const cursor: Cursor = [c.col, c.row + this.back, c.visible && c.row + this.back < this.rows ? 1 : 0];
    const cursorKey = cursor.join(",");
    if (!rows.length && cursorKey === this.cursorKey && !full) return;
    this.cursorKey = cursorKey;
    if (this.marks.length) {
      // one line per terminal: where its opening's milliseconds went
      console.error(`omarchy-pocketd: terminal #${this.sid} first rows: ${this.marks.join(", ")}, sent ${(performance.now() - this.opened).toFixed(0)} ms`);
      this.marks = [];
    }
    this.events.rows(this.sid, rows, cursor, full);
  }

  /** A full snapshot, for a shell that (re)connected. */
  attach() {
    this.flush(true);
  }

  /** The window's grid: the core reflows, the program gets SIGWINCH, and the
   *  shell a full snapshot (rows past the new height come back empty). */
  resize(cols: number, rows: number) {
    cols = Math.max(8, Math.min(TERM_COLS, Math.floor(cols)));
    rows = Math.max(2, Math.min(TERM_ROWS, Math.floor(rows)));
    if (cols === this.cols && rows === this.rows) return;
    this.keep();
    this.back = 0;
    this.cols = cols;
    this.rows = rows;
    this.core?.resize(cols, rows);
    this.proc.terminal?.resize(cols, rows);
    this.flush(true);
  }

  input(text: string) {
    if (!text) return;
    this.proc.terminal?.write(text);
    // typing goes to the end, where it shows
    if (!this.back) return;
    this.back = 0;
    this.schedule();
  }

  key(name: string, ctrl: boolean, alt: boolean, shift: boolean) {
    this.input(encodeKey(name, ctrl, alt, this.core?.cursorKeysApp() ?? false, shift));
  }

  paste(text: string) {
    if (this.core?.bracketedPaste()) this.input(`\x1b[200~${text}\x1b[201~`);
    else this.input(text);
  }

  kill() {
    try {
      this.proc.kill("SIGHUP");
    } catch {}
  }

  private close(code: number | null) {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.proc.terminal?.close();
    this.core = null;
    this.events.exit(this.sid, code);
  }
}

export class Terminals {
  private readonly sessions = new Map<number, Session>();
  private nextSid = 1;

  /** `scrollback`: rows each session keeps above its screen */
  constructor(private readonly events: TermEvents, private readonly scrollback = 0) {}

  open(options: OpenOptions): number {
    const sid = this.nextSid++;
    const session = new Session(sid, options, {
      ...this.events,
      exit: (id, code) => {
        this.sessions.delete(id);
        this.events.exit(id, code);
      },
    }, this.scrollback);
    this.sessions.set(sid, session);
    return sid;
  }

  get(sid: number): Session {
    const session = this.sessions.get(sid);
    if (!session) throw new Error(`no terminal ${sid}`);
    return session;
  }

  list(): { sid: number; title: string }[] {
    return [...this.sessions.values()].map((s) => ({ sid: s.sid, title: s.title }));
  }
}
