// fetch_live by id: only the source's own answer becomes a FetchLiveUnavailableError, whose text reaches
// the agent (src/core/errors.ts, small-debts item 3). A failure of Postern's own machinery on the way to
// the source (the database, the vault) propagates as it is, so the edge answers its fixed sentence.
// DB-free: the pool and the credential seam are mocked. All values are invented.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AuthContext } from "../auth/index.js";
import type { Connector } from "../connectors/types.js";

const USER = "00000000-0000-0000-0000-000000000001";
const ROW_ID = "00000000-0000-0000-0000-00000000f001";
const CONN = "00000000-0000-0000-0000-00000000f002";
const CTX: AuthContext = { userId: USER, agentId: "agent-test", grantedSectors: new Set(["mail"]) };

vi.mock("../db.js", () => ({
  pool: {
    query: async (sql: string) => {
      if (sql.includes(`from "mail_messages"`)) return { rows: [{ id: ROW_ID, connection_id: CONN, source_object_id: "INBOX:7" }] };
      if (sql.includes("from connectors c")) {
        return { rows: [{ provider: "fakelive", sector: "mail", user_id: USER, credential_id: "cred-1", secret_ref: "ref-1", refresh_ref: "ref-2", expires_at: null, username: null }] };
      }
      return { rows: [] };
    },
  },
}));
const resolveMock = vi.fn();
vi.mock("../oauth/refresh.js", () => ({ resolveAccessToken: (...a: unknown[]) => resolveMock(...a) }));

const { fetchLive } = await import("./context.js");
const { FetchLiveUnavailableError, isCallerError } = await import("./errors.js");
const { TokenEndpointError } = await import("../oauth/exchange.js");
const { registerConnector } = await import("../sync/index.js");

let fetchRecordLive: () => Promise<unknown> = async () => ({ ok: true });
registerConnector({
  provider: "fakelive",
  sector: "mail",
  objectType: "message",
  policy: { mode: "poll", defaultIntervalSec: 600, supportsIncremental: true },
  actions: [],
  async *sync() {},
  normalize: () => ({ source_object_id: "x" }),
  strongKeys: () => ({}),
  execute: async () => ({ ok: true }),
  fetchRecordLive: () => fetchRecordLive(),
} as unknown as Connector);

beforeEach(() => {
  resolveMock.mockReset().mockResolvedValue({ token: "invented-token", secretRef: "ref-1" });
  fetchRecordLive = async () => ({ ok: true });
});

describe("fetch_live by id: whose words reach the agent", () => {
  // Mutation: wrap every resolveAccessToken failure in FetchLiveUnavailableError again → red.
  it("a database failure while the credential resolves is NOT the source's answer: it propagates, internal", async () => {
    const driver = Object.assign(new Error("connect ECONNREFUSED db-7.internal.invalid:6543"), { code: "ECONNREFUSED" });
    resolveMock.mockRejectedValue(driver);
    const err = await fetchLive(CTX, "mail", { id: ROW_ID }).catch((e: unknown) => e);
    expect(err).toBe(driver);
    expect(isCallerError(err)).toBe(false);
  });

  it("a token endpoint that refuses the refresh IS the source's answer: a FetchLiveUnavailableError with its text", async () => {
    resolveMock.mockRejectedValue(new TokenEndpointError(400, "invalid_grant", "Token has been expired or revoked."));
    const err = await fetchLive(CTX, "mail", { id: ROW_ID }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchLiveUnavailableError);
    expect((err as Error).message).toBe("token endpoint returned 400: invalid_grant (Token has been expired or revoked.)");
    expect(isCallerError(err)).toBe(true);
  });

  it("the connector's own failure is wrapped with its words, masked like every connector text an agent reads", async () => {
    fetchRecordLive = async () => {
      throw new Error("fakelive: record fetch returned 503 from https://someone:invented-pass@mail.example.invalid/x");
    };
    const err = await fetchLive(CTX, "mail", { id: ROW_ID }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchLiveUnavailableError);
    expect((err as Error).message).toBe("fakelive: record fetch returned 503 from https://***@mail.example.invalid/x");
  });
});
