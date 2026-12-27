import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { isAlive, signalUntilGone } from "./proc.js";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children) c.kill("SIGKILL");
});

/** A process that ignores SIGTERM and SIGINT and says when it is ready. */
function stubborn(): Promise<number> {
  const c = spawn(
    process.execPath,
    [
      "-e",
      "process.on('SIGTERM',()=>{});process.on('SIGINT',()=>{});console.log('up');setInterval(()=>{},1000)",
    ],
    {
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  children.push(c);
  return new Promise((resolve) => c.stdout!.once("data", () => resolve(c.pid as number)));
}

describe("a signal is sent only to the process that was verified (security review, finding 6)", () => {
  it("checks again before every signal, and sends nothing more once the number names another process", async () => {
    const pid = await stubborn();
    let checks = 0;
    // The first check passes; at the second (before the SIGKILL) the number no longer names our process.
    const gone = await signalUntilGone(
      pid,
      [
        { signal: "SIGTERM", waitMs: 300 },
        { signal: "SIGKILL", waitMs: 300 },
      ],
      () => ++checks === 1,
    );
    expect(checks).toBe(2);
    expect(gone).toBe(true); // "gone" as far as this caller is concerned: the number is not ours any more
    expect(isAlive(pid)).toBe(true); // and the SIGKILL was never sent
  });

  it("goes on to the next signal while the check holds", async () => {
    const pid = await stubborn();
    const gone = await signalUntilGone(
      pid,
      [
        { signal: "SIGTERM", waitMs: 300 },
        { signal: "SIGKILL", waitMs: 2_000 },
      ],
      () => true,
    );
    expect(gone).toBe(true);
    expect(isAlive(pid)).toBe(false);
  });
});
