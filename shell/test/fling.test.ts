// A flick after the lift (src/fling.ts).
import { expect, test } from "bun:test";
import { catchFling, fling, flingTick, flying, Speed } from "../src/fling.ts";

const lifted = (...steps: number[]) => {
  const speed = new Speed();
  for (const d of steps) speed.add(d);
  return speed.lift();
};

test("a finger that rests before it lifts gives no way on", () => {
  expect(lifted(30, 30, 0, 0, 0, 0)).toBe(0);
  expect(lifted(1, 2, 1, 2)).toBe(0);
  expect(lifted()).toBe(0);
});

test("a flick has the speed of its last frames, up to a limit", () => {
  expect(lifted(1, 1, 10, 12, 14, 12)).toBe(12);
  expect(lifted(-10, -20)).toBe(-15);
  expect(lifted(300, 300)).toBe(45);
  const speed = new Speed();
  speed.add(20);
  speed.lift();
  expect(speed.lift()).toBe(0);
});

test("it runs out by itself, once", () => {
  let way = 0;
  let ends = 0;
  fling(10, (d) => ((way += d), true), () => ends++);
  for (let n = 0; n < 200; n++) flingTick();
  expect(way).toBeGreaterThan(150);
  expect(way).toBeLessThan(200);
  expect(ends).toBe(1);
  expect(flying()).toBe(false);
});

test("it ends at the end of the list, and where a finger lands it stays", () => {
  let ends = 0;
  let steps = 0;
  fling(10, () => ++steps < 3, () => ends++);
  for (let n = 0; n < 10; n++) flingTick();
  expect([steps, ends]).toEqual([3, 1]);
  fling(10, () => true, () => ends++);
  flingTick();
  catchFling();
  flingTick();
  expect([flying(), ends]).toEqual([false, 1]);
});
