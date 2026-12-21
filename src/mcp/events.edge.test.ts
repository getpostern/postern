// The Events methods on the real edges — DB-free. The bearer resolve, the grant re-read and the count are
// mocked; raw HTTP drives a real startHttpEdge over loopback, and raw lines drive a real startStdioEdge.
// What this file holds: nothing is left behind by polls or by streams, on either edge; a stream ends with its
// edge; the stdio edge never waits for a stream at the end of its input and still answers every other
// request first.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "node:stream";
import { request as httpRequest } from "node:http";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import type { ChangesCount } from "../core/changes.js";

const resolveBearerMock = vi.fn<(token: string) => Promise<AuthContext>>();
const countMock = vi.fn<(...a: unknown[]) => Promise<ChangesCount>>();
const queryMock = vi.fn();
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: (t: string) => resolveBearerMock(t), resolveGrant: async () => ALICE_CTX };
});
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return { ...actual, countChanges: (...a: unknown[]) => countMock(...a), changesRecordedAfter: async () => false };
});
vi.mock("../core/query.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/query.js")>();
  return { ...actual, query: (...a: unknown[]) => queryMock(...a) };
});
vi.mock("../audit/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/index.js")>();
  return { ...actual, audit: () => {} };
});

const { startHttpEdge } = await import("./http.js");
const { startStdioEdge } = await import("./stdio.js");
const { openStreamCount, __setStreamTimingForTests } = await import("./events.js");
const { __registrySizesForTests, __resetSessionRegistryForTests } = await import("./bearer.js");

const ALICE = "alice-bearer";
const ALICE_CTX: AuthContext = { userId: "u-alice", agentId: "agent-alice", grantedSectors: new Set(["mail"]), grant: { id: "g-alice", keyHash: "h" } };
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const COUNT: ChangesCount = { status: "ok", truncated: false, count: 0, more: false, kinds: {}, sectors: [], objects: [], groups: [], first_seen_at: null, from: "c0", cursor: "c0" };

let edge: ReturnType<typeof startHttpEdge>;
let url: string;
let edgeAudits: Parameters<import("./server.js").EdgeAudit>[0][] = [];

function request(method: string, params: Record<string, unknown>, opts: { signal?: AbortSignal; id?: number } = {}): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    authorization: `Bearer ${ALICE}`,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  return fetch(url, { method: "POST", signal: opts.signal, headers, body: JSON.stringify({ jsonrpc: "2.0", id: opts.id ?? 1, method, params: { ...params, _meta: ENVELOPE } }) });
}

beforeEach(async () => {
  resolveBearerMock.mockReset().mockImplementation(async (t) => {
    if (t === ALICE) return ALICE_CTX;
    throw new AccessDenied(undefined, "unknown agent");
  });
  countMock.mockReset().mockResolvedValue(COUNT);
  __resetSessionRegistryForTests();
  __setStreamTimingForTests({ checkMs: 50, heartbeatMinMs: 100, heartbeatMaxMs: 200 });
  edgeAudits = [];
  edge = startHttpEdge({ port: 0, audit: (e) => void edgeAudits.push(e), bridge: null, revisionLog: { intervalMs: 3_600_000, log: () => {} } });
  for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  url = `http://127.0.0.1:${edge.port}/mcp`;
});
afterEach(async () => {
  await edge.close();
  __setStreamTimingForTests(null);
});

describe("polls keep nothing", () => {
  it("5,000 polls leave no stream, no session, no bound context, no fence, and no new process listener", async () => {
    const listeners = process.listenerCount("exit") + process.listenerCount("SIGTERM") + process.listenerCount("uncaughtException");
    const before = __registrySizesForTests();
    let cursor: string | null = null;
    for (let i = 0; i < 5_000; i++) {
      const r = await request("events/poll", { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor }, { id: i });
      expect(r.status).toBe(200);
      const text = await r.text();
      cursor = (JSON.parse(text.split("\n").filter((l) => l.startsWith("data: ")).pop()!.slice(6)) as { result: { cursor: string } }).result.cursor;
    }
    expect(countMock).toHaveBeenCalledTimes(5_000);
    expect(openStreamCount()).toBe(0);
    expect(edge.diagnostics()).toEqual({ sessions: 0, boundContexts: 0 });
    expect(__registrySizesForTests()).toEqual(before);
    expect(process.listenerCount("exit") + process.listenerCount("SIGTERM") + process.listenerCount("uncaughtException")).toBe(listeners);
  }, 120_000);
});

