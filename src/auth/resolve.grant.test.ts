// resolveGrant — the grant behind an earlier context, checked again now (a held event stream, ADR 0046) —
// DB-free over the MOCKED pool (the auth.test.ts pattern). The round trip against real rows, through a
// stream, is src/mcp/events.db.test.ts.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { querySpy } = vi.hoisted(() => ({ querySpy: vi.fn() }));
vi.mock("../db.js", () => ({ pool: { query: querySpy } }));

import { resolveGrant, AccessDenied, ALL_SECTORS } from "./index.js";

const REF = { id: "11111111-1111-4111-8111-111111111111", keyHash: "a".repeat(64) };
const BRIDGE_REF = { ...REF, bridgeTokenId: "22222222-2222-4222-8222-222222222222" };
const future = () => new Date(Date.now() + 60_000);
const past = () => new Date(Date.now() - 1_000);
function row(over: Record<string, unknown> = {}) {
  return { user_id: "u-1", agent_id: "agent-a", sectors: ["mail"], revoked_at: null, expires_at: null, key_hash: REF.keyHash, access_expires_at: null, token_found: false, ...over };
}
async function denial(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(AccessDenied);
  return (e as AccessDenied).reason ?? "";
}

beforeEach(() => querySpy.mockReset());

describe("resolveGrant", () => {
  it("reads the grant by its row id (and the bridge token row by its id), never by a key", async () => {
    querySpy.mockResolvedValueOnce({ rows: [row()] });
    await resolveGrant(BRIDGE_REF).catch(() => {});
    const [sql, values] = querySpy.mock.calls[0];
    expect(sql).toContain("where g.id = $1::uuid");
    expect(values).toEqual([REF.id, BRIDGE_REF.bridgeTokenId]);
  });

  it("the sectors granted now, '*' expanded, the grant ref kept, and the earliest deadline", async () => {
    const g = future();
    querySpy.mockResolvedValueOnce({ rows: [row({ sectors: ["*"], expires_at: g })] });
    const ctx = await resolveGrant(REF);
    expect([...ctx.grantedSectors].sort()).toEqual([...ALL_SECTORS].sort());
    expect(ctx.grant).toBe(REF);
    expect(ctx.expiresAt?.getTime()).toBe(g.getTime());
    const access = new Date(Date.now() + 10_000);
    querySpy.mockResolvedValueOnce({ rows: [row({ expires_at: future(), token_found: true, access_expires_at: access })] });
    expect((await resolveGrant(BRIDGE_REF)).expiresAt?.getTime()).toBe(access.getTime());
  });

  it("denies: a grant row gone, revoked, rotated (another key hash), or past its expiry", async () => {
    querySpy.mockResolvedValueOnce({ rows: [] });
    expect(await denial(resolveGrant(REF))).toBe("revoked");
    querySpy.mockResolvedValueOnce({ rows: [row({ revoked_at: new Date() })] });
    expect(await denial(resolveGrant(REF))).toBe("revoked");
    querySpy.mockResolvedValueOnce({ rows: [row({ key_hash: "b".repeat(64) })] });
    expect(await denial(resolveGrant(REF))).toBe("rotated");
    querySpy.mockResolvedValueOnce({ rows: [row({ expires_at: past() })] });
    expect(await denial(resolveGrant(REF))).toBe("expired");
  });

  it("through the bridge it also denies: the token row gone, or past its own expiry", async () => {
    querySpy.mockResolvedValueOnce({ rows: [row({ token_found: false })] });
    expect(await denial(resolveGrant(BRIDGE_REF))).toBe("revoked");
    querySpy.mockResolvedValueOnce({ rows: [row({ token_found: true, access_expires_at: past() })] });
    expect(await denial(resolveGrant(BRIDGE_REF))).toBe("expired");
  });
});
