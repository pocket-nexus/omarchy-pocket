// The applets' network on the f9900, in companion.ts's place (tools/f9900.ts
// builds the daemon with it): HTTP requests through the same checks (fetch.ts),
// and two of the services on companion.pocket, `store` (each applet's saved
// documents) and `images` (pictures as an applet's textures). The service host
// companion.ts runs them on, with X, Spotify and the Store, is not in the
// public repositories this port is built from; YouTube and Podcasts want
// ffmpeg, which the phone has not. An applet that asks for one is told so.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cutCircle, decodeCover, encodeEntry } from "../vendor/applets/services/images/picture.ts";
import { NET_ERROR } from "../vendor/pocketjs/contracts/spec/net.ts";
import { manifest } from "./apps.ts";
import { NetFailure, normalizeNetRequest, performNet, type NetResponse } from "./fetch.ts";
import type { Media } from "./protocol.ts";
import HOST_CONTRACT from "../f9900/pocket.host.json" with { type: "json" };

export const APP_RESPONSE_MAX = HOST_CONTRACT.worker.http.responseBytes;

export interface AppNetRequest {
  h: number;
  package: string;
  meta: string;
  body: string;
}

const json = (status: number, value: unknown): NetResponse => ({ status, url: "", headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(value)) });

/** `store`: GET /get?name= answers {value}, POST /set?name= keeps the body, a
 *  JSON document. The names are shared, as on the other devices. */
export class Store {
  constructor(private readonly dir: string) {}

  handle(method: string, url: URL, body: Uint8Array): NetResponse {
    const name = url.searchParams.get("name") ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name)) return json(400, { error: "name is letters, digits, dots and dashes" });
    const file = join(this.dir, `${name}.json`);
    const path = url.pathname.replace(/^\/store/, "");
    if (path === "/get" && method === "GET") return json(200, { value: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null });
    if (path !== "/set" || method !== "POST") return json(404, { error: `no store endpoint ${path}` });
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return json(400, { error: "the body is not JSON" });
    }
    // an applet may keep a sign-in here: the user's own eyes only
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return json(200, { ok: true });
  }
}

const SIDES = new Set([8, 16, 32, 64, 128, 256, 512]);
/** Pictures kept on disk; a start with more deletes the oldest half. */
const KEPT = 4000;

/** `images`: GET /fetch?url=&w=&h=[&alpha=1][&round=1], a picture from the
 *  network scaled to cover the box, as the entry an applet uploads. */
export class Images {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    const kept = readdirSync(dir);
    if (kept.length <= KEPT) return;
    const byAge = kept.map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs })).sort((a, b) => a.at - b.at);
    for (const { name } of byAge.slice(0, kept.length >> 1)) rmSync(join(dir, name), { force: true });
  }

  async handle(url: URL, signal: AbortSignal): Promise<NetResponse> {
    const query = url.searchParams;
    if (url.pathname !== "/images/fetch") return json(404, { error: `no images endpoint ${url.pathname}` });
    const source = query.get("url") ?? "";
    const [w, h] = [Number(query.get("w")), Number(query.get("h"))];
    if (!source.startsWith("https://")) return json(400, { error: "fetch needs an https url" });
    if (!SIDES.has(w) || !SIDES.has(h)) return json(400, { error: "w and h are powers of two from 8 to 512" });
    const picture = (body: Uint8Array): NetResponse => ({ status: 200, url: "", headers: { "content-type": "application/x-pocket-img" }, body });
    const file = join(this.dir, `${new Bun.CryptoHasher("sha256").update(query.toString()).digest("hex")}.img`);
    if (existsSync(file)) return picture(new Uint8Array(readFileSync(file)));
    const fetched = await performNet({ url: source, method: "GET", headers: {}, body: new Uint8Array(0), timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 }, { signal });
    if (fetched.status !== 200) return json(502, { error: `the picture's server answered ${fetched.status}` });
    let rgba: Uint8Array;
    try {
      rgba = await decodeCover(fetched.body, w, h);
    } catch {
      return json(415, { error: "that picture cannot be read" });
    }
    const round = query.get("round") === "1" && w === h;
    if (round) cutCircle(rgba, w);
    const entry = encodeEntry(rgba, w, h, round || query.get("alpha") === "1");
    writeFileSync(`${file}.tmp`, entry);
    renameSync(`${file}.tmp`, file);
    return picture(entry);
  }
}

