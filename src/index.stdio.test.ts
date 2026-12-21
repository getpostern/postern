// The local stdio edge on the 2.x package, through the real `startStdioEdge` that main() calls — DB-free.
//
// The 2.x stdio transport closes itself when stdin reaches end-of-file; the 1.x one never did. In the
// container stdin is not open, so this happens at every boot. These cells pin what that must mean: the
// edge closes quietly (no error line, no exit), shutdown afterwards is clean, and a local agent whose
// stdin stays open is served exactly as before.

import { describe, it, expect, vi, afterEach } from "vitest";
import { PassThrough } from "node:stream";
import { startStdioEdge, buildShutdown } from "./index.js";

/** Settles with "closed" when the edge's transport ends, or "still open" after `ms`. */
function closedWithin(edge: { closed: Promise<void> }, ms: number): Promise<string> {
  return Promise.race([edge.closed.then(() => "closed"), new Promise<string>((r) => setTimeout(() => r("still open"), ms))]);
}

/** Read newline-delimited JSON-RPC messages off the edge's stdout. */
function lines(stdout: PassThrough): { next(id: number): Promise<Record<string, unknown>> } {
  let buffer = "";
  const seen: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      seen.push(JSON.parse(buffer.slice(0, nl)));
      buffer = buffer.slice(nl + 1);
      for (const w of waiters.splice(0)) w();
    }
  });
  return {
    async next(id) {
      for (;;) {
        const hit = seen.find((m) => m.id === id);
        if (hit) return hit;
        await new Promise<void>((r) => waiters.push(r));
      }
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the stdio edge when stdin is not open (the container)", () => {
  it("closes by itself, logs nothing, never exits the process, and closing it again is safe", async () => {
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    const stderr = vi.spyOn(process.stderr, "write");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const stdin = new PassThrough();
    stdin.end(); // end-of-file before anything is read
    const edge = await startStdioEdge({ stdin, stdout: new PassThrough() });

    expect(await closedWithin(edge, 3_000)).toBe("closed");
    await expect(edge.close()).resolves.toBeUndefined();
    await expect(edge.close()).resolves.toBeUndefined();

    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("the gateway's shutdown runs clean to exit(0) after the stdio edge closed itself", async () => {
    const stdin = new PassThrough();
    stdin.end();
    const edge = await startStdioEdge({ stdin, stdout: new PassThrough() });
    expect(await closedWithin(edge, 3_000)).toBe("closed");

    const exit = vi.fn();
    const log = vi.fn();
    const shutdown = buildShutdown(
      {
        stopScheduler: null,
        stopPush: null,
        httpEdge: null,
        rest: null,
        server: edge,
        stopAudit: async () => {},
        closePool: async () => {},
      },
      { exit, log, beginShutdown: () => {} },
    );
    await shutdown();
    expect(exit).toHaveBeenCalledWith(0);
    expect(log).toHaveBeenCalledWith("[pci-gateway] graceful shutdown complete");
  });
});

describe("the stdio edge for a local agent (stdin open)", () => {
  it("answers a client of an older revision, lists the eight tools, and closes when the agent ends stdin", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const read = lines(stdout);
    const edge = await startStdioEdge({ stdin, stdout });

    const send = (m: unknown) => stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agent", version: "0" } } });
    const init = (await read.next(1)) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.serverInfo.name).toBe("postern");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listed = (await read.next(2)) as { result: { tools: unknown[] } };
    expect(listed.result.tools).toHaveLength(8);

    expect(await closedWithin(edge, 200)).toBe("still open"); // an open stdin keeps it serving
    stdin.end();
    expect(await closedWithin(edge, 3_000)).toBe("closed");
    await expect(edge.close()).resolves.toBeUndefined();
  });
});
