// Voice input: the RK817's main microphone through arecord. Recognition either
// runs on the device with a Paraformer model (asr/pocket-asr.c) with no network,
// or, when Doubao (Volcengine speech) credentials are configured, streams the
// microphone to the cloud service and keeps the local model as an offline
// fallback. Recording opens the codec's capture path and closing it turns the
// path off again. The local recognizer starts with the first recording and exits
// IDLE_MS after the last. A recording stops by itself at MAX_SECONDS.
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const ASR = "/usr/lib/omarchy-pocket/asr";
const RATE = 16000;
const MAX_SECONDS = 60;
const IDLE_MS = 5 * 60 * 1000;
/** Under this many samples a press was a slip: a third of a second. */
const SHORTEST = RATE / 3;
/** The analog gain that keeps speech at arm's length under clipping. */
const BOOST = "2";
/** 200 ms of 16 kHz mono PCM per audio packet, the rate the service likes best. */
const CLOUD_PACKET = (RATE * 200) / 1000;
const VOICE_CONFIG = `${process.env.HOME ?? "/home/omarchy"}/.config/omarchy-pocket/voice.json`;

export type VoiceReport = { state: "listening" | "decoding" | "idle"; level: number };

const amixer = (...args: string[]) => Bun.spawn(["amixer", "-q", "-c", "0", ...args], { stdout: "ignore", stderr: "ignore" }).exited;

export type CloudConfig = {
  apiKey: string;
  appKey: string;
  accessKey: string;
  resourceId: string;
  endpoint: string;
};

/**
 * Reads the voice config on every recording so a key added later needs no restart.
 * `~/.config/omarchy-pocket/voice.json`:
 *   { "doubao": { "apiKey": "<Volcengine API key>", "resourceId": "volc.seedasr.sauc.duration" } }
 * A legacy pair `appKey` + `accessKey` works in place of `apiKey`. The
 * resourceId defaults to the streaming 2.0 hour edition; use
 * `volc.seedasr.sauc.concurrent` for the concurrency edition.
 */
export function cloudConfig(): CloudConfig | null {
  let file: Record<string, any> = {};
  for (const path of [process.env.OMARCHY_VOICE_CONFIG, VOICE_CONFIG]) {
    if (!path) continue;
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
      break;
    } catch {}
  }
  const doubao = (file.doubao ?? {}) as Record<string, any>;
  const apiKey = process.env.VOLC_ASR_API_KEY || doubao.apiKey || "";
  const appKey = process.env.VOLC_ASR_APP_KEY || doubao.appKey || "";
  const accessKey = process.env.VOLC_ASR_ACCESS_KEY || doubao.accessKey || "";
  if (!apiKey && !(appKey && accessKey)) return null;
  return {
    apiKey,
    appKey,
    accessKey,
    resourceId: process.env.VOLC_ASR_RESOURCE_ID || doubao.resourceId || "volc.seedasr.sauc.duration",
    endpoint: process.env.VOLC_ASR_ENDPOINT || doubao.endpoint || "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async",
  };
}

// ---- Volcengine SAUC WebSocket binary protocol --------------------------------
const MSG_FULL_CLIENT = 1;
const MSG_AUDIO_ONLY = 2;
const MSG_FULL_SERVER = 9;
const MSG_ERROR = 15;
const FLAG_LAST = 2;

export function frame(msgType: number, flags: number, serialization: number, compression: number, payload: Uint8Array): Uint8Array {
  const hasSequence = (flags & 1) === 1;
  const out = new Uint8Array(4 + (hasSequence ? 4 : 0) + 4 + payload.length);
  out[0] = (1 << 4) | 1; // protocol version 1, header size 4 bytes
  out[1] = (msgType << 4) | flags;
  out[2] = (serialization << 4) | compression;
  out[3] = 0;
  const view = new DataView(out.buffer);
  let at = 4;
  if (hasSequence) {
    view.setInt32(at, -1, false);
    at += 4;
  }
  view.setUint32(at, payload.length, false);
  out.set(payload, at + 4);
  return out;
}

export type CloudReply = { text?: string; last?: boolean; error?: string };

