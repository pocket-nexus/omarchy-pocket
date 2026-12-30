// The f9900's front row, without the Phone key held. The phone's keyboard
// service sends its middle key as Tab, Back as Home and the red key as End:
// a terminal's keys. Where nothing is typed they do what a phone's keys do.
//
//               middle      held        Back           red
//   a card      chooses     -           up a level     closes it
//   a field     Enter       -           cancels        its End
//   text        Tab         open apps   line start     line end
//   an applet   Enter       open apps   Backspace      -
//   a page      Enter       open apps   goes back      -
//   a touch app its A       open apps   Back           -
//   nothing     the menu    open apps   -              -
//
// A page is Phone's or Messages': typed in as a text is, and gone through as a
// phone's apps are. Its Back is a key of its own, as Backspace takes a letter.
//
// An applet can name another key for the middle one (applets/applet.ts), and
// sym (Shift) with it is Tab in every one.
//
// The middle key is a button and no more: no part of the phone senses a finger
// that slides over it (the touch panel's 12 x 9 lines end with the picture, and
// it reports no keys). No shell state here: the tests read this.

/** What has the keys: a card (menu, panel, picker), a text field of the
 *  shell's, a window that takes text, one of the shell's own applets, one
 *  with pages of its own, a package's touch surface, or an empty workspace. */
export type Place = "card" | "field" | "text" | "applet" | "page" | "app" | "nothing";

/** What a front key does: a key by its name for whatever has the keys, or one of these. */
export type Front = { key: string } | "menu" | "close" | "press" | "back" | null;

export const isFront = (key: string) => key === "Tab" || key === "Home" || key === "End";

export function frontKey(key: string, place: Place): Front {
  switch (key) {
    case "Tab":
      return place === "text" ? { key } : place === "nothing" ? "menu" : place === "app" ? "press" : { key: "Enter" };
    case "Home":
      return place === "text" ? { key } : place === "field" ? { key: "Escape" } : place === "page" ? { key: "Back" } : place === "app" ? "back" : place === "nothing" ? null : { key: "Backspace" };
    case "End":
      return place === "text" || place === "field" ? { key } : place === "card" ? "close" : null;
    default:
      return null;
  }
}

/** Seconds the middle key is down before it is held rather than pressed. */
export const HOLD = 0.4;

/** A key that does one thing pressed and another held. The press counts as the
 *  key goes up, or as another goes down first: quick typing keeps its order. */
export class Held {
  private tap: (() => void) | null = null;
  private cancel: (() => void) | null = null;

  constructor(private later: (seconds: number, then: () => void) => () => void) {}

  down(tap: () => void, hold: () => void) {
    this.up();
    this.tap = tap;
    this.cancel = this.later(HOLD, () => {
      this.tap = this.cancel = null;
      hold();
    });
  }

  /** The key is up, or no longer the last one pressed. */
  up() {
    const tap = this.tap;
    this.cancel?.();
    this.tap = this.cancel = null;
    tap?.();
  }
}
