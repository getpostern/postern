// An Events call without its `Mcp-Name` header (docs/specs/an-events-call-without-its-name-header.md) — DB-free.
// A client built on the package one minor version older than Postern's sends the four Events methods that name an
// event without the header: its package's header table has no row for them. The bearer resolve, the grant re-read,
// the count and the saved-request store are mocked; raw HTTP drives a real startHttpEdge over loopback, and raw
// lines drive a real startStdioEdge. The package's era decision (`isLegacyRequest`) and its entry (`fetch`) are
// wrapped, so that every test sees the `Mcp-Name` value that each of the package's two reads was given.
// The order of checks for a caller without a valid key is in http.stateless-order.test.ts; the departure end to
// end, against a real database and a real receiver, in src/wake/clients.db.test.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PassThrough } from "node:stream";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import type { ChangesCount } from "../core/changes.js";

/** The `Mcp-Name` value (null: none) that the package's era decision and its entry saw, request by request. */
const seen = { classify: [] as (string | null)[], handle: [] as (string | null)[] };
vi.mock("@modelcontextprotocol/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/server")>();
  return {
    ...actual,
    isLegacyRequest: (...a: Parameters<typeof actual.isLegacyRequest>) => {
      seen.classify.push(a[0].headers.get("mcp-name"));
      return actual.isLegacyRequest(...a);
    },
    createMcpHandler: (...a: Parameters<typeof actual.createMcpHandler>) => {
      const handler = actual.createMcpHandler(...a);
      const fetch = handler.fetch;
      return {
        ...handler,
        fetch: (...f: Parameters<typeof fetch>) => {
          seen.handle.push(f[0].headers.get("mcp-name"));
          return fetch(...f);
        },
      };
    },
  };
});

const ALICE = "alice-bearer";
const ALICE_CTX: AuthContext = { userId: "u-alice", agentId: "agent-alice", grantedSectors: new Set(["mail"]), grant: { id: "g-alice", keyHash: "h" } };
const resolveBearerMock = vi.fn<(token: string) => Promise<AuthContext>>();
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: (t: string) => resolveBearerMock(t), resolveGrant: async () => ALICE_CTX };
});
const COUNT: ChangesCount = { status: "ok", truncated: false, count: 0, more: false, kinds: {}, sectors: [], objects: [], groups: [], first_seen_at: null, from: "c0", cursor: "c0" };
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return { ...actual, countChanges: async () => COUNT, changesRecordedAfter: async () => false };
});
const queryMock = vi.fn();
vi.mock("../core/query.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/query.js")>();
  return { ...actual, query: (...a: unknown[]) => queryMock(...a) };
});
vi.mock("../wake/requests.js", async (importActual) => {
  const actual = await importActual<typeof import("../wake/requests.js")>();
  return {
    ...actual,
    subscribe: async () => ({ id: "sub_invented", refreshBefore: "2026-12-30T00:00:00.000Z", cursor: "c0", truncated: false, created: true, origin: "https://hooks.example.test" }),
    unsubscribe: async () => ({ origin: "https://hooks.example.test" }),
  };
});
/** The audit lines of the stdio edge, which writes through the module (the HTTP edge's go to its own `audit`). */
const moduleAudits: { tool: string }[] = [];
vi.mock("../audit/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/index.js")>();
  return { ...actual, audit: (e: { tool: string }) => void moduleAudits.push(e) };
});

const { startHttpEdge, MAX_FORGIVEN_NAME_BYTES } = await import("./http.js");
const { startStdioEdge } = await import("./stdio.js");
const { __setStreamTimingForTests } = await import("./events.js");
const { __resetSessionRegistryForTests } = await import("./bearer.js");
type EdgeAuditEvent = Parameters<import("./server.js").EdgeAudit>[0];

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "older", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
};
const CHANGES = "changes.matched";
const DELIVERY = { mode: "webhook", url: "https://hooks.example.test/in", secret: "whsec_aW52ZW50ZWQtc2VjcmV0LWZvci10ZXN0cy1vbmx5eHg=" };
/** The four methods, each with params that Postern's handler serves (subscribe and unsubscribe: the store mocked). */
const FOUR: [string, Record<string, unknown>][] = [
  ["events/poll", { name: CHANGES, arguments: { sectors: ["mail"] }, cursor: null }],
  ["events/stream", { name: CHANGES, arguments: { sectors: ["mail"] }, cursor: null }],
  ["events/subscribe", { name: CHANGES, arguments: { sectors: ["mail"] }, delivery: DELIVERY }],
  ["events/unsubscribe", { name: CHANGES, arguments: { sectors: ["mail"] }, delivery: { url: DELIVERY.url } }],
];
const AUDIT_TOOL: Record<string, string> = { "events/poll": "events_poll", "events/stream": "events_stream", "events/subscribe": "events_subscribe", "events/unsubscribe": "events_unsubscribe" };

