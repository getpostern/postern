// An internal error's text never reaches the agent (docs/specs/small-debts-2026-12.md, item 3) — DB-free.
//
// The pool is replaced by one that fails the way a database driver does, with a host name, a port, a file
// path and SQL text in its message; the REAL core runs above it. Each of the four edges (the session edge,
// the stateless edge, stdio, the REST read mirror) is driven over its own wire, and the WHOLE answer is
// searched for any of those parts. The same call that carries a caller's error (an ungranted sector, a
// field the schema does not have) still gets that error's own text. All values are invented.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import { PassThrough } from "node:stream";
import type { AuthContext } from "../auth/index.js";

const FAKE_HOST = "db-7.internal.invalid";
const FAKE_PORT = "6543";
const FAKE_PATH = "/srv/postern/node_modules/pg/lib/client.js";
const FAKE_SQL = 'select * from "finance_transactions" where user_id = $1';
const DRIVER_MESSAGE = `connect ECONNREFUSED ${FAKE_HOST}:${FAKE_PORT} at ${FAKE_PATH}:132 while running: ${FAKE_SQL}`;
/** Everything that must not cross an edge. */
const INSIDE = [FAKE_HOST, FAKE_PORT, FAKE_PATH, "node_modules", "finance_transactions", "select *", "ECONNREFUSED", "client.js"];
const FIXED = "internal error: something failed inside Postern. Tell the person who runs Postern; its log has the detail.";

const driverError = (): Error =>
  Object.assign(new Error(DRIVER_MESSAGE), { code: "ECONNREFUSED", address: FAKE_HOST, port: Number(FAKE_PORT) });

vi.mock("../db.js", () => ({
  pool: {
    query: async () => {
      throw driverError();
    },
    connect: async () => {
      throw driverError();
    },
  },
}));
const ALICE: AuthContext = { userId: "00000000-0000-0000-0000-0000000e0001", agentId: "agent-alice", grantedSectors: new Set(["finance", "home"]) };
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: async () => ALICE };
});
const auditEvents: Record<string, unknown>[] = [];
vi.mock("../audit/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/index.js")>();
  return { ...actual, audit: (e: Record<string, unknown>) => void auditEvents.push(e) };
});

const { startHttpEdge } = await import("./http.js");
const { startStdioEdge } = await import("./stdio.js");
const { createRestApp } = await import("../rest/index.js");
const { __resetSessionRegistryForTests } = await import("./bearer.js");

const H = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer alice-bearer" };
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** The two calls every edge makes: one that fails below the core, one that is the caller's own error. */
const INTERNAL_CALL = { name: "query", arguments: { sector: "finance.transaction" } };
const CALLER_CALL = { name: "query", arguments: { sector: "finance.transaction", where: { no_such_field: 1 } } };
const CALLER_TEXT = "unknown field in where: no_such_field";

let stderrLines: string[] = [];
let restoreStderr: () => void = () => {};
beforeEach(() => {
  auditEvents.length = 0;
  stderrLines = [];
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    stderrLines.push(String(chunk));
    if (String(chunk).startsWith("[pci-gateway] internal error")) return true; // expected here: kept off the test output
    return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  restoreStderr = () => {
    process.stderr.write = real;
  };
  return () => restoreStderr();
});

