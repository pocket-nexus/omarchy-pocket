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
  let doubao: Record<string, unknown> = {};
  try {
    const file = JSON.parse(readFileSync(process.env.OMARCHY_VOICE_CONFIG || VOICE_CONFIG, "utf8"));
    if (file?.doubao && typeof file.doubao === "object") doubao = file.doubao;
  } catch {}
  const setting = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const apiKey = setting(process.env.VOLC_ASR_API_KEY) || setting(doubao.apiKey);
  const appKey = setting(process.env.VOLC_ASR_APP_KEY) || setting(doubao.appKey);
  const accessKey = setting(process.env.VOLC_ASR_ACCESS_KEY) || setting(doubao.accessKey);
  if (!apiKey && !(appKey && accessKey)) return null;
  return {
    apiKey,
    appKey,
    accessKey,
    resourceId: process.env.VOLC_ASR_RESOURCE_ID || setting(doubao.resourceId) || "volc.seedasr.sauc.duration",
    endpoint: process.env.VOLC_ASR_ENDPOINT || setting(doubao.endpoint) || "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async",
  };
}

// ---- Volcengine SAUC WebSocket binary protocol --------------------------------
const MSG_FULL_CLIENT = 1;
const MSG_AUDIO_ONLY = 2;
const MSG_FULL_SERVER = 9;
const MSG_ERROR = 15;
const FLAG_LAST = 2;

export function frame(msgType: number, flags: 0 | 2, serialization: number, compression: number, payload: Uint8Array): Uint8Array {
  // Client requests use unsequenced packets (flags 0, or 2 for the final audio).
  const out = new Uint8Array(8 + payload.length);
  out[0] = 0x11;
  out[1] = (msgType << 4) | flags;
  out[2] = (serialization << 4) | compression;
  new DataView(out.buffer).setUint32(4, payload.length, false);
  out.set(payload, 8);
  return out;
}

export type CloudReply = { text?: string; last?: boolean; error?: string };

export function parseReply(data: Uint8Array): CloudReply {
  if (data.length < 4) return { error: "short reply" };
  const headerSize = (data[0]! & 0x0f) * 4;
  if (data[0]! >> 4 !== 1 || !headerSize) return { error: "unexpected doubao asr header" };
  const type = data[1]! >> 4;
  const flags = data[1]! & 0x0f;
  const serialization = data[2]! >> 4;
  const compression = data[2]! & 0x0f;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const isError = type === MSG_ERROR;
  let at = headerSize;
  if (isError || (flags & 1)) at += 4; // error code or sequence number
  if (at + 4 > data.length) return { error: "short reply header" };
  const size = view.getUint32(at, false);
  at += 4;
  if (size !== data.length - at) return { error: "invalid doubao asr payload size" };
  if (!isError && (type !== MSG_FULL_SERVER || serialization !== 1)) return { error: "unexpected doubao asr reply" };
  if (compression > 1) return { error: "unsupported doubao asr compression" };
  let payload = data.subarray(at);
  if (compression === 1) {
    try {
      payload = new Uint8Array(gunzipSync(payload));
    } catch {
      return { error: "doubao asr gunzip failed" };
    }
  }
  const message = new TextDecoder().decode(payload);
  if (isError) return { error: `doubao asr error ${view.getUint32(headerSize, false)}: ${message.slice(0, 300)}` };
  let json: Record<string, any>;
  try {
    json = JSON.parse(message);
    if (!json || typeof json !== "object") return { error: "doubao asr bad json" };
  } catch {
    return { error: "doubao asr bad json" };
  }
  if (typeof json.code === "number" && json.code !== 0 && json.code !== 20000000) return { error: `doubao asr code ${json.code}: ${json.message ?? ""}` };
  if (typeof json.error === "string") return { error: json.error };
  const text = typeof json.result?.text === "string" ? json.result.text : undefined;
  return { text, last: (flags & FLAG_LAST) !== 0 || json.is_last_package === true };
}

