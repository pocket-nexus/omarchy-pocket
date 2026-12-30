// The rows of Phone's recent calls (src/phone/recents.ts).
import { expect, test } from "bun:test";
import type { CallRecord } from "../../daemon/protocol.ts";
import { sameNumber } from "../../daemon/telephony/numbers.ts";
import { grouped } from "../src/phone/recents.ts";

const DAY = 86400;
const record = (id: number, number: string, kind: CallRecord["kind"], time: number): CallRecord => ({ id, number, kind, time, seconds: 0, answered: kind !== "missed" });
const rows = (list: CallRecord[]) => grouped(list, (a, b) => sameNumber(a, b, "CN"), (seconds) => String(Math.floor(seconds / DAY))).map((g) => g.ids);

test("missed calls of one number in a row are one row, whichever way it is written", () => {
  expect(rows([record(3, "+8613800000001", "missed", 300), record(2, "13800000001", "missed", 200), record(1, "13800000002", "missed", 100)])).toEqual([[3, 2], [1]]);
});

test("another kind, another day, or a call in between begins a new row", () => {
  expect(rows([record(3, "13800000001", "out", 300), record(2, "13800000001", "missed", 200)])).toEqual([[3], [2]]);
  expect(rows([record(3, "13800000001", "in", DAY + 1), record(2, "13800000001", "in", DAY - 1)])).toEqual([[3], [2]]);
  expect(rows([record(3, "13800000001", "in", 300), record(2, "13800000002", "in", 200), record(1, "13800000001", "in", 100)])).toEqual([[3], [2], [1]]);
  expect(rows([])).toEqual([]);
});