/** The answer must hold the fixed sentence and nothing from inside; the log and the audit row get the detail. */
function expectHidden(wholeAnswer: string, toolText: string, requestId: string | null): void {
  expect(toolText).toBe(FIXED);
  for (const part of INSIDE) expect(wholeAnswer, part).not.toContain(part);
  expect(wholeAnswer).not.toMatch(/\bat \S+ \(|\.ts:\d+|\.js:\d+/); // no stack
  const logged = stderrLines.join("");
  expect(logged).toContain(FAKE_HOST); // the detail is in the server's log…
  if (requestId != null) expect(logged).toContain(JSON.stringify(requestId)); // …tied to the call
  const row = auditEvents.find((e) => e.tool === "query" && e.decision === "allow");
  expect(row?.outcome ?? "error").toBe("error");
  expect(String(row?.denyReason ?? "")).toContain(FAKE_HOST); // …and in the audit row
  if (requestId != null) expect(row?.requestId).toBe(requestId);
}

/** The data line of the first SSE event (or the JSON body), parsed. */
function messageOf(text: string): { result?: { content?: { text: string }[]; isError?: boolean } } {
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(line ? line.slice("data: ".length) : text);
}

describe("an error from below the core reaches every edge as one fixed sentence", () => {
  let edge: ReturnType<typeof startHttpEdge>;
  let url: string;
  beforeAll(async () => {
    __resetSessionRegistryForTests();
    edge = startHttpEdge({ port: 0, audit: (e) => void auditEvents.push(e as never), bridge: null, revisionLog: { intervalMs: 3_600_000, log: () => {} } });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    url = `http://127.0.0.1:${edge.port}/mcp`;
  });
  afterAll(async () => {
    await edge.close();
    __resetSessionRegistryForTests();
  });

  it("the session edge (a client of an older revision)", async () => {
    const init = await fetch(url, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "old", version: "0" } } }),
    });
    const sid = init.headers.get("mcp-session-id")!;
    await init.text();
    const sh = { ...H, "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" };
    await (await fetch(url, { method: "POST", headers: sh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).text();

    const call = async (id: number, params: unknown) =>
      (await fetch(url, { method: "POST", headers: sh, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) })).text();
    const internal = await call(41, INTERNAL_CALL);
    const m = messageOf(internal);
    expect(m.result?.isError).toBe(true); // the shape a client sees for a thrown handler error is kept
    expectHidden(internal, m.result!.content![0].text, "41");

    const caller = messageOf(await call(42, CALLER_CALL));
    expect(caller.result?.isError).toBe(true);
    expect(caller.result!.content![0].text).toBe(CALLER_TEXT);

    // The caller's own input deep in the core: get_schema's unknown sector is a QueryValidationError, so its
    // text still reaches the agent (mutation: getSchema throws a plain Error again → the fixed sentence).
    const schema = messageOf(await call(43, { name: "get_schema", arguments: { sector: "no_such_sector" } }));
    expect(schema.result?.isError).toBe(true);
    expect(schema.result!.content![0].text).toBe("unknown sector: no_such_sector");
  });

  it("the stateless edge (a client of the 2026-07-28 revision)", async () => {
    const call = async (id: number, params: { name: string; arguments: unknown }) =>
      (
        await fetch(url, {
          method: "POST",
          headers: { ...H, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": params.name },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { ...params, _meta: ENVELOPE } }),
        })
      ).text();
    const internal = await call(51, INTERNAL_CALL);
    const m = messageOf(internal);
    expect(m.result?.isError).toBe(true);
    expectHidden(internal, m.result!.content![0].text, "51");

    const caller = messageOf(await call(52, CALLER_CALL));
    expect(caller.result!.content![0].text).toBe(CALLER_TEXT);
  });
});

describe("the same on stdio", () => {
  it("an error from below the core reaches stdout as the fixed sentence; a caller's error keeps its text", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => void (out += c.toString("utf8")));
    const stdio = await startStdioEdge({ stdin, stdout });
    const send = (m: unknown) => stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "script", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 61, method: "tools/call", params: INTERNAL_CALL });
    send({ jsonrpc: "2.0", id: 62, method: "tools/call", params: CALLER_CALL });
    for (let i = 0; i < 400 && !(out.includes('"id":61') && out.includes('"id":62')); i++) await new Promise((r) => setTimeout(r, 5));
    const answers = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id?: number; result?: { content: { text: string }[]; isError?: boolean } });
    const internal = answers.find((a) => a.id === 61)!;
    expect(internal.result?.isError).toBe(true);
    expectHidden(out, internal.result!.content[0].text, "61");
    expect(answers.find((a) => a.id === 62)!.result!.content[0].text).toBe(CALLER_TEXT);
    stdin.end();
    await stdio.closed;
    await stdio.close();
  });
});

describe("the same on the REST read mirror", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer(createRestApp({ audit: (e) => void auditEvents.push(e as never) }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("POST /api/query: the fixed sentence with a 500, a caller's error with its own text and a 400", async () => {
    const post = (body: unknown) => fetch(`${base}/api/query`, { method: "POST", headers: H, body: JSON.stringify(body) });
    const r = await post(INTERNAL_CALL.arguments);
    expect(r.status).toBe(500);
    const text = await r.text();
    expectHidden(text, (JSON.parse(text) as { error: string }).error, null);

    const caller = await post(CALLER_CALL.arguments);
    expect(caller.status).toBe(400);
    expect(((await caller.json()) as { error: string }).error).toBe(CALLER_TEXT);
  });

  it("GET /api/records/:sector/:id: the same fixed sentence, the detail in the log and the audit row", async () => {
    const r = await fetch(`${base}/api/records/finance.transaction/00000000-0000-0000-0000-0000000e0002`, { headers: H });
    expect(r.status).toBe(500);
    const text = await r.text();
    for (const part of INSIDE) expect(text, part).not.toContain(part);
    expect((JSON.parse(text) as { error: string }).error).toBe(FIXED);
    expect(stderrLines.join("")).toContain(FAKE_HOST);
    expect(String(auditEvents.find((e) => e.tool === "get_record")?.denyReason ?? "")).toContain(FAKE_HOST);
  });
});