export function parseReply(data: Uint8Array): CloudReply {
  if (data.length < 4) return { error: "short reply" };
  const headerSize = Math.max(1, data[0]! & 0x0f) * 4;
  const type = data[1]! >> 4;
  const flags = data[1]! & 0x0f;
  const serialization = data[2]! >> 4;
  const compression = data[2]! & 0x0f;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = headerSize;
  if (flags & 1) at += 4; // sequence number present
  if (at + 4 > data.length) return { error: "short reply header" };
  let size = view.getUint32(at, false);
  at += 4;
  if (type === MSG_ERROR) {
    if (at + 8 > data.length) return { error: "doubao asr error frame" };
    const code = view.getUint32(at, false);
    at += 8;
    const payload = data.subarray(at, Math.min(data.length, at + size));
    return { error: `doubao asr error ${code}: ${new TextDecoder().decode(payload).slice(0, 300)}` };
  }
  if (type !== MSG_FULL_SERVER || serialization !== 1 || at > data.length) return { error: "unexpected doubao asr reply" };
  let payload = data.subarray(at, Math.min(data.length, at + size));
  if (compression === 1) {
    try {
      payload = new Uint8Array(gunzipSync(payload));
    } catch {
      return { error: "doubao asr gunzip failed" };
    }
  }
  let json: Record<string, any>;
  try {
    json = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return { error: "doubao asr bad json" };
  }
  if (typeof json.code === "number" && json.code !== 0) return { error: `doubao asr code ${json.code}: ${json.message ?? ""}` };
  if (typeof json.error === "string") return { error: json.error };
  const text = typeof json.result?.text === "string" ? json.result.text : undefined;
  return { text, last: (flags & FLAG_LAST) !== 0 || json.is_last_package === true };
}

/** One streaming recognition session for one press of the mic button. */
class DoubaoSession {
  private ws: WebSocket | null = null;
  private opened = false;
  private queue: Uint8Array[] = [];
  private ready: Promise<void>;
  private text = "";
  private failure: Error | null = null;
  private finished = false;
  private lastSent = false;
  private settle!: (text: string) => void;
  private fail!: (error: Error) => void;
  private done: Promise<string>;

  constructor(private cfg: CloudConfig) {
    this.done = new Promise<string>((resolve, reject) => {
      this.settle = resolve;
      this.fail = reject;
    });
    this.done.catch(() => {});
    this.ready = this.open();
  }

  private open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let opened = false;
      const broken = (error: Error) => {
        if (!this.failure) this.failure = error;
        if (!opened) {
          opened = true;
          reject(error);
        }
        this.finishError(error);
      };
      try {
        const headers: Record<string, string> = {
          "X-Api-Resource-Id": this.cfg.resourceId,
          "X-Api-Request-Id": crypto.randomUUID(),
          "X-Api-Connect-Id": crypto.randomUUID(),
        };
        if (this.cfg.apiKey) headers["X-Api-Key"] = this.cfg.apiKey;
        else {
          headers["X-Api-App-Key"] = this.cfg.appKey;
          headers["X-Api-Access-Key"] = this.cfg.accessKey;
        }
        const ws = new WebSocket(this.cfg.endpoint, { headers } as any);
        this.ws = ws;
        ws.binaryType = "arraybuffer";
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {}
          broken(new Error("doubao asr connect timed out"));
        }, 6000);
        ws.onopen = () => {
          clearTimeout(timer);
          const payload = {
            user: { uid: "rgds", platform: "Linux" },
            audio: { format: "pcm", codec: "raw", rate: RATE, bits: 16, channel: 1 },
            request: {
              model_name: "bigmodel",
              enable_itn: true,
              enable_punc: true,
              enable_ddc: true,
              result_type: "full",
            },
          };
          ws.send(frame(MSG_FULL_CLIENT, 0, 1, 0, new TextEncoder().encode(JSON.stringify(payload))));
          this.opened = true;
          for (const audio of this.queue) ws.send(frame(MSG_AUDIO_ONLY, 0, 0, 0, audio));
          this.queue = [];
          if (!opened) {
            opened = true;
            resolve();
          }
        };
        ws.onmessage = (event) => {
          try {
            const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : new Uint8Array((event.data as ArrayBufferView).buffer, (event.data as ArrayBufferView).byteOffset, (event.data as ArrayBufferView).byteLength);
            const reply = parseReply(bytes);
            if (reply.error) {
              broken(new Error(reply.error));
              return;
            }
            if (typeof reply.text === "string" && reply.text) this.text = reply.text;
            if (reply.last) {
              try {
                ws.close();
              } catch {}
              this.finishText(this.text.trim());
            }
          } catch (error) {
            broken(error instanceof Error ? error : new Error(String(error)));
          }
        };
        ws.onerror = () => broken(new Error("doubao asr websocket error"));
        ws.onclose = () => {
          clearTimeout(timer);
          if (!opened) {
            opened = true;
            reject(this.failure ?? new Error("doubao asr closed before ready"));
            return;
          }
          if (this.lastSent) this.finishText(this.text.trim());
          else if (!this.finished) this.finishError(this.failure ?? new Error("doubao asr closed"));
        };
      } catch (error) {
        broken(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private finishText(text: string) {
    if (this.finished) return;
    this.finished = true;
    this.settle(text);
  }

  private finishError(error: Error) {
    if (this.finished) return;
    this.finished = true;
    this.fail(error);
  }

  /** Queues or streams one chunk of mono s16le PCM. */
  feed(pcm: Uint8Array) {
    if (this.finished || this.failure) return;
    const copy = new Uint8Array(pcm);
    if (this.opened && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(frame(MSG_AUDIO_ONLY, 0, 0, 0, copy));
      } catch {}
    } else this.queue.push(copy);
  }

  /** Sends the remaining audio as the last packet and waits for the final text. */
  async finish(remainder: Uint8Array, timeoutMs = 8000): Promise<string> {
    try {
      await this.ready;
    } catch (error) {
      throw this.failure ?? (error instanceof Error ? error : new Error(String(error)));
    }
    if (this.failure) throw this.failure;
    if (!this.finished && !this.lastSent) {
      this.lastSent = true;
      try {
        this.ws!.send(frame(MSG_AUDIO_ONLY, FLAG_LAST, 0, 0, new Uint8Array(remainder)));
      } catch {
        this.finishError(new Error("doubao asr send failed"));
      }
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => {
        if (this.text.trim()) resolve(this.text.trim());
        else reject(new Error("doubao asr timed out"));
      }, timeoutMs);
    });
    try {
      return await Promise.race([this.done, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      this.close();
    }
  }

  close() {
    this.finished = true;
    try {
      this.ws?.close();
    } catch {}
  }
}

