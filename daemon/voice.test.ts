import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Voice, cloudConfig, condition, frame, parseReply } from "./voice.ts";

const ENV_KEYS = ["OMARCHY_VOICE_CONFIG", "VOLC_ASR_API_KEY", "VOLC_ASR_APP_KEY", "VOLC_ASR_ACCESS_KEY", "VOLC_ASR_RESOURCE_ID", "VOLC_ASR_ENDPOINT"];
const saved = new Map<string, string | undefined>();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "voice-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.OMARCHY_VOICE_CONFIG = join(dir, "voice.json");
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  mock.restore();
  rmSync(dir, { recursive: true, force: true });
});

function configFile(text: string) {
  writeFileSync(join(dir, "voice.json"), text);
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
  process.env.VOLC_ASR_API_KEY = "env-key";
  expect(cloudConfig()?.apiKey).toBe("env-key");
});

test("no key, malformed file or missing file means local recognition", () => {
  configFile(JSON.stringify({ doubao: { apiKey: "" } }));
  expect(cloudConfig()).toBeNull();
  configFile("not json");
  expect(cloudConfig()).toBeNull();
  configFile("null");
  expect(cloudConfig()).toBeNull();
  configFile('{"doubao":{"apiKey":42}}');
  expect(cloudConfig()).toBeNull();
  process.env.OMARCHY_VOICE_CONFIG = join(dir, "missing.json");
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
});

test("replies read text, last flag, gzip and error frames", () => {
  const reply = parseReply(serverReply({ result: { text: "你好" } }, 3));
  expect(reply).toEqual({ text: "你好", last: true });
  const partial = parseReply(serverReply({ result: { text: "" } }, 1));
  expect(partial).toEqual({ text: "", last: false });
  const zipped = parseReply(serverReply({ result: { text: "世界" } }, 3, 1));
  expect(zipped).toEqual({ text: "世界", last: true });

  const message = new TextEncoder().encode("bad key");
  const raw = new Uint8Array(12 + message.length);
  raw[0] = 0x11;
  raw[1] = 15 << 4;
  new DataView(raw.buffer).setUint32(8, message.length, false);
  new DataView(raw.buffer).setUint32(4, 45000001, false);
  raw.set(message, 12);
  expect(parseReply(raw).error).toContain("45000001");
  expect(parseReply(raw).error).toContain("bad key");
  expect(parseReply(raw.subarray(0, -1)).error).toContain("size");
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

/** Release the final stereo frames only after stop signals the recorder. */
function captureFixture(onRecorder?: (end: () => void) => void) {
  const stereo = (frames: number, left: number) => {
    const data = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) data.writeInt16LE(left, i * 4);
    return data;
  };
  function recorder() {
    let pipe: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        pipe = controller;
        controller.enqueue(stereo(6400, 1));
      },
    });
    const exit = Promise.withResolvers<number>();
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      pipe.enqueue(stereo(479, 2));
      pipe.close();
      exit.resolve(0);
    };
    onRecorder?.(end);
    return { stdout, exited: exit.promise, kill: end };
  }
  const spawn = Bun.spawn;
  spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Parameters<typeof Bun.spawn>[1]) => {
    if (argv[0] === "amixer") return { exited: Promise.resolve(0) };
    if (argv[0] === "arecord") return recorder();
    return spawn(argv, options);
  }) as typeof Bun.spawn);
  mkdirSync(join(dir, "model"));
  writeFileSync(join(dir, "model/model.int8.onnx"), "");
  writeFileSync(join(dir, "pocket-asr"), `#!${process.execPath}
console.log("ready");
let data = Buffer.alloc(0);
for await (const chunk of Bun.stdin.stream()) {
  data = Buffer.concat([data, chunk]);
  if (data.length >= 4 && data.length === 4 + data.readUInt32LE() * 2) {
    console.log("local " + data.readUInt32LE());
    break;
  }
}
`, { mode: 0o700 });
  return new Voice(() => {}, dir);
}