/** How the package's own client writes a header value: plain when it is a safe field value, else the Base64 sentinel. */
function encodedAsTheClientDoes(value: string): string {
  const safe = value.length > 0 && value === value.trim() && !(value.startsWith("=?base64?") && value.endsWith("?=")) && /^[\t\x20-\x7e]*$/.test(value);
  return safe ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}
/** How the package reads one: the sentinel's payload as UTF-8, anything else as it is. */
const decodedAsThePackageDoes = (v: string): string => (v.startsWith("=?base64?") && v.endsWith("?=") ? Buffer.from(v.slice(9, -2), "base64").toString("utf8") : v);

let edge: ReturnType<typeof startHttpEdge>;
let url: string;
let audits: EdgeAuditEvent[];

beforeEach(async () => {
  seen.classify = [];
  seen.handle = [];
  moduleAudits.length = 0;
  audits = [];
  resolveBearerMock.mockReset().mockImplementation(async (t) => {
    if (t === ALICE) return ALICE_CTX;
    throw new AccessDenied(undefined, "unknown agent");
  });
  queryMock.mockReset().mockResolvedValue({ sector: "mail", object: "message", count: 0, rows: [] });
  __resetSessionRegistryForTests();
  __setStreamTimingForTests({ checkMs: 50, heartbeatMinMs: 100, heartbeatMaxMs: 200 });
  edge = startHttpEdge({ port: 0, audit: (e) => void audits.push(e), bridge: null, revisionLog: { intervalMs: 3_600_000, log: () => {} } });
  for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  url = `http://127.0.0.1:${edge.port}/mcp`;
});
afterEach(async () => {
  await edge.close();
  __setStreamTimingForTests(null);
});

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string; data?: { mismatch?: { header: string; body: string } } } };
interface Answer {
  status: number;
  /** The whole body as it came; for a stream, up to its `active` frame. */
  text: string;
  /** The last JSON-RPC message of the body (a stream: its first frame). */
  message: Rpc;
}

/**
 * One request of the new revision. `name`: the `Mcp-Name` value to send, or undefined to send none (the older
 * package's client). `omit` drops standard headers; `headers` adds or overrides.
 */
async function send(
  method: string,
  params: Record<string, unknown>,
  opts: { name?: string; omit?: string[]; headers?: Record<string, string>; id?: number; body?: unknown } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    authorization: `Bearer ${ALICE}`,
    ...(opts.name !== undefined ? { "mcp-name": opts.name } : {}),
    ...(opts.headers ?? {}),
  };
  for (const h of opts.omit ?? []) delete headers[h];
  const ac = new AbortController();
  const body = opts.body ?? { jsonrpc: "2.0", id: opts.id ?? 1, method, params: { ...params, _meta: ENVELOPE } };
  const r = await fetch(url, { method: "POST", headers, signal: ac.signal, body: JSON.stringify(body) });
  const streamed = (r.headers.get("content-type") ?? "").includes("text/event-stream");
  if (method === "events/stream" && streamed) {
    // A stream stays open: read until its first frame, then hang up.
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    for (let i = 0; i < 200 && !text.includes("notifications/events/active"); i++) {
      const x = await reader.read();
      if (x.done) break;
      text += dec.decode(x.value, { stream: true });
    }
    ac.abort();
    const first = text.split("\n").find((l) => l.startsWith("data: "));
    return { status: r.status, text, message: first ? (JSON.parse(first.slice(6)) as Rpc) : {} };
  }
  const text = await r.text();
  const data = streamed ? text.split("\n").filter((l) => l.startsWith("data: ")).pop()!.slice(6) : text;
  return { status: r.status, text, message: JSON.parse(data) as Rpc };
}

/** The handler's audit lines of one method, without the parts that differ by design between two calls. */
const handlerLines = (method: string) => audits.filter((e) => e.tool === AUDIT_TOOL[method]);
const until = async (pred: () => boolean, ms = 3_000) => {
  for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
};

