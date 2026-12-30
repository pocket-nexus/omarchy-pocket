// What a finger scrolls in a terminal (term.ts), with real programs in it.
import { afterAll, expect, test } from "bun:test";
import { SCROLLBACK, Terminals } from "./term.ts";
import type { Cursor } from "./protocol.ts";

const screens = new Map<number, { rows: string[]; cursor: Cursor }>();
const terminals = new Terminals({
  rows(sid, rows, cursor) {
    const screen = screens.get(sid) ?? { rows: [], cursor };
    for (const [y, runs] of rows) screen.rows[y] = runs.map((run) => run[1]).join("").trimEnd();
    screen.cursor = cursor;
    screens.set(sid, screen);
  },
  title() {},
  exit() {},
}, SCROLLBACK);
const sids: number[] = [];
afterAll(() => sids.forEach((sid) => { try { terminals.get(sid).kill(); } catch {} }));

/** A program in a window of 10 rows; `stty raw -echo; cat -v` shows what it is sent. */
async function run(script: string, until: string) {
  const sid = terminals.open({ argv: ["sh", "-c", script] });
  sids.push(sid);
  const term = terminals.get(sid);
  term.resize(40, 10);
  const at = () => screens.get(sid) ?? { rows: [], cursor: [0, 0, 0] as Cursor };
  const shows = async (text: string) => {
    for (let n = 0; n < 300 && !at().rows.some((row) => row?.includes(text)); n++) await Bun.sleep(10);
    expect(at().rows.slice(0, 10).join("\n")).toContain(text);
  };
  await shows(until);
  return { term, shows, rows: () => at().rows.slice(0, 10), cursor: () => at().cursor, drawn: () => Bun.sleep(60) };
}

test("scrolled back, a terminal shows earlier rows, and its end again when typed at", async () => {
  const t = await run("sleep 0.1; seq 1 40; echo ready; cat", "ready");
  expect(t.rows()[0]).toBe("33");
  expect(t.term.scroll(5, 0, 0)).toBe(true);
  await t.drawn();
  expect(t.rows()[0]).toBe("28");
  expect(t.cursor()[2]).toBe(0);
  expect(t.term.scroll(1000, 0, 0)).toBe(true);
  expect(t.term.scroll(1, 0, 0)).toBe(false);
  await t.drawn();
  expect(t.rows()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  t.term.input("x");
  await t.drawn();
  expect(t.rows()[0]).toBe("33");
  expect(t.cursor()[2]).toBe(1);
  expect(t.term.scroll(-1, 0, 0)).toBe(false);
});

test("the rows read stay in place while the program writes on", async () => {
  const t = await run("sleep 0.1; seq 1 40; echo ready; read x; seq 41 60; echo more; cat", "ready");
  t.term.input("\n");
  t.term.scroll(10, 0, 0);
  await Bun.sleep(200);
  expect(t.rows()[0]).toBe("23");
});

test("a resize brings no cleared rows back, and what came before can still be read", async () => {
  const wide = `for n in $(seq 1 30); do echo "$n aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; done`;
  const t = await run(`sleep 0.1; ${wide}; printf '\\033[H\\033[2J'; echo ready; cat`, "ready");
  t.term.resize(20, 10);
  await t.drawn();
  expect(t.rows()).toEqual(["ready", "", "", "", "", "", "", "", "", ""]);
  t.term.resize(40, 10);
  t.term.scroll(3, 0, 0);
  await t.drawn();
  expect(t.rows()[3]).toBe("ready");
  expect(t.rows()[2]).toStartWith("21 aaa");
});

test("a program that clears its history has none", async () => {
  const t = await run("sleep 0.1; seq 1 40; printf '\\033[H\\033[2J\\033[3J'; echo ready; cat", "ready");
  expect(t.term.scroll(3, 0, 0)).toBe(false);
});

test("a full-screen program gets arrow keys, one that reads the mouse a wheel", async () => {
  const full = await run("stty raw -echo; printf '\\033[?1049hready'; cat -v", "ready");
  full.term.scroll(2, 0, 0);
  full.term.scroll(-1, 0, 0);
  await full.shows("^[[A^[[A^[[B");
  const mouse = await run("stty raw -echo; printf '\\033[?1000h\\033[?1006hready'; cat -v", "ready");
  mouse.term.scroll(2, 4, 6);
  mouse.term.scroll(2, 4, 6);
  await mouse.shows("^[[<64;5;7M");
  mouse.term.scroll(-4, 4, 6);
  await mouse.shows("^[[<65;5;7M");
});

test("behind a full-screen program a resize leaves the screen as it was", async () => {
  const wide = `for n in $(seq 1 30); do echo "$n aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; done`;
  const t = await run(`sleep 0.1; ${wide}; printf '\\033[H\\033[2Jprompt\\033[?1049hready'; read x; printf '\\033[?1049l'; cat`, "ready");
  expect(t.term.scroll(1, 0, 0)).toBe(true);
  t.term.resize(20, 10);
  t.term.input("\n");
  await t.shows("prompt");
  await t.drawn();
  expect(t.rows()[0]).toBe("prompt");
  expect(t.term.scroll(1, 0, 0)).toBe(true);
});

test("a code split between two pieces of output still works", async () => {
  const t = await run("stty raw -echo; sleep 0.1; seq 1 40; printf 'a\\033[3'; sleep 0.1; printf '1mb\\033]0;na'; sleep 0.1; printf 'me\\033'; sleep 0.1; printf '\\\\ready\\033['; cat", "ready");
  t.term.resize(30, 10);
  await t.drawn();
  expect(t.rows().join("")).toContain("abready");
});

test("on the other devices a terminal keeps nothing above its screen", async () => {
  const rows: string[] = [];
  const plain = new Terminals({
    rows: (_, changed) => changed.forEach(([y, runs]) => (rows[y] = runs.map((run) => run[1]).join("").trimEnd())),
    title() {},
    exit() {},
  });
  const term = plain.get(plain.open({ argv: ["sh", "-c", `sleep 0.1; for n in $(seq 1 30); do echo "$n aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; done; printf '\\033[H\\033[2J'; echo ready; cat`] }));
  term.resize(40, 10);
  for (let n = 0; n < 300 && rows[0] !== "ready"; n++) await Bun.sleep(10);
  term.resize(20, 10);
  await Bun.sleep(60);
  expect(rows.slice(0, 10)).toEqual(["ready", "", "", "", "", "", "", "", "", ""]);
  expect(term.scroll(3, 0, 0)).toBe(false);
  term.kill();
});
