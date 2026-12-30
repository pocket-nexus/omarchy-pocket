// Text laid out by hand for Phone and Messages (src/phone/text.ts).
import { expect, test } from "bun:test";
import { caretAt, findings, fit, measure, wrap } from "../src/phone/text.ts";

const lines = (text: string, width: number) => wrap([...text], width, 10).map((l) => l.text);

test("a letter is 0.6 em wide, a Chinese character a whole one", () => {
  expect(measure("abc", 10)).toBeCloseTo(18);
  expect(measure("你好", 10)).toBe(20);
  // what joins to the character before it has no width of its own
  expect(measure("👍🏽", 10)).toBe(10);
});

test("what is too long ends in an ellipsis and never past the edge", () => {
  expect(fit("hello", 30, 10)).toBe("hello");
  expect(fit("hello there", 30, 10)).toBe("hell…");
  expect(fit("你好，世界", 36, 10)).toBe("你好，…");
  expect(fit("one\ntwo", 100, 10)).toBe("one two");
  expect(fit("", 30, 10)).toBe("");
  for (let w = 6; w < 90; w += 5) expect(measure(fit("a message 有中文 in it", w, 10), 10)).toBeLessThanOrEqual(Math.max(w, 6));
});

test("a message breaks at spaces, between Chinese characters, and inside a word only when it must", () => {
  expect(lines("see you at noon", 54)).toEqual(["see you ", "at noon"]);
  expect(lines("你好世界", 25)).toEqual(["你好", "世界"]);
  expect(lines("abcdefghijkl", 30)).toEqual(["abcde", "fghij", "kl"]);
  expect(lines("one\n\ntwo", 60)).toEqual(["one", "", "two"]);
  expect(lines("", 60)).toEqual([""]);
  // no line begins with a full stop
  expect(lines("你好世界。", 40)).toEqual(["你好世", "界。"]);
  // and none ends with an opening bracket
  expect(lines("你好（世界）", 30)).toEqual(["你好", "（世", "界）"]);
});

test("no character is lost or drawn past the edge, whatever the width", () => {
  const text = "Meet at 7 — 老地方见，别迟到！ https://example.com/a-long-address ok";
  for (let w = 12; w < 200; w += 7) {
    const got = wrap([...text], w, 10);
    expect(got.map((l) => l.text).join("")).toBe(text);
    for (const l of got) expect(measure(l.text.trimEnd(), 10)).toBeLessThanOrEqual(w + 0.01);
  }
});

test("the caret stands where the next character goes", () => {
  const got = wrap([..."ab cd"], 20, 10);
  expect(got.map((l) => l.text)).toEqual(["ab ", "cd"]);
  expect(caretAt(got, 0)).toEqual({ row: 0, x: 0 });
  expect(caretAt(got, 3)).toEqual({ row: 1, x: 0 });
  expect(caretAt(got, 5)).toEqual({ row: 1, x: 12 });
});

test("a message's code, links and numbers are found, and a date is no number", () => {
  expect(findings("您的验证码是 482913，5 分钟内有效").codes).toEqual(["482913"]);
  expect(findings("Your code: 0042. Never share it").codes).toEqual(["0042"]);
  expect(findings("Parcel 482913 is on its way").codes).toEqual([]);
  expect(findings("See https://example.com/x?a=1. Bye").links).toEqual(["https://example.com/x?a=1"]);
  expect(findings("Call 010 5555 0100 before 2026-12-30").numbers).toEqual(["010 5555 0100"]);
});
