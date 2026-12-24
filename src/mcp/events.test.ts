// The Events extension (events.ts) — DB-free. Its handlers are driven directly; the core count is replaced
// by a small fake record (its positions are the fake's own text, looked up, never parsed), the grant re-read
// is mocked and the clock faked, so the burst rule, every end of a stream, the caps and what is left behind
// can be stepped through exactly. The database-backed end-to-end half is events.db.test.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ProtocolError, type ServerContext } from "@modelcontextprotocol/server";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import type { ChangesCount, ChangesGroup, CountChangesParams } from "../core/changes.js";
import { QueryValidationError } from "../core/query.js";

const countMock = vi.fn<(ctx: AuthContext, p: CountChangesParams) => Promise<ChangesCount>>();
const askMock = vi.fn<(ctx: AuthContext, p: { cursor: string; sectors?: string[]; widen?: boolean }) => Promise<boolean>>();
const grantMock = vi.fn<(ref: unknown) => Promise<AuthContext>>();
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return {
    ...actual,
    countChanges: (...a: Parameters<typeof countMock>) => countMock(...a),
    changesRecordedAfter: (...a: Parameters<typeof askMock>) => askMock(...a),
  };
});
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveGrant: (r: unknown) => grantMock(r) };
});
let bridgeOn = true;
vi.mock("./oauth-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./oauth-bridge.js")>();
  return { ...actual, bridgeTokensAcceptable: () => bridgeOn };
});

const events = await import("./events.js");
const { resolveLocal } = await import("../auth/index.js");
const { endAgentSessions } = await import("./bearer.js");
type Audit = Parameters<import("./server.js").EdgeAudit>[0];

const ctxOf = (agent: string, sectors: string[], over: Partial<AuthContext> = {}): AuthContext => ({
  userId: "u-1",
  agentId: agent,
  grantedSectors: new Set(sectors),
  grant: { id: `g-${agent}`, keyHash: `hash-${agent}` },
  ...over,
});

// ── The fake record: entries in order; a position is an opaque name the fake hands out and looks up. ──
let record: { id: string; sector: string; kind: ChangesGroup["kind"] }[] = [];
const positions = new Map<string, number>();
let named = 0;
const positionAt = (i: number): string => {
  const p = `pos-${++named}`;
  positions.set(p, i);
  return p;
};
const add = (n: number, sector = "mail", kind: ChangesGroup["kind"] = "appeared") => {
  for (let i = 0; i < n; i++) record.push({ id: `chg-${record.length}`, sector, kind });
};
/** What the core's count would answer over the fake record (the request rules that matter here). */
async function fakeCount(ctx: AuthContext, p: CountChangesParams): Promise<ChangesCount> {
  const at = p.cursor == null ? record.length : (positions.get(p.cursor) ?? record.length);
  const sectors = p.sectors ?? [...ctx.grantedSectors];
  for (const s of p.sectors ?? []) if (!ctx.grantedSectors.has(s)) throw new AccessDenied(s);
  const groups = new Map<string, ChangesGroup>();
  if (p.cursor != null) {
    for (const e of record.slice(at)) {
      if (!sectors.includes(e.sector) || (p.kinds && !p.kinds.includes(e.kind))) continue;
      const k = `${e.sector}/${e.kind}`;
      const g = groups.get(k) ?? { sector: e.sector, object: e.sector, kind: e.kind, n: 0, first: e.id, last: e.id };
      g.n++;
      g.last = e.id;
      groups.set(k, g);
    }
  }
  const list = [...groups.values()];
  const count = list.reduce((a, g) => a + g.n, 0);
  return {
    status: "ok",
    truncated: false,
    count,
    more: false,
    kinds: Object.fromEntries(list.map((g) => [g.kind, g.n])),
    sectors: [...new Set(list.map((g) => g.sector))].sort(),
    objects: [...new Set(list.map((g) => g.sector))].sort(),
    groups: list,
    first_seen_at: count > 0 ? "2026-12-21T09:00:00.000Z" : null,
    from: p.cursor ?? positionAt(at),
    cursor: positionAt(record.length),
  };
}

/** The core's cheap question over the fake record: anything recorded past the position, in these sectors. */
async function fakeAsk(ctx: AuthContext, p: { cursor: string; sectors?: string[] }): Promise<boolean> {
  const at = positions.get(p.cursor);
  if (at === undefined) return true;
  const sectors = p.sectors ?? [...ctx.grantedSectors];
  return record.slice(at).some((e) => sectors.includes(e.sector));
}

type Handler = (params: Record<string, unknown>, ctx: ServerContext) => Promise<Record<string, unknown>>;
let audits: Audit[];
let resolved: AuthContext;
const owner = {};
let flows: Map<number, { backedUp: boolean; cut: ReturnType<typeof vi.fn<() => void>> }>;
function handlers(): Map<string, Handler> {
  const map = new Map<string, Handler>();
  const ext = events.eventsExtension({
    resolveCtx: async () => resolved,
    audit: (e) => void audits.push(e),
    streamOwner: owner,
    flowOf: (c) => {
      const f = flows.get(c.mcpReq.id as number);
      return f ? { backedUp: () => f.backedUp, cut: f.cut } : undefined;
    },
  });
  ext.setup({ setRequestHandler: (name: string, _s: unknown, h: Handler) => void map.set(name, h) } as never);
  return map;
}

