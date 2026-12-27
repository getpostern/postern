// A process that did not run is seen by the lateness of a timer on the wall clock, on macOS and on Linux
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 8; src/sync/resume.ts). The two forms
// of a wake are given by an injected wall clock: on macOS a due timer fires at the moment of the wake, on Linux
// it fires late by the length of the sleep; in both, the wall clock has moved by the sleep.
//
// MUTATIONS: let the lateness of a tick count for nothing (a gap of hours more) → the wake cases go red; tell a
// resume on every look after it (no reset of the last tick) → the "once" case goes red.

import { describe, it, expect } from "vitest";
import { RESUME_GAP_MS, SAMPLE_MS, createResumeWatch } from "./resume.js";

const HOUR = 3_600_000;

function watchAt(start: number) {
  let wall = start;
  const w = createResumeWatch({ wallNow: () => wall, sampler: false });
  let told = 0;
  w.onResume(() => told++);
  return {
    w,
    told: () => told,
    move: (ms: number) => void (wall += ms),
  };
}

describe("a wake is seen by the wall clock, whichever timer runs first after it", () => {
  it("macOS: the sampler's tick fires at the wake, eight hours late", () => {
    const t = watchAt(1_000_000);
    t.w.tick();
    t.move(8 * HOUR); // asleep: no tick ran
    t.w.tick();
    expect(t.told()).toBe(1);
  });

  it("Linux: it fires a few seconds after the wake, late by the sleep", () => {
    const t = watchAt(1_000_000);
    t.w.tick();
    t.move(8 * HOUR + 3_000);
    t.w.tick();
    expect(t.told()).toBe(1);
  });

  it("another loop's look sees it before the sampler does, and it is told once", () => {
    const t = watchAt(1_000_000);
    t.w.tick();
    t.move(8 * HOUR);
    expect(t.w.check()).toBe(true); // the health round, say: it runs first after the wake
    expect(t.w.check()).toBe(false);
    t.w.tick();
    expect(t.told()).toBe(1);
  });
});

describe("a process that ran is not a wake", () => {
  it("ticks on time, or late by less than the gap (a busy event loop), are nothing", () => {
    const t = watchAt(1_000_000);
    for (let i = 0; i < 100; i++) {
      t.move(SAMPLE_MS);
      t.w.tick();
    }
    t.move(SAMPLE_MS + RESUME_GAP_MS - 1);
    t.w.tick();
    expect(t.told()).toBe(0);
  });

  it("a wall clock stepped back is nothing", () => {
    const t = watchAt(1_000_000);
    t.w.tick();
    t.move(-2 * HOUR);
    t.w.tick();
    expect(t.told()).toBe(0);
  });
});
