// The two internal-error answers a caller can see on the MCP edge — DB-free. Postern's own catch answers
// `-32603 "Internal error"` for a failure before the package is reached (a body it cannot read, a bearer
// lookup that throws); a failure inside the package's handler is answered by the package itself, as
// `-32603 "Internal server error"`. Neither carries anything of the failure: no message, no stack.

import { describe, it, expect, vi } from "vitest";
import type { AuthContext } from "../auth/index.js";

let failModernBuild = false;
vi.mock("./server.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./server.js")>();
  return {
    ...actual,
    buildServer: (deps: Parameters<typeof actual.buildServer>[0]) => {
      if (deps.era === "modern" && failModernBuild) throw new Error("internal detail: connect ECONNREFUSED db.internal.example:5432");
      return actual.buildServer(deps);
    },
  };
});
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: async (): Promise<AuthContext> => ({ userId: "u", agentId: "a", grantedSectors: new Set(["finance"]) }) };
});

const { startHttpEdge } = await import("./http.js");

describe("an internal failure inside the package's handler on the stateless edge", () => {
  it("is the package's bare 500, with nothing of the failure in it", async () => {
    const edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    failModernBuild = true;
    try {
      const r = await fetch(`http://127.0.0.1:${edge.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", authorization: "Bearer k" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "x", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
      });
      expect(r.status).toBe(500);
      const text = await r.text();
      expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: 1 });
      expect(text).not.toContain("db.internal");
    } finally {
      failModernBuild = false;
      await edge.close();
    }
  });
});
