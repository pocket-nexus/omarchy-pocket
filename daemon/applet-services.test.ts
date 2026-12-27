// The applets' services behind this daemon's service host.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, type ServiceRequest } from "../vendor/pocket-hub/tools/companion/services.ts";
import { APPLET_SERVICES, provider } from "./applet-services.ts";

const request = (path: string, more: Partial<ServiceRequest> = {}): ServiceRequest => ({
  method: "GET",
  path: path.split("?")[0]!,
  query: new URLSearchParams(path.split("?")[1] ?? ""),
  body: new Uint8Array(0),
  maxBytes: 1024 * 1024,
  console: { name: "test", address: "127.0.0.1", localAddress: "127.0.0.1" },
  signal: new AbortController().signal,
  ...more,
});
const json = (answer: { body: Uint8Array }) => JSON.parse(new TextDecoder().decode(answer.body));

test("a service sees the request's method, path, query and body, and its answer comes back", async () => {
  let stopped = false;
  const echo = provider("echo", {
    fetch: async (r) => Response.json({ method: r.method, path: new URL(r.url).pathname, q: new URL(r.url).searchParams.get("q"), body: await r.text() }, { status: 202 }),
    stop: () => void (stopped = true),
  });
  const get = await serve(echo, request("/a/b?q=%E4%BD%A0%20%26"));
  expect([get.status, get.headers["content-type"]]).toEqual([202, expect.stringContaining("application/json")]);
  expect(json(get)).toEqual({ method: "GET", path: "/a/b", q: "你 &", body: "" });
  expect(json(await serve(echo, request("/a", { method: "POST", body: new TextEncoder().encode("hello") })))).toEqual({ method: "POST", path: "/a", q: null, body: "hello" });
  echo.close!();
  expect(stopped).toBe(true);
});

test("each service answers from a store of its own", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "applet-services-"));
  const path = process.env.PATH;
  const started = Object.entries(APPLET_SERVICES).map(([name, factory]) => [name, factory({ storeDir, log: () => {} })] as const);
  try {
    expect(started.map(([name]) => name).sort()).toEqual(["discord", "podcasts", "youtube"]);
    for (const [, service] of started) expect((await serve(service, request("/no-such-path"))).status).toBe(404);
    // without a token Discord says where one goes
    const discord = started.find(([name]) => name === "discord")![1];
    expect(JSON.stringify(json(await serve(discord, request("/guilds"))))).toContain("services/discord/token");
    // the store's own yt-dlp comes before the system's, once however often the service starts
    APPLET_SERVICES.youtube!({ storeDir, log: () => {} }).close!();
    expect(process.env.PATH!.split(":").filter((dir) => dir === join(storeDir, "tools"))).toHaveLength(1);
    expect(process.env.PATH!.startsWith(join(storeDir, "tools"))).toBe(true);
  } finally {
    for (const [, service] of started) service.close!();
    process.env.PATH = path;
    rmSync(storeDir, { recursive: true, force: true });
  }
});