function cloudFixture(onAudio: (ws: Bun.ServerWebSocket<undefined>, packet: Buffer) => void) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (req.headers.get("X-Api-Key") === "test" && server.upgrade(req)) return;
      return new Response(null, { status: 403 });
    },
    websocket: {
      message(ws, data) {
        const packet = Buffer.from(data);
        if (packet[1]! >> 4 === 2) onAudio(ws, packet);
      },
    },
  });
  configFile(JSON.stringify({ doubao: { apiKey: "test", endpoint: `ws://127.0.0.1:${server.port}` } }));
  return server;
}

test("stop drains the recorder and sends every mono sample before accepting final text", async () => {
  const voice = captureFixture();
  const packets: Buffer[] = [];
  const server = cloudFixture((ws, packet) => {
    packets.push(packet);
    if (packet[1] === 0x22) ws.send(serverReply({ result: { text: "final" } }, 3));
  });
  try {
    await voice.start();
    const result = voice.stop();
    expect(await voice.stop()).toBe("");
    expect(await result).toBe("final");
    expect(packets.map(p => [p[1], p.readUInt32BE(4)])).toEqual([[0x20, 6400], [0x20, 6400], [0x22, 958]]);
    const pcm = Buffer.concat(packets.map(p => p.subarray(8)));
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
    expect(samples.length).toBe(6879);
    expect(samples.subarray(0, 6400).every(s => s === 1)).toBe(true);
    expect(samples.subarray(6400).every(s => s === 2)).toBe(true);
  } finally {
    await voice.cancel();
    void server.stop(true);
  }
});

for (const failure of ["disconnect", "timeout"]) {
  test(`a partial followed by ${failure} decodes the entire capture locally`, async () => {
    const voice = captureFixture();
    const server = cloudFixture((ws, packet) => {
      if (packet[1] === 0x22) {
        ws.send(serverReply({ result: { text: "partial" } }, 1));
        if (failure === "disconnect") ws.close();
      }
    });
    try {
      await voice.start();
      expect(await voice.stop()).toBe("local 6879");
    } finally {
      voice.shutdown();
      void server.stop(true);
    }
  }, 15000);
}

test("a handshake failure before stop still allows offline fallback", async () => {
  const voice = captureFixture();
  configFile(JSON.stringify({ doubao: { apiKey: "test", endpoint: "invalid url" } }));
  try {
    await voice.start();
    expect(await voice.stop()).toBe("local 6879");
  } finally {
    voice.shutdown();
  }
});

test("cancel while waiting for a final reply discards the recording", async () => {
  const voice = captureFixture();
  const last = Promise.withResolvers<void>();
  const server = cloudFixture((_ws, packet) => {
    if (packet[1] === 0x22) last.resolve();
  });
  try {
    await voice.start();
    const result = voice.stop();
    await last.promise;
    await voice.cancel();
    expect(await result).toBe("");
  } finally {
    voice.shutdown();
    void server.stop(true);
  }
});

test("without credentials, voiceStop uses the installed local recognizer", async () => {
  const voice = captureFixture();
  try {
    await voice.start();
    expect(await voice.stop()).toBe("local 6879");
  } finally {
    voice.shutdown();
  }
});

test("a Menu press during touch dictation cannot stop or cancel the touch recording", async () => {
  const voice = captureFixture();
  try {
    const touch = voice.start();
    await voice.start("menu");
    await touch;
    await voice.cancel("menu");
    expect(await voice.stop("menu")).toBe("");
    expect(await voice.stop()).toBe("local 6879");
  } finally {
    voice.shutdown();
  }
});

test("release after the recording limit cannot stop the next recording", async () => {
  let end!: () => void;
  const voice = captureFixture(stop => { end = stop; });
  const server = cloudFixture((ws, packet) => {
    if (packet[1] === 0x22) ws.send(serverReply({ result: { text: "final" } }, 3));
  });
  const limited = Promise.withResolvers<string>();
  voice.onLimit = () => void voice.stop().then(limited.resolve, limited.reject);
  try {
    await voice.start("previous");
    end();
    expect(await limited.promise).toBe("final");
    const start = voice.start("current");
    expect(await voice.stop("previous")).toBe("");
    await start;
    await voice.cancel("previous");
    expect(await voice.stop("current")).toBe("final");
    expect(await voice.stop("current")).toBe("");
  } finally {
    voice.shutdown();
    void server.stop(true);
  }
});
