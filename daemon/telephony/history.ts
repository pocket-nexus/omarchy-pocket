// The phone's text messages, in the database its former Messages app (Chatty
// 0.8) keeps: ~/.purple/chatty/db/chatty-history.db, its tables of version 4.
// Omarchy's Messages reads and writes the same rows in the same way, so what
// was there is there, and with Omarchy off that app has everything back.
//
// What the rows mean (chatty-history.c):
//   threads      one per number: `name` is the number (E.164 where it has one),
//                visibility 0 shown, 1 hidden, 2 archived, 3 blocked;
//                last_read_id is the first message NOT read yet, null when none
//   messages     direction 1 received, -1 sent; status 1 draft, 3 sent,
//                6 not sent; a draft is one such row of its thread
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Message, MessageState, Thread } from "../protocol.ts";
import { numberKey, sameNumber } from "./numbers.ts";

const VERSION = 4;
const PHONE = 1; // users.type
const SMS = 1; // accounts.protocol
/** Chatty's name for the one account texts go through */
const ACCOUNT = "invalid-0000000000000000";
const IN = 1;
const OUT = -1;
const TEXT = 1; // body_type
export const STATUS = { draft: 1, sent: 3, delivered: 4, failed: 6, undelivered: 7 } as const;
const VISIBILITY = { shown: 0, archived: 2, blocked: 3 } as const;
const DIRECT = 0;

/** Chatty's own tables, for a phone on which it never ran. */
const SCHEMA = `
CREATE TABLE mime_type (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE files (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, name TEXT, url TEXT NOT NULL UNIQUE, path TEXT, mime_type_id INTEGER REFERENCES mime_type(id), status INT, size INTEGER);
CREATE TABLE file_metadata (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE, width INTEGER, height INTEGER, duration INTEGER);
CREATE TABLE users (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, alias TEXT, avatar_id INTEGER REFERENCES files(id), type INTEGER NOT NULL, UNIQUE (username, type));
CREATE TABLE accounts (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), password TEXT, enabled INTEGER DEFAULT 0, protocol INTEGER NOT NULL, UNIQUE (user_id, protocol));
CREATE TABLE threads (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, alias TEXT, avatar_id INTEGER REFERENCES files(id), account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, type INTEGER NOT NULL, encrypted INTEGER DEFAULT 0, last_read_id INTEGER REFERENCES messages(id), visibility INT NOT NULL DEFAULT 0, notification INTEGER NOT NULL DEFAULT 1, UNIQUE (name, account_id, type));
CREATE TABLE thread_members (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id), UNIQUE (thread_id, user_id));
CREATE TABLE messages (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE, sender_id INTEGER REFERENCES users(id), user_alias TEXT, body TEXT NOT NULL, body_type INTEGER NOT NULL, direction INTEGER NOT NULL, time INTEGER NOT NULL, status INTEGER, encrypted INTEGER DEFAULT 0, preview_id INTEGER REFERENCES files(id), subject TEXT, UNIQUE (uid, thread_id, body, time));
CREATE TABLE mm_messages (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE, account_id INTEGER NOT NULL REFERENCES accounts(id), protocol INTEGER NOT NULL, smsc TEXT, time_sent INTEGER, validity INTEGER, reference_number INTEGER);
CREATE TABLE message_files (id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, file_id INTEGER NOT NULL REFERENCES files(id), preview_id INTEGER REFERENCES files(id), UNIQUE (message_id, file_id));
PRAGMA user_version = ${VERSION};
`;

interface MessageRow {
  id: number;
  thread_id: number;
  body: string;
  body_type: number;
  direction: number;
  time: number;
  status: number | null;
  files: number;
  sender: string | null;
}

interface ThreadRow {
  id: number;
  name: string;
  alias: string | null;
  type: number;
  visibility: number;
  last_read_id: number | null;
}

/** what a message with no text in it says in a list */
const BLANK = "(no text)";

export class History {
  private readonly db: Database;
  private readonly account: number;