interface Frame {
  method: string;
  params: Record<string, unknown>;
}
/** A request's context: its frames, its abort, and a way to fail its writes (a client gone). */
function requestCtx(id: number) {
  const ac = new AbortController();
  const frames: Frame[] = [];
  let broken = false;
  const ctx = {
    mcpReq: {
      id,
      signal: ac.signal,
      notify: async (n: Frame) => {
        if (broken) throw new Error("closed");
        frames.push(n);
      },
    },
  } as unknown as ServerContext;
  return { ctx, frames, abort: () => ac.abort(), breakWrites: () => (broken = true) };
}

const methods = (frames: Frame[]) => frames.map((f) => f.method.replace("notifications/events/", ""));
const eventsOf = (frames: Frame[]) => frames.filter((f) => f.method === "notifications/events/event").map((f) => f.params as { data: Record<string, unknown>; cursor: string });

beforeEach(() => {
  audits = [];
  record = [];
  positions.clear();
  flows = new Map();
  resolved = ctxOf("a", ["mail", "contacts"]);
  countMock.mockReset().mockImplementation(fakeCount);
  askMock.mockReset().mockImplementation(fakeAsk);
  events.__resetRecentWakesForTests();
  grantMock.mockReset().mockImplementation(async () => resolved);
  bridgeOn = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-21T09:00:00Z"));
});
afterEach(async () => {
  events.endStreams();
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  expect(events.openStreamCount()).toBe(0);
});

describe("events/list", () => {
  it("lists two types with their schemas, changes.matched first: by poll, push and webhook to a caller with a key; by poll and push to the operator; connections.health by poll and push to both", async () => {
    const { HEALTH_INPUT_SCHEMA, HEALTH_PAYLOAD_SCHEMA } = await import("../wake/health-event.js");
    const local = await resolveLocal();
    resolved = local;
    const forOperator = (await handlers().get("events/list")!({}, requestCtx(1).ctx)).events as { name: string; delivery: string[] }[];
    expect(forOperator.map((e) => [e.name, e.delivery])).toEqual([
      ["changes.matched", ["poll", "push"]],
      ["connections.health", ["poll", "push"]],
    ]);
    resolved = ctxOf("lister", ["mail"]);
    const r = await handlers().get("events/list")!({}, requestCtx(1).ctx);
    expect(r).toEqual({
      events: [
        {
          name: "changes.matched",
          description: events.WAKE_EVENT_DESCRIPTION,
          delivery: ["poll", "push", "webhook"],
          inputSchema: events.WAKE_INPUT_SCHEMA,
          payloadSchema: events.WAKE_PAYLOAD_SCHEMA,
        },
        {
          name: "connections.health",
          description: events.HEALTH_EVENT_DESCRIPTION,
          delivery: ["poll", "push"],
          inputSchema: HEALTH_INPUT_SCHEMA,
          payloadSchema: HEALTH_PAYLOAD_SCHEMA,
        },
      ],
    });
    expect(handlers().has("events/subscribe")).toBe(true);
    expect(handlers().has("events/unsubscribe")).toBe(true);
  });

  it("the description teaches the agent to keep its own position; data.from and since only without one", () => {
    const d = events.WAKE_EVENT_DESCRIPTION;
    expect(d).toContain("Keep your own position: call get_changes with the `cursor` that your last get_changes call returned");
    expect(d).toContain("Only if you have no position yet (your first wake-up, or you lost it), start from `data.from`");
    expect(d).toContain("came without `data` and you have no position, call get_changes with `since` set to the wake-up's `timestamp`");
    expect(d).not.toContain("last turn"); // a `since` from the agent's own clock can miss a write that began before it
    expect(d).toContain("`change_id` that never changes");
    expect(d).toContain("A poll answer carries at most one wake-up; ask again after `nextPollMs`");
    expect(d).toContain("A stream ends after an hour at most");
    expect(d).toContain("nothing here is real time");
  });
});

