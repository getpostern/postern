// The REST read mirror applies the closed list of the caller's errors (src/core/errors.ts, small-debts
// item 3) — DB-free: the bearer and the core are mocked. The router shows a ConfigError's text to the
// operator on the loopback admin routes; on the agent's mirror the same error is internal. All values are
// invented.

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AuthContext } from "../auth/index.js";

const CTX: AuthContext = { userId: "00000000-0000-0000-0000-0000000e0001", agentId: "agent-alice", grantedSectors: new Set(["mail"]) };
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveBearer: async () => CTX };
});
const fetchLiveMock = vi.fn();
vi.mock("../core/context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../core/context.js")>();
  return { ...actual, fetchLive: (...a: unknown[]) => fetchLiveMock(...a) };
});

const auditRows: Record<string, unknown>[] = [];
const { createRestApp } = await import("./index.js");
const { ConfigError } = await import("../oauth/providers.js");
const { FetchLiveUnavailableError, INTERNAL_ERROR_MESSAGE } = await import("../core/errors.js");

let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(createRestApp({ audit: (e) => void auditRows.push(e as Record<string, unknown>) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const post = (body: unknown) =>
  fetch(`${base}/api/fetch_live`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer alice-bearer" },
    body: JSON.stringify(body),
  });

describe("the bearer mirror answers only the caller's errors with their text", () => {
  // Mutation: runAudited rethrows every error as it is → the router maps the ConfigError to a 400 with its text.
  it("a ConfigError from a live read is internal on the mirror: the fixed sentence, a 500", async () => {
    fetchLiveMock.mockRejectedValueOnce(new ConfigError("INVENTED_CLIENT_ID is not set for this provider"));
    const r = await post({ sector: "mail", id: "00000000-0000-0000-0000-00000000f001" });
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ error: INTERNAL_ERROR_MESSAGE });
    expect(text).not.toContain("INVENTED_CLIENT_ID");
  });

  // Review B3. Mutation: runAudited writes the raw message to deny_reason → the password reaches the audit row.
  it("the audit row gets the detail, masked as the audit masks free text", async () => {
    fetchLiveMock.mockRejectedValueOnce(new Error("connect failed for postgres://pci:invented-pass@db-7.internal.invalid/pci"));
    auditRows.length = 0;
    const r = await post({ sector: "mail", id: "00000000-0000-0000-0000-00000000f001" });
    expect(r.status).toBe(500);
    await new Promise((res) => setTimeout(res, 20)); // the audit hook fires off the response path
    const reason = String(auditRows.find((e) => e.tool === "fetch_live")?.denyReason ?? "");
    expect(reason).toContain("db-7.internal.invalid");
    expect(reason).not.toContain("invented-pass");
  });

  it("a caller's error keeps its text and its status", async () => {
    fetchLiveMock.mockRejectedValueOnce(new FetchLiveUnavailableError("fakelive: not connected"));
    const r = await post({ sector: "mail", id: "00000000-0000-0000-0000-00000000f001" });
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: "fakelive: not connected" });
  });
});