describe("the four Events methods without Mcp-Name: served as if the header carried the body's name", () => {
  for (const [method, params] of FOUR) {
    it(`${method}: Postern's handler serves and audits it, with the answer and the audit lines of the same call with the header`, async () => {
      // A stream writes two lines, its open and (once its client hung up) its end.
      const lines = method === "events/stream" ? 2 : 1;
      const withHeader = await send(method, params, { name: CHANGES });
      await until(() => handlerLines(method).length >= lines);
      const linesWith = handlerLines(method);
      expect(linesWith, method).toHaveLength(lines);
      audits = [];
      const without = await send(method, params);
      await until(() => handlerLines(method).length >= lines);
      expect(without.status, method).toBe(200);
      expect(without.message.error, method).toBeUndefined();
      expect(without.text, method).toBe(withHeader.text);
      expect(handlerLines(method), method).toEqual(linesWith);
      expect(handlerLines(method)[0], method).toMatchObject({ agentId: "agent-alice", decision: "allow", outcome: "ok" });
    });
  }

  it("the header Postern writes is one the package decodes to exactly the body's name, and both of the package's reads see it", async () => {
    for (const [method, params] of FOUR) {
      seen.classify = [];
      seen.handle = [];
      await send(method, params);
      expect(seen.classify, method).toHaveLength(1);
      expect(seen.handle, method).toEqual(seen.classify);
      expect(decodedAsThePackageDoes(seen.handle[0]!), method).toBe(CHANGES);
    }
  });

  // A name that a header cannot carry as it is: the package's client sends it as the Base64 sentinel. A sentinel-shaped
  // name is the sharp one: written plain, the package would decode it to `changes.matched` and serve that event.
  const ENCODED: [string, string][] = [
    ["not ASCII", "événement.reçu"],
    ["beyond Latin-1", "受信.📬"],
    ["a space before", ` ${CHANGES}`],
    ["a tab after", `${CHANGES}\t`],
    ["a line break", "changes\nmatched"],
    ["the sentinel's own shape", `=?base64?${Buffer.from(CHANGES).toString("base64")}?=`],
    ["empty", ""],
  ];
  for (const [label, name] of ENCODED) {
    it(`a name that needs the header encoding (${label}) reaches Postern's handler with that name, as the same call with the encoded header does`, async () => {
      const params = { name, arguments: {}, cursor: null };
      const withHeader = await send("events/poll", params, { name: encodedAsTheClientDoes(name) });
      const without = await send("events/poll", params);
      expect(without.status).toBe(200);
      expect(without.message.error?.code).toBe(-32023); // Postern's own refusal of an unknown event, after its handler ran
      expect(without.text).toBe(withHeader.text);
      await until(() => handlerLines("events/poll").length >= 2);
      const lines = handlerLines("events/poll");
      expect(lines.map((e) => (e.args as { name: unknown }).name)).toEqual([name, name]);
      expect(decodedAsThePackageDoes(seen.handle[1]!)).toBe(name);
    });
  }

  it("a name that no header can carry (a lone surrogate) is refused as before: the header is absent, the handler never runs", async () => {
    const r = await send("events/poll", { name: "\ud800", arguments: {}, cursor: null });
    expect(r.status).toBe(400);
    expect(r.message.error?.code).toBe(-32020);
    expect(r.message.error?.data?.mismatch?.header).toBe("(missing)");
    expect(r.message.error?.message).toMatch(/but the required Mcp-Name header is absent$/);
    expect(seen.handle).toEqual([null]);
    expect(handlerLines("events/poll")).toEqual([]);
  });
});

/** The package's refusal of a body that names something with no `Mcp-Name` header: what the base answers. */
function expectAbsent(a: Answer, label: string): void {
  expect(a.status, label).toBe(400);
  expect(a.message.error?.code, label).toBe(-32020);
  expect(a.message.error?.data?.mismatch?.header, label).toBe("(missing)");
  expect(a.message.error?.message, label).toMatch(/but the required Mcp-Name header is absent$/);
}

