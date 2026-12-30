// A flick: what a finger moved goes on after the lift and runs out by itself.
// One thing flies at a time, a step a frame (stage/finger.ts); a finger that
// lands catches it where it is.

/** what is left of the speed a frame later: a flick reaches 20 times its last step */
const FRICTION = 0.95;
/** points a frame: slower than SLOWEST at the lift the finger had come to rest, and slower than END it stops */
const SLOWEST = 2;
const END = 1.5;
const FASTEST = 45;
/** frames that say how fast a finger is */
const FRAMES = 4;

/** A finger's speed over its last frames. */
export class Speed {
  private steps: number[] = [];

  /** a frame with the finger down, which moved by `d` points in it */
  add(d: number) {
    this.steps.push(d);
    if (this.steps.length > FRAMES) this.steps.shift();
  }

  /** The finger lifted: points a frame, 0 when it had come to rest. */
  lift(): number {
    const v = this.steps.reduce((sum, d) => sum + d, 0) / Math.max(1, this.steps.length);
    this.steps = [];
    return Math.abs(v) < SLOWEST ? 0 : Math.max(-FASTEST, Math.min(FASTEST, v));
  }
}

interface Flight {
  v: number;
  /** moves by `d` points; false at the end of the way */
  step(d: number): boolean;
  /** it ran out: not called for one a finger caught */
  done(): void;
}

let flight: Flight | null = null;

export const flying = () => flight !== null;

/** Lets something go on at `v` points a frame. */
export function fling(v: number, step: Flight["step"], done: Flight["done"] = () => {}) {
  flight = { v, step, done };
}

/** Stops it where it is. */
export const catchFling = () => void (flight = null);

/** Once a frame. */
export function flingTick() {
  const f = flight;
  if (!f) return;
  const on = f.step(f.v);
  f.v *= FRICTION;
  if ((on && Math.abs(f.v) >= END) || flight !== f) return;
  flight = null;
  f.done();
}
