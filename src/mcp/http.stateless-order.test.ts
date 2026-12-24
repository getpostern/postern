// The order of checks on the stateless edge — DB-free. Behind a public address no limiter may be keyed on
// the caller (ADR 0035), so what an anonymous byte costs is the only bound on denying service to the
// owner. The package's classifier walks every element of a batch against several schemas, and its
// envelope validator walks every key of a claim: on a request Postern has not authorized, neither may run.
//
// So this file counts CALLS, not time: the package's classifier (`isLegacyRequest`) and its handler are
// wrapped and counted, and every shape a caller without a valid bearer can send must leave both at zero,
// at a cost of at most one bearer lookup.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AccessDenied, type AuthContext } from "../auth/index.js";

const counts = { classify: 0, handle: 0 };
vi.mock("@modelcontextprotocol/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/server")>();
  return {
    ...actual,
    isLegacyRequest: (...a: Parameters<typeof actual.isLegacyRequest>) => {
      counts.classify++;
      return actual.isLegacyRequest(...a);
    },
    createMcpHandler: (...a: Parameters<typeof actual.createMcpHandler>) => {
      const handler = actual.createMcpHandler(...a);
      const fetch = handler.fetch;
      return {
        ...handler,
        fetch: (...f: Parameters<typeof fetch>) => {
          counts.handle++;
          return fetch(...f);
        },
      };
    },
  };
});
// Postern's own step for an Events call without its name header writes that header into the request: every
// write of it is counted, so that a test can tell whether the step ran for a caller it had not authorized.
const nameWrites: string[] = [];
vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  const createServer = ((listener: Parameters<typeof actual.createServer>[0]) =>
    actual.createServer((req, res) => {
      const headers = req.headers;
      const watched = new Proxy(headers, {
        set(target, key, value) {
          if (key === "mcp-name") nameWrites.push(String(value));
          return Reflect.set(target, key, value);
        },
      });
      Object.defineProperty(req, "headers", { value: watched, writable: true, configurable: true });
      (listener as (q: typeof req, s: typeof res) => void)(req, res);
    })) as typeof actual.createServer;
  return { ...actual, createServer, default: { ...actual, createServer } };
});
const resolveBearerMock = vi.fn<(token: string) => Promise<AuthContext>>();
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: (t: string) => resolveBearerMock(t) };
});

const { startHttpEdge } = await import("./http.js");
const { __resetSessionRegistryForTests } = await import("./bearer.js");

const ALICE = "alice-bearer";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
let edge: ReturnType<typeof startHttpEdge>;
let url: string;

beforeEach(async () => {
  counts.classify = 0;
  counts.handle = 0;
  nameWrites.length = 0;
  resolveBearerMock.mockReset().mockImplementation(async (t: string) => {
    if (t === ALICE) return { userId: "u-alice", agentId: "agent-alice", grantedSectors: new Set(["finance"]) };
    throw new AccessDenied(undefined, "unknown agent");
  });
  __resetSessionRegistryForTests();
  delete process.env.MCP_PUBLIC_URL;
  edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
  for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  url = `http://127.0.0.1:${edge.port}/mcp`;
});
afterEach(async () => {
  await edge.close();
});

const post = (headers: Record<string, string>, body: unknown) => fetch(url, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
const claimed = (method: string, params: Record<string, unknown> = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params: { ...params, _meta: ENVELOPE } });

/** Every shape that could be a modern request, built to be as costly as possible to classify. */
const SHAPES: [string, Record<string, string>, unknown][] = [
  ["a claimed request with 5,000 capability keys", {}, claimed("tools/list", { _meta: { ...ENVELOPE, "io.modelcontextprotocol/clientCapabilities": { experimental: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, {}])) } } })],
  ["a batch of 100 claimed requests", {}, Array.from({ length: 100 }, (_, i) => claimed("tools/list", {}, i))],
  ["a batch of 10,000 notifications with the modern header", { "mcp-protocol-version": "2026-07-28" }, Array.from({ length: 10_000 }, () => ({ jsonrpc: "2.0", method: "n" }))],
  ["a claim-less request with the modern header", { "mcp-protocol-version": "2026-07-28" }, { jsonrpc: "2.0", id: 1, method: "tools/list" }],
  ["a header and a claim that disagree", { "mcp-protocol-version": "2025-06-18" }, claimed("tools/list")],
  ["a malformed envelope", {}, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": 7 } } }],
];