describe("a name that no real Mcp-Name header could carry is left alone and refused as before", () => {
  const poll = (name: string) => send("events/poll", { name, arguments: {}, cursor: null });

  it(`the bound is ${MAX_FORGIVEN_NAME_BYTES} bytes of UTF-8: at the bound the call reaches the handler, one byte past it the header stays absent`, async () => {
    const atBound = ["a".repeat(MAX_FORGIVEN_NAME_BYTES), "受".repeat((MAX_FORGIVEN_NAME_BYTES - 1) / 3) + "a"];
    const pastBound = ["a".repeat(MAX_FORGIVEN_NAME_BYTES + 1), "受".repeat((MAX_FORGIVEN_NAME_BYTES - 1) / 3) + "ab", "受".repeat(342)];
    for (const name of atBound) expect(Buffer.byteLength(name), "fixture").toBe(MAX_FORGIVEN_NAME_BYTES);
    for (const name of pastBound) expect(Buffer.byteLength(name), "fixture").toBeGreaterThan(MAX_FORGIVEN_NAME_BYTES);
    expect("受".repeat(342).length, "fixture: under the bound in characters").toBeLessThan(MAX_FORGIVEN_NAME_BYTES);
    for (const name of atBound) {
      const r = await poll(name);
      expect(r.status).toBe(200);
      expect(r.message.error?.code).toBe(-32023);
    }
    expect(seen.handle.map((v) => v && decodedAsThePackageDoes(v))).toEqual(atBound);
    expect(handlerLines("events/poll").map((e) => (e.args as { name: string }).name)).toEqual(atBound);
    seen.handle = [];
    audits = [];
    for (const name of pastBound) expectAbsent(await poll(name), `${name.length} characters`);
    expect(seen.handle).toEqual([null, null, null]);
    expect(handlerLines("events/poll")).toEqual([]);
  });

  it("names of 1 MB to 3.9 MB, inside the body cap, get the refusal they got before, and never a 500", async () => {
    for (const mb of [1, 3.5, 3.9]) expectAbsent(await poll("b".repeat(Math.floor(mb * 1_000_000))), `${mb} MB`);
    expect(seen.handle).toEqual([null, null, null]);
  });

  it("a name that begins with U+FEFF is left alone, since the package's decoder would drop that mark; one with it inside is forgiven", async () => {
    expectAbsent(await poll(`\ufeff${CHANGES}`), "leading mark");
    const inside = `${CHANGES}\ufeff`;
    const r = await poll(inside);
    expect(r.status).toBe(200);
    expect(r.message.error?.code).toBe(-32023);
    expect(seen.handle[0]).toBeNull();
    expect(decodedAsThePackageDoes(seen.handle[1]!)).toBe(inside);
    expect(handlerLines("events/poll").map((e) => (e.args as { name: string }).name)).toEqual([inside]);
  });

  it("a name that is not a string, or no name of its own (only under `__proto__`), writes nothing: the package's own refusal of the params, as before", async () => {
    const bodies: [string, unknown][] = [
      ...[5, null, true, false, ["x"], { a: 1 }].map((name): [string, unknown] => [JSON.stringify(name), { jsonrpc: "2.0", id: 1, method: "events/poll", params: { name, arguments: {}, cursor: null, _meta: ENVELOPE } }]),
      ["__proto__", { jsonrpc: "2.0", id: 1, method: "events/poll", params: { ["__proto__"]: { name: CHANGES }, arguments: {}, cursor: null, _meta: ENVELOPE } }],
    ];
    expect(JSON.stringify(bodies[bodies.length - 1][1]), "fixture").toContain('"__proto__":{"name"');
    for (const [label, body] of bodies) {
      const r = await send("events/poll", {}, { body });
      expect(r.status, label).toBe(200);
      expect(r.message.error?.code, label).toBe(-32602);
    }
    expect(seen.handle).toEqual(bodies.map(() => null));
    expect(handlerLines("events/poll")).toEqual([]);
  });

  it("1,500 random names: each one is either forgiven and reaches the handler with exactly that name, or left alone with the refusal of before; left alone exactly when it holds a lone surrogate, begins with U+FEFF or passes the bound", async () => {
    let state = 0x2545f491;
    const rnd = (): number => ((state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 2 ** 32);
    const ODD = [0x09, 0x0a, 0x0d, 0x00, 0x20, 0x7f, 0x85, 0xa0, 0x300, 0x200b, 0x2028, 0x3000, 0xfeff, 0xfffd, 0xfffe];
    const piece = (): string => {
      const r = rnd();
      if (r < 0.35) return String.fromCharCode(0x21 + Math.floor(rnd() * 94));
      if (r < 0.55) return String.fromCharCode(ODD[Math.floor(rnd() * ODD.length)]);
      if (r < 0.75) return String.fromCodePoint(0x10000 + Math.floor(rnd() * 0xfffff));
      if (r < 0.99) return String.fromCharCode(Math.floor(rnd() * 0xd7ff));
      return String.fromCharCode(0xd800 + Math.floor(rnd() * 0x800)); // a lone surrogate, now and then
    };
    const names = Array.from({ length: 1_500 }, () => {
      let s = "";
      for (let n = Math.floor(rnd() * 24); n > 0; n--) s += piece();
      const r = rnd();
      if (r < 0.08) s = `=?base64?${s}?=`;
      else if (r < 0.16) s = `\ufeff${s}`;
      else if (r < 0.22) s = "x".repeat(MAX_FORGIVEN_NAME_BYTES - 2 + Math.floor(rnd() * 5)) + s.slice(0, 1);
      return s;
    });
    const loneSurrogate = (s: string): boolean => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
    const leftAlone = (s: string): boolean => loneSurrogate(s) || s.startsWith("\ufeff") || Buffer.byteLength(s) > MAX_FORGIVEN_NAME_BYTES;
    const answers: Answer[] = [];
    for (let i = 0; i < names.length; i += 25) {
      answers.push(...(await Promise.all(names.slice(i, i + 25).map((name, j) => send("events/poll", { name, arguments: {}, cursor: null }, { id: i + j })))));
    }
    const byId = new Map(handlerLines("events/poll").map((e) => [e.requestId, (e.args as { name: string }).name]));
    const kinds = { forgiven: 0, loneSurrogate: 0, mark: 0, bound: 0 };
    names.forEach((name, i) => {
      const label = `${i} ${JSON.stringify(name).slice(0, 80)}`;
      if (leftAlone(name)) {
        if (loneSurrogate(name)) kinds.loneSurrogate++;
        if (name.startsWith("\ufeff")) kinds.mark++;
        if (Buffer.byteLength(name) > MAX_FORGIVEN_NAME_BYTES) kinds.bound++;
        expectAbsent(answers[i], label);
        expect(byId.has(String(i)), label).toBe(false);
      } else {
        kinds.forgiven++;
        expect(answers[i].status, label).toBe(200);
        expect(answers[i].message.error?.code, label).toBe(-32023);
        expect(byId.get(String(i)), label).toBe(name);
      }
    });
    // Every side is drawn often enough to mean something (the draw is seeded: forgiven 1,140 of 1,500).
    expect(kinds.forgiven).toBeGreaterThan(1_000);
    for (const k of ["loneSurrogate", "mark", "bound"] as const) expect(kinds[k], k).toBeGreaterThan(30);
  }, 60_000);
});

describe("only the absent name header of these four methods is forgiven", () => {
  const POLL = FOUR[0][1];

  it("a header that is present is judged by the package as before: one that disagrees, an empty one and a broken encoding are refused, and the handler never runs", async () => {
    const disagrees = await send("events/poll", POLL, { name: "connections.health" });
    expect(disagrees.status).toBe(400);
    expect(disagrees.message.error).toMatchObject({ code: -32020, data: { mismatch: { header: "connections.health" } } });
    const empty = await send("events/poll", POLL, { name: "" });
    expect(empty.status).toBe(400);
    expect(empty.message.error).toMatchObject({ code: -32020, data: { mismatch: { header: "" } } });
    const broken = await send("events/poll", POLL, { name: "=?base64?not base64?=" });
    expect(broken.status).toBe(400);
    expect(broken.message.error?.code).toBe(-32020);
    expect(broken.message.error?.message).toContain("invalid Base64 sentinel");
    expect(seen.handle).toEqual(["connections.health", "", "=?base64?not base64?="]);
    expect(handlerLines("events/poll")).toEqual([]);
  });

  it("a header that agrees reaches the package exactly as it was sent, plain or encoded", async () => {
    const encoded = `=?base64?${Buffer.from(CHANGES).toString("base64")}?=`;
    for (const [method, params] of FOUR) {
      for (const value of [CHANGES, encoded]) {
        seen.classify = [];
        seen.handle = [];
        const r = await send(method, params, { name: value });
        expect(r.status, `${method} ${value}`).toBe(200);
        expect(seen.classify, `${method} ${value}`).toEqual([value]);
        expect(seen.handle, `${method} ${value}`).toEqual([value]);
      }
    }
  });

  it("every other header rule holds for these methods: no Mcp-Method, an Mcp-Method that disagrees, no MCP-Protocol-Version", async () => {
    const noMethod = await send("events/poll", POLL, { omit: ["mcp-method"] });
    expect(noMethod.status).toBe(400);
    expect(noMethod.message.error).toMatchObject({ code: -32020, data: { mismatch: { header: "(missing)" } } });
    expect(noMethod.message.error?.message).toContain("the required Mcp-Method header is absent");
    const otherMethod = await send("events/poll", POLL, { headers: { "mcp-method": "events/stream" } });
    expect(otherMethod.status).toBe(400);
    expect(otherMethod.message.error).toMatchObject({ code: -32020, data: { mismatch: { header: "events/stream" } } });
    const noVersion = await send("events/poll", POLL, { omit: ["mcp-protocol-version"] });
    expect(noVersion.status).toBe(400);
    expect(noVersion.message.error?.code).toBe(-32020);
    expect(noVersion.message.error?.message).toContain("the required MCP-Protocol-Version header is absent");
    // Without the envelope claim the package refuses the body itself, and nothing is written for it.
    const noClaim = await send("events/poll", {}, { body: { jsonrpc: "2.0", id: 1, method: "events/poll", params: POLL } });
    expect(noClaim.status).toBe(400);
    expect(noClaim.message.error?.code).toBe(-32602);
    // The first three carried the claim: their name header was written, and the package refused them on its other rules.
    const written = `=?base64?${Buffer.from(CHANGES).toString("base64")}?=`;
    expect(seen.handle).toEqual([written, written, written, null]);
    expect(handlerLines("events/poll")).toEqual([]);
  });

  it("a method that is not one of the four keeps its rule: tools/call, prompts/get, resources/read and tasks/get without Mcp-Name are refused; events/list names nothing", async () => {
    const OTHERS: [string, Record<string, unknown>][] = [
      ["tools/call", { name: "query", arguments: { sector: "mail" } }],
      ["prompts/get", { name: "invented" }],
      ["resources/read", { uri: "invented://x" }],
      ["tasks/get", { taskId: "invented" }],
    ];
    for (const [method, params] of OTHERS) {
      const r = await send(method, params);
      expect(r.status, method).toBe(400);
      expect(r.message.error, method).toMatchObject({ code: -32020, data: { mismatch: { header: "(missing)" } } });
    }
    expect(queryMock).not.toHaveBeenCalled();
    const listed = await send("events/list", {});
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.message.result)).toContain(CHANGES);
    expect(seen.handle).toEqual([null, null, null, null, null]);
  });

  it("an Events call in a batch is refused whole, as before: with the header or without, nothing is written into the batch's headers and nothing in it runs", async () => {
    const element = (id: number) => ({ jsonrpc: "2.0", id, method: "events/poll", params: { ...POLL, _meta: ENVELOPE } });
    const refusal = { code: -32600, message: "Bad Request: JSON-RPC batches may not contain requests for protocol revision 2026-07-28 or later" };
    const without = await send("events/poll", {}, { body: [element(1), element(2)] });
    expect(without.status).toBe(400);
    expect(without.message.error).toEqual(refusal);
    const withHeader = await send("events/poll", {}, { name: CHANGES, body: [element(1), element(2)] });
    expect(withHeader.text).toBe(without.text);
    const single = await send("events/poll", {}, { body: [element(1)] });
    expect(single.message.error).toEqual(refusal);
    expect(seen.handle).toEqual([null, CHANGES, null]);
    expect(handlerLines("events/poll")).toEqual([]);
  });
});