/** One streaming recognition session for one press of the mic button. */
class DoubaoSession {
  private ws: WebSocket | null = null;
  private queue: Uint8Array[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private lastSent = false;
  private finished = false;
  private text = "";
  private resolve!: (text: string) => void;
  private reject!: (error: Error) => void;
  private done = new Promise<string>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });

  constructor(cfg: CloudConfig) {
    // A connection may fail while arecord is still running, before finish awaits it.
    void this.done.catch(() => {});
    const headers: Record<string, string> = {
      "X-Api-Resource-Id": cfg.resourceId,
      "X-Api-Request-Id": crypto.randomUUID(),
      "X-Api-Connect-Id": crypto.randomUUID(),
    };
    if (cfg.apiKey) headers["X-Api-Key"] = cfg.apiKey;
    else {
      headers["X-Api-App-Key"] = cfg.appKey;
      headers["X-Api-Access-Key"] = cfg.accessKey;
    }
    try {
      this.ws = new WebSocket(cfg.endpoint, { headers });
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const ws = this.ws;
    this.timer = setTimeout(() => this.close(new Error("doubao asr connect timed out")), 6000);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (this.finished) return;
      clearTimeout(this.timer);
      const payload = {
        user: { uid: "rgds", platform: "Linux" },
        audio: { format: "pcm", codec: "raw", rate: RATE, bits: 16, channel: 1 },
        request: { model_name: "bigmodel", enable_itn: true, enable_punc: true, enable_ddc: true, result_type: "full" },
      };
      this.send(frame(MSG_FULL_CLIENT, 0, 1, 0, new TextEncoder().encode(JSON.stringify(payload))));
      for (const packet of this.queue) this.send(packet);
      this.queue = [];
    };
    ws.onmessage = (event) => {
      if (this.finished) return;
      const reply = parseReply(new Uint8Array(event.data));
      if (reply.error !== undefined) return this.close(new Error(reply.error));
      if (reply.text !== undefined) this.text = reply.text;
      if (reply.last) {
        if (!this.lastSent) return this.close(new Error("doubao asr ended before the last audio packet"));
        this.resolve(this.text.trim());
        this.dispose();
      }
    };
    ws.onerror = () => this.close(new Error("doubao asr websocket error"));
    ws.onclose = () => this.close(new Error("doubao asr closed before the final reply"));
  }

  private send(packet: Uint8Array) {
    if (this.finished) return;
    try {
      this.ws!.send(packet);
      if (packet[1] === ((MSG_AUDIO_ONLY << 4) | FLAG_LAST)) {
        this.lastSent = true;
        this.timer = setTimeout(() => this.close(new Error("doubao asr final reply timed out")), 8000);
      }
    } catch {
      this.close(new Error("doubao asr send failed"));
    }
  }

  feed(pcm: Uint8Array, last = false) {
    if (this.finished) return;
    const packet = frame(MSG_AUDIO_ONLY, last ? FLAG_LAST : 0, 0, 0, pcm);
    if (this.ws?.readyState === WebSocket.CONNECTING) this.queue.push(packet);
    else this.send(packet);
  }

  finish(remainder: Uint8Array): Promise<string> {
    this.feed(remainder, true);
    return this.done;
  }

  close(error = new Error("doubao asr cancelled")) {
    if (this.finished) return;
    this.reject(error);
    this.dispose();
  }

  private dispose() {
    this.finished = true;
    clearTimeout(this.timer);
    this.queue = [];
    if (this.ws && this.ws.readyState < WebSocket.CLOSING) this.ws.close();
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

  constructor(private dir: string) {}

  available() {
    return existsSync(`${this.dir}/pocket-asr`) && existsSync(`${this.dir}/model/model.int8.onnx`);
  }

  private nextLine(): Promise<string | null> {
    const line = this.lines.buffered.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise((resolve) => (this.lines.waiting = resolve));
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const child = Bun.spawn(["nice", "-n", "5", `${this.dir}/pocket-asr`, `${this.dir}/model`], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, LD_LIBRARY_PATH: `${this.dir}/lib` },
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
    // A cloud fallback can reuse an idle local model without calling warm().
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.start();
    const child = this.child;
    if (!child) throw new Error("the recognizer exited");
    const head = new Uint32Array([samples.length]);
    child.stdin.write(new Uint8Array(head.buffer));
    child.stdin.write(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    child.stdin.flush();
    const line = await this.nextLine();
    if (line === null) throw new Error("the recognizer exited");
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
  private recognizer: Recognizer;
  private starting: Promise<void> | null = null;
  private recording: {
    press?: string;
    child: Bun.Subprocess<"ignore", "pipe", "ignore">;
    chunks: Int16Array[];
    done: Promise<void>;
    count: number;
    cloud: DoubaoSession | null;
    ending: boolean;
    cancelled: boolean;
    cloudAcc: Int16Array;
    cloudFill: number;
  } | null = null;

  constructor(private report: (state: VoiceReport) => void, asrDir = ASR) {
    this.recognizer = new Recognizer(asrDir);
  }

  available() {
    return !!cloudConfig() || this.recognizer.available();
  }

  async start(press?: string): Promise<void> {
    if (this.starting) return this.starting;
    if (this.recording) return;
    this.starting = this.begin(press);
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async begin(press?: string): Promise<void> {
    const cloud = cloudConfig();
    if (!cloud && !this.recognizer.available()) throw new Error("The voice model is not installed");
    await amixer("cset", "name=Capture MIC Path", "Main Mic");
    let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
    try {
      await amixer("sset", "MIC Boost Gain", BOOST);
      if (!cloud) this.recognizer.warm();
      child = Bun.spawn(["arecord", "-q", "-D", "hw:0,0", "-f", "S16_LE", "-c", "2", "-r", String(RATE), "-t", "raw", "-d", String(MAX_SECONDS)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    } catch (error) {
      await amixer("cset", "name=Capture MIC Path", "MIC OFF");
      throw error;
    }
    const chunks: Int16Array[] = [];
    const recording = {
      press, child, chunks, count: 0, done: Promise.resolve(), ending: false, cancelled: false,
      cloud: cloud ? new DoubaoSession(cloud) : null, cloudAcc: new Int16Array(CLOUD_PACKET), cloudFill: 0,
    };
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
        if (recording.cloud && !recording.cancelled) {
          let from = 0;
          while (from < left.length) {
            const take = Math.min(CLOUD_PACKET - recording.cloudFill, left.length - from);
            recording.cloudAcc.set(left.subarray(from, from + take), recording.cloudFill);
            recording.cloudFill += take;
            from += take;
            if (recording.cloudFill === CLOUD_PACKET) {
              recording.cloud.feed(new Uint8Array(recording.cloudAcc.buffer, recording.cloudAcc.byteOffset, recording.cloudFill * 2));
              recording.cloudFill = 0;
            }
          }
        }
        const now = Date.now();
        if (!recording.ending && now - lastReport >= 100) {
          lastReport = now;
          this.report({ state: "listening", level: Math.min(1, peak / 12000) });
        }
      }
    })();
    // arecord reached its limit: what it heard still counts
    void child.exited.then(() => {
      if (!recording.ending) this.onLimit?.();
    });
  }

  /** Called when a recording ends at MAX_SECONDS. */
  onLimit: (() => void) | null = null;

  /** Ends the recording and returns what was said; "" when nothing was. */
  stop(press?: string): Promise<string> {
    return this.endRecording(false, press);
  }

  async cancel(press?: string) {
    await this.endRecording(true, press);
  }

  private async endRecording(cancel: boolean, press?: string): Promise<string> {
    if (this.starting) await this.starting;
    const recording = this.recording;
    if (!recording || (press !== undefined && recording.press !== press)) return "";
    if (cancel) {
      recording.cancelled = true;
      recording.cloud?.close();
    }
    if (recording.ending) return "";
    recording.ending = true;
    try {
      try {
        recording.child.kill();
        await recording.child.exited;
        await recording.done;
      } finally {
        await amixer("cset", "name=Capture MIC Path", "MIC OFF");
      }
      if (recording.cancelled || recording.count < SHORTEST) return "";
      this.report({ state: "decoding", level: 0 });
      if (recording.cloud) {
        try {
          const remainder = new Uint8Array(recording.cloudAcc.buffer, 0, recording.cloudFill * 2);
          const text = await recording.cloud.finish(remainder);
          return recording.cancelled ? "" : text;
        } catch (error) {
          if (recording.cancelled) return "";
          if (!this.recognizer.available()) throw error;
        }
      }
      const samples = new Int16Array(recording.count);
      let at = 0;
      for (const chunk of recording.chunks) {
        samples.set(chunk, at);
        at += chunk.length;
      }
      condition(samples);
      const text = await this.recognizer.decode(samples);
      return recording.cancelled ? "" : text;
    } finally {
      recording.cloud?.close();
      this.recording = null;
      this.report({ state: "idle", level: 0 });
    }
  }

  shutdown() {
    void this.cancel().catch(() => {});
    this.recognizer.stop();
  }
}
