// The session edge on the 2.x package, as a client of an older revision sees it — DB-free. The bearer
// resolve and every core primitive are mocked; a real 1.x client (the package line every client of today
// is built on) and raw HTTP drive a real startHttpEdge over loopback.
//
// What this file pins that http.test.ts did not: the whole old-client journey over HTTP (every accepted
// revision, all eight tools, the standing GET stream, DELETE and refusal after it); what a request that
// claims the 2026-07-28 revision gets before the stateless edge exists; the guards that used to have no
// test (the body cap, a body that is not JSON, the Content-Type check that lived inside the 1.x transport,
// an internal error never reaching the wire); and that a tool result is streamed, not buffered.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { request as httpRequest } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttpTransport } from "@modelcontextprotocol/client";
import { AccessDenied, type AuthContext } from "../auth/index.js";

const resolveBearerMock = vi.fn<(token: string) => Promise<AuthContext>>();
const queryMock = vi.fn();
const describeContextMock = vi.fn();
const getRecordMock = vi.fn();
const fetchLiveMock = vi.fn();
const listActionsMock = vi.fn();
const invokeActionMock = vi.fn();
const getChangesMock = vi.fn();
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: (t: string) => resolveBearerMock(t) };
});
vi.mock("../core/query.js", () => ({ query: (...a: unknown[]) => queryMock(...a) }));
vi.mock("../core/context.js", () => ({
  describeContext: (...a: unknown[]) => describeContextMock(...a),
  getRecord: (...a: unknown[]) => getRecordMock(...a),
  fetchLive: (...a: unknown[]) => fetchLiveMock(...a),
}));
vi.mock("../core/actions.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/actions.js")>();
  return {
    listActions: (...a: unknown[]) => listActionsMock(...a),
    invokeAction: (...a: unknown[]) => invokeActionMock(...a),
    ACTION_DISPATCH_WAIT_MS: actual.ACTION_DISPATCH_WAIT_MS,
  };
});
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return { ...actual, getChanges: (...a: unknown[]) => getChangesMock(...a) };
});

const { startHttpEdge } = await import("./http.js");
const { endAgentSessions, __resetSessionRegistryForTests } = await import("./bearer.js");

const GOOD = "good-bearer";
const CTX: AuthContext = { userId: "u-old", agentId: "agent-old", grantedSectors: new Set(["finance", "home"]) };
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
/** Every revision a client of an older era can open with, as the package lists them. */
const LEGACY_REVISIONS = ["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const MISSING_SESSION = { jsonrpc: "2.0", error: { code: -32000, message: "Missing or invalid Mcp-Session-Id" }, id: null };
const INTERNAL = { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null };
const UNSUPPORTED_MEDIA = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Unsupported Media Type: Content-Type must be application/json" },
  id: null,
};
/** The per-request envelope a 2026-07-28 client puts in every request's `_meta`. */
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

let edge: { port: number; close(): Promise<void> };
let url: string;

const initBody = (protocolVersion: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "old", version: "0" } },
  });

const post = (headers: Record<string, string>, body: string) => fetch(url, { method: "POST", headers, body });

/**
 * How many sessions the edge holds for the test agent. The only way to count them from outside is the
 * operator's sweep, and the sweep is a REVOKE: it ends those sessions and raises the agent's fence, so an
 * initialize that starts resolving in the same millisecond afterwards is refused by design
 * (`bearer.ts`, the bind fence). So this is called only as the LAST session step of a cell, never with
 * an initialize after it; beforeEach clears the fence for the next cell.
 */
const countSessionsThenEndThem = (): number => endAgentSessions(CTX.userId, CTX.agentId);

/** The data line of the first SSE event, parsed. */
function firstEvent(sse: string): { result?: Record<string, unknown>; error?: unknown; id?: unknown } {
  const line = sse.split("\n").find((l) => l.startsWith("data: "));
  if (!line) throw new Error(`no SSE data line in: ${sse.slice(0, 200)}`);
  return JSON.parse(line.slice("data: ".length));
}

