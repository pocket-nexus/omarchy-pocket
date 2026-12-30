// The f9900's front row (src/frontkeys.ts).
import { expect, test } from "bun:test";
import { frontKey, Held, HOLD, type Place } from "../src/frontkeys.ts";

const PLACES: Place[] = ["card", "field", "text", "applet", "page", "app", "nothing"];

test("a terminal hears the front row as the keyboard service sends it", () => {
  for (const key of ["Tab", "Home", "End"]) expect(frontKey(key, "text")).toEqual({ key });
});

test("the middle key chooses, and does something everywhere", () => {
  for (const place of ["card", "field", "applet", "page"] as const) expect(frontKey("Tab", place)).toEqual({ key: "Enter" });
  expect(frontKey("Tab", "app")).toBe("press");
  expect(frontKey("Tab", "nothing")).toBe("menu");
  for (const place of PLACES) expect(frontKey("Tab", place)).not.toBeNull();
});

test("Back goes back, and the red key puts a card away", () => {
  expect(frontKey("Home", "card")).toEqual({ key: "Backspace" });
  expect(frontKey("Home", "field")).toEqual({ key: "Escape" });
  expect(frontKey("Home", "app")).toBe("back");
  // Phone and Messages: a letter typed there goes with Backspace, so Back is its own key
  expect(frontKey("Home", "page")).toEqual({ key: "Back" });
  expect(frontKey("End", "card")).toBe("close");
  expect(frontKey("End", "nothing")).toBeNull();
});

/** A Held with its own clock, and what it did. */
function held() {
  const did: string[] = [];
  let due: { at: number; then: () => void } | null = null;
  let now = 0;
  const key = new Held((seconds, then) => {
    const mine = (due = { at: now + seconds, then });
    return () => void (due === mine && (due = null));
  });
  const wait = (seconds: number) => {
    now += seconds;
    if (due && now >= due.at) {
      const { then } = due;
      due = null;
      then();
    }
  };
  return { did, wait, up: () => key.up(), down: () => key.down(() => did.push("tap"), () => did.push("hold")) };
}

test("a press counts once the key is up, and once", () => {
  const k = held();
  k.down();
  k.wait(0.12);
  expect(k.did).toEqual([]);
  k.up();
  k.up();
  k.wait(1);
  expect(k.did).toEqual(["tap"]);
});

test("held, it does the other thing, and its release nothing more", () => {
  const k = held();
  k.down();
  k.wait(HOLD);
  k.up();
  expect(k.did).toEqual(["hold"]);
  k.down();
  k.up();
  expect(k.did).toEqual(["hold", "tap"]);
});

test("a release without its press, as when the key came down in another window, is nothing", () => {
  const k = held();
  k.up();
  k.wait(1);
  expect(k.did).toEqual([]);
});
