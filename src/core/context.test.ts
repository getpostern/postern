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

const { getRecord, describeContext, institutionsLabel } = await import("./context.js");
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

// ── finance-facts-that-mislead, problem 2 — a connection's label names EVERY institution behind it.
//    min(institution_name) named an aggregator connection after one card issuer and hid its brokerages.
describe("institutionsLabel — what describe_context calls a connection", () => {
  it("one institution keeps its plain name; none is null", () => {
    expect(institutionsLabel(["Example Bank"])).toBe("Example Bank");
    expect(institutionsLabel(["Example Bank", "Example Bank", " Example Bank "])).toBe("Example Bank"); // many accounts, one institution
    expect(institutionsLabel([])).toBeNull();
    expect(institutionsLabel(["", "   "])).toBeNull();
  });

  it("three institutions: the count, then every name, sorted — whatever order they arrive in", () => {
    const expected = "3 institutions: Alpha Card Co; Beta Brokerage; Gamma Bank, N.A.";
    expect(institutionsLabel(["Gamma Bank, N.A.", "Alpha Card Co", "Beta Brokerage"])).toBe(expected);
    expect(institutionsLabel(["Beta Brokerage", "Gamma Bank, N.A.", "Alpha Card Co", "Beta Brokerage"])).toBe(expected);
    // The one name that min() would have picked is NOT the whole answer any more.
    expect(institutionsLabel(["Gamma Bank, N.A.", "Alpha Card Co", "Beta Brokerage"])).not.toBe("Alpha Card Co");
  });

  it("fifty institutions: nothing is cut — every name is in the label, after the count", () => {
    const names = Array.from({ length: 50 }, (_, i) => `Institution ${String(50 - i).padStart(2, "0")}`);
    const label = institutionsLabel(names)!;
    expect(label.startsWith("50 institutions: Institution 01; Institution 02; ")).toBe(true);
    expect(label.endsWith("; Institution 50")).toBe(true);
    const listed = label.slice("50 institutions: ".length).split("; ");
    expect(listed).toHaveLength(50);
    expect(new Set(listed)).toEqual(new Set(names));
  });

  it("sorting ignores case, so a lower-case name does not sink to the end", () => {
    expect(institutionsLabel(["Beta Brokerage", "alpha credit union", "beta bank"])).toBe(
      "3 institutions: alpha credit union; beta bank; Beta Brokerage",
    );
  });
});

describe("describe_context — the label query degrades to 'no label', never to 'no connections'", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    poolQuery.mockReset();
    poolQuery.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
  });

  it("a failing label query leaves the finance connection LISTED, labelled from the username fallback or null", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const row = (id: string, username: string | null) => ({
      id,
      provider: "simplefin",
      sector: "finance",
      status: "active",
      last_synced_at: new Date(),
      last_error: null,
      last_error_at: null,
      sync_interval_sec: null,
      stream_state: null,
      stream_error: null,
      stream_changed_at: null,
      item_status: null,
      consent_expiration_time: null,
      username,
    });
    poolQuery.mockImplementation((async (sql: string) => {
      if (sql.includes("from finance_accounts")) throw new Error('relation "finance_accounts" does not exist');
      return { rows: [row("22222222-2222-2222-2222-222222222222", "login@example.com"), row("33333333-3333-3333-3333-333333333333", null)], rowCount: 2 };
    }) as never);

    const out = await describeContext(ctx(["finance"]));
    expect(out.connections.map((c) => c.connection_id)).toEqual([
      "22222222-2222-2222-2222-222222222222",
      "33333333-3333-3333-3333-333333333333",
    ]);
    expect(out.connections[0].label).toBe("login@example.com");
    expect(out.connections[1].label).toBeNull();
    // It really was the label query that failed (it was issued, once, as its own statement).
    const labelCalls = poolQuery.mock.calls.filter((c) => String((c as unknown[])[0]).includes("from finance_accounts"));
    expect(labelCalls).toHaveLength(1);
  });
});