/** A raw session: initialize at `revision`, then the initialized notification. Returns the session id. */
async function openRawSession(revision = "2025-03-26"): Promise<string> {
  const r = await post({ ...H, authorization: `Bearer ${GOOD}` }, initBody(revision));
  expect(r.status).toBe(200);
  const sid = r.headers.get("mcp-session-id");
  await r.text();
  expect(sid).toBeTruthy();
  const n = await post({ ...H, "mcp-session-id": sid!, "mcp-protocol-version": revision }, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  expect(n.status).toBe(202);
  await n.text();
  return sid!;
}

/**
 * POST on a fresh connection, for a request the edge refuses before reading all of it: an oversized body
 * makes the server answer and stop reading, and a reused keep-alive socket would carry the leftovers
 * into the next request. `status` 0 means the socket ended before an answer arrived.
 */
function postOnFreshSocket(headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = httpRequest(url, { method: "POST", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => resolve({ status: res.statusCode ?? 0, body: "" }));
    });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.end(body);
  });
}

beforeEach(async () => {
  for (const m of [resolveBearerMock, queryMock, describeContextMock, getRecordMock, fetchLiveMock, listActionsMock, invokeActionMock, getChangesMock]) m.mockReset();
  resolveBearerMock.mockImplementation(async (t: string) => {
    if (t === GOOD) return CTX;
    throw new AccessDenied(undefined, "unknown agent");
  });
  queryMock.mockResolvedValue({ sector: "finance.transaction", object: "transaction", count: 1, rows: [{ id: "t1" }] });
  describeContextMock.mockResolvedValue({ sectors: ["finance", "home"], connections: [] });
  getRecordMock.mockResolvedValue({ id: "r1" });
  fetchLiveMock.mockResolvedValue({ synced: true, connections: [], errors: [] });
  listActionsMock.mockResolvedValue({ actions: [], count: 0, truncated: false });
  invokeActionMock.mockResolvedValue({ ok: true, status: "completed", detail: null });
  getChangesMock.mockResolvedValue({ changes: [], count: 0, cursor: "c1", has_more: false });
  __resetSessionRegistryForTests();
  delete process.env.MCP_PUBLIC_URL;
  edge = startHttpEdge({ port: 0, audit: () => {} });
  for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  url = `http://127.0.0.1:${edge.port}/mcp`;
});

afterEach(async () => {
  await edge.close();
});

