// What the stateless edge hands the MCP package as "auth info" — DB-free. The package passes it through
// to handlers untouched; Postern's resolver reads Postern's identity off it. It must hold nothing a
// client sent, and never the bearer itself: the package has no use for the bearer, so nothing it does
// (a log line, an error) can ever carry it.

import { describe, it, expect, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import type { AuthContext } from "../auth/index.js";

const handed: unknown[] = [];
vi.mock("@modelcontextprotocol/node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/node")>();
  return {
    ...actual,
    toNodeHandler: (handler: Parameters<typeof actual.toNodeHandler>[0]) => {
      const inner = actual.toNodeHandler(handler);
      return (req: Parameters<typeof inner>[0], res: Parameters<typeof inner>[1], body?: unknown) => {
        handed.push((req as IncomingMessage & { auth?: unknown }).auth);
        return inner(req, res, body);
      };
    },
  };
});
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return {
    ...actual,
    resolveBearer: async (): Promise<AuthContext> => ({ userId: "u-alice", agentId: "agent-alice", grantedSectors: new Set(["finance"]) }),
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