describe("stdio has no headers and is not affected", () => {
  it("each of the four methods, sent with no header at all, reaches Postern's handler and is audited", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out: { id?: number; method?: string; result?: Record<string, unknown>; error?: unknown }[] = [];
    stdout.on("data", (c: Buffer) => {
      for (const line of c.toString("utf8").split("\n").filter(Boolean)) out.push(JSON.parse(line));
    });
    const stdio = await startStdioEdge({ stdin, stdout });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: ENVELOPE } }) + "\n");
    FOUR.forEach(([method, params], i) => stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 10 + i, method, params: { ...params, _meta: ENVELOPE } }) + "\n"));
    await until(() => out.some((m) => m.method === "notifications/events/active") && [10, 12, 13].every((id) => out.some((m) => m.id === id)));
    expect(out.find((m) => m.id === 10)?.result?.cursor).toBe("c0");
    expect(out.some((m) => m.method === "notifications/events/active")).toBe(true);
    expect(out.find((m) => m.id === 12)?.result?.id).toBe("sub_invented");
    expect(out.find((m) => m.id === 13)?.result).toBeDefined();
    stdin.end();
    await stdio.closed;
    await stdio.close();
    expect(new Set(moduleAudits.map((e) => e.tool))).toEqual(new Set(["events_poll", "events_stream", "events_subscribe", "events_unsubscribe"]));
  });
});