describe("events/poll", () => {
  const poll = (params: Record<string, unknown>) => handlers().get("events/poll")!({ name: "changes.matched", ...params }, requestCtx(7).ctx);
  const first = async (args?: Record<string, unknown>) => (await poll({ cursor: null, arguments: args })).cursor as string;

  it("start from now: no event, a cursor, and nextPollMs = the interval", async () => {
    add(3);
    expect(await poll({ cursor: null })).toEqual({ events: [], cursor: expect.any(String), truncated: false, hasMore: false, nextPollMs: 60_000 });
    expect(await poll({ cursor: null, arguments: { intervalSeconds: 10 } })).toMatchObject({ nextPollMs: 10_000 });
  });

  it("at most one event per answer, its payload exactly as published, and nothing else in data", async () => {
    const cursor = await first({ sectors: ["mail"] });
    add(35, "mail", "appeared");
    add(2, "mail", "removed");
    add(4, "contacts", "appeared"); // not asked for
    const r = await poll({ cursor, arguments: { sectors: ["mail"] } });
    expect(r.events).toEqual([
      {
        eventId: expect.stringMatching(/^wk_[A-Za-z0-9_-]{22}$/),
        name: "changes.matched",
        timestamp: "2026-12-21T09:00:00.000Z",
        data: { status: "ok", count: 37, more: false, kinds: { appeared: 35, removed: 2 }, sectors: ["mail"], objects: ["mail"], from: cursor },
      },
    ]);
    // The same range replays with the same id, though every answer's cursor is new text (as the core's
    // sealed cursors are); another range does not.
    const again = await poll({ cursor, arguments: { sectors: ["mail"] } });
    expect(again.cursor).not.toBe(r.cursor);
    expect((again.events as { eventId: string }[])[0].eventId).toBe((r.events as { eventId: string }[])[0].eventId);
    add(1);
    const later = await poll({ cursor, arguments: { sectors: ["mail"] } });
    expect((later.events as { eventId: string }[])[0].eventId).not.toBe((r.events as { eventId: string }[])[0].eventId);
    // Nothing new after its own cursor: no event.
    expect((await poll({ cursor: later.cursor, arguments: { sectors: ["mail"] } })).events).toEqual([]);
  });

  it("two ranges with the same counts are two events: the id names the changes, not only how many", async () => {
    const c0 = await first();
    add(2);
    const a = await poll({ cursor: c0 });
    add(2);
    const b = await poll({ cursor: a.cursor });
    const [ea, eb] = [(a.events as { eventId: string; data: unknown }[])[0], (b.events as { eventId: string; data: unknown }[])[0]];
    expect({ ...(ea.data as object), from: "" }).toEqual({ ...(eb.data as object), from: "" });
    expect(eb.eventId).not.toBe(ea.eventId);
  });

  it("more and too old come through: hasMore, truncated, and the sectors whose history was lost", async () => {
    const cursor = await first();
    add(2);
    countMock.mockImplementationOnce(async (c, p) => ({ ...(await fakeCount(c, p)), more: true, status: "too_old", truncated: true, too_old: ["home"] }));
    const r = await poll({ cursor });
    expect(r).toMatchObject({ hasMore: true, truncated: true });
    expect((r.events as { data: Record<string, unknown> }[])[0].data).toMatchObject({ status: "too_old", too_old: ["home"], count: 2, more: true });
  });

  it("every named sector goes to the count at every poll; under a cursor, one it no longer follows is followed again (widen)", async () => {
    await first({ sectors: ["contacts", "mail"] });
    expect(countMock.mock.calls.at(-1)![1]).toEqual({ cursor: null, sectors: ["contacts", "mail"], kinds: undefined, widen: false });
    await poll({ cursor: "pos-1", arguments: { sectors: ["contacts", "mail"] } });
    expect(countMock.mock.calls.at(-1)![1]).toEqual({ cursor: "pos-1", sectors: ["contacts", "mail"], kinds: undefined, widen: true });
    // A sector taken away is refused at every poll, as get_changes refuses it, with the way on in its text.
    countMock.mockRejectedValueOnce(new AccessDenied("contacts", undefined, "A cursor goes on without contacts"));
    const err = (await poll({ cursor: "pos-1", arguments: { sectors: ["contacts", "mail"] } }).catch((e: unknown) => e)) as ProtocolError;
    expect(err.code).toBe(-32024);
    expect(err.message).toContain("goes on without contacts");
  });

  it("refuses a malformed condition, unknown arguments, an interval out of bounds and oversized lists plainly, before any read", async () => {
    const many = Array.from({ length: 17 }, (_v, i) => `s${i}`);
    for (const [args, text] of [
      [{ object: "mail.message", where: { from_address: "x@example.test" } }, "object takes one REGISTRY key"],
      [{ where: {} }, "where needs object"],
      [{ object: "mail", where: [] }, "where must be an object"],
      [{ object: "mail", sectors: ["home"] }, "is not in the sectors named"],
      [{ sector: ["mail"] }, "unknown argument: sector"],
      [{ intervalSeconds: 9 }, "intervalSeconds must be an integer from 10 to 86400"],
      [{ intervalSeconds: 86_401 }, "intervalSeconds"],
      [{ intervalSeconds: 1.5 }, "intervalSeconds"],
      [{ sectors: [] }, "sectors must be a non-empty array of at most 16"],
      [{ sectors: many }, "at most 16"],
      [{ sectors: ["x".repeat(65)] }, "sectors takes names"],
      [{ kinds: "appeared" }, "kinds must be a non-empty array"],
      [[], "arguments must be an object"],
    ] as const) {
      const err = await poll({ cursor: null, arguments: args }).then(() => null, (e: unknown) => e);
      expect(err, JSON.stringify(args).slice(0, 60)).toBeInstanceOf(ProtocolError);
      expect((err as ProtocolError).code).toBe(-32602);
      expect((err as Error).message).toContain(text);
    }
    expect(countMock).not.toHaveBeenCalled();
  });

  it("an unknown event type is notFound; a sector not granted is forbidden; a wider cursor is invalidParams", async () => {
    const wrongName = await handlers().get("events/poll")!({ name: "other" }, requestCtx(1).ctx).then(() => null, (e: unknown) => e);
    expect((wrongName as ProtocolError).code).toBe(-32023);
    expect(((await poll({ arguments: { sectors: ["health"] } }).catch((e: unknown) => e)) as ProtocolError).code).toBe(-32024);
    countMock.mockRejectedValueOnce(new QueryValidationError("this cursor follows kinds: removed"));
    expect(((await poll({ cursor: "c" }).catch((e: unknown) => e)) as ProtocolError).code).toBe(-32602);
  });

  it("an internal error reaches the wire as a bare internal error, never its own text", async () => {
    countMock.mockRejectedValueOnce(new Error('relation "secret_table" does not exist at 10.0.0.9'));
    const err = (await poll({ cursor: "c" }).catch((e: unknown) => e)) as ProtocolError;
    expect(err.code).toBe(-32603);
    expect(err.message).toBe("Internal error");
    expect(audits.at(-1)).toMatchObject({ tool: "events_poll", decision: "allow", outcome: "error" });
  });

  it("is audited like a get_changes call: one line, the caller, the sector, the count, no secret", async () => {
    const cursor = await first({ sectors: ["mail"] });
    audits = [];
    add(3);
    await poll({ cursor, arguments: { sectors: ["mail"] } });
    expect(audits).toEqual([
      {
        userId: "u-1",
        agentId: "a",
        tool: "events_poll",
        sector: "mail",
        decision: "allow",
        args: { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor },
        resultCount: 3,
        outcome: "ok",
        requestId: "7",
      },
    ]);
    await poll({ arguments: { sectors: ["health"] } }).catch(() => {});
    expect(audits.at(-1)).toMatchObject({ tool: "events_poll", decision: "deny", sector: "health" });
  });
});

