import { describe, it, expect } from "vitest";
import { createServer } from "node:net";
import { portIsFree } from "./ports.js";

function bind(port = 0): Promise<{ port: number; close(): Promise<void> }> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(port, "127.0.0.1", () =>
      resolve({
        port: (s.address() as { port: number }).port,
        close: () => new Promise((r) => s.close(() => r())),
      }),
    );
  });
}

describe("the port check before a start", () => {
  it("a port held for a moment (another start testing it) is free; one that stays taken is taken", async () => {
    const held = await bind();
    setTimeout(() => void held.close(), 120);
    expect(await portIsFree(held.port)).toBe(true);
    const kept = await bind();
    try {
      expect(await portIsFree(kept.port)).toBe(false);
    } finally {
      await kept.close();
    }
  });
});