  constructor(readonly path: string, public country = "CN") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fresh = path === ":memory:" || !existsSync(path);
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000;");
    const version = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (fresh || version === 0) this.db.transaction(() => this.db.exec(SCHEMA))();
    // another version's tables are not for this program to guess at
    else if (version !== VERSION) throw new Error(`${path} is of version ${version}, not ${VERSION}: another Messages app has changed it`);
    this.db.query("INSERT OR IGNORE INTO users(username, type) VALUES (?, ?)").run(ACCOUNT, PHONE);
    this.db.query("INSERT OR IGNORE INTO accounts(user_id, protocol) SELECT id, ? FROM users WHERE username = ? AND type = ?").run(SMS, ACCOUNT, PHONE);
    this.account = (this.db.query("SELECT a.id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.username = ? AND a.protocol = ?").get(ACCOUNT, SMS) as { id: number }).id;
  }

  close() {
    this.db.close();
  }

  private user(number: string): number {
    this.db.query("INSERT OR IGNORE INTO users(username, type) VALUES (?, ?)").run(number, PHONE);
    return (this.db.query("SELECT id FROM users WHERE username = ? AND type = ?").get(number, PHONE) as { id: number }).id;
  }

  private rows = () => this.db.query("SELECT id, name, alias, type, visibility, last_read_id FROM threads WHERE account_id = ?").all(this.account) as ThreadRow[];

  /** The conversation with a number, whichever way it was written then; 0 for none. */
  find(number: string): number {
    const direct = this.rows().filter((t) => t.type === DIRECT);
    return (direct.find((t) => t.name === number) ?? direct.find((t) => sameNumber(t.name, number, this.country)))?.id ?? 0;
  }

  /** The conversation with a number, a new one if there is none. */
  open(number: string): number {
    const known = this.find(number);
    if (known) return known;
    const name = numberKey(number, this.country) || number;
    const id = Number(this.db.query("INSERT INTO threads(name, account_id, type) VALUES (?, ?, ?)").run(name, this.account, DIRECT).lastInsertRowid);
    this.db.query("INSERT OR IGNORE INTO thread_members(thread_id, user_id) VALUES (?, ?)").run(id, this.user(name));
    return id;
  }

  /** The members' numbers: more than one in a group. */
  numbers(id: number): string[] {
    const thread = this.db.query("SELECT name, type FROM threads WHERE id = ?").get(id) as { name: string; type: number } | null;
    if (!thread) return [];
    if (thread.type === DIRECT) return [thread.name];
    return (this.db.query("SELECT u.username FROM thread_members m JOIN users u ON u.id = m.user_id WHERE m.thread_id = ? ORDER BY m.id").all(id) as { username: string }[]).map((u) => u.username);
  }

  private static readonly MESSAGES = `SELECT m.id, m.thread_id, m.body, m.body_type, m.direction, m.time, m.status, u.username AS sender,
    (SELECT count(*) FROM message_files f WHERE f.message_id = m.id) AS files
    FROM messages m LEFT JOIN users u ON u.id = m.sender_id`;

  private message(row: MessageRow, group = false): Message {
    const state: MessageState = row.direction !== OUT ? "received" : row.status === STATUS.failed || row.status === STATUS.undelivered ? "failed" : row.status === STATUS.delivered ? "delivered" : "sent";
    return { id: row.id, thread: row.thread_id, out: row.direction === OUT, text: row.body, time: row.time, state, attachments: row.files, ...(group && row.sender ? { sender: row.sender } : {}) };
  }

  /** The conversations, the latest first. `query`: only those whose texts have it (names are the caller's to match). */
  threads(): Thread[] {
    const last = this.db.query(`${History.MESSAGES} WHERE m.thread_id = ? AND ifnull(m.status, 0) != ${STATUS.draft} ORDER BY m.time DESC, m.id DESC LIMIT 1`);
    const draft = this.db.query(`SELECT body, time FROM messages WHERE thread_id = ? AND status = ${STATUS.draft} ORDER BY id DESC LIMIT 1`);
    const unread = this.db.query(`SELECT count(*) AS n FROM messages WHERE thread_id = ? AND id >= ? AND direction = ${IN}`);
    return this.rows()
      .map((t): Thread => {
        const m = last.get(t.id) as MessageRow | null;
        const d = draft.get(t.id) as { body: string; time: number } | null;
        const numbers = this.numbers(t.id);
        return {
          id: t.id,
          numbers: numbers.length ? numbers : [t.name],
          name: t.alias && t.alias !== t.name ? t.alias : "",
          last: m ? { ...this.message(m), text: m.body.trim() || (m.files ? "Attachment" : BLANK) } : null,
          time: Math.max(m?.time ?? 0, d?.time ?? 0),
          draft: d?.body ?? "",
          unread: t.last_read_id === null ? 0 : (unread.get(t.id, t.last_read_id) as { n: number }).n,
          kept: t.visibility === VISIBILITY.archived ? "archived" : t.visibility === VISIBILITY.blocked ? "blocked" : "shown",
          group: t.type !== DIRECT,
        };
      })
      .filter((t) => t.last || t.draft)
      .sort((a, b) => b.time - a.time);
  }

  /** The latest `limit` messages of a conversation before message `before`, oldest first. */
  messages(thread: number, limit: number, before = 0): { messages: Message[]; more: boolean } {
    const at = before ? (this.db.query("SELECT time FROM messages WHERE id = ?").get(before) as { time: number } | null)?.time : undefined;
    const rows = this.db
      .query(`${History.MESSAGES} WHERE m.thread_id = $thread AND ifnull(m.status, 0) != ${STATUS.draft} AND ($at IS NULL OR m.time < $at OR (m.time = $at AND m.id < $before)) ORDER BY m.time DESC, m.id DESC LIMIT $limit`)
      .all({ thread, at: at ?? null, before, limit: limit + 1 }) as MessageRow[];
    const group = (this.db.query("SELECT type FROM threads WHERE id = ?").get(thread) as { type: number } | null)?.type !== DIRECT;
    return { messages: rows.slice(0, limit).reverse().map((r) => this.message(r, group)), more: rows.length > limit };
  }

  get(id: number): Message | null {
    const row = this.db.query(`${History.MESSAGES} WHERE m.id = ?`).get(id) as MessageRow | null;
    return row && this.message(row);
  }

  /** Conversations whose texts hold `text`. */
  search(text: string): number[] {
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return (this.db.query("SELECT DISTINCT thread_id AS id FROM messages WHERE body LIKE ? ESCAPE '\\'").all(like) as { id: number }[]).map((r) => r.id);
  }

  /** A text that came in: null when it is here already (the modem gave it twice). */
  receive(number: string, text: string, time: number): Message | null {
    return this.db.transaction(() => {
      const thread = this.open(number);
      const sender = this.user(numberKey(number, this.country) || number);
      const twice = this.db.query(`SELECT 1 FROM messages WHERE thread_id = ? AND direction = ${IN} AND time = ? AND body = ? LIMIT 1`).get(thread, time, text);
      if (twice) return null;
      this.db.query("INSERT OR IGNORE INTO thread_members(thread_id, user_id) VALUES (?, ?)").run(thread, sender);
      const id = this.add(thread, sender, text, IN, time, null);
      this.db.query("UPDATE threads SET last_read_id = ifnull(last_read_id, ?1), visibility = iif(visibility = ?3, visibility, 0) WHERE id = ?2").run(id, thread, VISIBILITY.blocked);
      return this.get(id);
    })();
  }

  /** A text to send. It is "not sent" until `settle` says otherwise, so one the daemon died over can be sent again. */
  compose(thread: number, text: string, time: number): Message {
    const id = this.add(thread, this.user(ACCOUNT), text, OUT, time, STATUS.failed);
    this.db.query("UPDATE threads SET visibility = iif(visibility = ?, 0, visibility) WHERE id = ?").run(VISIBILITY.archived, thread);
    return this.get(id)!;
  }

  settle(id: number, sent: boolean) {
    this.db.query("UPDATE messages SET status = ? WHERE id = ?").run(sent ? STATUS.sent : STATUS.failed, id);
  }

  private add(thread: number, sender: number, text: string, direction: number, time: number, status: number | null): number {
    return Number(
      this.db.query("INSERT INTO messages(uid, thread_id, sender_id, body, body_type, direction, time, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), thread, sender, text, TEXT, direction, time, status).lastInsertRowid,
    );
  }

  /** What was typed and not sent; "" for nothing any more. */
  draft(thread: number, text: string) {
    this.db.transaction(() => {
      this.db.query(`DELETE FROM messages WHERE thread_id = ? AND status = ${STATUS.draft}`).run(thread);
      if (text) this.add(thread, this.user(ACCOUNT), text, OUT, Math.floor(Date.now() / 1000), STATUS.draft);
    })();
  }

  read(thread: number): boolean {
    return this.db.query("UPDATE threads SET last_read_id = NULL WHERE id = ? AND last_read_id IS NOT NULL").run(thread).changes > 0;
  }

  /** Marks the conversation's last received message as not read. */
  unread(thread: number) {
    this.db.query(`UPDATE threads SET last_read_id = (SELECT max(id) FROM messages WHERE thread_id = ?1 AND direction = ${IN}) WHERE id = ?1`).run(thread);
  }

  keep(thread: number, kept: Thread["kept"]) {
    this.db.query("UPDATE threads SET visibility = ? WHERE id = ?").run(VISIBILITY[kept], thread);
  }

  isBlocked = (thread: number) => (this.db.query("SELECT visibility FROM threads WHERE id = ?").get(thread) as { visibility: number } | null)?.visibility === VISIBILITY.blocked;

  /** Whether calls and texts of a number are kept from ringing. */
  blocks(number: string): boolean {
    const thread = number ? this.find(number) : 0;
    return thread > 0 && this.isBlocked(thread);
  }

  deleteMessage(id: number) {
    this.db.transaction(() => {
      const m = this.db.query("SELECT thread_id AS thread FROM messages WHERE id = ?").get(id) as { thread: number } | null;
      if (!m) return;
      // the first unread message is the next one then, if any
      this.db.query(`UPDATE threads SET last_read_id = (SELECT min(id) FROM messages WHERE thread_id = ?1 AND id > ?2 AND direction = ${IN}) WHERE id = ?1 AND last_read_id = ?2`).run(m.thread, id);
      this.db.query("DELETE FROM messages WHERE id = ?").run(id);
    })();
  }

  deleteThread(id: number) {
    this.db.transaction(() => {
      this.db.query("UPDATE threads SET last_read_id = NULL WHERE id = ?").run(id);
      this.db.query("DELETE FROM messages WHERE thread_id = ?").run(id);
      this.db.query("DELETE FROM threads WHERE id = ?").run(id);
    })();
  }
}