describe("nothing of the package runs before Postern has authorized the request", () => {
  it("without a bearer: 401, and neither the classifier nor the handler runs, and nothing is looked up", async () => {
    for (const [name, headers, body] of SHAPES) {
      const r = await post(headers, body);
      expect(r.status, name).toBe(401);
      await r.text();
    }
    expect(counts).toEqual({ classify: 0, handle: 0 });
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("with a refused bearer: 401 after exactly one lookup each, and still neither runs", async () => {
    for (const [name, headers, body] of SHAPES) {
      const r = await post({ ...headers, authorization: "Bearer not-a-key" }, body);
      expect(r.status, name).toBe(401);
      await r.text();
    }
    expect(counts).toEqual({ classify: 0, handle: 0 });
    expect(resolveBearerMock).toHaveBeenCalledTimes(SHAPES.length);
  });

  it("a request with no sign of the modern revision goes to the session edge as before, unclassified", async () => {
    const notifications = Array.from({ length: 10_000 }, () => ({ jsonrpc: "2.0", method: "n" }));
    for (const body of [{}, null, notifications, { jsonrpc: "2.0", id: 1, method: "tools/list" }]) {
      const r = await post({ authorization: `Bearer ${ALICE}` }, body);
      expect(r.status).toBe(400); // the session edge's "Missing or invalid Mcp-Session-Id"
      await r.text();
    }
    expect(counts).toEqual({ classify: 0, handle: 0 });
    expect(resolveBearerMock).not.toHaveBeenCalled();
  });

  it("authorized: a batch over 100 messages is refused without being walked; a modern request is classified, then served", async () => {
    const big = await post({ "mcp-protocol-version": "2026-07-28", authorization: `Bearer ${ALICE}` }, Array.from({ length: 10_000 }, () => ({ jsonrpc: "2.0", method: "n" })));
    expect(big.status).toBe(400);
    expect(await big.json()).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Invalid Request: Batch must not exceed 100 messages" }, id: null });
    expect(counts).toEqual({ classify: 0, handle: 0 });

    const served = await post({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", authorization: `Bearer ${ALICE}` }, claimed("tools/list"));
    expect(served.status).toBe(200);
    await served.text();
    expect(counts.classify).toBe(1);
    expect(counts.handle).toBe(1);
  });
});

describe("the Events methods keep the same order (ADR 0045 decision 8): the bearer first, then the package", () => {
  const EVENTS: [string, Record<string, string>, unknown][] = [
    ["events/list", { "mcp-method": "events/list" }, claimed("events/list")],
    ["events/poll", { "mcp-method": "events/poll", "mcp-name": "changes.matched" }, claimed("events/poll", { name: "changes.matched", cursor: null })],
    ["events/stream", { "mcp-method": "events/stream", "mcp-name": "changes.matched" }, claimed("events/stream", { name: "changes.matched", cursor: null })],
    ["events/poll without Mcp-Method and Mcp-Name", {}, claimed("events/poll", { name: "changes.matched", cursor: null })],
    ["events/stream without Mcp-Name", { "mcp-method": "events/stream" }, claimed("events/stream", { name: "changes.matched", cursor: null })],
    ["events/subscribe", { "mcp-method": "events/subscribe", "mcp-name": "changes.matched" }, claimed("events/subscribe", { name: "changes.matched" })],
    // The shapes whose absent name header Postern forgives once the bearer is checked, and their neighbours.
    ["events/poll without Mcp-Name", { "mcp-method": "events/poll" }, claimed("events/poll", { name: "changes.matched", cursor: null })],
    ["events/subscribe without Mcp-Name", { "mcp-method": "events/subscribe" }, claimed("events/subscribe", { name: "connections.health" })],
    ["events/unsubscribe without Mcp-Name", { "mcp-method": "events/unsubscribe" }, claimed("events/unsubscribe", { name: "changes.matched" })],
    ["a name that needs the header encoding, without Mcp-Name", { "mcp-method": "events/poll" }, claimed("events/poll", { name: "=?base64?eA==?= événement", cursor: null })],
    ["an Mcp-Name that disagrees", { "mcp-method": "events/poll", "mcp-name": "connections.health" }, claimed("events/poll", { name: "changes.matched", cursor: null })],
    ["a batch of Events calls without Mcp-Name", { "mcp-method": "events/poll" }, Array.from({ length: 100 }, (_, i) => claimed("events/poll", { name: "changes.matched", cursor: null }, i))],
  ];
  const UNAUTHORIZED = { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null };

  it("without a bearer, or with a refused one: the same 401 for every shape, nothing of the package runs, nothing is written into a header, at most one lookup each", async () => {
    for (const [name, headers, body] of EVENTS) {
      const r = await post({ "mcp-protocol-version": "2026-07-28", ...headers }, body);
      expect(r.status, name).toBe(401);
      expect(await r.json(), name).toEqual(UNAUTHORIZED);
    }
    expect(resolveBearerMock).not.toHaveBeenCalled();
    for (const [name, headers, body] of EVENTS) {
      const r = await post({ "mcp-protocol-version": "2026-07-28", ...headers, authorization: "Bearer not-a-key" }, body);
      expect(r.status, name).toBe(401);
      expect(await r.json(), name).toEqual(UNAUTHORIZED);
    }
    expect(counts).toEqual({ classify: 0, handle: 0 });
    expect(nameWrites).toEqual([]);
    expect(resolveBearerMock).toHaveBeenCalledTimes(EVENTS.length);
  });

  it("authorized: the absent name header is written once, after the one lookup, and the request is classified and served once", async () => {
    const r = await post({ "mcp-protocol-version": "2026-07-28", "mcp-method": "events/poll", authorization: `Bearer ${ALICE}` }, claimed("events/poll", { name: "changes.matched", cursor: null }));
    await r.text();
    expect(nameWrites).toEqual([`=?base64?${Buffer.from("changes.matched").toString("base64")}?=`]);
    expect(counts).toEqual({ classify: 1, handle: 1 });
    expect(resolveBearerMock).toHaveBeenCalledTimes(1);
  });

  it("the cheap look routes them to the stateless edge with the envelope alone, headers or not; the package then judges the headers", async () => {
    const r = await post({ authorization: `Bearer ${ALICE}` }, claimed("events/list")); // no header at all: the envelope decides
    expect(r.status).toBe(400); // the package's own header check, after the bearer: -32020
    expect(((await r.json()) as { error: { code: number } }).error.code).toBe(-32020);
    expect(counts.classify).toBe(1);
    const ok = await post({ "mcp-protocol-version": "2026-07-28", "mcp-method": "events/list", authorization: `Bearer ${ALICE}` }, claimed("events/list"));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("changes.matched");
    const sub = await post({ "mcp-protocol-version": "2026-07-28", "mcp-method": "events/subscribe", "mcp-name": "changes.matched", authorization: `Bearer ${ALICE}` }, claimed("events/subscribe", { name: "changes.matched" }));
    // Served now (the webhook way): after the bearer, the package judges the params; this shape has no delivery.
    expect(sub.status).toBe(200);
    const text = await sub.text();
    const line = text.split("\n").filter((l) => l.startsWith("data: ")).pop() ?? text;
    expect((JSON.parse(line.replace(/^data: /, "")) as { error: { code: number } }).error.code).toBe(-32602);
  });
});
