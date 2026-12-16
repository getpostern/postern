// getRecord's guards — DB-free, with `../db.js` mocked (the actions.test.ts pattern) so "no SQL was
// issued" is an assertion rather than a hope. Each guard exists because the unguarded path produced a
// WRONG STATUS: a bare Error → 500 for a sector describe_context had just advertised, and a pg 22P02
// for a malformed id (a raw driver message over MCP, an opaque 500 over the bearer mirror).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { AccessDenied, type AuthContext } from "../auth/index.js";

const poolQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));
vi.mock("../db.js", () => ({
  pool: { query: (...a: unknown[]) => (poolQuery as (...x: unknown[]) => unknown)(...a) },
}));

const { getRecord, describeContext } = await import("./context.js");
const { QueryValidationError } = await import("./query.js");

const USER = "00000000-0000-0000-0000-000000000001";

function ctx(sectors: string[]): AuthContext {
  return { userId: USER, agentId: "test", grantedSectors: new Set(sectors) };
}

beforeEach(() => {
  poolQuery.mockClear();
});

describe("getRecord — guards before any SQL", () => {
  it("get_record on a bare multi-object sector is a typed error naming the dotted keys, with no SQL issued", async () => {
    const err = await getRecord(ctx(["finance"]), "finance", randomUUID()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QueryValidationError);
    expect((err as Error).message).toContain("get_record");
    expect((err as Error).message).toContain("finance.transaction");
    expect((err as Error).message).toContain("finance.account");
    expect(poolQuery).not.toHaveBeenCalled();
  });

  it("get_record with a malformed id returns null with no SQL issued", async () => {
    await expect(getRecord(ctx(["mail"]), "mail", "not-a-uuid")).resolves.toBeNull();
    await expect(getRecord(ctx(["mail"]), "mail", "")).resolves.toBeNull();
    expect(poolQuery).not.toHaveBeenCalled();
  });

  it("a well-formed id on a known sector DOES reach the database (the guards are not a blanket refusal)", async () => {
    const id = randomUUID();
    await expect(getRecord(ctx(["mail"]), "mail", id)).resolves.toBeNull(); // mocked: no rows
    expect(poolQuery).toHaveBeenCalledTimes(1);
    const [sql, values] = poolQuery.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain(`from "mail_messages"`);
    expect(values).toEqual([id, USER]);
  });

  it("get_record denies an ungranted sector before the id is even inspected", async () => {
    const err = await getRecord(ctx([]), "mail", "not-a-uuid").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccessDenied);
    expect(err).not.toBeInstanceOf(QueryValidationError);
    expect(poolQuery).not.toHaveBeenCalled();

    // Same ordering for the bare-multi-object case: the grant check wins over the teaching error.
    const err2 = await getRecord(ctx([]), "finance", "nope").catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(AccessDenied);
    expect(poolQuery).not.toHaveBeenCalled();
  });
});

// ── bounded-action-dispatch (ADR 0038) — describe_context is the session's FIRST call and derives
//    freshness per connection, and it had no duration line at all. The count is what the work scales
//    with, so it rides on the line.
describe("describe_context — the duration line", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits one {label:'describeContext', connections, duration_ms} line naming the connection count", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    poolQuery.mockResolvedValue({
      rows: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          provider: "home_assistant",
          sector: "home",
          status: "active",
          last_synced_at: new Date(),
          last_error: null,
          last_error_at: null,
          sync_interval_sec: null,
          stream_state: "up",
          stream_error: null,
          stream_changed_at: null,
          item_status: null,
          consent_expiration_time: null,
          username: null,
        },
      ],
      rowCount: 1,
    } as never);

    const out = await describeContext(ctx(["home"]));
    expect(out.connections).toHaveLength(1);

    const line = JSON.parse(spy.mock.calls.map((c) => String(c[0])).find((l) => l.includes("describeContext"))!);
    expect(line).toMatchObject({ label: "describeContext", connections: 1 });
    expect(typeof line.duration_ms).toBe("number");
  });

  it("an ungranted caller still gets a line (zero connections is an answer, not a silence)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await describeContext(ctx([]));
    expect(out).toEqual({ sectors: [], connections: [] });
    expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
      label: "describeContext",
      connections: 0,
    });
  });
});