describe("a client of an older revision does not notice the new package", () => {
  it("a 1.x client lists the eight tools, calls each one as the bearer's agent, and is refused after DELETE", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${GOOD}` } } });
    const client = new Client({ name: "old", version: "0" });
    await client.connect(transport);
    expect(transport.sessionId).toBeTruthy();

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "describe_context",
      "get_schema",
      "query",
      "get_record",
      "get_changes",
      "fetch_live",
      "list_actions",
      "invoke_action",
    ]);

    const calls: [string, Record<string, unknown>][] = [
      ["describe_context", {}],
      ["get_schema", { sector: "finance" }],
      ["query", { sector: "finance.transaction" }],
      ["get_record", { sector: "finance.transaction", id: "r1" }],
      ["get_changes", {}],
      ["fetch_live", { sector: "finance" }],
      ["list_actions", { sector: "home" }],
      ["invoke_action", { action_id: "home.light.turn_on", params: { entity_id: "light.x" } }],
    ];
    for (const [name, args] of calls) {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      expect(r.isError, name).toBeFalsy();
      expect(() => JSON.parse(r.content[0].text), name).not.toThrow();
    }
    // Each core primitive ran once, with the bearer's identity and never the operator's.
    for (const m of [describeContextMock, queryMock, getRecordMock, getChangesMock, fetchLiveMock, listActionsMock, invokeActionMock]) {
      expect(m).toHaveBeenCalledTimes(1);
      expect(m.mock.calls[0][0]).toMatchObject({ userId: "u-old", agentId: "agent-old" });
    }
    expect(resolveBearerMock).toHaveBeenCalledTimes(1); // once, at initialize

    const sid = transport.sessionId!;
    await transport.terminateSession(); // DELETE
    await expect(client.callTool({ name: "query", arguments: { sector: "finance.transaction" } })).rejects.toThrow();
    // The client forgets its id after DELETE, so the line above alone would pass against a server that
    // kept the session. The ended id itself must be refused by the edge.
    const reused = await post({ ...H, "mcp-session-id": sid, "mcp-protocol-version": "2025-11-25" }, JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "query", arguments: { sector: "finance.transaction" } } }));
    expect(reused.status).toBe(400);
    expect(await reused.json()).toEqual(MISSING_SESSION);
    expect(queryMock).toHaveBeenCalledTimes(1); // the refused calls never reached core
    await client.close();
  });

  it("every accepted revision opens a session, lists the tools, holds the standing GET stream, and ends on DELETE", async () => {
    for (const revision of LEGACY_REVISIONS) {
      const init = await post({ ...H, authorization: `Bearer ${GOOD}`, "accept-encoding": "gzip, br" }, initBody(revision));
      expect(init.status, revision).toBe(200);
      expect(init.headers.get("content-type"), revision).toContain("text/event-stream");
      expect(init.headers.get("content-encoding"), revision).toBeNull();
      const sid = init.headers.get("mcp-session-id")!;
      expect(sid, revision).toBeTruthy();
      expect(firstEvent(await init.text()).result?.protocolVersion, revision).toBe(revision);
      const on = { ...H, "mcp-session-id": sid, "mcp-protocol-version": revision };

      const ready = await post(on, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      expect(ready.status, revision).toBe(202);
      await ready.text();

      const list = await post(on, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
      expect(list.status, revision).toBe(200);
      expect((firstEvent(await list.text()).result?.tools as unknown[]).length, revision).toBe(8);

      const stream = await fetch(url, { method: "GET", headers: { accept: "text/event-stream", "mcp-session-id": sid, "mcp-protocol-version": revision } });
      expect(stream.status, revision).toBe(200);
      expect(stream.headers.get("content-type"), revision).toContain("text/event-stream");
      await stream.body?.cancel().catch(() => {});

      const del = await fetch(url, { method: "DELETE", headers: { "mcp-session-id": sid, "mcp-protocol-version": revision } });
      expect(del.status, revision).toBe(200);
      await del.text();

      const after = await post(on, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
      expect(after.status, revision).toBe(400);
      expect(await after.json(), revision).toEqual(MISSING_SESSION);
    }
  });
});

describe("a request that claims the 2026-07-28 revision goes to the stateless edge, and an initialize never does", () => {
  // Pull request 1 pinned these requests as refused (the stateless edge did not exist yet). They are
  // now served by it, behind its own bearer check; its full behaviour is pinned in http.stateless-edge.test.ts.
  const modernList = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: { _meta: ENVELOPE } });
  const MODERN = { ...H, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" };

  it("without a session and with a valid bearer it is served, with no session; without a bearer it is 401 with no lookup", async () => {
    const r = await post({ ...MODERN, authorization: `Bearer ${GOOD}` }, modernList);
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBeNull();
    expect(((await r.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(8);

    resolveBearerMock.mockClear();
    const anonymous = await post(MODERN, modernList);
    expect(anonymous.status).toBe(401);
    expect(resolveBearerMock).not.toHaveBeenCalled();
    expect(countSessionsThenEndThem()).toBe(0); // no session came into being (last session step)
  });

  it("naming an open session changes nothing: it is served by its own bearer, and refused without one", async () => {
    const sid = await openRawSession();
    const withKey = await post({ ...MODERN, "mcp-session-id": sid, authorization: `Bearer ${GOOD}` }, modernList);
    expect(withKey.status).toBe(200);
    expect(withKey.headers.get("mcp-session-id")).toBeNull();
    await withKey.text();
    const withoutKey = await post({ ...MODERN, "mcp-session-id": sid }, modernList);
    expect(withoutKey.status).toBe(401);
    await withoutKey.text();
  });

  it("a 2.x client pinned to 2026-07-28 connects without a session, and so does one that negotiates", async () => {
    for (const mode of [{ pin: "2026-07-28" }, "auto"] as const) {
      const client = new ModernClient({ name: "modern", version: "0" }, { versionNegotiation: { mode } });
      const transport = new ModernHttpTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${GOOD}` } } });
      await client.connect(transport);
      expect(transport.sessionId, JSON.stringify(mode)).toBeUndefined();
      expect((await client.listTools()).tools, JSON.stringify(mode)).toHaveLength(8);
      await client.close();
    }
  });

  it("an initialize that names 2026-07-28 without the envelope is a legacy handshake: a session at the newest legacy revision", async () => {
    // A 2026-07-28 client never sends initialize: the revision has none. So an initialize is a legacy
    // client's opening, and the legacy rule answers it — the server proposes the newest revision it
    // speaks in that era, and the client goes on or closes. The package's own routing says the same.
    const r = await post({ ...H, authorization: `Bearer ${GOOD}` }, initBody("2026-07-28"));
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBeTruthy();
    expect(firstEvent(await r.text()).result?.protocolVersion).toBe("2025-11-25");
  });

  it("an initialize sent with the 2026-07-28 header is the stateless edge's to refuse: 401 without a bearer, 400 with one, no session", async () => {
    const MH = { ...H, "mcp-protocol-version": "2026-07-28" };
    const anonymous = await post(MH, initBody("2026-07-28"));
    expect(anonymous.status).toBe(401);
    await anonymous.text();
    const withKey = await post({ ...MH, authorization: `Bearer ${GOOD}` }, initBody("2026-07-28"));
    expect(withKey.status).toBe(400);
    expect(withKey.headers.get("mcp-session-id")).toBeNull();
    await withKey.text();
    expect(countSessionsThenEndThem()).toBe(0);
  });
});

