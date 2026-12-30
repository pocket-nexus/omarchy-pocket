// The phone's calls, in the database of its former Phone app (GNOME Calls
// 49): ~/.local/share/calls/records.db, one row a call, times as that app
// writes them (UTC with microseconds). A call taken has `answered`; a call
// that came in without one was missed or declined, which the table does not
// tell apart.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CallRecord } from "../protocol.ts";

const SCHEMA = `
CREATE TABLE _gom_version (version INTEGER);
INSERT INTO _gom_version VALUES (2);
CREATE TABLE 'calls' ('id' INTEGER PRIMARY KEY AUTOINCREMENT,'target' TEXT,'inbound' INTEGER,'start' BLOB,'answered' BLOB,'end' BLOB, 'protocol' TEXT);
`;

/** 2026-01-02T03:04:05.678000Z */
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
const ms = (value: unknown): number | null => {
  const at = Date.parse(value instanceof Uint8Array ? Buffer.from(value).toString() : String(value ?? ""));
  return Number.isFinite(at) ? at : null;
};

interface Row {
  id: number;
  target: string | null;
  inbound: number;
  start: unknown;
  answered: unknown;
  end: unknown;
}

export class Records {
  private readonly db: Database;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fresh = path === ":memory:" || !existsSync(path);
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA busy_timeout = 4000;");
    const has = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'calls'").get();
    if (fresh || !has) this.db.transaction(() => this.db.exec(SCHEMA))();
  }

  close() {
    this.db.close();
  }

  private record(row: Row): CallRecord {
    const [start, answered, end] = [ms(row.start) ?? 0, ms(row.answered), ms(row.end)];
    return {
      id: row.id,
      number: row.target ?? "",
      kind: !row.inbound ? "out" : answered ? "in" : "missed",
      time: Math.floor(start / 1000),
      seconds: answered && end ? Math.max(0, Math.round((end - answered) / 1000)) : 0,
      answered: answered !== null,
    };
  }

  /** The latest calls, newest first. */
  list(limit = 200): CallRecord[] {
    return (this.db.query("SELECT id, target, inbound, start, answered, end FROM calls ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map((r) => this.record(r));
  }

  begin(number: string, incoming: boolean, at: number): number {
    return Number(this.db.query("INSERT INTO calls(target, inbound, start, protocol) VALUES (?, ?, ?, 'tel')").run(number, incoming ? 1 : 0, stamp(at)).lastInsertRowid);
  }

  /** A call the daemon was following when it last stopped: a row without an end. */
  unfinished(number: string): { id: number; answered: number } | null {
    const row = this.db.query("SELECT id, answered FROM calls WHERE target = ? AND end IS NULL AND id > (SELECT ifnull(max(id), 0) - 5 FROM calls) ORDER BY id DESC LIMIT 1").get(number) as { id: number; answered: unknown } | null;
    return row && { id: row.id, answered: ms(row.answered) ?? 0 };
  }

  /** A number may come after the call. */
  number(id: number, number: string) {
    this.db.query("UPDATE calls SET target = ? WHERE id = ?").run(number, id);
  }
  answered(id: number, at: number) {
    this.db.query("UPDATE calls SET answered = ? WHERE id = ?").run(stamp(at), id);
  }
  end(id: number, at: number) {
    this.db.query("UPDATE calls SET end = ? WHERE id = ?").run(stamp(at), id);
  }

  delete(ids: number[]) {
    this.db.transaction(() => {
      for (const id of ids) this.db.query("DELETE FROM calls WHERE id = ?").run(id);
    })();
  }

  /** Calls missed since the list was last looked at, which ended with record `seen`; `but`: those the user declined. */
  missedAfter(seen: number, but: number[] = []): number {
    const missed = this.db.query("SELECT id FROM calls WHERE id > ? AND inbound = 1 AND answered IS NULL AND end IS NOT NULL").all(seen) as { id: number }[];
    return missed.filter((r) => !but.includes(r.id)).length;
  }
  last = () => (this.db.query("SELECT ifnull(max(id), 0) AS id FROM calls").get() as { id: number }).id;
}
