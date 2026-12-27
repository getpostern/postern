// The stateless edge (MCP 2026-07-28, ADR 0045) — DB-free. The bearer resolve and every core primitive
// are mocked; raw HTTP, a 2.x client and a 1.x client drive a real startHttpEdge over loopback.
//
// The guard table of the design note (rows 2 to 23) on this edge: each row either has its guard here, or
// a test that the thing it guards against cannot happen on an edge that keeps no state. Then every lie
// about the era, the identity the resolver may believe, the audit and its throttle, the methods the
// package answers on its own, and the hygiene of the new paths. The database-backed half (the real
// resolver, bridge tokens, revoke and expiry against real rows) is http.stateless-edge.db.test.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { packageVersion } from "../local/version.js";
import { request as httpRequest } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttpTransport } from "@modelcontextprotocol/client";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import { INTERNAL_ERROR_MESSAGE } from "../core/errors.js";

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
const { endAgentSessions, __resetSessionRegistryForTests, __registrySizesForTests } = await import("./bearer.js");
type EdgeAuditEvent = Parameters<import("./server.js").EdgeAudit>[0];

const ALICE = "alice-bearer";
const BOB = "bob-bearer";
const ALICE_CTX: AuthContext = { userId: "u-alice", agentId: "agent-alice", grantedSectors: new Set(["finance", "home"]) };
const BOB_CTX: AuthContext = { userId: "u-bob", agentId: "agent-bob", grantedSectors: new Set(["finance", "home"]) };
const BRIDGE_URL = "https://gw.example.invalid"; // metadata content only — never dialed
const CHALLENGE = `Bearer resource_metadata="${BRIDGE_URL}/.well-known/oauth-protected-resource/mcp"`;
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const UNAUTHORIZED = { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null };
const INTERNAL = { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null };
const MISSING_SESSION = { jsonrpc: "2.0", error: { code: -32000, message: "Missing or invalid Mcp-Session-Id" }, id: null };

let edge: ReturnType<typeof startHttpEdge>;
let url: string;
let auditEvents: EdgeAuditEvent[];
let revisionLines: string[];

async function startEdge(extra: Partial<Parameters<typeof startHttpEdge>[0]> = {}): Promise<void> {
  auditEvents = [];
  revisionLines = [];
  edge = startHttpEdge({
    port: 0,
    audit: (e) => auditEvents.push(e),
    bridge: null,
    revisionLog: { intervalMs: 60 * 60_000, log: (l) => revisionLines.push(l) },
    ...extra,
  });
  for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  url = `http://127.0.0.1:${edge.port}/mcp`;
}
async function restartEdge(extra: Partial<Parameters<typeof startHttpEdge>[0]>): Promise<void> {
  await edge.close();
  await startEdge(extra);
}

