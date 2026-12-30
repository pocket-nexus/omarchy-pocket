// What a call sounds like: the ringing (feedbackd, which also vibrates and
// keeps the phone's silent profile) and where the voice goes (callaudiod:
// the earpiece or the speaker, the microphone on or off). Both play through
// PulseAudio, which is looked after here (mend).
import { type Bus, Variant } from "./bus.ts";

const FEEDBACK = ["org.sigxcpu.Feedback", "/org/sigxcpu/Feedback", "org.sigxcpu.Feedback"] as const;
const AUDIO = ["org.mobian_project.CallAudio", "/org/mobian_project/CallAudio", "org.mobian_project.CallAudio"] as const;
const PULSE = "org.pulseaudio.Server";
const SYSTEMD = "org.freedesktop.systemd1";
const SYSTEMD_PATH = "/org/freedesktop/systemd1";
const APP = "dev.omarchy.pocket";
const MODE = { normal: 0, call: 1 };
/** a second call that knocks: seconds of it, quietly */
const KNOCK_S = 15;
/** ms PulseAudio has to be back with an output: half a second, more while the desktop starts */
const BACK_MS = 15_000;

export interface SoundOptions {
  /** whether PulseAudio has an output of the phone's */
  audible(): Promise<boolean>;
  log(...parts: unknown[]): void;
  /** BACK_MS, shorter for a test */
  wait?: number;
}

export class Sound {
  /** the ringing's id with feedbackd; asked for but not answered yet: 0 */
  private ringing: number | null = null;
  private wanted: "ring" | "knock" | null = null;
  private inCall = false;
  private mended = false;
  /** the state callaudiod last told; null when it does not run */
  muted: boolean | null = null;
  speaker: boolean | null = null;

  constructor(private readonly bus: Bus, private readonly changed: () => void, private readonly o: SoundOptions) {}

  async start() {
    await this.bus.on({ sender: AUDIO[0], path: AUDIO[1], interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged" }, () => void this.read());
    await this.bus.on({ sender: FEEDBACK[0], path: FEEDBACK[1], interface: FEEDBACK[2], member: "FeedbackEnded" }, ({ body }) => {
      if (this.ringing === body[0]) this.ringing = null;
    });
    await this.read();
  }

  /** Not a command: callaudiod stays unasked until a call, so a phone without it still texts. */
  private async read() {
    if (!(await this.bus.owner(AUDIO[0]))) return;
    const props = await this.bus.props(...AUDIO).catch(() => null);
    if (!props) return;
    this.muted = Number(props.MicState) === 0;
    this.speaker = Number(props.SpeakerState) === 1;
    this.changed();
  }

  private audio(member: string, signature: string, value: unknown) {
    return this.bus.call(...AUDIO, member, signature, [value]);
  }

  /** Ringing for a call, a knock during another, or silence. */
  async ring(how: "ring" | "knock" | null) {
    if (how === this.wanted) return;
    this.wanted = how;
    if (this.ringing) {
      void this.bus.call(...FEEDBACK, "EndFeedback", "u", [this.ringing]).catch(() => {});
      this.ringing = null;
    }
    if (!how) return;
    try {
      // 0 seconds: until it is ended
      const [id] = (await this.bus.call(...FEEDBACK, "TriggerFeedback", "ssa{sv}i", [APP, "phone-incoming-call", how === "knock" ? { profile: new Variant("s", "quiet") } : {}, how === "knock" ? KNOCK_S : 0])) as [number];
      this.ringing = id;
      // it was answered meanwhile
      if (this.wanted !== how) {
        this.ringing = null;
        void this.bus.call(...FEEDBACK, "EndFeedback", "u", [id]).catch(() => {});
      }
    } catch (error) {
      this.o.log("ringing:", error instanceof Error ? error.message : error);
    }
  }

  event(name: string) {
    void this.bus.call(...FEEDBACK, "TriggerFeedback", "ssa{sv}i", [APP, name, {}, -1]).catch(() => {});
  }

  /** The voice path opens with the first call and closes after the last. */
  async call(on: boolean) {
    if (on === this.inCall) return;
    this.inCall = on;
    try {
      if (!on) {
        await this.audio("MuteMic", "b", false);
        await this.audio("EnableSpeaker", "b", false);
      }
      await this.audio("SelectMode", "u", on ? MODE.call : MODE.normal);
    } catch (error) {
      this.o.log("call audio:", error instanceof Error ? error.message : error);
    }
    await this.read();
  }

  /**
   * PulseAudio stays with the session bus it started on. When the desktop crashes or is started anew, that bus ends,
   * and PulseAudio plays on with the output it has but can make no other. The next call switches the card, which
   * takes another output: from then on the phone is silent, calls do not ring, and no setting of the card helps.
   * PulseAudio started anew does. So it is, before a call needs it: once, and only while `idle` says there is no
   * call. False: there is no sound after that either.
   */
  async mend(idle: () => boolean): Promise<boolean> {
    if (this.mended || (await this.bus.owner(PULSE))) return true;
    const [pulse, bus] = await Promise.all(["pulseaudio", "dbus"].map((unit) => this.bus.props(SYSTEMD, `${SYSTEMD_PATH}/unit/${unit}_2eservice`, `${SYSTEMD}.Unit`)));
    // off the bus for another reason, it would be so after a start as well
    const left = pulse!.ActiveState === "active" && Number(pulse!.ActiveEnterTimestampMonotonic) < Number(bus!.InactiveExitTimestampMonotonic);
    if (!left || !idle() || this.mended) return true;
    this.mended = true;
    this.o.log("sound: PulseAudio is older than the session bus and not on it; starting it anew");
    const end = Date.now() + (this.o.wait ?? BACK_MS);
    try {
      await this.bus.call(SYSTEMD, SYSTEMD_PATH, `${SYSTEMD}.Manager`, "RestartUnit", "ss", ["pulseaudio.service", "replace"]);
      while (Date.now() < end) {
        await Bun.sleep(100);
        if (!(await this.bus.owner(PULSE)) || !(await this.o.audible())) continue;
        this.o.log("sound: PulseAudio is back, with an output");
        return true;
      }
      this.o.log("sound: PulseAudio was started anew and has no output; it is left as it is");
    } catch (error) {
      this.o.log("sound: PulseAudio could not be started anew:", error instanceof Error ? error.message : error);
    }
    return false;
  }

  async mute(on: boolean) {
    await this.audio("MuteMic", "b", on);
    await this.read();
  }
  async loud(on: boolean) {
    await this.audio("EnableSpeaker", "b", on);
    await this.read();
  }
}
