import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { cloudConfig, condition, frame, parseReply } from "./voice.ts";

const ENV_KEYS = ["OMARCHY_VOICE_CONFIG", "VOLC_ASR_API_KEY", "VOLC_ASR_APP_KEY", "VOLC_ASR_ACCESS_KEY", "VOLC_ASR_RESOURCE_ID", "VOLC_ASR_ENDPOINT"];
const saved = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved.has(key)) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  saved.clear();
});

function setEnv(key: string, value: string | undefined) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function configFile(text: string) {
  const path = join(mkdtempSync(join(tmpdir(), "voice-")), "voice.json");
  writeFileSync(path, text);
  setEnv("OMARCHY_VOICE_CONFIG", path);
  return path;
}

function serverReply(payload: object, flags: number, compression = 0) {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const body = compression === 1 ? new Uint8Array(gzipSync(json)) : json;
  const seq = (flags & 1) === 1 ? 4 : 0;
  const out = new Uint8Array(8 + seq + body.length);
  const view = new DataView(out.buffer);
  out[0] = 0x11;
  out[1] = (9 << 4) | flags;
  out[2] = (1 << 4) | compression;
  if (seq) view.setInt32(4, -1, false);
  view.setUint32(4 + seq, body.length, false);
  out.set(body, 8 + seq);
  return out;
}

test("cloud config reads an API key, defaults to the 2.0 hour edition, and needs no restart", () => {
  configFile(JSON.stringify({ doubao: { apiKey: "key-1" } }));
  expect(cloudConfig()).toEqual({
    apiKey: "key-1",
    appKey: "",
    accessKey: "",
    resourceId: "volc.seedasr.sauc.duration",
    endpoint: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async",
  });
  configFile(JSON.stringify({ doubao: { apiKey: "key-2", resourceId: "volc.seedasr.sauc.concurrent" } }));
  expect(cloudConfig()?.apiKey).toBe("key-2");
  expect(cloudConfig()?.resourceId).toBe("volc.seedasr.sauc.concurrent");
});

test("cloud config accepts the legacy app key pair and environment overrides", () => {
  configFile(JSON.stringify({ doubao: { appKey: "app", accessKey: "secret" } }));
  expect(cloudConfig()?.apiKey).toBe("");
  expect(cloudConfig()?.appKey).toBe("app");
  setEnv("VOLC_ASR_API_KEY", "env-key");
  expect(cloudConfig()?.apiKey).toBe("env-key");
});

test("no key, malformed file or missing file means local recognition", () => {
  configFile(JSON.stringify({ doubao: { apiKey: "" } }));
  expect(cloudConfig()).toBeNull();
  configFile("not json");
  expect(cloudConfig()).toBeNull();
  setEnv("OMARCHY_VOICE_CONFIG", join(tmpdir(), "voice-does-not-exist.json"));
  expect(cloudConfig()).toBeNull();
});

test("frames carry the SAUC header, payload size and last flag", () => {
  const payload = new TextEncoder().encode("{}");
  const request = frame(1, 0, 1, 0, payload);
  expect([...request.subarray(0, 4)]).toEqual([0x11, 0x10, 0x10, 0]);
  expect(new DataView(request.buffer).getUint32(4, false)).toBe(2);
  expect(new TextDecoder().decode(request.subarray(8))).toBe("{}");

  const audio = frame(2, 0, 0, 0, new Uint8Array(4));
  expect([...audio.subarray(0, 4)]).toEqual([0x11, 0x20, 0x00, 0]);
  const last = frame(2, 2, 0, 0, new Uint8Array(0));
  expect([...last.subarray(0, 4)]).toEqual([0x11, 0x22, 0x00, 0]);
  const sequenced = frame(2, 1, 0, 0, new Uint8Array(0));
  expect(sequenced.length).toBe(12);
  expect(new DataView(sequenced.buffer).getInt32(4, false)).toBe(-1);
});

test("replies read text, last flag, gzip and error frames", () => {
  const reply = parseReply(serverReply({ result: { text: "你好" } }, 3));
  expect(reply).toEqual({ text: "你好", last: true });
  const partial = parseReply(serverReply({ result: { text: "" } }, 1));
  expect(partial).toEqual({ text: "", last: false });
  const zipped = parseReply(serverReply({ result: { text: "世界" } }, 3, 1));
  expect(zipped).toEqual({ text: "世界", last: true });

  const message = new TextEncoder().encode("bad key");
  const raw = new Uint8Array(16 + message.length);
  raw[0] = 0x11;
  raw[1] = 15 << 4;
  new DataView(raw.buffer).setUint32(4, 8 + message.length, false);
  new DataView(raw.buffer).setUint32(8, 45000001, false);
  raw.set(message, 16);
  expect(parseReply(raw).error).toContain("45000001");
  expect(parseReply(raw).error).toContain("bad key");
  expect(parseReply(new Uint8Array(2)).error).toBeTruthy();
});

test("condition removes DC offset and lifts speech to a stable peak; silence stays silent", () => {
  const silence = new Int16Array(1600).fill(40);
  condition(silence);
  expect(Math.max(...silence.map(Math.abs))).toBe(0);

  const speech = new Int16Array(1600);
  for (let i = 0; i < speech.length; i++) speech[i] = Math.round(1000 + 2000 * Math.sin((i * 2 * Math.PI) / 64));
  condition(speech);
  const peak = Math.max(...speech.map(Math.abs));
  expect(peak).toBeGreaterThan(21000);
  expect(peak).toBeLessThanOrEqual(22000);
});