describe("streams leave nothing, and end with their edge", () => {
  /** One request on a connection of its own (no pooled or spare connections), read as it comes. */
  function rawRequest(method: string, params: Record<string, unknown>): { text: () => string; ended: Promise<{ aborted: boolean }>; abort: () => void } {
    let text = "";
    const req = httpRequest(url, {
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        authorization: `Bearer ${ALICE}`,
      },
    });
    const ended = new Promise<{ aborted: boolean }>((resolve) => {
      req.on("response", (res) => {
        res.on("data", (c: Buffer) => (text += c.toString("utf8")));
        res.on("end", () => resolve({ aborted: false }));
        res.on("aborted", () => resolve({ aborted: true }));
        res.on("error", () => resolve({ aborted: true }));
      });
      req.on("error", () => resolve({ aborted: true }));
    });
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }));
    return { text: () => text, ended, abort: () => req.destroy() };
  }
  async function closeAndRestart(): Promise<number> {
    const c0 = Date.now();
    await edge.close();
    const ms = Date.now() - c0;
    edge = startHttpEdge({ port: 0, audit: (e) => void edgeAudits.push(e), bridge: null });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    url = `http://127.0.0.1:${edge.port}/mcp`;
    return ms;
  }
  const until = async (pred: () => boolean, ms = 3_000) => {
    for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  };

  it("200 streams opened and closed by their client leave none, and their connections do not hold the edge's close", async () => {
    for (let i = 0; i < 200; i++) {
      const s = rawRequest("events/stream", { name: "changes.matched", cursor: null });
      await until(() => s.text().includes("notifications/events/active"));
      expect(s.text()).toContain("notifications/events/active");
      s.abort();
    }
    await until(() => openStreamCount() === 0);
    expect(openStreamCount()).toBe(0);
    expect(await closeAndRestart()).toBeLessThan(3_000);
  }, 60_000);

  // What a tool call still running gets at shutdown did not change: the package's own close ends its answer
  // at once (an empty answer, measured the same on the base before Events, after step 2, and now). The
  // stream-socket cut must not add a reset to it.
  it("at shutdown a stream is ended as a shutdown (no `terminated`) and its connection closed; a tool call running beside it ends as it did before streams, not reset", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    queryMock.mockImplementation(async () => {
      await gate;
      return { sector: "mail", object: "message", count: 0, rows: [] };
    });
    const call = rawRequest("tools/call", { name: "query", arguments: { sector: "mail" } });
    const s = rawRequest("events/stream", { name: "changes.matched", cursor: null });
    await until(() => s.text().includes("notifications/events/active") && queryMock.mock.calls.length > 0);
    const closing = edge.close();
    const streamEnd = await s.ended;
    expect(streamEnd.aborted).toBe(false); // the stream's answer ended cleanly, its result sent
    expect(s.text()).not.toContain("notifications/events/terminated");
    expect(openStreamCount()).toBe(0);
    const end = edgeAudits.find((e) => e.tool === "events_stream" && (e.args as { phase?: string }).phase === "end");
    expect((end?.args as { reason?: string }).reason).toBe("shutdown");
    release();
    expect((await call.ended).aborted).toBe(false); // the tool call's connection was not cut by the stream's
    await closing;
    edge = startHttpEdge({ port: 0, audit: (e) => void edgeAudits.push(e), bridge: null });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  });
});

describe("stdio: a stream never holds the end of input", () => {
  it("a script that pipes discover, a stream and a slow call and closes stdin gets every answer; the edge closes; the stream ends with it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    queryMock.mockImplementation(async () => {
      await gate;
      return { sector: "mail", object: "message", count: 0, rows: [] };
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out: { id?: number; method?: string; result?: Record<string, unknown> }[] = [];
    stdout.on("data", (c: Buffer) => {
      for (const line of c.toString("utf8").split("\n").filter(Boolean)) out.push(JSON.parse(line));
    });
    const stdio = await startStdioEdge({ stdin, stdout });
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: ENVELOPE } },
      { jsonrpc: "2.0", id: 2, method: "events/stream", params: { name: "changes.matched", cursor: null, _meta: ENVELOPE } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "query", arguments: { sector: "mail" }, _meta: ENVELOPE } },
    ];
    stdin.end(lines.map((m) => JSON.stringify(m) + "\n").join(""));
    await new Promise((r) => setTimeout(r, 100));
    let closed = false;
    void stdio.closed.then(() => (closed = true));
    expect(closed).toBe(false); // the slow call still runs: the end of input is held for it
    expect(out.some((m) => m.method === "notifications/events/active")).toBe(true); // the stream is open
    expect(openStreamCount()).toBe(1);
    release();
    await stdio.closed; // closes once the call is answered, without waiting for the stream
    expect(out.find((m) => m.id === 3)?.result?.content).toBeTruthy();
    expect(openStreamCount()).toBe(0);
    await stdio.close();
  });
});
