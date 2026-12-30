// The phone's own apps on the workspaces (src/phone-apps.ts), against a
// desktop that brings a window forward when asked, as phoc does.
import { expect, test } from "bun:test";
import { PhoneApps } from "../src/phone-apps.ts";

const CALLS = 1;
const CHATS = 2;

function phone(kept: [string, number][] = [], names: Record<number, string> = {}) {
  let ws = 0;
  let own: number[] = [];
  let timers: (() => void)[] = [];
  const stack = [0]; // the desktop's windows, the front one last
  const asked: number[] = [];
  const apps = new PhoneApps({
    current: () => ws,
    go: (to) => void (ws = to),
    own: (at) => own.includes(at),
    raise: (app) => void asked.push(app),
    later: (_, then) => void timers.push(then),
    changed: () => {},
  }, kept);
  const report = () => {
    const open = stack.filter((app) => app).sort();
    apps.report({ open, names: open.map((app) => names[app] ?? `app${app}`), front: stack.at(-1)! });
  };
  const forward = (app: number) => {
    if (stack.includes(app)) stack.splice(stack.indexOf(app), 1);
    stack.push(app);
    report();
  };
  return {
    apps,
    asked,
    forward,
    ws: () => ws,
    front: () => stack.at(-1)!,
    tiles: (at: number[]) => void (own = at),
    /** the desktop does what it was asked, in turn */
    settle: () => asked.splice(0).forEach(forward),
    /** the user goes to a workspace (workspaces.ts focus) */
    to(at: number) {
      ws = at;
      apps.show();
      this.settle();
    },
    /** the user taps the number of the workspace shown */
    again() {
      apps.next();
      this.settle();
    },
    close(app: number) {
      stack.splice(stack.indexOf(app), 1);
      report();
      this.settle();
    },
    time: () => timers.splice(0).forEach((then) => then()),
  };
}

test("an app stays on the workspace it opened on, and comes back with it", () => {
  const p = phone();
  p.to(1);
  p.forward(CALLS);
  expect(p.apps.on(1)).toEqual([CALLS]);
  p.to(0);
  expect(p.front()).toBe(0);
  p.to(1);
  expect(p.front()).toBe(CALLS);
  expect(p.ws()).toBe(1);
});

test("each workspace shows its own app", () => {
  const p = phone();
  p.forward(CHATS);
  p.to(1);
  expect(p.front()).toBe(0);
  p.forward(CALLS);
  p.to(0);
  expect(p.front()).toBe(CHATS);
  p.to(1);
  expect(p.front()).toBe(CALLS);
  p.to(2);
  expect(p.front()).toBe(0);
});

test("an app that comes forward by itself brings its workspace", () => {
  const p = phone();
  p.to(3);
  p.forward(CALLS);
  p.to(0);
  p.forward(CALLS);
  expect(p.ws()).toBe(3);
});

test("the shell over an app stays there, and the number brings the app back", () => {
  const p = phone();
  p.to(1);
  p.forward(CALLS);
  p.apps.raise(0);
  p.settle();
  expect([p.front(), p.ws()]).toEqual([0, 1]);
  p.again();
  expect(p.front()).toBe(CALLS);
  p.again();
  expect(p.front()).toBe(CALLS);
});

test("a workspace comes back with what was in front on it, an app or the shell's window", () => {
  const p = phone();
  p.tiles([0]);
  p.forward(CALLS);
  p.to(1);
  p.to(0);
  expect(p.front()).toBe(CALLS);
  p.again(); // to the shell's window
  p.to(1);
  p.to(0);
  expect(p.front()).toBe(0);
  p.again();
  p.to(1);
  p.to(0);
  expect(p.front()).toBe(CALLS);
  // its window closed meanwhile: the bare shell gives way
  p.again();
  p.to(1);
  p.tiles([]);
  p.to(0);
  expect(p.front()).toBe(CALLS);
});

test("a window the menu opened over an app is what its workspace comes back with", () => {
  const p = phone();
  p.tiles([0]);
  p.forward(CALLS);
  p.apps.cover();
  p.settle();
  p.to(1); // the menu alone does not count
  p.to(0);
  expect(p.front()).toBe(CALLS);
  p.apps.cover();
  p.settle();
  p.apps.opened();
  p.apps.uncover();
  p.settle();
  p.to(1);
  p.to(0);
  expect(p.front()).toBe(0);
});

test("an app taken to a workspace is in front there, whatever was", () => {
  const p = phone();
  p.tiles([0, 1]);
  p.to(1);
  p.forward(0);
  p.to(0);
  p.forward(CALLS);
  p.apps.carry(1);
  p.to(1);
  expect([p.front(), p.ws()]).toEqual([CALLS, 1]);
});