/** The DC offset gone and the peak at 70% of full scale. Silence stays silence. */
export function condition(samples: Int16Array) {
  if (!samples.length) return;
  let sum = 0;
  for (const s of samples) sum += s;
  const mean = sum / samples.length;
  let peak = 1;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-32768, Math.min(32767, samples[i]! - mean));
    samples[i] = v;
    peak = Math.max(peak, Math.abs(v));
  }
  if (peak < 300) return;
  const gain = Math.min(12, 22000 / peak);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.max(-32768, Math.min(32767, samples[i]! * gain));
}

class Recognizer {
  private child: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private lines: { buffered: string[]; waiting: ((line: string | null) => void) | null } = { buffered: [], waiting: null };
  private ready: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private nextLine(): Promise<string | null> {
    const line = this.lines.buffered.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve) => (this.lines.waiting = resolve));
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const child = Bun.spawn(["nice", "-n", "5", `${ASR}/pocket-asr`, `${ASR}/model`], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, LD_LIBRARY_PATH: `${ASR}/lib` },
    });
    this.child = child;
    this.lines = { buffered: [], waiting: null };
    const lines = this.lines;
    void (async () => {
      const decoder = new TextDecoder();
      let partial = "";
      for await (const chunk of child.stdout) {
        partial += decoder.decode(chunk, { stream: true });
        for (let at = partial.indexOf("\n"); at >= 0; at = partial.indexOf("\n")) {
          const line = partial.slice(0, at);
          partial = partial.slice(at + 1);
          if (lines.waiting) {
            lines.waiting(line);
            lines.waiting = null;
          } else lines.buffered.push(line);
        }
      }
      lines.waiting?.(null);
      lines.waiting = null;
      if (this.child === child) {
        this.child = null;
        this.ready = null;
      }
    })();
    this.ready = this.nextLine().then((line) => {
      if (line !== "ready") {
        this.ready = null;
        throw new Error("the recognizer did not start");
      }
    });
    return this.ready;
  }

  /** Keeps the model loaded through the next recording. */
  warm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    void this.start().catch(() => {});
  }

  async decode(samples: Int16Array): Promise<string> {
    await this.start();
    const child = this.child;
    if (!child) throw new Error("the recognizer exited");
    const head = new Uint32Array([samples.length]);
    child.stdin.write(new Uint8Array(head.buffer));
    child.stdin.write(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    child.stdin.flush();
    const line = await this.nextLine();
    if (line === null) throw new Error("the recognizer exited");
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), IDLE_MS);
    return line.trim();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.child?.kill();
    this.child = null;
    this.ready = null;
  }
}

export class Voice {
  private recognizer = new Recognizer();
  private cloud: DoubaoSession | null = null;
  private recording: {
    child: Bun.Subprocess<"ignore", "pipe", "ignore">;
    chunks: Int16Array[];
    done: Promise<void>;
    count: number;
    cloudAcc: Int16Array;
    cloudFill: number;
  } | null = null;
  private decoding = false;

  constructor(private report: (state: VoiceReport) => void) {}

  private localAvailable() {
    return existsSync(`${ASR}/pocket-asr`) && existsSync(`${ASR}/model/model.int8.onnx`);
  }

  available() {
    if (cloudConfig()) return true;
    return this.localAvailable();
  }

