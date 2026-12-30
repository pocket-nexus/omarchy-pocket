// The phone's own input method, fcitx5, for the shell's text fields. The
// shell is one full-screen window that draws its own fields, so no toolkit
// speaks to fcitx for it: the daemon does, with an input context of its own
// (org.fcitx.Fcitx.InputContext1). The shell sends a key; fcitx answers
// whether it took it. The text it makes of the keys comes before that answer;
// what is being composed and the candidates come whenever fcitx draws next,
// often after it. So both go to the shell as events. The shell draws them:
// the ClientSideInputPanel capability keeps the phone's own candidate bar
// away. Dictionary, Shuangpin, history: all as the phone has them set.
import type { InputPanel } from "../protocol.ts";
import type { Bus } from "./bus.ts";

const NAME = "org.fcitx.Fcitx5";
const METHOD = ["/org/freedesktop/portal/inputmethod", "org.fcitx.Fcitx.InputMethod1"] as const;
const CONTEXT = "org.fcitx.Fcitx.InputContext1";
// CapabilityFlag ClientSideInputPanel; without Preedit what is being composed is in the panel too
const CAPABILITY = 1n << 39n;
/** The keysym fcitx's trigger is on this phone (~/.config/fcitx5/config): its sym key, tapped. */
const TRIGGER = 0xff31;
const SHIFT = 1;
const KEYSYMS: Record<string, number> = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, Delete: 0xffff, Home: 0xff50, Left: 0xff51, Up: 0xff52, Right: 0xff53, Down: 0xff54, PageUp: 0xff55, PageDown: 0xff56, End: 0xff57,
};

const NONE: InputPanel = { preedit: "", candidates: [], selected: -1, prev: false, next: false, method: "" };

export class Fcitx {
  private path = "";
  private opening: Promise<string> | null = null;
  private listening = false;
  private panel: InputPanel = NONE;

  constructor(private readonly bus: Bus, private readonly heard: (what: { commit: string } | { panel: InputPanel }) => void) {}

  private async context(): Promise<string> {
    if (this.path) return this.path;
    this.opening ??= (async () => {
      if (!this.listening) {
        this.listening = true;
        await this.bus.on({ sender: NAME, interface: CONTEXT }, ({ path, member, body }) => path === this.path && this.signal(member, body));
        // it started anew: its contexts are gone
        await this.bus.watchName(NAME, () => {
          this.path = "";
          this.show(NONE);
        });
      }
      const [path] = (await this.bus.call(NAME, ...METHOD, "CreateInputContext", "a(ss)", [[["program", "omarchy-pocket"], ["display", ""]]], 3)) as [string];
      this.path = path;
      await this.bus.call(NAME, path, CONTEXT, "SetCapability", "t", [CAPABILITY]);
      return path;
    })().finally(() => (this.opening = null));
    return this.opening;
  }

  private show(panel: InputPanel) {
    if (JSON.stringify(panel) === JSON.stringify(this.panel)) return;
    this.panel = panel;
    this.heard({ panel });
  }

  private signal(member: string, body: unknown[]) {
    const line = (text: unknown) => (text as [string, number][]).map(([s]) => s).join("");
    if (member === "CommitString") this.heard({ commit: String(body[0]) });
    else if (member === "CurrentIM") this.show({ ...this.panel, method: /^keyboard-/.test(String(body[1])) ? "" : String(body[0]) });
    else if (member === "UpdateClientSideUI") {
      const [preedit, , , , candidates, selected, , prev, next] = body as [unknown, number, unknown, unknown, [string, string][], number, number, boolean, boolean];
      this.show({ ...this.panel, preedit: line(preedit), candidates: candidates.map(([, c]) => c.trim()), selected, prev, next });
    }
  }

  /** One key as the shell names it: a character, or Enter, Left... Whether fcitx took it. */
  async key(key: string, shift = false): Promise<boolean> {
    const path = await this.context();
    const symbol = [...key].length === 1 ? keysym(key.codePointAt(0)!) : KEYSYMS[key];
    if (!symbol) return false;
    return this.press(path, symbol, shift ? SHIFT : 0);
  }

  private async press(path: string, symbol: number, state: number) {
    const [handled] = (await this.bus.call(NAME, path, CONTEXT, "ProcessKeyEvent", "uuubu", [symbol, 0, state, false, 0], 3)) as [boolean];
    void this.bus.call(NAME, path, CONTEXT, "ProcessKeyEvent", "uuubu", [symbol, 0, state, true, 0], 3).catch(() => {});
    return handled;
  }

  /** The key that switches between Chinese and English. */
  async toggle(): Promise<boolean> {
    const path = await this.context();
    await this.bus.call(NAME, path, CONTEXT, "FocusIn");
    return this.press(path, TRIGGER, 0);
  }

  async pick(index: number) {
    await this.bus.call(NAME, await this.context(), CONTEXT, "SelectCandidate", "i", [index]);
  }

  async page(delta: number) {
    await this.bus.call(NAME, await this.context(), CONTEXT, delta < 0 ? "PrevPage" : "NextPage");
  }

  /** The field let the keys go: what was being composed is gone. */
  async leave() {
    if (!this.path) return;
    await this.bus.call(NAME, this.path, CONTEXT, "Reset");
    await this.bus.call(NAME, this.path, CONTEXT, "FocusOut");
    this.show({ ...NONE, method: this.panel.method });
  }
}

/** Latin characters are their own keysym; the rest are Unicode's. */
const keysym = (cp: number) => (cp < 0x100 ? cp : 0x01000000 + cp);
