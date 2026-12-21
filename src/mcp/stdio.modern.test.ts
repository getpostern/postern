// The stdio edge for a 2026-07-28 client — DB-free. The real 2.x client drives the real startStdioEdge
// over a pair of in-process streams; the core primitives are mocked. (A client of an older revision on
// stdio is pinned, unchanged, by src/index.stdio.test.ts.)

import { describe, it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";
import { ReadBuffer, serializeMessage, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { AccessDenied } from "../auth/index.js";

const getRecordMock = vi.fn();
const queryMock = vi.fn();
vi.mock("../core/query.js", () => ({ query: (...a: unknown[]) => queryMock(...a) }));
vi.mock("../core/context.js", () => ({
  describeContext: async () => ({ sectors: ["finance"], connections: [] }),
  getRecord: (...a: unknown[]) => getRecordMock(...a),
  fetchLive: async () => ({ synced: true, connections: [], errors: [] }),
}));
vi.mock("../core/actions.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/actions.js")>();
  return {
    listActions: async () => ({ actions: [], count: 0, truncated: false }),
    invokeAction: async () => ({ ok: true, status: "completed", detail: null }),
    ACTION_DISPATCH_WAIT_MS: actual.ACTION_DISPATCH_WAIT_MS,
  };
});
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return { ...actual, getChanges: async () => ({ changes: [], count: 0, cursor: "c1", has_more: false }) };
});
const auditLines: string[] = [];
vi.mock("../audit/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/index.js")>();
  return { ...actual, audit: (e: { tool: string; decision: string; agentId: string | null }) => void auditLines.push(`${e.tool}:${e.decision}:${e.agentId}`) };
});

const { startStdioEdge } = await import("./stdio.js");

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "script", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** A client-side transport over the edge's stdin and stdout, framed as the stdio binding frames it. */
function streamTransport(toEdge: PassThrough, fromEdge: PassThrough) {
  const buffer = new ReadBuffer();
  const t: {
    onmessage?: (m: JSONRPCMessage) => void;
    onclose?: () => void;
    onerror?: (e: Error) => void;
    start(): Promise<void>;
    send(m: JSONRPCMessage): Promise<void>;
    close(): Promise<void>;
  } = {
    async start() {
      fromEdge.on("data", (chunk: Buffer) => {
        buffer.append(chunk);
        for (let m = buffer.readMessage(); m !== null; m = buffer.readMessage()) t.onmessage?.(m);
      });
    },
    async send(m) {
      toEdge.write(serializeMessage(m));
    },
    async close() {
      toEdge.end();
      t.onclose?.();
    },
  };
  return t;
}

describe("a 2026-07-28 client on the stdio edge", () => {
  for (const mode of [{ pin: "2026-07-28" }, "auto"] as const) {
    it(`negotiating ${JSON.stringify(mode)}: discover, list, each of the eight tools as the operator, an access-denied call and a thrown error`, async () => {
      queryMock.mockReset().mockResolvedValue({ sector: "finance.transaction", object: "transaction", count: 0, rows: [] });
      getRecordMock.mockReset().mockResolvedValue({ id: "r1" });
      auditLines.length = 0;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const edge = await startStdioEdge({ stdin, stdout });
      const client = new Client({ name: "modern", version: "0" }, { versionNegotiation: { mode } });
      await client.connect(streamTransport(stdin, stdout) as never);
      expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(["describe_context", "get_schema", "query", "get_record", "get_changes", "fetch_live", "list_actions", "invoke_action"]);
      const args: Record<string, Record<string, unknown>> = {
        get_schema: { sector: "finance" },
        query: { sector: "finance.transaction" },
        get_record: { sector: "finance.transaction", id: "r1" },
        fetch_live: { sector: "finance" },
        list_actions: { sector: "home" },
        invoke_action: { action_id: "home.light.turn_on" },
      };
      for (const name of names) {
        const r = (await client.callTool({ name, arguments: args[name] ?? {} })) as { isError?: boolean };
        expect(r.isError, name).toBeFalsy();
      }
      expect(auditLines.filter((l) => l.endsWith(":operator"))).toHaveLength(8);

      queryMock.mockRejectedValueOnce(new AccessDenied("health"));
      expect(((await client.callTool({ name: "query", arguments: { sector: "health.sleep" } })) as { isError?: boolean }).isError).toBe(true);
      getRecordMock.mockRejectedValueOnce(new Error("core failed"));
      expect(((await client.callTool({ name: "get_record", arguments: { sector: "finance.transaction", id: "r1" } })) as { isError?: boolean }).isError).toBe(true);

      stdin.end();
      await edge.closed;
      await edge.close();
    });
  }

  it("a script that pipes discover, a listen and a slow call and closes stdin at once gets every answer, and the edge then closes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    queryMock.mockReset().mockImplementation(async () => {
      await gate;
      return { sector: "finance.transaction", object: "transaction", count: 0, rows: [] };
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const answers: { id?: number; result?: Record<string, unknown> }[] = [];
    stdout.on("data", (c: Buffer) => {
      for (const line of c.toString("utf8").split("\n").filter(Boolean)) answers.push(JSON.parse(line));
    });
    const edge = await startStdioEdge({ stdin, stdout });
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: ENVELOPE } },
      { jsonrpc: "2.0", id: 2, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: ENVELOPE } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "query", arguments: { sector: "finance.transaction" }, _meta: ENVELOPE } },
    ];
    stdin.end(lines.map((m) => JSON.stringify(m) + "\n").join(""));
    await new Promise((r) => setTimeout(r, 100));
    let closed = false;
    void edge.closed.then(() => (closed = true));
    expect(closed).toBe(false); // the call is still running: the end of input is held
    release();
    await edge.closed;
    const byId = new Map(answers.filter((a) => typeof a.id === "number").map((a) => [a.id, a]));
    expect((byId.get(1)?.result?.supportedVersions as string[] | undefined)?.includes("2026-07-28")).toBe(true);
    // The listen is acknowledged with nothing to deliver (no list changes are offered); on stdio the
    // package answers its result only at teardown, so it holds nothing back here.
    const ack = answers.find((a) => (a as { method?: string }).method === "notifications/subscriptions/acknowledged") as { params?: { notifications?: unknown } } | undefined;
    expect(ack?.params?.notifications).toEqual({});
    expect(byId.get(3)?.result?.content).toBeTruthy();
    await edge.close();
  });
});