describe("guards that had no test until the transport changed", () => {
  it("a body over 4 MiB is never parsed or served, and the edge goes on serving", async () => {
    // A VALID initialize, padded: with the cap gone it would authorize and open a session.
    const big = JSON.stringify({ ...JSON.parse(initBody("2025-03-26")), padding: "x".repeat(4 * 1024 * 1024 + 1024) });
    const r = await postOnFreshSocket({ ...H, authorization: `Bearer ${GOOD}` }, big);
    // The edge answers 500 and stops reading; a client still sending may see its socket end first.
    expect([0, 500]).toContain(r.status);
    if (r.status === 500) expect(JSON.parse(r.body)).toEqual(INTERNAL);
    expect(resolveBearerMock).not.toHaveBeenCalled();
    await openRawSession(); // still serving
    expect(countSessionsThenEndThem()).toBe(1); // only the session just opened: the big body opened none
  });

  it("a body that is not JSON gets the internal-error envelope, before any bearer lookup", async () => {
    const r = await post({ ...H, authorization: `Bearer ${GOOD}` }, "{not json");
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual(INTERNAL);
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("a POST that is not application/json is refused 415, on an open session and at initialize", async () => {
    const sid = await openRawSession();
    const onSession = await post({ ...H, "content-type": "text/plain", "mcp-session-id": sid }, JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }));
    expect(onSession.status).toBe(415);
    expect(await onSession.json()).toEqual(UNSUPPORTED_MEDIA);

    const init = await post({ ...H, "content-type": "text/plain", authorization: `Bearer ${GOOD}` }, initBody("2025-03-26"));
    expect(init.status).toBe(415);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect(await init.json()).toEqual(UNSUPPORTED_MEDIA);
    expect(countSessionsThenEndThem()).toBe(1); // only the session opened first: the refused initialize bound none
  });

  it("an internal error reaches the wire as the bare envelope, never its message", async () => {
    resolveBearerMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED db.internal.example:5432"));
    const r = await post({ ...H, authorization: `Bearer ${GOOD}` }, initBody("2025-03-26"));
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual(INTERNAL);
    expect(text).not.toContain("db.internal");
  });
});

