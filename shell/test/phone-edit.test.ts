// The text field of Phone and Messages (src/phone/edit.ts).
import { expect, test } from "bun:test";
import { createEdit } from "../src/phone/edit.ts";

test("typing, moving and erasing go by whole characters", () => {
  const edit = createEdit();
  edit.insert("a👍c");
  expect(edit.cursor()).toBe(3);
  edit.key("Left");
  expect(edit.key("Backspace")).toBe(true);
  expect([edit.text(), edit.cursor()]).toEqual(["ac", 1]);
  edit.insert("你好");
  expect(edit.text()).toBe("a你好c");
  expect(edit.key("Delete")).toBe(true);
  expect(edit.text()).toBe("a你好");
});

test("a key with nothing to do is the page's: Backspace in an empty field, an arrow at the end", () => {
  const edit = createEdit();
  for (const key of ["Backspace", "Delete", "Left", "Right", "Home", "End", "Enter", "Back"]) expect(edit.key(key)).toBe(false);
});

test("Home and End go to the ends of the line they are in", () => {
  const edit = createEdit();
  edit.set("one\ntwo");
  edit.key("Home");
  expect(edit.cursor()).toBe(4);
  edit.key("End");
  expect(edit.cursor()).toBe(7);
  edit.move(-3);
  expect(edit.cursor()).toBe(0);
});

test("a field holds no more than it may, and only what it allows", () => {
  let changes = 0;
  const edit = createEdit(() => changes++, 4, (ch) => ch >= "0" && ch <= "9");
  edit.insert("12a34567");
  expect(edit.text()).toBe("1234");
  edit.insert("8");
  expect([edit.text(), changes]).toEqual(["1234", 1]);
});
