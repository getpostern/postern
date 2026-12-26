import { describe, it, expect } from "vitest";
import { createServer } from "node:net";
import { checkPorts, portIsFree } from "./ports.js";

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

describe("the port refusal says where the setting goes", () => {
  it("names the full path of settings.env, which may be made by hand before the first start", async () => {
    const kept = await bind();
    try {
      await expect(
        checkPorts([{ name: "the Console", setting: "REST_PORT", port: kept.port }], "/srv/h/settings.env"),
      ).rejects.toThrow(
        /REST_PORT to a free port in \/srv\/h\/settings\.env.*create that file by hand before the first start/s,
      );
    } finally {
      await kept.close();
    }
  });
});
