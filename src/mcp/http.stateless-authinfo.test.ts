// What the stateless edge hands the MCP package as "auth info" — DB-free. The package passes it through
// to handlers untouched; Postern's resolver reads Postern's identity off it. It must hold nothing a
// client sent, and never the bearer itself: the package has no use for the bearer, so nothing it does
// (a log line, an error) can ever carry it.

import { describe, it, expect, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import type { AuthContext } from "../auth/index.js";

const handed: unknown[] = [];
/** When set, the first request of this agent waits here — AFTER Postern set its identity, BEFORE the package reads it. */
let holdAgent: { agentId: string; until: Promise<void>; held: () => void } | undefined;
vi.mock("@modelcontextprotocol/node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/node")>();
  return {
    ...actual,
    toNodeHandler: (handler: Parameters<typeof actual.toNodeHandler>[0]) => {
      const inner = actual.toNodeHandler(handler);
      return (req: Parameters<typeof inner>[0], res: Parameters<typeof inner>[1], body?: unknown) => {
        const auth = (req as IncomingMessage & { auth?: { clientId?: string } }).auth;
        handed.push(auth);
        const hold = holdAgent;
        if (hold && auth?.clientId === hold.agentId) {
          holdAgent = undefined;
          hold.held();
          return hold.until.then(() => inner(req, res, body));
        }
        return inner(req, res, body);
      };
    },
  };
});
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return {
    ...actual,
    resolveBearer: async (t: string): Promise<AuthContext> =>
      t === "bob-key"
        ? { userId: "u-bob", agentId: "agent-bob", grantedSectors: new Set(["home"]) }
        : { userId: "u-alice", agentId: "agent-alice", grantedSectors: new Set(["finance"]) },
  };
});

const { startHttpEdge } = await import("./http.js");

describe("the auth info the stateless edge hands the package", () => {
  it("names the agent, holds no bearer and nothing the client sent", async () => {
    const secret = "sk-the-actual-bearer-value";
    const edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    try {
      const r = await fetch(`http://127.0.0.1:${edge.port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/list",
          authorization: `Bearer ${secret}`,
          "x-agent-id": "agent-bob",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "agent-bob", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      expect(r.status).toBe(200);
      await r.text();
    } finally {
      await edge.close();
    }
    expect(handed).toHaveLength(1);
    expect(handed[0]).toEqual({ token: "", clientId: "agent-alice", scopes: [] });
    expect(JSON.stringify(handed[0])).not.toContain(secret);
    expect(JSON.stringify(handed[0])).not.toContain("agent-bob");
  });
});

describe("an identity can never leak from one stateless request into another", () => {
  it("a slow call from agent A, held between Postern setting its identity and the package reading it, while agent B's call runs through", async () => {
    // A leak of the "last identity" kind (a module-level variable instead of the per-request WeakMap)
    // can only show when another request runs inside that window. Nothing in the request path waits
    // there today, so this cell holds A there on purpose and runs B in the middle.
    const edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const call = (token: string) =>
      fetch(`http://127.0.0.1:${edge.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "get_schema", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_schema", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "x", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
      }).then(async (r) => {
        const data = (await r.text()).split("\n").find((l) => l.startsWith("data: "))!;
        return JSON.parse(JSON.parse(data.slice(6)).result.content[0].text) as Record<string, unknown>;
      });
    try {
      let release!: () => void;
      let held!: () => void;
      const isHeld = new Promise<void>((r) => (held = r));
      holdAgent = { agentId: "agent-alice", until: new Promise<void>((r) => (release = r)), held };
      const alice = call("alice-key");
      await isHeld;
      const bob = await call("bob-key"); // runs to the end while A waits inside its window
      release();
      const a = await alice;
      // get_schema answers with the caller's own grant: finance for A, home for B.
      expect(Object.keys(bob).every((k) => k.startsWith("home"))).toBe(true);
      expect(Object.keys(a).length).toBeGreaterThan(0);
      expect(Object.keys(a).every((k) => k.startsWith("finance"))).toBe(true);
    } finally {
      holdAgent = undefined;
      await edge.close();
    }
  });
});
