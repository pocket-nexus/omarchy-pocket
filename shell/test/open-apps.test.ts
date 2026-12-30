// The f9900's Open Apps (the menu's row, and the middle key held): what is open, and a way to close it.
import { expect, test } from "bun:test";
import { openRows, shown, type OwnWindow } from "../src/menu.ts";
import { phoneMenu } from "../src/phone-menu.ts";

// as `omarchy-pocket-windows rows` prints them
const FIREFOX = "Firefox\tfocus firefox:0\nClose Firefox\tclose firefox:0\n";
const labels = (output: string, own: OwnWindow[]) => openRows("windows", output, own).map((item) => item.label);

test("Open Apps is in the menu as soon as something is open, whenever that was opened", () => {
  // no command is asked: its answer would be the one from the shell's start
  const row = (open: boolean) => shown(phoneMenu([]), {}, open).find((item) => item.id === "windows");
  expect(row(true)?.label).toBe("Open Apps");
  expect(row(false)).toBeUndefined();
});

test("each of the shell's own windows has a row to go to it and one to close it, as the phone's apps have", () => {
  const own = [{ id: 4, ws: 0, name: "Terminal", title: "~" }, { id: 7, ws: 1, name: "Phone", title: "Phone" }, { id: 9, ws: 2, name: "Messages", title: "Messages" }];
  expect(labels(FIREFOX, own)).toEqual(["Firefox", "Close Firefox", "Terminal", "Close Terminal", "Phone", "Close Phone", "Messages", "Close Messages"]);
  const rows = openRows("windows", FIREFOX, own);
  expect(rows[1]!.action).toBe("omarchy-pocket-windows 'close firefox:0'");
  expect(rows.slice(4, 6).map((item) => item.window)).toEqual([{ id: 7 }, { id: 7, close: true }]);
  expect(new Set(rows.map((item) => item.id)).size).toBe(rows.length);
});

test("Phone alone is a list too, and nothing open is none", () => {
  expect(labels("", [{ id: 1, ws: 0, name: "Phone", title: "Phone" }])).toEqual(["Phone", "Close Phone"]);
  expect(labels("", [])).toEqual([]);
});

test("two of a name go by their workspace, and by their title when it says more", () => {
  const terminals = [{ id: 1, ws: 0, name: "Terminal", title: "vim notes" }, { id: 2, ws: 3, name: "Terminal", title: "Terminal" }];
  expect(labels("", terminals)).toEqual(["Terminal 1: vim notes", "Close Terminal 1: vim notes", "Terminal 4", "Close Terminal 4"]);
  // one of the phone's apps has the name already
  expect(labels("Maps\tfocus maps:0\nClose Maps\tclose maps:0\n", [{ id: 3, ws: 1, name: "Maps", title: "Maps" }])).toEqual(["Maps", "Close Maps", "Maps 2", "Close Maps 2"]);
});