/** One modern JSON-RPC request: the envelope in `_meta`, and the standard headers a 2026-07-28 client sends. */
function modernRequest(
  method: string,
  params: Record<string, unknown> = {},
  opts: { id?: number; token?: string | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...H, "mcp-protocol-version": "2026-07-28", "mcp-method": method };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? ALICE}`;
  const meta = { ...ENVELOPE, ...((params._meta as Record<string, unknown> | undefined) ?? {}) };
  return fetch(url, {
    method: "POST",
    headers: { ...headers, ...(opts.headers ?? {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: opts.id ?? 1, method, params: { ...params, _meta: meta } }),
  });
}
const callTool = (name: string, args: Record<string, unknown>, opts: Parameters<typeof modernRequest>[2] = {}) =>
  modernRequest("tools/call", { name, arguments: args }, opts);

/** The JSON-RPC message of an answer, JSON or a one-event stream. */
async function messageOf(r: Response): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string }; id?: unknown }> {
  const text = await r.text();
  if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const lines = text.split("\n").filter((l) => l.startsWith("data: "));
    return JSON.parse(lines[lines.length - 1].slice("data: ".length));
  }
  return JSON.parse(text);
}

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
    if (t === ALICE) return ALICE_CTX;
    if (t === BOB) return BOB_CTX;
    throw new AccessDenied(undefined, "unknown agent");
  });
  queryMock.mockImplementation(async (ctx: AuthContext, params: { sector: string }) => {
    if (!ctx.grantedSectors.has(params.sector.split(".")[0])) throw new AccessDenied(params.sector.split(".")[0]);
    return { sector: params.sector, object: "transaction", count: 1, rows: [{ id: "t1", who: ctx.agentId }] };
  });
  describeContextMock.mockImplementation(async (ctx: AuthContext) => ({ sectors: [...ctx.grantedSectors], connections: [], who: ctx.agentId }));
  getRecordMock.mockResolvedValue({ id: "r1" });
  fetchLiveMock.mockResolvedValue({ synced: true, connections: [], errors: [] });
  listActionsMock.mockResolvedValue({ actions: [], count: 0, truncated: false });
  invokeActionMock.mockResolvedValue({ ok: true, status: "completed", detail: null });
  getChangesMock.mockResolvedValue({ changes: [], count: 0, cursor: "c1", has_more: false });
  __resetSessionRegistryForTests();
  delete process.env.MCP_PUBLIC_URL;
  await startEdge();
});

afterEach(async () => {
  await edge.close();
});

// ── Row 4, 18: the bearer on every request, before the package sees anything ─────────────────────────────

describe("every stateless request is authorized on its own", () => {
  it("no bearer: 401 without a challenge (bridge off), and no lookup", async () => {
    const r = await modernRequest("tools/list", {}, { token: null });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBeNull();
    expect(await r.json()).toEqual(UNAUTHORIZED);
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("no bearer with the bridge on: 401 with the RFC 9728 challenge, and no lookup; a refused one adds invalid_token", async () => {
    await restartEdge({ bridge: { publicUrl: BRIDGE_URL } });
    const anonymous = await modernRequest("tools/list", {}, { token: null });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(CHALLENGE);
    expect(resolveBearerMock).not.toHaveBeenCalled();
    const refused = await modernRequest("tools/list", {}, { token: "not-a-key" });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(`${CHALLENGE}, error="invalid_token"`);
    expect(await refused.json()).toEqual(UNAUTHORIZED);
    expect(resolveBearerMock).toHaveBeenCalledTimes(1);
  });

  it("a refused bearer: 401, exactly one lookup; a valid one: served as that agent, one lookup per request", async () => {
    const refused = await modernRequest("tools/list", {}, { token: "not-a-key" });
    expect(refused.status).toBe(401);
    expect(resolveBearerMock).toHaveBeenCalledTimes(1);

    resolveBearerMock.mockClear();
    for (let i = 0; i < 3; i++) {
      const r = await callTool("query", { sector: "finance.transaction" }, { id: 10 + i });
      expect(r.status).toBe(200);
      const text = ((await messageOf(r)).result?.content as { text: string }[])[0].text;
      expect(JSON.parse(text).rows[0].who).toBe("agent-alice");
    }
    expect(resolveBearerMock).toHaveBeenCalledTimes(3); // no cache: one lookup per request
    expect(queryMock.mock.calls.every((c) => (c[0] as AuthContext).agentId === "agent-alice")).toBe(true);
  });

  it("a key revoked between two requests: the second is refused (row 8), audited with the reason", async () => {
    expect((await callTool("query", { sector: "finance.transaction" })).status).toBe(200);
    resolveBearerMock.mockImplementation(async () => {
      throw new AccessDenied(undefined, "revoked");
    });
    const second = await callTool("query", { sector: "finance.transaction" });
    expect(second.status).toBe(401);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(auditEvents.filter((e) => e.tool === "mcp_request")).toEqual([
      { userId: null, agentId: null, tool: "mcp_request", decision: "deny", denyReason: "revoked" },
    ]);
  });

  it("a key that expires between two requests: refused at its next lookup, and refused per call once its deadline passes (row 10)", async () => {
    // The deadline is checked again on each call, as on the session edge: a context whose expiry has
    // passed by the time the tool runs is denied even if the lookup handed it over.
    resolveBearerMock.mockResolvedValue({ ...ALICE_CTX, expiresAt: new Date(Date.now() - 1) });
    const late = await callTool("query", { sector: "finance.transaction" });
    expect((await messageOf(late)).result?.isError).toBe(true);
    expect(queryMock).not.toHaveBeenCalled();
    expect(auditEvents.find((e) => e.tool === "query")).toMatchObject({ decision: "deny", denyReason: "expired", agentId: null });

    resolveBearerMock.mockRejectedValue(new AccessDenied(undefined, "expired"));
    const next = await callTool("query", { sector: "finance.transaction" });
    expect(next.status).toBe(401);
  });

  it("a grant narrowed between two requests applies on the next one (row 7)", async () => {
    expect((await messageOf(await callTool("query", { sector: "home.entity" }))).result?.isError).toBeFalsy();
    resolveBearerMock.mockResolvedValue({ ...ALICE_CTX, grantedSectors: new Set(["finance"]) });
    const narrowed = await messageOf(await callTool("query", { sector: "home.entity" }));
    expect(narrowed.result?.isError).toBe(true);
    expect(auditEvents.filter((e) => e.tool === "query").map((e) => e.decision)).toEqual(["allow", "deny"]);
  });
});

// ── Item 3, row 6: the identity the resolver may believe ──────────────────────────────────────────────────

describe("the stateless resolver believes only what Postern built after its own check", () => {
  it("another agent's identity in headers, _meta and a session header is ignored: the call runs as the bearer's agent", async () => {
    // Bob holds a real session on the session edge; Alice's stateless request names it, and claims Bob
    // in every field a client controls.
    const bob = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${BOB}` } } });
    const bobClient = new Client({ name: "bob", version: "0" });
    await bobClient.connect(bob);
    const r = await modernRequest(
      "tools/call",
      {
        name: "describe_context",
        arguments: {},
        // in the request's own _meta, beside the envelope (which itself names a client of Bob's)
        _meta: {
          "io.modelcontextprotocol/clientInfo": { name: "agent-bob", version: "u-bob" },
          userId: "u-bob",
          agentId: "agent-bob",
          posternCtx: { userId: "u-bob", agentId: "agent-bob" },
        },
      },
      { headers: { "mcp-session-id": bob.sessionId!, "x-agent-id": "agent-bob", "x-user-id": "u-bob", "x-forwarded-user": "u-bob" } },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBeNull();
    const text = ((await messageOf(r)).result?.content as { text: string }[])[0].text;
    expect(JSON.parse(text).who).toBe("agent-alice");
    expect(describeContextMock.mock.calls[0][0]).toMatchObject({ userId: "u-alice", agentId: "agent-alice" });

    // …and Bob's session never picked up Alice's request: it still runs as Bob.
    const asBob = (await bobClient.callTool({ name: "describe_context", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(asBob.content[0].text).who).toBe("agent-bob");
    await bobClient.close();
  });

  it("the edges never cross: a session call runs on its session's identity while stateless calls of another agent interleave", async () => {
    const bob = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${BOB}` } } });
    const bobClient = new Client({ name: "bob", version: "0" });
    await bobClient.connect(bob);
    const seen: string[] = [];
    await Promise.all([
      ...Array.from({ length: 10 }, async () => {
        const t = ((await messageOf(await callTool("describe_context", {}))).result?.content as { text: string }[])[0].text;
        seen.push(`stateless:${JSON.parse(t).who}`);
      }),
      ...Array.from({ length: 10 }, async () => {
        const t = ((await bobClient.callTool({ name: "describe_context", arguments: {} })) as { content: { text: string }[] }).content[0].text;
        seen.push(`session:${JSON.parse(t).who}`);
      }),
    ]);
    expect(seen.filter((s) => s === "stateless:agent-alice")).toHaveLength(10);
    expect(seen.filter((s) => s === "session:agent-bob")).toHaveLength(10);
    await bobClient.close();
  });
});

// ── Item 2: every lie about the era ───────────────────────────────────────────────────────────────────────

describe("lying about the era gains nothing: never served without the right key, never a 500, at most one lookup", () => {
  async function answers(
    send: (token: string | null) => Promise<Response>,
  ): Promise<{ anonymous: number; withKey: number; lookups: number; served: boolean }> {
    resolveBearerMock.mockClear();
    const anonymous = await send(null);
    await anonymous.text();
    const lookupsAnonymous = resolveBearerMock.mock.calls.length;
    const before = queryMock.mock.calls.length + describeContextMock.mock.calls.length;
    const withKey = await send(ALICE);
    await withKey.text();
    const served = queryMock.mock.calls.length + describeContextMock.mock.calls.length > before;
    return { anonymous: anonymous.status, withKey: withKey.status, lookups: resolveBearerMock.mock.calls.length - lookupsAnonymous, served };
  }
  const raw = (headers: Record<string, string>, token: string | null, body: unknown) =>
    fetch(url, { method: "POST", headers: { ...H, ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query", arguments: { sector: "finance.transaction" } } };

  it("a modern claim with a stranger's session header: served as the bearer's agent, 401 without a key", async () => {
    const a = await answers((t) => callTool("query", { sector: "finance.transaction" }, { token: t, headers: { "mcp-session-id": "00000000-0000-4000-8000-000000000000" } }));
    expect(a).toEqual({ anonymous: 401, withKey: 200, lookups: 1, served: true });
  });

  it("a legacy-shaped request (no envelope) with the modern header: the modern edge refuses it after the bearer check", async () => {
    const a = await answers((t) => raw({ "mcp-protocol-version": "2026-07-28" }, t, call));
    expect(a).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
  });

  it("a batch with one claimed element: refused whole, nothing in it runs", async () => {
    const claimed = { ...call, id: 2, params: { ...call.params, _meta: ENVELOPE } };
    const a = await answers((t) => raw({}, t, [call, claimed]));
    expect(a).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
  });

  it("a malformed envelope (the claim present, its other keys missing or wrong): refused", async () => {
    const bad = { ...call, params: { ...call.params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } };
    expect(await answers((t) => raw({ "mcp-protocol-version": "2026-07-28" }, t, bad))).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
    const notString = { ...call, params: { ...call.params, _meta: { ...ENVELOPE, "io.modelcontextprotocol/protocolVersion": 7 } } };
    expect(await answers((t) => raw({}, t, notString))).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
  });

  it("a claim naming a revision the edge does not serve: refused after the bearer check", async () => {
    const future = { ...call, params: { ...call.params, _meta: { ...ENVELOPE, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } };
    expect(await answers((t) => raw({ "mcp-protocol-version": "2099-01-01" }, t, future))).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
  });

  it("initialize with the modern header: refused by the modern edge, no session", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } };
    const a = await answers((t) => raw({ "mcp-protocol-version": "2026-07-28" }, t, init));
    expect(a).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
    expect(edge.diagnostics().sessions).toBe(0);
  });

  it("an initialize whose _meta names a legacy revision is still a legacy handshake: the package's own predicate decides", async () => {
    // It carries the envelope's key, so it "names a revision" — but not a modern one, and an initialize
    // without a valid modern claim is a legacy opening by the package's own rule.
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" } } };
    const r = await raw({}, ALICE, init);
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBeTruthy();
    await r.text();
    // Its bearer was checked once, by the stateless edge's look, and that check is the one the session used.
    expect(resolveBearerMock).toHaveBeenCalledTimes(1);
  });

  it("JSON that is not JSON-RPC: without a sign of the modern revision it gets the session edge's answer, as before; with one, the modern edge's", async () => {
    const plain = await raw({}, ALICE, {});
    expect(plain.status).toBe(400);
    expect(await plain.json()).toEqual(MISSING_SESSION);
    expect(resolveBearerMock).not.toHaveBeenCalled();
    expect(await answers((t) => raw({ "mcp-protocol-version": "2026-07-28" }, t, {}))).toEqual({ anonymous: 401, withKey: 400, lookups: 1, served: false });
  });
});

// ── Rows 9, 11, 12, 13, 19, 20: an edge that keeps nothing ───────────────────────────────────────────────

describe("the stateless edge keeps nothing between requests", () => {
  it("5,000 stateless requests leave no session, no bound context, no registry entry, no fence, no timer and no listener behind", async () => {
    const timers = (): number => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const registryBefore = __registrySizesForTests();
    const listenersBefore = process.listenerCount("uncaughtException") + process.listenerCount("unhandledRejection");
    await (await callTool("get_schema", { sector: "finance" })).text(); // warm
    const timersBefore = timers();
    for (let batch = 0; batch < 50; batch++) {
      await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const kind = (batch * 100 + i) % 4;
          const r =
            kind === 0
              ? await callTool("get_schema", { sector: "finance" }, { id: i })
              : kind === 1
                ? await modernRequest("tools/list", {}, { id: i })
                : kind === 2
                  ? await modernRequest("subscriptions/listen", { notifications: { toolsListChanged: true } }, { id: i })
                  : await modernRequest("tools/list", {}, { id: i, token: "not-a-key" });
          await r.text();
        }),
      );
    }
    expect(edge.diagnostics()).toEqual({ sessions: 0, boundContexts: 0 });
    expect(__registrySizesForTests()).toEqual(registryBefore);
    expect(process.listenerCount("uncaughtException") + process.listenerCount("unhandledRejection")).toBe(listenersBefore);
    // A standing stream would hold its keep-alive timer; none may be left.
    for (let i = 0; i < 100 && timers() > timersBefore; i++) await new Promise((r) => setTimeout(r, 10));
    expect(timers()).toBeLessThanOrEqual(timersBefore);
  }, 120_000);

  it("a listen is acknowledged and closed at once, and discover advertises no list changes (row 13)", async () => {
    const discover = await messageOf(await modernRequest("server/discover"));
    expect((discover.result?.capabilities as { tools: unknown }).tools).toEqual({ listChanged: false });
    const started = Date.now();
    const listen = await modernRequest("subscriptions/listen", { notifications: { toolsListChanged: true } });
    expect(listen.headers.get("content-type")).toContain("text/event-stream");
    const text = await listen.text(); // resolves only when the stream ends
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(text).toContain('"notifications/subscriptions/acknowledged"');
    expect(text).toContain('"notifications":{}');
    expect(text).toContain('"resultType":"complete"');
  });

  it("an answer names no session, and a revoke sweep has nothing of this edge to end (rows 9, 19, 20)", async () => {
    const r = await callTool("get_schema", { sector: "finance" });
    expect(r.headers.get("mcp-session-id")).toBeNull();
    await r.text();
    expect(endAgentSessions(ALICE_CTX.userId, ALICE_CTX.agentId)).toBe(0); // last session step of this cell
  });
});

// ── Rows 15, 16, 17: audit and its throttle ───────────────────────────────────────────────────────────────

describe("audit on the stateless edge", () => {
  it("one row per call with the bearer's identity: allow, deny (an ungranted sector) and error (a thrown core error)", async () => {
    await (await callTool("query", { sector: "finance.transaction" })).text();
    await (await callTool("query", { sector: "health.sleep" })).text();
    getRecordMock.mockRejectedValueOnce(new Error("boom"));
    await (await callTool("get_record", { sector: "finance.transaction", id: "r1" })).text();
    expect(auditEvents.map((e) => [e.tool, e.decision, e.outcome ?? null, e.agentId])).toEqual([
      ["query", "allow", "ok", "agent-alice"],
      ["query", "deny", null, "agent-alice"],
      ["get_record", "allow", "error", "agent-alice"],
    ]);
  });

  it("the request id is the same in the audit row and in the action (row 16)", async () => {
    await (await callTool("invoke_action", { action_id: "home.lock.lock" }, { id: 77 })).text();
    const row = auditEvents.find((e) => e.tool === "invoke_action")!;
    expect(row.requestId).toBe("77");
    expect((invokeActionMock.mock.calls[0][3] as { requestId: string }).requestId).toBe("77");
  });

  it("denials have their own throttle: the same cap and one coalesced line, independent of the initialize counter (row 17)", async () => {
    await restartEdge({ initDenyAudit: { cap: 2, windowMs: 150 } });
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } });
    for (let i = 0; i < 5; i++) await (await fetch(url, { method: "POST", headers: { ...H, authorization: "Bearer nope" }, body: init })).text();
    expect(auditEvents.filter((e) => e.tool === "initialize")).toHaveLength(2); // its own cap, exhausted
    for (let i = 0; i < 6; i++) await (await modernRequest("tools/list", {}, { token: "nope" })).text();
    expect(auditEvents.filter((e) => e.tool === "mcp_request")).toHaveLength(2); // not silenced by the other
    await new Promise((r) => setTimeout(r, 200));
    await (await modernRequest("tools/list", {}, { token: "nope" })).text();
    const rows = auditEvents.filter((e) => e.tool === "mcp_request");
    expect(rows.map((e) => e.denyReason)).toEqual(["unknown agent", "unknown agent", "throttled: 4 stateless request denials coalesced", "unknown agent"]);
  });

  it("a flood of 10,000 bad bearers writes at most the cap plus one rows, and a valid request is still served promptly", async () => {
    await restartEdge({ initDenyAudit: { cap: 30, windowMs: 60_000 } });
    const timings: number[] = [];
    const flood = (async () => {
      for (let batch = 0; batch < 100; batch++) {
        await Promise.all(Array.from({ length: 100 }, async () => (await modernRequest("tools/list", {}, { token: "flood" })).text()));
      }
    })();
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      const r = await callTool("get_schema", { sector: "finance" }, { id: 1000 + i });
      expect(r.status).toBe(200);
      await r.text();
      timings.push(performance.now() - t);
      await new Promise((res) => setTimeout(res, 20));
    }
    await flood;
    const rows = auditEvents.filter((e) => e.tool === "mcp_request");
    expect(rows.length).toBeLessThanOrEqual(31);
    timings.sort((a, b) => a - b);
    // Generous on a loaded machine; the measured numbers are in the design note.
    expect(timings[Math.floor(timings.length / 2)]).toBeLessThan(2_000);
  }, 180_000);
});

// ── Rows 2, 3, 21, 22, 23 and item 9: hygiene of the new paths ────────────────────────────────────────────

describe("hygiene of the stateless edge", () => {
  it("the body cap holds before the era is known: never parsed, no lookup (row 2)", async () => {
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: ENVELOPE, pad: "x".repeat(4 * 1024 * 1024 + 1024) } });
    const r = await postOnFreshSocket({ ...H, "mcp-protocol-version": "2026-07-28", authorization: `Bearer ${ALICE}` }, big);
    expect([0, 500]).toContain(r.status);
    if (r.status === 500) expect(JSON.parse(r.body)).toEqual(INTERNAL);
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("a body that is not JSON: the bare 500 envelope before the era is known, no lookup (row 3)", async () => {
    const r = await fetch(url, { method: "POST", headers: { ...H, "mcp-protocol-version": "2026-07-28", authorization: `Bearer ${ALICE}` }, body: "{not json" });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual(INTERNAL);
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("an internal error never reaches the wire: a resolver that throws gives the bare envelope (row 21)", async () => {
    resolveBearerMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED db.internal.example:5432"));
    const r = await modernRequest("tools/list");
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual(INTERNAL);
    expect(text).not.toContain("db.internal");
  });

  it("answers are never compressed, even with gzip offered; every answer is an event stream (row 22)", async () => {
    const gzip = { "accept-encoding": "gzip, deflate, br" };
    const call = await callTool("get_schema", { sector: "finance" }, { headers: gzip });
    expect(call.headers.get("content-encoding")).toBeNull();
    expect(call.headers.get("content-type")).toContain("text/event-stream");
    expect((await call.text()).startsWith("event: message\ndata: {")).toBe(true);
    const listen = await modernRequest("subscriptions/listen", { notifications: {} }, { headers: gzip });
    expect(listen.headers.get("content-encoding")).toBeNull();
    await listen.text();
  });

  it("a POST that is not application/json is refused 415 after the bearer check, 401 before it (row 23)", async () => {
    const anonymous = await modernRequest("tools/list", {}, { token: null, headers: { "content-type": "text/plain" } });
    expect(anonymous.status).toBe(401);
    await anonymous.text();
    const withKey = await modernRequest("tools/list", {}, { headers: { "content-type": "text/plain" } });
    expect(withKey.status).toBe(415);
    await withKey.text();
  });

  it("no key, token or session id in any log line or audit row on the new paths", async () => {
    const secret = "sk-very-secret-bearer-value";
    const sessionLike = "11111111-2222-4333-8444-555555555555";
    resolveBearerMock.mockImplementation(async (t: string) => {
      if (t === secret) return ALICE_CTX;
      throw new AccessDenied(undefined, "unknown agent");
    });
    await restartEdge({ bridge: { publicUrl: BRIDGE_URL } });
    const logged: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    const warn = vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    try {
      await (await callTool("query", { sector: "finance.transaction" }, { token: secret, headers: { "mcp-session-id": sessionLike } })).text();
      await (await modernRequest("tools/list", {}, { token: `${secret}-wrong`, headers: { "mcp-session-id": sessionLike } })).text();
      await (await modernRequest("tools/list", {}, { token: null })).text();
      await edge.close(); // flushes the revision counts
      await startEdge();
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
    const everything = JSON.stringify(auditEvents) + logged.join("\n") + revisionLines.join("\n");
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain(sessionLike);
  });
});

// ── Row 14, ADR 0045 decision 6: the revision counts ──────────────────────────────────────────────────────

describe("the revision counts", () => {
  const LINE =
    /^\[pci-gateway\] mcp_revisions over the last \d+ (s|min): requests legacy 2024-10-07=\d+ 2024-11-05=\d+ 2025-03-26=\d+ 2025-06-18=\d+ 2025-11-25=\d+ other=\d+; requests modern 2026-07-28=\d+ other=\d+; legacy sessions opened=\d+$/;
  const init = (v: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "x", version: "0" } } });

  /** Open a raw session at `v`, send its initialized notification and `n` tools/list. Returns the id. */
  async function sessionWith(v: string, n: number): Promise<string> {
    const r = await fetch(url, { method: "POST", headers: { ...H, authorization: `Bearer ${ALICE}` }, body: init(v) });
    const sid = r.headers.get("mcp-session-id")!;
    await r.text();
    const on = { ...H, "mcp-session-id": sid };
    await (await fetch(url, { method: "POST", headers: on, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).text();
    for (let i = 0; i < n; i++) await (await fetch(url, { method: "POST", headers: on, body: JSON.stringify({ jsonrpc: "2.0", id: 10 + i, method: "tools/list" }) })).text();
    return sid;
  }

  it("count served requests in one unit for both eras: a session's requests under its negotiated revision; sessions opened apart", async () => {
    const lines: string[] = [];
    await restartEdge({ revisionLog: { intervalMs: 60 * 60_000, log: (l) => lines.push(l) } });
    await sessionWith("2025-03-26", 4); // 1 initialize + 1 notification + 4 lists = 6 requests
    await sessionWith("2025-03-26", 4); // 6 more
    await sessionWith("evil-revision", 0); // negotiated at 2025-11-25: 2 requests; nothing of the client's text
    await (await fetch(url, { method: "POST", headers: { ...H, authorization: "Bearer nope" }, body: init("2025-06-18") })).text(); // refused: not served
    await (await modernRequest("tools/list")).text();
    await (await modernRequest("tools/list", {}, { id: 2 })).text();
    await (await modernRequest("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } }, { headers: { "mcp-protocol-version": "2099-01-01" } })).text();
    await (await modernRequest("tools/list", {}, { token: null })).text(); // refused: not served
    expect(lines).toEqual([]); // nothing before the interval
    await edge.close(); // the last line is written at shutdown
    await startEdge();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LINE);
    expect(lines[0]).toContain(
      "requests legacy 2024-10-07=0 2024-11-05=0 2025-03-26=12 2025-06-18=0 2025-11-25=2 other=0; requests modern 2026-07-28=2 other=1; legacy sessions opened=3",
    );
    expect(lines[0]).toMatch(/over the last \d+ s:/); // the real span, under a minute here
    expect(lines[0]).not.toContain("evil");
  });

  it("an initialize refused at the session cap opened nothing and served nothing: it is not counted", async () => {
    const lines: string[] = [];
    await restartEdge({ revisionLog: { intervalMs: 60 * 60_000, log: (l) => lines.push(l) }, sessionDeps: { maxSessions: 1 } });
    await sessionWith("2025-03-26", 0);
    const refused = await fetch(url, { method: "POST", headers: { ...H, authorization: `Bearer ${ALICE}` }, body: init("2025-06-18") });
    expect(refused.status).toBe(503);
    await refused.text();
    await edge.close();
    await startEdge();
    expect(lines[0]).toContain("2025-03-26=2 2025-06-18=0");
    expect(lines[0]).toContain("legacy sessions opened=1");
  });

  it("an interval with nothing counted writes nothing, and the interval's timer never holds the process open", async () => {
    const lines: string[] = [];
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      await restartEdge({ revisionLog: { intervalMs: 30, log: (l) => lines.push(l) } });
      const timer = intervals.mock.results.find((r, i) => intervals.mock.calls[i][1] === 30)?.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
    } finally {
      intervals.mockRestore();
    }
    await new Promise((r) => setTimeout(r, 120));
    expect(lines).toEqual([]);
    await (await modernRequest("tools/list")).text();
    for (let i = 0; i < 50 && lines.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LINE);
  });
});

// ── Item 8: what the modern edge answers on its own ───────────────────────────────────────────────────────

describe("the methods the package answers on the stateless edge without Postern registering them", () => {
  const OWN: [string, Record<string, unknown>, (m: Awaited<ReturnType<typeof messageOf>>, status: number) => void][] = [
    ["server/discover", {}, (m) => expect(m.result?.supportedVersions).toEqual(["2026-07-28"])],
    ["subscriptions/listen", { notifications: { toolsListChanged: true } }, (m) => expect(m.result?.resultType).toBe("complete")],
    ["ping", {}, (m, s) => (expect(s).toBe(404), expect(m.error?.code).toBe(-32601))],
    ["initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "x", version: "0" } }, (m) => expect(m.error?.code).toBe(-32601)],
    ["resources/list", {}, (m) => expect(m.error?.code).toBe(-32601)],
    ["resources/templates/list", {}, (m) => expect(m.error?.code).toBe(-32601)],
    ["prompts/list", {}, (m) => expect(m.error?.code).toBe(-32601)],
    ["completion/complete", { ref: { type: "ref/prompt", name: "x" }, argument: { name: "a", value: "b" } }, (m) => expect(m.error?.code).toBe(-32601)],
    ["logging/setLevel", { level: "info" }, (m) => expect(m.error?.code).toBe(-32601)],
    ["tasks/list", {}, (m) => expect(m.error?.code).toBe(-32601)],
    ["foo/bar", {}, (m) => expect(m.error?.code).toBe(-32601)],
  ];

  it("without a bearer every one of them is 401, and nothing is looked up", async () => {
    for (const [method, params] of OWN) {
      const r = await modernRequest(method, params, { token: null });
      expect(r.status, method).toBe(401);
      expect(await r.json(), method).toEqual(UNAUTHORIZED);
    }
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("with a bearer: discover and listen are answered, everything else is method-not-found", async () => {
    for (const [method, params, check] of OWN) {
      const r = await modernRequest(method, params);
      check(await messageOf(r), r.status);
    }
  });
});

// ── Item 5: a 2.x client end to end, a 1.x client beside it, one revoke for both ─────────────────────────

describe("a 2.x client end to end, beside a 1.x client on the same endpoint", () => {
  const EIGHT: [string, Record<string, unknown>][] = [
    ["describe_context", {}],
    ["get_schema", { sector: "finance" }],
    ["query", { sector: "finance.transaction" }],
    ["get_record", { sector: "finance.transaction", id: "r1" }],
    ["get_changes", {}],
    ["fetch_live", { sector: "finance" }],
    ["list_actions", { sector: "home" }],
    ["invoke_action", { action_id: "home.light.turn_on" }],
  ];

  for (const mode of [{ pin: "2026-07-28" }, "auto"] as const) {
    it(`negotiating ${JSON.stringify(mode)}: discover, list, each of the eight tools, an access-denied call and a thrown error`, async () => {
      const transport = new ModernHttpTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${ALICE}` } } });
      const client = new ModernClient({ name: "modern", version: "0" }, { versionNegotiation: { mode } });
      await client.connect(transport);
      expect(transport.sessionId).toBeUndefined();
      expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(EIGHT.map(([n]) => n));
      for (const [name, args] of EIGHT) {
        const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean };
        expect(r.isError, name).toBeFalsy();
      }
      const denied = (await client.callTool({ name: "query", arguments: { sector: "health.sleep" } })) as { isError?: boolean };
      expect(denied.isError).toBe(true);
      getRecordMock.mockRejectedValueOnce(new Error("core failed"));
      const thrown = (await client.callTool({ name: "get_record", arguments: { sector: "finance.transaction", id: "r1" } })) as { isError?: boolean };
      expect(thrown.isError).toBe(true);
      await client.close();
    });
  }

  it("interleaved with a 1.x client of the same key, neither disturbs the other, and one revoke ends both", async () => {
    const old = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${ALICE}` } } });
    const oldClient = new Client({ name: "old", version: "0" });
    await oldClient.connect(old);
    const modernTransport = new ModernHttpTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${ALICE}` } } });
    const modernClient = new ModernClient({ name: "modern", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await modernClient.connect(modernTransport);

    for (let i = 0; i < 5; i++) {
      const [a, b] = await Promise.all([
        oldClient.callTool({ name: "query", arguments: { sector: "finance.transaction" } }),
        modernClient.callTool({ name: "query", arguments: { sector: "finance.transaction" } }),
      ]);
      expect((a as { isError?: boolean }).isError).toBeFalsy();
      expect((b as { isError?: boolean }).isError).toBeFalsy();
    }
    expect(edge.diagnostics().sessions).toBe(1); // the 1.x client's, and only it

    // Revoke: the database write (here, the resolver now refusing) first, then the operator sweep.
    resolveBearerMock.mockImplementation(async () => {
      throw new AccessDenied(undefined, "revoked");
    });
    expect(endAgentSessions(ALICE_CTX.userId, ALICE_CTX.agentId)).toBe(1); // the session ends at the sweep
    await expect(oldClient.callTool({ name: "query", arguments: { sector: "finance.transaction" } })).rejects.toThrow();
    await expect(modernClient.callTool({ name: "query", arguments: { sector: "finance.transaction" } })).rejects.toThrow(); // at its next request
    await oldClient.close().catch(() => {});
    await modernClient.close().catch(() => {});
  });
});