  async start(): Promise<void> {
    if (this.recording || this.decoding) return;
    const cloud = cloudConfig();
    if (!cloud && !this.localAvailable()) throw new Error("The voice model is not installed");
    this.cloud?.close();
    this.cloud = cloud ? new DoubaoSession(cloud) : null;
    await amixer("cset", "name=Capture MIC Path", "Main Mic");
    await amixer("sset", "MIC Boost Gain", BOOST);
    if (!this.cloud) this.recognizer.warm();
    const child = Bun.spawn(["arecord", "-q", "-D", "hw:0,0", "-f", "S16_LE", "-c", "2", "-r", String(RATE), "-t", "raw", "-d", String(MAX_SECONDS)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const chunks: Int16Array[] = [];
    const recording = { child, chunks, count: 0, cloudAcc: new Int16Array(CLOUD_PACKET), cloudFill: 0, done: Promise.resolve() };
    this.recording = recording;
    this.report({ state: "listening", level: 0 });
    recording.done = (async () => {
      let carry = new Uint8Array(0);
      let mean = 0;
      let lastReport = 0;
      for await (const chunk of child.stdout) {
        const bytes = new Uint8Array(carry.length + chunk.length);
        bytes.set(carry);
        bytes.set(chunk, carry.length);
        const frames = Math.floor(bytes.length / 4);
        carry = bytes.slice(frames * 4);
        const view = new DataView(bytes.buffer, bytes.byteOffset, frames * 4);
        // the microphone is the left channel; the right is silent
        const left = new Int16Array(frames);
        let peak = 0;
        for (let i = 0; i < frames; i++) {
          const s = view.getInt16(i * 4, true);
          left[i] = s;
          mean += (s - mean) * 0.001;
          peak = Math.max(peak, Math.abs(s - mean));
        }
        chunks.push(left);
        recording.count += frames;
        const session = this.cloud;
        if (session && this.recording === recording) {
          let from = 0;
          while (from < left.length) {
            const take = Math.min(CLOUD_PACKET - recording.cloudFill, left.length - from);
            recording.cloudAcc.set(left.subarray(from, from + take), recording.cloudFill);
            recording.cloudFill += take;
            from += take;
            if (recording.cloudFill === CLOUD_PACKET) {
              session.feed(new Uint8Array(recording.cloudAcc.buffer, recording.cloudAcc.byteOffset, recording.cloudFill * 2));
              recording.cloudFill = 0;
            }
          }
        }
        const now = Date.now();
        if (this.recording === recording && now - lastReport >= 100) {
          lastReport = now;
          this.report({ state: "listening", level: Math.min(1, peak / 12000) });
        }
      }
    })();
    // arecord reached its limit: what it heard still counts
    void child.exited.then(() => {
      if (this.recording === recording) this.onLimit?.();
    });
  }

  /** Called when a recording ends at MAX_SECONDS. */
  onLimit: (() => void) | null = null;

  private async endRecording(): Promise<{ samples: Int16Array; remainder: Uint8Array }> {
    const recording = this.recording;
    if (!recording) return { samples: new Int16Array(0), remainder: new Uint8Array(0) };
    this.recording = null;
    recording.child.kill();
    await recording.child.exited;
    await recording.done;
    await amixer("cset", "name=Capture MIC Path", "MIC OFF");
    const all = new Int16Array(recording.count);
    let at = 0;
    for (const chunk of recording.chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    const remainder = recording.cloudFill > 0 ? new Uint8Array(recording.cloudAcc.buffer.slice(0, recording.cloudFill * 2)) : new Uint8Array(0);
    return { samples: all, remainder };
  }

  /** Ends the recording and returns what was said; "" when nothing was. */
  async stop(): Promise<string> {
    const { samples, remainder } = await this.endRecording();
    if (samples.length < SHORTEST) {
      this.cloud?.close();
      this.cloud = null;
      this.report({ state: "idle", level: 0 });
      return "";
    }
    const session = this.cloud;
    this.cloud = null;
    this.decoding = true;
    this.report({ state: "decoding", level: 0 });
    try {
      if (session) {
        try {
          return await session.finish(remainder);
        } catch (error) {
          // No cloud result: use the on-device model when it is there.
          if (!this.localAvailable()) throw error;
        }
      }
      condition(samples);
      return await this.recognizer.decode(samples);
    } finally {
      this.decoding = false;
      this.report({ state: "idle", level: 0 });
    }
  }

  async cancel() {
    this.cloud?.close();
    this.cloud = null;
    await this.endRecording();
    this.report({ state: "idle", level: 0 });
  }

  shutdown() {
    this.cloud?.close();
    this.cloud = null;
    this.recording?.child.kill();
    this.recognizer.stop();
  }
}