test("the number goes round the workspace's apps and the shell's windows", () => {
  const p = phone();
  p.forward(CALLS);
  p.forward(CHATS);
  p.again();
  expect(p.front()).toBe(CALLS);
  p.again();
  expect(p.front()).toBe(CHATS);
  p.tiles([0]);
  p.again();
  expect(p.front()).toBe(0);
  p.again();
  expect(p.front()).toBe(CALLS);
});

test("closing an app stays on the workspace, whatever the desktop brings forward", () => {
  const p = phone();
  p.forward(CHATS);
  p.to(1);
  p.forward(CALLS);
  p.apps.raise(CHATS); // the desktop's next one is Chats, on the first workspace
  p.settle();
  p.to(1);
  p.close(CALLS);
  expect([p.front(), p.ws()]).toEqual([0, 1]);
  p.to(0);
  p.close(CHATS);
  expect([p.front(), p.ws()]).toEqual([0, 0]);
  expect(p.apps.on(0)).toEqual([]);
});

test("two quick switches end on the second one", () => {
  const p = phone();
  p.to(1);
  p.forward(CALLS);
  p.to(0);
  // to 2 and back to 1 before the desktop did either
  p.apps.raise(CALLS);
  p.apps.raise(0);
  p.settle();
  expect([p.front(), p.ws()]).toEqual([0, 0]);
});

test("an app that comes instead of the one asked for is noticed in the end", () => {
  const p = phone();
  p.to(1);
  p.forward(CALLS);
  p.to(0);
  p.apps.raise(0);
  p.asked.length = 0;
  p.forward(CALLS);
  expect(p.ws()).toBe(0);
  p.time();
  expect([p.apps.front, p.ws()]).toEqual([CALLS, 1]);
});

test("the lock changes nothing", () => {
  const p = phone();
  p.to(1);
  p.forward(CALLS);
  p.apps.report({ names: [], open: [CALLS], front: null });
  expect([p.apps.front, p.ws()]).toEqual([CALLS, 1]);
});

test("a card over an app gives way to it again", () => {
  const p = phone();
  p.forward(CALLS);
  p.apps.cover();
  p.settle();
  expect(p.front()).toBe(0);
  p.apps.uncover();
  p.settle();
  expect(p.front()).toBe(CALLS);
  // closed before the shell was even in front
  p.apps.cover();
  p.apps.uncover();
  p.settle();
  expect(p.front()).toBe(CALLS);
});

test("a card opened from the shell itself leaves the shell in front", () => {
  const p = phone();
  p.forward(CALLS);
  p.apps.raise(0);
  p.settle();
  p.apps.cover();
  p.apps.uncover();
  expect(p.asked).toEqual([]);
  expect(p.front()).toBe(0);
});

test("what a card put in front stays there", () => {
  const p = phone();
  const cover = () => {
    p.forward(CALLS);
    p.apps.cover();
    p.settle();
  };
  // another app
  cover();
  p.forward(CHATS);
  p.apps.uncover();
  p.settle();
  expect(p.front()).toBe(CHATS);
  // a window of the shell's, also one that opens once the app is back
  cover();
  p.apps.opened();
  p.apps.uncover();
  p.settle();
  expect(p.front()).toBe(0);
  p.forward(CALLS);
  p.apps.opened();
  p.settle();
  expect(p.front()).toBe(0);
  // another workspace
  cover();
  p.to(3);
  p.apps.uncover();
  p.settle();
  expect(p.front()).toBe(0);
  p.to(0);
  // an app that closed meanwhile
  cover();
  p.close(CALLS);
  p.apps.uncover();
  p.settle();
  expect(p.front()).not.toBe(CALLS);
});

test("an app goes to another workspace with the user", () => {
  const p = phone();
  p.forward(CALLS);
  p.apps.carry(2);
  expect(p.ws()).toBe(2);
  expect(p.front()).toBe(CALLS);
  p.to(0);
  expect(p.front()).toBe(0);
  p.to(2);
  expect(p.front()).toBe(CALLS);
});

test("the apps are where they were after the shell starts anew", () => {
  const names = { 1: "calls", 2: "chats", 3: "chats", 4: "chats" };
  const p = phone([["chats", 3], ["calls", 1], ["chats", 4]], names);
  for (const app of [1, 2, 3]) p.forward(app);
  expect([1, 2, 3].map((app) => p.apps.places.get(app))).toEqual([1, 3, 4]);
  expect(p.apps.keep()).toEqual([["calls", 1], ["chats", 3], ["chats", 4]]);
  // the last to come forward is the one shown
  expect(p.ws()).toBe(4);
  p.forward(4);
  expect(p.apps.places.get(4)).toBe(4);
  // later ones are new
  const q = phone([["calls", 1]], names);
  q.time();
  q.forward(1);
  expect(q.apps.places.get(1)).toBe(0);
});