// ── Both eras publish one implementation ──────────────────────────────────────────────────────────────────

describe("the eight tools are one implementation for both eras", () => {
  // The session edge's published surface is pinned in full against `published-tools.json`
  // (server.published.test.ts). The stateless edge publishes the SAME tools — every name, description
  // and schema — and the same instructions; what differs is only what the 2026-07-28 revision itself
  // adds to every answer (`resultType`, the server's identity in `_meta`, cache hints on a list) and the
  // capability Postern sets per era (no list changes on this edge). Each is pinned exactly here.
  // The server's identity carries the installed package's version (src/mcp/server.ts).
  const SERVER_META = { "io.modelcontextprotocol/serverInfo": { name: "postern", version: packageVersion() } };
  async function stored(): Promise<{ initialize: { instructions: string }; toolsList: { tools: unknown[] } }> {
    const { readFileSync } = await import("node:fs");
    return JSON.parse(readFileSync(new URL("./published-tools.json", import.meta.url), "utf8"));
  }

  it("tools/list: exactly the stored tools, inside the revision's own envelope and nothing else", async () => {
    const listed = await messageOf(await modernRequest("tools/list"));
    expect(listed.result).toEqual({ tools: (await stored()).toolsList.tools, resultType: "complete", ttlMs: 0, cacheScope: "private", _meta: SERVER_META });
  });

  it("server/discover: the stored instructions, the one revision, no list changes, and Events under both keys", async () => {
    const discover = await messageOf(await modernRequest("server/discover"));
    expect(discover.result).toEqual({
      supportedVersions: ["2026-07-28"],
      // Events (ADR 0046): the specification's key, and the top-level one that deployed clients read.
      capabilities: { tools: { listChanged: false }, events: {}, extensions: { "io.modelcontextprotocol/events": {} } },
      instructions: (await stored()).initialize.instructions,
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "private",
      _meta: SERVER_META,
    });
  });

  it("every tool's result is one text block, the revision's envelope, and nothing else: no structuredContent, no other _meta", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["describe_context", {}],
      ["get_schema", { sector: "finance" }],
      ["query", { sector: "finance.transaction" }],
      ["get_record", { sector: "finance.transaction", id: "r1" }],
      ["get_changes", {}],
      ["fetch_live", { sector: "finance" }],
      ["list_actions", { sector: "home" }],
      ["invoke_action", { action_id: "home.light.turn_on" }],
    ];
    for (const [name, args] of calls) {
      const m = await messageOf(await callTool(name, args));
      expect(Object.keys(m.result ?? {}).sort(), name).toEqual(["_meta", "content", "resultType"]);
      expect(m.result?._meta, name).toEqual(SERVER_META);
      expect(m.result?.resultType, name).toBe("complete");
      const content = m.result?.content as Record<string, unknown>[];
      expect(content.map((c) => Object.keys(c).sort()), name).toEqual([["text", "type"]]);
    }
  });
});

