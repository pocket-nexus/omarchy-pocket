// The phone's contacts: evolution-data-server's address books, the ones
// GNOME Contacts shows, over D-Bus. Names and numbers are read from every
// book; a new contact goes into the system one. Editing changes a contact's
// name and numbers and leaves the rest of its card as it was.
import type { Contact } from "../protocol.ts";
import type { Bus } from "./bus.ts";

const EDS = "org.gnome.evolution.dataserver";
const SOURCES = `${EDS}.Sources5`;
const BOOKS = `${EDS}.AddressBook10`;
const BOOK = `${EDS}.AddressBook`;
/** every contact with a name */
const ALL = '(contains "x-evolution-any-field" "")';
const SYSTEM = "system-address-book";

/** A vCard's lines, unfolded: [name, parameters, value]. */
export function vcardLines(card: string): [string, string, string][] {
  return card
    .replace(/\r?\n[ \t]/g, "")
    .split(/\r?\n/)
    .flatMap((line): [string, string, string][] => {
      const m = /^(?:[\w-]+\.)?([\w-]+)((?:;(?:[^":]|"[^"]*")*)?):(.*)$/.exec(line);
      return m ? [[m[1]!.toUpperCase(), m[2]!, m[3]!]] : [];
    });
}

const unescape = (value: string) => value.replace(/\\([\\,;nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
const escape = (value: string) => value.replace(/[\\,;]/g, (c) => `\\${c}`).replace(/\r?\n/g, "\\n");
const KINDS: Record<string, string> = { CELL: "mobile", HOME: "home", WORK: "work", MAIN: "main", FAX: "fax", PAGER: "pager" };

/** A card as a contact; null for one without a name or a number. */
export function parseCard(card: string, book: string): Contact | null {
  const lines = vcardLines(card);
  const first = (name: string) => unescape(lines.find(([n]) => n === name)?.[2] ?? "").trim();
  const numbers = lines.filter(([n]) => n === "TEL").map(([, params, value]) => {
    const words = params.toUpperCase().split(/[;=,"]/);
    return { number: unescape(value).replace(/^tel:/i, "").trim(), kind: Object.entries(KINDS).find(([k]) => words.includes(k))?.[1] ?? "" };
  }).filter((n) => n.number);
  const name = first("FN") || first("N").split(";").filter(Boolean).reverse().join(" ") || first("ORG").replace(/;+/g, " ").trim() || numbers[0]?.number || "";
  const uid = first("UID");
  return name && uid ? { id: `${book}\n${uid}`, name, numbers } : null;
}

/** A card with another name and other numbers, the rest untouched; from nothing, a new one. */
export function writeCard(card: string, name: string, numbers: Contact["numbers"]): string {
  const fields = [`FN:${escape(name)}`, `N:${splitName(name)}`, ...numbers.map((n) => `TEL;TYPE=${Object.entries(KINDS).find(([, k]) => k === n.kind)?.[0] ?? "CELL"}:${n.number}`)];
  const kept = card ? card.replace(/\r?\n[ \t]/g, "").split(/\r?\n/).filter((line) => line && !/^(?:[\w-]+\.)?(FN|N|TEL|BEGIN|END|VERSION)[;:]/i.test(line)) : [];
  const version = /^VERSION:(.*)$/im.exec(card)?.[1]?.trim() ?? "3.0";
  return ["BEGIN:VCARD", `VERSION:${version}`, ...kept, ...fields, "END:VCARD"].join("\r\n");
}

/** family;given;;; — a name in Chinese characters has its family name first */
function splitName(name: string): string {
  const words = name.trim().split(/\s+/);
  if (words.length > 1) return `${escape(words[words.length - 1]!)};${escape(words.slice(0, -1).join(" "))};;;`;
  return /^[\u4e00-\u9fff]{2,4}$/.test(name) ? `${name[0]};${name.slice(1)};;;` : `;${escape(name)};;;`;
}

interface Open {
  bus: string;
  path: string;
}

export class Contacts {
  private readonly open = new Map<string, Open>();
  private cards = new Map<string, string>();
  private list: Contact[] = [];
  private loading: Promise<Contact[]> | null = null;
  private listening = false;

  constructor(private readonly bus: Bus, private readonly changed: () => void, private readonly log: (...parts: unknown[]) => void) {}

  /** What was read last, for a name at once. */
  known = () => this.list;

  /** Reads every address book again. */
  load(): Promise<Contact[]> {
    this.loading ??= this.read()
      .then((list) => {
        const before = JSON.stringify(this.list);
        this.list = list;
        if (JSON.stringify(list) !== before) this.changed();
        return list;
      })
      .finally(() => (this.loading = null));
    return this.loading;
  }

  private async read(): Promise<Contact[]> {
    const [objects] = (await this.bus.call(SOURCES, `/org/gnome/evolution/dataserver/SourceManager`, "org.freedesktop.DBus.ObjectManager", "GetManagedObjects")) as [Record<string, Record<string, Record<string, unknown>>>];
    const uids: string[] = [];
    for (const ifaces of Object.values(objects)) {
      const source = ifaces[`${EDS}.Source`];
      const data = String(source?.Data ?? "");
      if (/^\[Address Book\]$/m.test(data) && !/^Enabled=false$/m.test(data)) uids.push(String(source!.UID));
    }
    const cards = new Map<string, string>();
    const lists = await Promise.all(uids.map(async (uid) => {
      try {
        const book = await this.book(uid);
        const [vcards] = (await this.bus.call(book.bus, book.path, BOOK, "GetContactList", "s", [ALL])) as [string[]];
        return vcards.flatMap((card) => {
          const contact = parseCard(card, uid);
          if (contact) cards.set(contact.id, card);
          return contact ? [contact] : [];
        });
      } catch (error) {
        this.open.delete(uid);
        this.log(`contacts: ${uid}:`, error instanceof Error ? error.message : error);
        return [];
      }
    }));
    this.cards = cards;
    return lists.flat().sort((a, b) => a.name.localeCompare(b.name, ["zh-Hans-CN", "en"]));
  }

  private async book(uid: string): Promise<Open> {
    const known = this.open.get(uid);
    if (known && (await this.bus.owner(known.bus))) return known;
    const [path, bus] = (await this.bus.call(BOOKS, `/org/gnome/evolution/dataserver/AddressBookFactory`, `${BOOK}Factory`, "OpenAddressBook", "s", [uid])) as [string, string];
    await this.bus.call(bus, path, BOOK, "Open");
    const book = { bus, path };
    this.open.set(uid, book);
    if (!this.listening) {
      this.listening = true;
      // its Revision changes with every contact another app writes
      await this.bus.on({ interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged", under: "/org/gnome/evolution/dataserver" }, ({ body }) => {
        if (body[0] === BOOK && body[1] && "Revision" in (body[1] as object)) void this.load().catch(() => {});
      });
    }
    return book;
  }

  /** Saves a contact, a new one without `id`. */
  /** Its id, new for a new one. */
  async save(contact: { id?: string; name: string; numbers: Contact["numbers"] }): Promise<string> {
    const [uid = SYSTEM] = contact.id?.split("\n") ?? [];
    const book = await this.book(uid);
    const old = contact.id ? this.cards.get(contact.id) : "";
    if (old === undefined) throw new Error("This contact is gone");
    const card = writeCard(old, contact.name, contact.numbers);
    const [made] = (await this.bus.call(book.bus, book.path, BOOK, contact.id ? "ModifyContacts" : "CreateContacts", "asu", [[card], 0])) as [string[]?];
    await this.load();
    return contact.id ?? `${uid}\n${made?.[0] ?? ""}`;
  }

  async remove(id: string): Promise<void> {
    const [book = "", uid = ""] = id.split("\n");
    const at = await this.book(book);
    await this.bus.call(at.bus, at.path, BOOK, "RemoveContacts", "asu", [[uid], 0]);
    await this.load();
  }
}