export class AppNet {
  private readonly open = new Map<number, AbortController>();
  onMedia: (media: Media | null) => void = () => {};

  private readonly store: Store;
  private readonly images: Images;
  private readonly services = new Map<string, readonly string[]>();

  constructor(home: string, private readonly log: (...parts: unknown[]) => void) {
    this.store = new Store(join(home, ".local", "share", "omarchy-pocket", "companion", "services", "store"));
    this.images = new Images(join(home, ".cache", "omarchy-pocket", "images"));
  }

  /** The services a bundle's plan declares: it gets no other. */
  private declared(path: string): readonly string[] {
    let services = this.services.get(path);
    if (!services) {
      const m = manifest(path);
      const strings = (listed: unknown) => (Array.isArray(listed) ? listed.filter((s): s is string => typeof s === "string") : []);
      services = [...strings(m.companions), ...strings(m.applet?.services)];
      this.services.set(path, services);
    }
    return services;
  }

  private async service(url: URL, method: string, body: Uint8Array, path: string, signal: AbortSignal): Promise<NetResponse> {
    const name = url.pathname.split("/")[1] ?? "";
    if (!this.declared(path).includes(name)) return json(403, { error: `this applet does not list the ${name} service` });
    if (name === "store") return this.store.handle(method, url, body);
    if (name === "images") return this.images.handle(url, signal);
    return json(404, { error: `the ${name} service is not on the f9900` });
  }

  async mediaToggle(): Promise<string> {
    throw new Error("nothing plays here");
  }

  /** Performs one request; `reply` gets the `@net` line. */
  async request(request: AppNetRequest, reply: (line: string) => void) {
    const h = request.h;
    if (!Number.isInteger(h) || this.open.has(h)) return;
    const abort = new AbortController();
    this.open.set(h, abort);
    try {
      const message = JSON.parse(request.meta) as Record<string, unknown>;
      const maxBytes = message.maxBytes === undefined ? undefined : Number(message.maxBytes);
      if (maxBytes !== undefined && !(Number.isInteger(maxBytes) && maxBytes >= 0 && maxBytes <= APP_RESPONSE_MAX)) {
        throw new NetFailure(NET_ERROR.invalidRequest, `maxBytes must be 0..${APP_RESPONSE_MAX}`);
      }
      const body = new Uint8Array(Buffer.from(request.body ?? "", "base64"));
      const meta = { ...normalizeNetRequest({ ...message, maxBytes: undefined, bytes: body.length }), ...(maxBytes === undefined ? {} : { maxBytes }) };
      const url = new URL(meta.url);
      const response = url.hostname === "companion.pocket" ? { ...(await this.service(url, meta.method, body, request.package, abort.signal)), url: meta.url } : await performNet({ ...meta, body }, { signal: abort.signal });
      this.log(`app net ${meta.method} ${url.host}${url.pathname.slice(0, 40)} ${response.status} ${response.body.length}B`);
      if (!this.open.has(h)) return;
      const event = { t: "done", h, status: response.status, url: response.url, headers: response.headers, bytes: response.body.length };
      reply(`@net ${h} ${response.body.length ? Buffer.from(response.body).toString("base64") : "-"} ${JSON.stringify(event)}`);
    } catch (failure) {
      if (!this.open.has(h)) return;
      const f = failure instanceof NetFailure ? failure : new NetFailure(NET_ERROR.other, failure instanceof Error ? failure.message : String(failure));
      this.log(`app net ${f.code}: ${f.message}`);
      reply(`@net ${h} - ${JSON.stringify({ t: "error", h, code: f.code, message: f.message.slice(0, 200) })}`);
    } finally {
      this.open.delete(h);
    }
  }

  cancel(h: number) {
    this.open.get(h)?.abort();
    this.open.delete(h);
  }

  close() {
    for (const abort of this.open.values()) abort.abort();
    this.open.clear();
  }
}