describe("events/stream", () => {
  const CHECK = 5_000;
  async function open(params: Record<string, unknown> = {}, id = 1) {
    const r = requestCtx(id);
    const result = handlers().get("events/stream")!({ name: "changes.matched", cursor: null, ...params }, r.ctx);
    result.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    return { ...r, result };
  }
  const lastCall = () => countMock.mock.calls.at(-1)![1];
  const lastAsk = () => askMock.mock.calls.at(-1)![1];

  it("opens with `active`, tells a change after the burst pauses for one check, at most one per interval, counts only what is new, and heartbeats", async () => {
    const s = await open({ arguments: { sectors: ["mail"], intervalSeconds: 60 } });
    expect(s.frames[0]).toEqual({ method: "notifications/events/active", params: { cursor: expect.any(String), truncated: false, heartbeatMs: 15_000, _meta: { "io.modelcontextprotocol/subscriptionId": 1 } } });
    // A sync lands 3 changes: seen at the first check, told at the next one, when nothing new came.
    add(3);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames)).toEqual(["active"]);
    const firstCheck = (await countMock.mock.results.at(-1)!.value) as ChangesCount;
    const counts = countMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHECK);
    // The second check asked the cheap question from where the first count stopped, found nothing new, and
    // counted nothing: the wake-up goes out from what was counted.
    expect(lastAsk().cursor).toBe(firstCheck.cursor);
    expect(countMock.mock.calls.length).toBe(counts);
    expect(eventsOf(s.frames)).toHaveLength(1);
    expect(eventsOf(s.frames)[0]).toMatchObject({ data: { count: 3, kinds: { appeared: 3 }, from: s.frames[0].params.cursor } });
    // More arrive at once: nothing before the interval has passed since the last wake-up, and it adds up.
    add(5);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(eventsOf(s.frames)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(eventsOf(s.frames)).toHaveLength(2);
    expect(eventsOf(s.frames)[1]).toMatchObject({ data: { count: 5, from: eventsOf(s.frames)[0].cursor } });
    // Quiet: only heartbeats, at most every 15 s.
    const before = s.frames.length;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(s.frames.slice(before).filter((f) => f.method === "notifications/events/heartbeat").length).toBeGreaterThanOrEqual(2);
    s.abort();
    expect(await s.result).toEqual({ _meta: { "io.modelcontextprotocol/subscriptionId": 1 } });
  });

  it("a burst that never pauses is told once its first change has waited the interval", async () => {
    const s = await open({ arguments: { intervalSeconds: 30 } });
    for (let t = 0; t < 7; t++) {
      add(10);
      await vi.advanceTimersByTimeAsync(CHECK); // new changes at every check
    }
    expect(eventsOf(s.frames)).toHaveLength(1);
    expect(eventsOf(s.frames)[0].data.count).toBeGreaterThanOrEqual(60);
    s.abort();
  });

  it("a stream's wake-up and a poll of the same range have the same eventId, though the stream counted it in several checks", async () => {
    const s = await open({ arguments: { intervalSeconds: 60 } });
    add(2);
    await vi.advanceTimersByTimeAsync(CHECK);
    add(3, "mail", "removed");
    await vi.advanceTimersByTimeAsync(CHECK);
    add(1);
    await vi.advanceTimersByTimeAsync(CHECK); // three counts, still in the burst
    await vi.advanceTimersByTimeAsync(CHECK); // the burst paused: told
    const [ev] = eventsOf(s.frames) as unknown as { eventId: string; data: Record<string, unknown> }[];
    expect(ev.data).toMatchObject({ count: 6, kinds: { appeared: 3, removed: 3 } });
    const polled = await handlers().get("events/poll")!({ name: "changes.matched", cursor: ev.data.from, arguments: { intervalSeconds: 60 } }, requestCtx(9).ctx);
    expect((polled.events as { eventId: string }[])[0].eventId).toBe(ev.eventId);
    s.abort();
  });

  it("an idle check asks one cheap question and counts nothing; a check with something new counts only past the last count", async () => {
    const s = await open({ arguments: { sectors: ["mail"] } });
    const counts = countMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * CHECK);
    expect(countMock.mock.calls.length).toBe(counts);
    expect(askMock.mock.calls.length).toBeGreaterThanOrEqual(10);
    add(1);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(countMock.mock.calls.length).toBe(counts + 1);
    expect(lastCall().cursor).toBe(lastAsk().cursor);
    s.abort();
  });

  it("a client that reconnects in a loop is held to its interval: a backlog is told at once only once per interval", async () => {
    const backlogFrom = positionAt(0);
    add(4);
    const first = await open({ cursor: backlogFrom, arguments: { intervalSeconds: 60 } }, 1);
    expect(eventsOf(first.frames)).toHaveLength(1);
    first.abort();
    await vi.advanceTimersByTimeAsync(0);
    const again = await open({ cursor: backlogFrom, arguments: { intervalSeconds: 60 } }, 2);
    expect(eventsOf(again.frames)).toHaveLength(0); // the same key and arguments got a wake-up 0 s ago
    await vi.advanceTimersByTimeAsync(65_000);
    expect(eventsOf(again.frames)).toHaveLength(1);
    again.abort();
    // Other arguments are another request.
    const other = await open({ cursor: backlogFrom, arguments: { intervalSeconds: 30 } }, 3);
    expect(eventsOf(other.frames)).toHaveLength(1);
    other.abort();
    expect(events.recentWakeCount()).toBe(2);
  });

  it("a cursor with a backlog is told at once; a reset says truncated, and the stream goes on from the fresh cursor", async () => {
    const backlogFrom = positionAt(0);
    add(4);
    const s = await open({ cursor: backlogFrom });
    expect(methods(s.frames)).toEqual(["active", "event"]);
    expect(s.frames[0].params.cursor).toBe(backlogFrom);
    countMock.mockImplementationOnce(async () => ({ ...(await fakeCount(resolved, { cursor: null })), status: "reset", truncated: true }));
    askMock.mockResolvedValueOnce(true); // a cursor that is not this store's answers yes: the count says reset
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/active", params: { truncated: true } });
    s.abort();
  });

  for (const [why, denial, reason] of [
    ["revoked", new AccessDenied(undefined, "revoked"), "revoked"],
    ["rotated", new AccessDenied(undefined, "rotated"), "rotated"],
    ["expired", new AccessDenied(undefined, "expired"), "expired"],
  ] as const) {
    it(`ends at the next check when the key is ${why}: terminated (forbidden), removed, audited`, async () => {
      const s = await open();
      grantMock.mockRejectedValue(denial);
      await vi.advanceTimersByTimeAsync(CHECK);
      expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32024 } } });
      expect(await s.result).toBeTruthy();
      expect(events.openStreamCount()).toBe(0);
      expect(audits.at(-1)).toMatchObject({ tool: "events_stream", decision: "deny", denyReason: reason, args: { phase: "end", reason } });
    });
  }

  it("an expiry passed between two checks ends it even before the grant row says so", async () => {
    const s = await open();
    grantMock.mockResolvedValue(ctxOf("a", ["mail"], { expiresAt: new Date(Date.now() + 1_000) }));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
  });

  it("narrows when one of its named sectors is taken away, dropping that sector's own waiting counts, and ends when the last one is", async () => {
    const s = await open({ arguments: { sectors: ["contacts", "mail"], intervalSeconds: 10 } });
    add(2, "contacts");
    add(3, "mail");
    await vi.advanceTimersByTimeAsync(CHECK); // counted, waiting for the burst to pause
    resolved = ctxOf("a", ["mail"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(lastAsk().sectors).toEqual(["mail"]);
    expect(eventsOf(s.frames)[0].data).toMatchObject({ count: 3, sectors: ["mail"], kinds: { appeared: 3 } });
    resolved = ctxOf("a", ["home"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
    expect(audits.at(-1)).toMatchObject({ decision: "deny", denyReason: "sector" });
  });

  it("a named sector given back is followed again from then: no error, no deafness, nothing in the other sector skipped or counted twice", async () => {
    const s = await open({ arguments: { sectors: ["contacts", "mail"], intervalSeconds: 10 } });
    resolved = ctxOf("a", ["mail"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    add(1, "contacts"); // in the gap: the key may not see it
    add(2, "mail");
    await vi.advanceTimersByTimeAsync(2 * CHECK);
    expect(eventsOf(s.frames)[0].data).toMatchObject({ count: 2, sectors: ["mail"] });
    resolved = ctxOf("a", ["mail", "contacts"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(lastCall()).toMatchObject({ sectors: ["contacts", "mail"], widen: true });
    add(1, "contacts");
    add(1, "mail");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(methods(s.frames)).not.toContain("error");
    expect(eventsOf(s.frames).map((e) => e.data.count)).toEqual([2, 2]);
    expect(eventsOf(s.frames)[1].data).toMatchObject({ sectors: ["contacts", "mail"] });
    s.abort();
  });

  it("a sector given back while counts wait: one count again from the wake-up's start, so that data.from reads exactly what it says", async () => {
    const s = await open({ arguments: { sectors: ["contacts", "mail"], intervalSeconds: 60 } });
    add(1, "mail");
    await vi.advanceTimersByTimeAsync(2 * CHECK); // the first wake-up goes out
    resolved = ctxOf("a", ["mail"]);
    add(1, "contacts");
    add(2, "mail");
    await vi.advanceTimersByTimeAsync(CHECK); // waiting: the interval has not passed
    const start = eventsOf(s.frames)[0].cursor;
    resolved = ctxOf("a", ["mail", "contacts"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(lastCall()).toMatchObject({ cursor: start, sectors: ["contacts", "mail"], widen: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(eventsOf(s.frames)[1].data).toMatchObject({ count: 3, sectors: ["contacts", "mail"], from: start });
    s.abort();
  });

  it("following every sector, it ends when the key has none left", async () => {
    const s = await open();
    resolved = ctxOf("a", []);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
  });

  it("an operator verb's sweep makes this process's streams of that key check at once, and only those", async () => {
    const mine = await open({}, 1);
    resolved = ctxOf("b", ["mail"]);
    const other = await open({}, 2);
    const calls = grantMock.mock.calls.length;
    grantMock.mockImplementation(async (ref) => {
      if ((ref as { id: string }).id === "g-a") throw new AccessDenied(undefined, "revoked");
      return ctxOf("b", ["mail"]);
    });
    endAgentSessions("u-1", "a");
    await vi.advanceTimersByTimeAsync(0); // no check interval passes
    expect(grantMock.mock.calls.length).toBe(calls + 1);
    expect(methods(mine.frames).at(-1)).toBe("terminated");
    expect(methods(other.frames)).not.toContain("terminated");
    other.abort();
  });

  it("a sweep or a shutdown that reaches a stream during its first read is acted on once it is held", async () => {
    let release!: () => void;
    countMock.mockImplementationOnce(async (c, p) => {
      await new Promise<void>((r) => (release = r));
      return fakeCount(c, p);
    });
    const s = await open();
    grantMock.mockRejectedValue(new AccessDenied(undefined, "revoked"));
    endAgentSessions("u-1", "a"); // while the open still reads
    release();
    await vi.advanceTimersByTimeAsync(0); // no check interval passes
    expect(methods(s.frames)).toEqual(["active", "terminated"]);
    countMock.mockImplementationOnce(async (c, p) => {
      await new Promise<void>((r) => (release = r));
      return fakeCount(c, p);
    });
    const t = await open({}, 2);
    events.endStreams(owner);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await t.result).toBeTruthy();
    expect(events.openStreamCount()).toBe(0);
  });

  it("ends when the bridge it came through is turned off", async () => {
    resolved = ctxOf("a", ["mail"], { grant: { id: "g-a", keyHash: "h", bridgeTokenId: "t-1" } });
    const s = await open();
    bridgeOn = false;
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
  });

  it("a count that fails for a passing reason is said as a category, nothing is sent, and the stream goes on", async () => {
    const s = await open();
    add(2);
    countMock.mockRejectedValueOnce(new Error("connection terminated unexpectedly, host 10.0.0.9"));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/error", params: { error: { code: -32603, message: "Internal error" } } });
    await vi.advanceTimersByTimeAsync(2 * CHECK);
    expect(eventsOf(s.frames)[0].data.count).toBe(2); // recovered: nothing lost, nothing counted twice
    s.abort();
  });

  it("a grant re-read that fails sends no count; failing on, the stream ends with terminated after a stated number of checks", async () => {
    const s = await open();
    add(2);
    grantMock.mockRejectedValue(new Error("connection refused"));
    const counts = countMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(countMock.mock.calls.length).toBe(counts); // nothing is counted without a grant read
    expect(methods(s.frames).at(-1)).toBe("error");
    await vi.advanceTimersByTimeAsync((events.MAX_CHECK_FAILURES - 1) * CHECK);
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32603 } } });
    expect(eventsOf(s.frames)).toHaveLength(0);
    expect(events.openStreamCount()).toBe(0);
    expect(audits.at(-1)).toMatchObject({ outcome: "error", args: { reason: "failing" } });
  });

  it("failures must come in a row to end a stream: one good check between them starts the count again", async () => {
    const s = await open();
    grantMock.mockRejectedValue(new Error("connection refused"));
    await vi.advanceTimersByTimeAsync((events.MAX_CHECK_FAILURES - 1) * CHECK);
    grantMock.mockReset().mockImplementation(async () => resolved);
    await vi.advanceTimersByTimeAsync(CHECK);
    grantMock.mockRejectedValue(new Error("connection refused"));
    await vi.advanceTimersByTimeAsync((events.MAX_CHECK_FAILURES - 1) * CHECK);
    expect(events.openStreamCount()).toBe(1);
    expect(methods(s.frames)).not.toContain("terminated");
    s.abort();
  });

  it("the reconnect memory is bounded: at most 1,024 (key, arguments) pairs, the oldest forgotten first", async () => {
    const backlogFrom = positionAt(0);
    add(1);
    for (let i = 0; i < 1_100; i++) {
      const s = await open({ cursor: backlogFrom, arguments: { intervalSeconds: 10 + i } }, i);
      expect(eventsOf(s.frames), `open ${i}`).toHaveLength(1);
      s.abort();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(events.recentWakeCount()).toBe(1_024);
    // The first pairs were forgotten: a reconnect with them is told at once again; a recent one is not.
    const old = await open({ cursor: backlogFrom, arguments: { intervalSeconds: 10 } }, 2_000);
    expect(eventsOf(old.frames)).toHaveLength(1);
    old.abort();
    await vi.advanceTimersByTimeAsync(0);
    const recent = await open({ cursor: backlogFrom, arguments: { intervalSeconds: 10 + 1_099 } }, 2_001);
    expect(eventsOf(recent.frames)).toHaveLength(0);
    recent.abort();
  }, 60_000);

  it("a check that fails for a reason that will not heal ends at once with terminated, never an error loop", async () => {
    const s = await open();
    add(1);
    countMock.mockRejectedValueOnce(new QueryValidationError("this cursor follows kinds: removed"));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32602 } } });
    expect(methods(s.frames)).not.toContain("error");
    expect(events.openStreamCount()).toBe(0);
  });

  it("a remote caller without a grant to check again is refused; the operator over stdio is served", async () => {
    resolved = { userId: "u-1", agentId: "a", grantedSectors: new Set(["mail"]) };
    const refused = await open();
    expect(((await refused.result.catch((e: unknown) => e)) as ProtocolError).code).toBe(-32024);
    resolved = await resolveLocal();
    const local = await open();
    expect(methods(local.frames)).toEqual(["active"]);
    resolved = ctxOf("a", []);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(local.frames)).toEqual(["active"]); // no grant to lose: the operator's context stands
    expect(grantMock).not.toHaveBeenCalled();
    local.abort();
  });

  it("at the key's cap a fifth stream replaces the key's oldest (terminated, resourceExhausted); the process's cap refuses; one key never takes another's", async () => {
    const held = [];
    for (let i = 0; i < 4; i++) {
      held.push(await open({}, i));
      vi.advanceTimersByTime(10); // distinct open times
    }
    const fifth = await open({}, 99);
    expect(methods(fifth.frames)).toEqual(["active"]);
    expect(held[0].frames.at(-1)).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32025, data: { limit: "keyStreams", max: 4 } } } });
    expect(held.slice(1).every((h) => !methods(h.frames).includes("terminated"))).toBe(true);
    expect(events.openStreamCount()).toBe(4);
    for (let k = 0; events.openStreamCount() < 64; k++) {
      resolved = ctxOf(`k${k}`, ["mail"]);
      for (let i = 0; i < 4 && events.openStreamCount() < 64; i++) held.push(await open({}, 1000 + k * 10 + i));
    }
    resolved = ctxOf("fresh", ["mail"]);
    const over = await open({}, 5000);
    const e65 = (await over.result.catch((e: unknown) => e)) as ProtocolError;
    expect(e65.code).toBe(-32025);
    expect(e65.data).toEqual({ limit: "streams", max: 64 });
    expect(events.openStreamCount()).toBe(64); // nothing of another key was taken
    held[1].abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(methods((await open({}, 5001)).frames)).toEqual(["active"]);
  });

  it("at the key's cap, a stream whose client stopped reading is replaced before an older one that reads", async () => {
    const held = [];
    for (let i = 0; i < 4; i++) {
      flows.set(i, { backedUp: i === 2, cut: vi.fn<() => void>() });
      held.push(await open({}, i));
      vi.advanceTimersByTime(10);
    }
    await open({}, 99);
    expect(methods(held[2].frames).at(-1)).toBe("terminated");
    expect(methods(held[0].frames)).not.toContain("terminated");
  });

  it("two opens of one key at once cannot both take a place: the place is taken before the first read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    countMock.mockImplementation(async (c, p) => {
      await gate;
      return fakeCount(c, p);
    });
    const opens = [];
    for (let i = 0; i < 6; i++) opens.push(await open({}, i));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.openStreamCount()).toBe(4);
    expect(opens.filter((o) => methods(o.frames).includes("terminated"))).toHaveLength(2);
  });

  it("a stated lifetime: after an hour the stream ends with no `terminated`, so its client opens it again from its cursor", async () => {
    const s = await open();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(events.openStreamCount()).toBe(0);
    expect(methods(s.frames)).not.toContain("terminated");
    expect(audits.at(-1)).toMatchObject({ args: { reason: "lifetime" } });
  });

  it("a client that stopped reading: writes backed up at two checks end the stream and cut its connection", async () => {
    flows.set(1, { backedUp: false, cut: vi.fn<() => void>() });
    await open({}, 1);
    flows.get(1)!.backedUp = true;
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(events.openStreamCount()).toBe(1); // one check backed up is not yet a stall
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(events.openStreamCount()).toBe(0);
    expect(flows.get(1)!.cut).toHaveBeenCalledTimes(1);
    expect(audits.at(-1)).toMatchObject({ args: { reason: "stalled" } });
  });

  // Mutation: the answer ends without waiting for the check that is running.
  it("a stream that ends while its check runs answers only once that check is over, whatever ends it; its place is free at once", async () => {
    for (const end of ["client", "replaced", "shutdown", "lifetime", "stalled"] as const) {
      resolved = ctxOf(`slow-${end}`, ["mail"]);
      if (end === "stalled") flows.set(50, { backedUp: false, cut: vi.fn<() => void>() });
      const s = await open({}, 50);
      let finishCount!: () => void;
      add(1);
      countMock.mockImplementationOnce(async (c, p) => {
        await new Promise<void>((r) => (finishCount = r));
        return fakeCount(c, p);
      });
      await vi.advanceTimersByTimeAsync(CHECK); // the check is now inside its count
      expect(finishCount).toBeTypeOf("function");
      let answered = false;
      void s.result.then(() => (answered = true));
      if (end === "client") s.abort();
      if (end === "shutdown") void events.endStreams(owner);
      if (end === "lifetime") await vi.advanceTimersByTimeAsync(60 * 60_000);
      if (end === "replaced") for (let i = 0; i < events.STREAMS_PER_KEY; i++) await open({}, 60 + i);
      if (end === "stalled") {
        // A stall is seen at the start of a check, before any count: so the running count ends first.
        flows.get(50)!.backedUp = true;
        finishCount();
        await vi.advanceTimersByTimeAsync(3 * CHECK);
        await vi.advanceTimersByTimeAsync(0);
        expect(answered, end).toBe(true);
        continue;
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(events.openStreamCount() < events.STREAMS_PER_KEY + 1, end).toBe(true);
      expect(answered, `${end}: answered while its check still runs`).toBe(false);
      expect(events.unsettledStreamCount(), end).toBeGreaterThanOrEqual(1);
      finishCount();
      await vi.advanceTimersByTimeAsync(0);
      expect(answered, end).toBe(true);
      await events.endStreams();
      await vi.advanceTimersByTimeAsync(0);
    }
    await events.streamsSettled();
    expect(events.unsettledStreamCount()).toBe(0);
  });

  it("nothing is left behind: 200 streams opened and closed by every kind of end leave no entry and no timer", async () => {
    const kinds = ["client", "write", "revoke", "sector", "shutdown", "lifetime", "replaced", "stalled", "invalid", "failing"] as const;
    for (let i = 0; i < 200; i++) {
      const kind = kinds[i % kinds.length];
      resolved = ctxOf(`k${i}`, ["mail"]);
      grantMock.mockImplementation(async () => resolved);
      flows.set(i, { backedUp: false, cut: vi.fn<() => void>() });
      const s = await open({}, i);
      if (kind === "client") s.abort();
      else if (kind === "write") {
        s.breakWrites();
        await vi.advanceTimersByTimeAsync(16_000); // the next heartbeat fails
      } else if (kind === "revoke") {
        grantMock.mockRejectedValue(new AccessDenied(undefined, "revoked"));
        await vi.advanceTimersByTimeAsync(CHECK);
      } else if (kind === "sector") {
        resolved = ctxOf(`k${i}`, []);
        await vi.advanceTimersByTimeAsync(CHECK);
      } else if (kind === "shutdown") events.endStreams(owner);
      else if (kind === "lifetime") await vi.advanceTimersByTimeAsync(60 * 60_000);
      else if (kind === "replaced") {
        for (let j = 0; j < 4; j++) await open({}, 10_000 + i * 10 + j);
        events.endStreams(owner);
      } else if (kind === "stalled") {
        flows.get(i)!.backedUp = true;
        await vi.advanceTimersByTimeAsync(2 * CHECK);
      } else if (kind === "invalid") {
        askMock.mockRejectedValueOnce(new QueryValidationError("no longer valid"));
        await vi.advanceTimersByTimeAsync(CHECK);
      } else {
        grantMock.mockRejectedValue(new Error("down"));
        await vi.advanceTimersByTimeAsync(events.MAX_CHECK_FAILURES * CHECK);
      }
      await vi.advanceTimersByTimeAsync(0);
      await s.result.catch(() => {});
    }
    expect(events.openStreamCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const reasons = new Set(audits.filter((a) => (a.args as { phase?: string }).phase === "end").map((a) => (a.args as { reason: string }).reason));
    expect(reasons).toEqual(new Set(["client", "revoked", "sector", "shutdown", "lifetime", "replaced", "stalled", "invalid", "failing"]));
  });

  it("is audited at its open and at its end, with the number of wake-ups, and nothing secret", async () => {
    const backlogFrom = positionAt(0);
    add(2);
    const s = await open({ cursor: backlogFrom, arguments: { sectors: ["mail"] } }, 42);
    s.abort();
    await s.result;
    expect(audits).toEqual([
      { userId: "u-1", agentId: "a", tool: "events_stream", sector: "mail", decision: "allow", outcome: "ok", args: { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor: backlogFrom, phase: "open" }, requestId: "42" },
      { userId: "u-1", agentId: "a", tool: "events_stream", sector: "mail", decision: "allow", outcome: "ok", args: { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor: backlogFrom, phase: "end", reason: "client", events: 1 }, resultCount: 1, requestId: "42" },
    ]);
    expect(JSON.stringify(audits)).not.toContain("hash-");
  });
});