describe("a tool result is streamed as it is written", () => {
  it("the response headers arrive while the tool is still running, and the result follows in the same frame shape", async () => {
    const sid = await openRawSession();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    queryMock.mockImplementation(async () => {
      await gate;
      return { sector: "finance.transaction", object: "transaction", count: 1, rows: [{ id: "t1" }] };
    });
    const pending = post(
      { ...H, "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26", "accept-encoding": "gzip, br" },
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "query", arguments: { sector: "finance.transaction" } } }),
    );
    // A buffered (or JSON-mode) answer cannot arrive before the tool finishes, and the tool cannot
    // finish before `release()`: so the timer wins exactly when the stream is held back.
    const first = await Promise.race([pending.then(() => "headers"), new Promise((r) => setTimeout(() => r("held back"), 5_000))]);
    expect(first).toBe("headers");
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("content-encoding")).toBeNull();
    release();
    const framed = await res.text();
    expect(framed.startsWith("event: message\ndata: {")).toBe(true);
    expect(firstEvent(framed).result).toBeTruthy();
  });
});

describe("two guards no test held, and a session the edge forgets is always closed", () => {
  it("the session id is always the edge's own random id, never the one a client sends", async () => {
    const chosen = "11111111-1111-4111-8111-111111111111";
    const r = await post({ ...H, authorization: `Bearer ${GOOD}`, "mcp-session-id": chosen }, initBody("2025-03-26"));
    expect(r.status).toBe(200);
    const sid = r.headers.get("mcp-session-id");
    await r.text();
    expect(sid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(sid).not.toBe(chosen);
    // …and the id the client chose routes to nothing.
    const reused = await post({ ...H, "mcp-session-id": chosen, "mcp-protocol-version": "2025-03-26" }, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    expect(reused.status).toBe(400);
    expect(await reused.json()).toEqual(MISSING_SESSION);
  });

  it("at the cap, a caller with no valid key never causes a reclaim: the bearer is checked first", async () => {
    let t = 1_700_000_000_000;
    await edge.close();
    edge = startHttpEdge({ port: 0, audit: () => {}, sessionDeps: { now: () => t, maxSessions: 1 } });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    url = `http://127.0.0.1:${edge.port}/mcp`;
    const capacity = vi.spyOn(console, "error");
    try {
      const idle = await openRawSession(); // fills the cap of 1
      t += 2 * 60 * 60_000; // two hours idle: past the reclaim floor
      for (const headers of [{ ...H }, { ...H, authorization: "Bearer not-a-key" }]) {
        const r = await post(headers, initBody("2025-03-26"));
        expect(r.status).toBe(401);
        await r.text();
      }
      expect(capacity.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("mcp_session_capacity"))).toEqual([]);
      // The idle session is still there and still serves.
      const still = await post({ ...H, "mcp-session-id": idle, "mcp-protocol-version": "2025-03-26" }, JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }));
      expect(still.status).toBe(200);
      await still.text();
    } finally {
      capacity.mockRestore();
    }
  });

  it("a DELETE the transport refuses still ends the session it forgets: the standing stream closes too", async () => {
    const sid = await openRawSession();
    const stream = await fetch(url, { method: "GET", headers: { accept: "text/event-stream", "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" } });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const ended = (async () => {
      for (;;) if ((await reader.read()).done) return true;
    })().catch(() => true);

    const del = await fetch(url, { method: "DELETE", headers: { "mcp-session-id": sid, "mcp-protocol-version": "1999-01-01" } });
    expect(del.status).toBe(400); // the transport refused it: the header names no revision it serves
    await del.text();

    try {
      expect(await Promise.race([ended, new Promise<boolean>((r) => setTimeout(() => r(false), 3_000))])).toBe(true);
    } finally {
      await reader.cancel().catch(() => {});
    }
    const after = await post({ ...H, "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" }, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" }));
    expect(after.status).toBe(400);
    expect(await after.json()).toEqual(MISSING_SESSION);
  });
});