// ── The security review's three uncovered guards, and its nits ────────────────────────────────────────────

describe("guards the security review found no test for", () => {
  it("a header and a claim that disagree are refused 401 without a bearer, never answered by the package first (M1)", async () => {
    const body = (claim: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { ...ENVELOPE, "io.modelcontextprotocol/protocolVersion": claim } } });
    for (const [header, claim] of [["2026-07-28", "2099-01-01"], ["2025-06-18", "2026-07-28"], ["2099-01-01", "2026-07-28"]]) {
      const anonymous = await fetch(url, { method: "POST", headers: { ...H, "mcp-protocol-version": header }, body: body(claim) });
      expect(anonymous.status, `${header} vs ${claim}`).toBe(401);
      expect(await anonymous.json()).toEqual(UNAUTHORIZED);
      const withKey = await fetch(url, { method: "POST", headers: { ...H, "mcp-protocol-version": header, authorization: `Bearer ${ALICE}` }, body: body(claim) });
      expect(withKey.status, `${header} vs ${claim}`).toBe(400);
      await withKey.text();
    }
    expect(resolveBearerMock).toHaveBeenCalledTimes(3); // only the keyed ones, once each
  });

  it("concurrent stateless callers with different grants never cross: every answer and every audit row carries its own caller (M3)", async () => {
    const CAROL = "carol-bearer";
    const CAROL_CTX: AuthContext = { userId: "u-carol", agentId: "agent-carol", grantedSectors: new Set(["finance"]) };
    resolveBearerMock.mockImplementation(async (t: string) => {
      if (t === ALICE) return ALICE_CTX;
      if (t === CAROL) return CAROL_CTX;
      throw new AccessDenied(undefined, "unknown agent");
    });
    const calls = Array.from({ length: 200 }, (_, i) => {
      const alice = i % 2 === 0;
      return { id: 5000 + i, token: alice ? ALICE : CAROL, agent: alice ? "agent-alice" : "agent-carol", homeAllowed: alice };
    });
    // In waves of 40 calls (80 requests in flight, the two agents interleaved), so the OS's connection
    // backlog is not what the test measures.
    const results: { c: (typeof calls)[number]; who: string; homeDenied: boolean }[] = [];
    for (let wave = 0; wave < calls.length; wave += 40) {
      results.push(
        ...(await Promise.all(
          calls.slice(wave, wave + 40).map(async (c) => {
            const [ctxAnswer, home] = await Promise.all([
              callTool("describe_context", {}, { id: c.id, token: c.token }).then(messageOf),
              callTool("query", { sector: "home.entity" }, { id: c.id + 1_000_000, token: c.token }).then(messageOf),
            ]);
            return { c, who: JSON.parse((ctxAnswer.result?.content as { text: string }[])[0].text).who as string, homeDenied: !!home.result?.isError };
          }),
        )),
      );
    }
    for (const { c, who, homeDenied } of results) {
      expect(who, String(c.id)).toBe(c.agent);
      expect(homeDenied, String(c.id)).toBe(!c.homeAllowed);
    }
    const byId = new Map(calls.map((c) => [String(c.id), c.agent]));
    const rows = auditEvents.filter((e) => e.tool === "describe_context");
    expect(rows).toHaveLength(200);
    for (const row of rows) expect(row.agentId, String(row.requestId)).toBe(byId.get(String(row.requestId)));
  }, 60_000);

  it("GET and DELETE never reach the stateless edge, whatever header they carry (M4, M4b)", async () => {
    const MH = { "mcp-protocol-version": "2026-07-28" };
    // Without a session: the session edge's answers (400 and 404), never the stateless edge's 401 or 405.
    const get = await fetch(url, { method: "GET", headers: { accept: "text/event-stream", ...MH } });
    expect(get.status).toBe(400);
    expect(await get.json()).toEqual(MISSING_SESSION);
    const del = await fetch(url, { method: "DELETE", headers: MH });
    expect(del.status).toBe(404);
    expect(await del.json()).toEqual({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown session" }, id: null });
    expect(resolveBearerMock).not.toHaveBeenCalled();
    // With a live session: its own transport answers, and refuses the modern header as it always did.
    const init = await fetch(url, { method: "POST", headers: { ...H, authorization: `Bearer ${ALICE}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }) });
    const sid = init.headers.get("mcp-session-id")!;
    await init.text();
    const onSession = await fetch(url, { method: "GET", headers: { accept: "text/event-stream", "mcp-session-id": sid, ...MH } });
    expect(onSession.status).toBe(400);
    expect(((await onSession.json()) as { error: { message: string } }).error.message.startsWith("Bad Request: Unsupported protocol version: 2026-07-28")).toBe(true);
  });
});

describe("the security review's nits", () => {
  /** A POST on a fresh connection with raw header bytes (fetch refuses some of the values these cells need). */
  function rawPost(headers: Record<string, string>, body: string): Promise<{ status: number; headers: Record<string, unknown>; body: string; socketClosedMs: number | null }> {
    return new Promise((resolve) => {
      const started = Date.now();
      const req = httpRequest(url, { method: "POST", headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        let closedAt: number | null = null;
        res.socket.once("close", () => (closedAt = Date.now() - started));
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", async () => {
          for (let i = 0; i < 50 && closedAt === null; i++) await new Promise((r) => setTimeout(r, 20));
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), socketClosedMs: closedAt });
        });
      });
      req.end(body);
    });
  }

  /** A POST whose header bytes go out exactly as given, one byte per character (Node's client would send UTF-8). */
  async function latin1Post(headers: Record<string, string>, body: string): Promise<number> {
    const { connect } = await import("node:net");
    return new Promise((resolve) => {
      const sock = connect(edge.port, "127.0.0.1");
      let got = "";
      sock.on("data", (c: Buffer) => (got += c.toString("latin1")));
      sock.on("close", () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(got)?.[1] ?? 0)));
      const all = { host: "127.0.0.1", connection: "close", "content-length": String(Buffer.byteLength(body)), ...headers };
      const head = Object.entries(all).map(([k, v]) => `${k}: ${v}`).join("\r\n");
      sock.write(Buffer.from(`POST /mcp HTTP/1.1\r\n${head}\r\n\r\n${body}`, "latin1"));
    });
  }

  it("the header is read exactly as the package reads it: only spaces and tabs are stripped (nit 1)", async () => {
    const legacyShaped = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    // A non-breaking space (one byte, 0xA0) is not stripped by the package, and it sorts after "2", so the
    // package calls "<NBSP>1999-01-01" a modern header: the stateless edge must answer it, bearer first.
    // JavaScript's trim() would strip it and read "1999-01-01": the disagreement this cell pins away.
    for (const header of ["\u00a01999-01-01", " \t2026-07-28\t "]) {
      expect(await latin1Post({ ...H, "mcp-protocol-version": header }, legacyShaped), JSON.stringify(header)).toBe(401);
      // With a key: the package's own refusal (a modern header with no envelope), after the bearer.
      expect(await latin1Post({ ...H, "mcp-protocol-version": header, authorization: `Bearer ${ALICE}` }, legacyShaped), JSON.stringify(header)).toBe(400);
    }
    // Spaces around a legacy revision: legacy for both, so the session edge answers.
    const legacy = await rawPost({ ...H, "mcp-protocol-version": "  2025-06-18  " }, legacyShaped);
    expect(legacy.status).toBe(400);
    expect(JSON.parse(legacy.body)).toEqual(MISSING_SESSION);
  });

  it("a listen asked for with Connection: close leaves the socket closed when its stream ends (nit 3)", async () => {
    const listen = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: ENVELOPE } });
    const r = await rawPost({ ...H, "mcp-protocol-version": "2026-07-28", "mcp-method": "subscriptions/listen", authorization: `Bearer ${ALICE}`, connection: "close" }, listen);
    expect(r.status).toBe(200);
    expect(r.headers.connection).toBe("close");
    expect(r.socketClosedMs).not.toBeNull();
    expect(r.socketClosedMs!).toBeLessThan(2_000);
  });

  it("a tool name that is not one of the eight — __proto__ and constructor included — answers as any unknown tool, on both eras (nit 5)", async () => {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty", "no_such_tool"]) {
      const modern = await messageOf(await modernRequest("tools/call", { name, arguments: {} }));
      expect(modern.error, name).toEqual({ code: -32602, message: `Tool ${name} not found` });
    }
    const init = await fetch(url, { method: "POST", headers: { ...H, authorization: `Bearer ${ALICE}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }) });
    const sid = init.headers.get("mcp-session-id")!;
    await init.text();
    for (const name of ["__proto__", "constructor"]) {
      const legacy = await messageOf(await fetch(url, { method: "POST", headers: { ...H, "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } }) }));
      expect(legacy.error, name).toEqual({ code: -32602, message: `Tool ${name} not found` });
    }
  });

  // small-debts item 3 changed this cell: it pinned the error's own message reaching the caller. An error
  // that is not one of the caller's (src/core/errors.ts) now reaches it as the one fixed sentence.
  it("a tool that throws something unexpected reaches the caller as the fixed sentence only: no message, no stack, no file paths (nit 2)", async () => {
    const boom = new Error("unexpected failure");
    getRecordMock.mockRejectedValueOnce(boom);
    const m = await messageOf(await callTool("get_record", { sector: "finance.transaction", id: "r1" }));
    expect(m.result?.isError).toBe(true);
    expect((m.result?.content as { text: string }[])[0].text).toBe(INTERNAL_ERROR_MESSAGE);
    expect(JSON.stringify(m)).not.toContain("unexpected failure");
    expect(JSON.stringify(m)).not.toMatch(/\bat \S+ \(|\.ts:\d+|node_modules/);
  });
});

// ── The correctness review: a long call is never silent; the resolver denies by default ───────────────────

describe("a long stateless call keeps its connection alive", () => {
  it("headers come at once, a keep-alive comment while it runs, then the result: no gap longer than the interval (C3)", async () => {
    await restartEdge({ statelessKeepAliveMs: 600 });
    let release!: () => void;
    queryMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (release = r));
      return { sector: "finance.transaction", object: "transaction", count: 0, rows: [] };
    });
    const { connect } = await import("node:net");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query", arguments: { sector: "finance.transaction" }, _meta: ENVELOPE } });
    const arrivals: { at: number; text: string }[] = [];
    const started = Date.now();
    const sock = connect(edge.port, "127.0.0.1");
    sock.on("data", (c: Buffer) => arrivals.push({ at: Date.now() - started, text: c.toString("utf8") }));
    sock.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\n` +
        `mcp-protocol-version: 2026-07-28\r\nmcp-method: tools/call\r\nmcp-name: query\r\nauthorization: Bearer ${ALICE}\r\n` +
        `connection: close\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    await new Promise((r) => setTimeout(r, 2_000));
    release();
    await new Promise<void>((r) => sock.once("close", () => r()));
    const all = arrivals.map((a) => a.text).join("");
    expect(arrivals[0].text.startsWith("HTTP/1.1 200")).toBe(true);
    expect(arrivals[0].at).toBeLessThan(300); // the head at once, long before the first keep-alive
    expect(all.startsWith("HTTP/1.1 200")).toBe(true);
    expect(all.match(/^: keepalive$/gm)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(all).toContain('"result"');
    const gaps = arrivals.slice(1).map((a, i) => a.at - arrivals[i].at);
    expect(Math.max(...gaps)).toBeLessThan(1_000); // never silent much longer than the 600 ms interval
  });
});

describe("the stateless resolver denies by default, called the way a future mistake would call it (C5)", () => {
  it("no auth info, an auth info Postern did not build, or a live session's id: denied; an expired context: denied", async () => {
    const { createStatelessResolver } = await import("./http.js");
    const identity = new WeakMap<import("@modelcontextprotocol/server").AuthInfo, AuthContext>();
    const resolve = createStatelessResolver(identity);
    type Ctx = Parameters<typeof resolve>[0];
    const as = (v: unknown): Ctx => v as Ctx;
    const mine = { token: "", clientId: "agent-alice", scopes: [] };
    identity.set(mine, ALICE_CTX);
    await expect(resolve(as({}))).rejects.toBeInstanceOf(AccessDenied);
    await expect(resolve(as({ http: {} }))).rejects.toBeInstanceOf(AccessDenied);
    await expect(resolve(as({ http: { authInfo: { token: "", clientId: "agent-alice", scopes: [] } } }))).rejects.toBeInstanceOf(AccessDenied);
    // A session id of a live session changes nothing: the stateless resolver has no way to reach sessions.
    const bob = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${BOB}` } } });
    const bobClient = new Client({ name: "bob", version: "0" });
    await bobClient.connect(bob);
    await expect(resolve(as({ sessionId: bob.sessionId }))).rejects.toBeInstanceOf(AccessDenied);
    await bobClient.close();
    await expect(resolve(as({ http: { authInfo: mine } }))).resolves.toBe(ALICE_CTX);
    const late = { token: "", clientId: "agent-alice", scopes: [] };
    identity.set(late, { ...ALICE_CTX, expiresAt: new Date(Date.now() - 1) });
    await expect(resolve(as({ http: { authInfo: late } }))).rejects.toMatchObject({ reason: "expired" });
  });
});
