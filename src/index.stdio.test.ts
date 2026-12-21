// The local stdio edge on the 2.x package, through the real `startStdioEdge` that main() calls — DB-free.
//
// The 2.x stdio transport closes itself when stdin reaches end-of-file; the 1.x one never did. In the
// container stdin is not open, so this happens at every boot. These cells pin what that must mean: the
// edge closes quietly (no error line, no exit), shutdown afterwards is clean, a local agent whose stdin
// stays open is served exactly as before, and a request that is still running when the input ends is
// answered before the edge closes (a one-shot script that pipes requests and closes loses nothing).

import { describe, it, expect, vi, afterEach } from "vitest";
import { PassThrough } from "node:stream";

// The operator's identity, resolved slowly: every tool call is still running when a test ends stdin.
let slowOperator = false;
vi.mock("./auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth/index.js")>();
  return {
    ...actual,
    resolveLocal: async () => {
      if (slowOperator) await new Promise((r) => setTimeout(r, 300));
      return actual.resolveLocal();
    },
  };
});
const auditLines: string[] = [];
vi.mock("./audit/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./audit/index.js")>();
  return { ...actual, audit: (e: { tool: string; decision: string }) => void auditLines.push(`${e.tool}:${e.decision}`) };
});

const { startStdioEdge } = await import("./mcp/stdio.js");
const { buildShutdown } = await import("./index.js");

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
  slowOperator = false;
  auditLines.length = 0;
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

  it("a script that pipes its requests and closes stdin at once gets every answer, the call in flight included", async () => {
    slowOperator = true; // the tool call below is still running when stdin ends
    const error = vi.spyOn(console, "error");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const answered: number[] = [];
    stdout.on("data", (c: Buffer) => {
      for (const line of c.toString("utf8").split("\n").filter(Boolean)) {
        const m = JSON.parse(line) as { id?: number; result?: { isError?: boolean } };
        if (typeof m.id === "number" && m.result && !m.result.isError) answered.push(m.id);
      }
    });
    const edge = await startStdioEdge({ stdin, stdout });

    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "script", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_schema", arguments: { sector: "finance" } } },
    ];
    stdin.end(lines.map((m) => JSON.stringify(m) + "\n").join("")); // everything, then end-of-file

    expect(await closedWithin(edge, 5_000)).toBe("closed");
    expect(answered).toEqual([1, 2, 3]); // all answered, and before the edge closed
    expect(auditLines).toEqual(["get_schema:allow"]);
    // The read's own duration line is the core's usual stderr telemetry; nothing else may be logged.
    expect(error.mock.calls.map((c) => String(c[0])).filter((l) => !l.includes('"duration_ms"'))).toEqual([]);
    await expect(edge.close()).resolves.toBeUndefined();
  });
});
