// The Events extension (events.ts) — DB-free. Its handlers are driven directly, with the core count and the
// grant re-read mocked and the clock faked, so the burst rule, every end of a stream, the caps and what is
// left behind can be stepped through exactly. The database-backed end-to-end half is events.db.test.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ProtocolError, type ServerContext } from "@modelcontextprotocol/server";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import type { ChangesCount } from "../core/changes.js";
import { QueryValidationError } from "../core/query.js";

const countMock = vi.fn<(ctx: AuthContext, p: { cursor?: string | null; sectors?: string[]; kinds?: string[] }) => Promise<ChangesCount>>();
const grantMock = vi.fn<(ref: unknown) => Promise<AuthContext>>();
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return { ...actual, countChanges: (...a: Parameters<typeof countMock>) => countMock(...a) };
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

const grantOf = (id: string) => ({ id, keyHash: `hash-${id}` });
const ctxOf = (agent: string, sectors: string[], over: Partial<AuthContext> = {}): AuthContext => ({
  userId: "u-1",
  agentId: agent,
  grantedSectors: new Set(sectors),
  grant: grantOf(`g-${agent}`),
  ...over,
});

/** A count answer. `n` matching changes in mail; `at` names the position the count reached. */
function counted(n: number, at: string, over: Partial<ChangesCount> = {}): ChangesCount {
  return {
    status: "ok",
    truncated: false,
    count: n,
    more: false,
    kinds: n > 0 ? { appeared: n } : {},
    sectors: n > 0 ? ["mail"] : [],
    objects: n > 0 ? ["mail"] : [],
    first_seen_at: n > 0 ? "2026-12-21T09:00:00.000Z" : null,
    from: "c-from",
    cursor: at,
    ...over,
  };
}

type Handler = (params: Record<string, unknown>, ctx: ServerContext) => Promise<Record<string, unknown>>;
let audits: Audit[];
let resolved: AuthContext;
const owner = {};
function handlers(): Map<string, Handler> {
  const map = new Map<string, Handler>();
  const ext = events.eventsExtension({ resolveCtx: async () => resolved, audit: (e) => void audits.push(e), streamOwner: owner });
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

beforeEach(() => {
  audits = [];
  resolved = ctxOf("a", ["mail", "calendar"]);
  countMock.mockReset();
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
  it("lists one type, by poll and by push only, with its schemas", async () => {
    const r = await handlers().get("events/list")!({}, requestCtx(1).ctx);
    expect(r).toEqual({
      events: [
        {
          name: "changes.matched",
          description: events.WAKE_EVENT_DESCRIPTION,
          delivery: ["poll", "push"],
          inputSchema: events.WAKE_INPUT_SCHEMA,
          payloadSchema: events.WAKE_PAYLOAD_SCHEMA,
        },
      ],
    });
    expect(handlers().has("events/subscribe")).toBe(false);
    expect(handlers().has("events/unsubscribe")).toBe(false);
  });

  it("the description tells an agent what to do with data and without it", () => {
    expect(events.WAKE_EVENT_DESCRIPTION).toContain("`cursor` set to `data.from`");
    expect(events.WAKE_EVENT_DESCRIPTION).toContain("without `data`, call get_changes with `since`");
    expect(events.WAKE_EVENT_DESCRIPTION).toContain("never real time");
  });
});

describe("events/poll", () => {
  const poll = (params: Record<string, unknown>) => handlers().get("events/poll")!({ name: "changes.matched", ...params }, requestCtx(7).ctx);

  it("start from now: no event, a cursor, and nextPollMs = the interval", async () => {
    countMock.mockResolvedValue(counted(0, "c-now"));
    expect(await poll({ cursor: null })).toEqual({ events: [], cursor: "c-now", truncated: false, hasMore: false, nextPollMs: 60_000 });
    expect(await poll({ cursor: null, arguments: { intervalSeconds: 10 } })).toMatchObject({ nextPollMs: 10_000 });
  });

  it("at most one event per answer, its payload exactly as published, and nothing else in data", async () => {
    countMock.mockResolvedValue(counted(37, "c-2", { kinds: { appeared: 35, removed: 2 }, more: true }));
    const r = await poll({ cursor: "c-1", arguments: { sectors: ["mail"] } });
    expect(r.hasMore).toBe(true);
    expect(r.events).toEqual([
      {
        eventId: expect.stringMatching(/^wk_[A-Za-z0-9_-]{22}$/),
        name: "changes.matched",
        timestamp: "2026-12-21T09:00:00.000Z",
        data: { status: "ok", count: 37, more: true, kinds: { appeared: 35, removed: 2 }, sectors: ["mail"], objects: ["mail"], from: "c-from" },
      },
    ]);
    expect(countMock).toHaveBeenLastCalledWith(resolved, { cursor: "c-1", sectors: ["mail"], kinds: undefined });
    // The same range replays with the same id; another range does not.
    const again = await poll({ cursor: "c-1", arguments: { sectors: ["mail"] } });
    expect((again.events as { eventId: string }[])[0].eventId).toBe((r.events as { eventId: string }[])[0].eventId);
    countMock.mockResolvedValue(counted(38, "c-3"));
    const later = await poll({ cursor: "c-1", arguments: { sectors: ["mail"] } });
    expect((later.events as { eventId: string }[])[0].eventId).not.toBe((r.events as { eventId: string }[])[0].eventId);
  });

  it("a later poll narrows to the named sectors still granted, and is refused when none is left; a first poll passes them all to the read", async () => {
    countMock.mockResolvedValue(counted(0, "c-2"));
    resolved = ctxOf("a", ["mail"]);
    await poll({ cursor: "c-1", arguments: { sectors: ["calendar", "mail"] } });
    expect(countMock.mock.calls.at(-1)![1].sectors).toEqual(["mail"]);
    await poll({ cursor: null, arguments: { sectors: ["calendar", "mail"] } });
    expect(countMock.mock.calls.at(-1)![1].sectors).toEqual(["calendar", "mail"]); // the read checks each one first
    const calls = countMock.mock.calls.length;
    resolved = ctxOf("a", ["home"]);
    const err = (await poll({ cursor: "c-1", arguments: { sectors: ["calendar", "mail"] } }).catch((e: unknown) => e)) as ProtocolError;
    expect(err.code).toBe(-32024);
    expect(countMock.mock.calls.length).toBe(calls); // refused before any read
  });

  it("too old: truncated, and the event says which sectors", async () => {
    countMock.mockResolvedValue(counted(2, "c-2", { status: "too_old", truncated: true, too_old: ["home"] }));
    const r = await poll({ cursor: "c-1" });
    expect(r.truncated).toBe(true);
    expect((r.events as { data: Record<string, unknown> }[])[0].data).toMatchObject({ status: "too_old", too_old: ["home"] });
  });

  it("refuses conditions, unknown arguments and an interval out of bounds plainly, before any read", async () => {
    for (const [args, text] of [
      [{ object: "mail", where: { from_address: "x@example.test" } }, "not served yet"],
      [{ where: {} }, "not served yet"],
      [{ sector: ["mail"] }, "unknown argument: sector"],
      [{ intervalSeconds: 9 }, "intervalSeconds must be an integer from 10 to 86400"],
      [{ intervalSeconds: 86_401 }, "intervalSeconds"],
      [{ intervalSeconds: 1.5 }, "intervalSeconds"],
      [{ sectors: [] }, "sectors must be a non-empty array"],
      [{ kinds: "appeared" }, "kinds must be a non-empty array"],
      [[], "arguments must be an object"],
    ] as const) {
      const err = await poll({ cursor: null, arguments: args }).then(() => null, (e: unknown) => e);
      expect(err, JSON.stringify(args)).toBeInstanceOf(ProtocolError);
      expect((err as ProtocolError).code).toBe(-32602);
      expect((err as Error).message).toContain(text);
    }
    expect(countMock).not.toHaveBeenCalled();
  });

  it("an unknown event type is notFound; a sector not granted is forbidden; a wider cursor is invalidParams", async () => {
    const wrongName = await handlers().get("events/poll")!({ name: "other" }, requestCtx(1).ctx).then(() => null, (e: unknown) => e);
    expect((wrongName as ProtocolError).code).toBe(-32023);
    countMock.mockRejectedValueOnce(new AccessDenied("health"));
    expect(((await poll({ arguments: { sectors: ["health"] } }).catch((e: unknown) => e)) as ProtocolError).code).toBe(-32024);
    countMock.mockRejectedValueOnce(new QueryValidationError("this cursor follows sectors: mail"));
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
    countMock.mockResolvedValue(counted(3, "c-2"));
    await poll({ cursor: "c-1", arguments: { sectors: ["mail"] } });
    expect(audits).toEqual([
      {
        userId: "u-1",
        agentId: "a",
        tool: "events_poll",
        sector: "mail",
        decision: "allow",
        args: { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor: "c-1" },
        resultCount: 3,
        outcome: "ok",
        requestId: "7",
      },
    ]);
    countMock.mockRejectedValueOnce(new AccessDenied("health"));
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

  it("opens with `active`, tells a change after the burst pauses for one check, at most one per interval, and heartbeats", async () => {
    countMock.mockResolvedValueOnce(counted(0, "c-0")); // the open: from now
    const s = await open({ arguments: { sectors: ["mail"], intervalSeconds: 60 } });
    expect(s.frames[0]).toEqual({ method: "notifications/events/active", params: { cursor: "c-0", truncated: false, heartbeatMs: 15_000, _meta: { "io.modelcontextprotocol/subscriptionId": 1 } } });
    // A sync lands 3 changes: seen at the first check, told at the next one, when no new change came.
    countMock.mockResolvedValue(counted(3, "c-3"));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames)).toEqual(["active"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames)).toEqual(["active", "event"]);
    expect(s.frames[1].params).toMatchObject({ name: "changes.matched", cursor: "c-3", data: { count: 3, from: "c-from" } });
    expect(countMock).toHaveBeenLastCalledWith(resolved, { cursor: "c-0", sectors: ["mail"], kinds: undefined });
    // More arrive at once: nothing before the interval has passed since the last wake-up.
    countMock.mockResolvedValue(counted(5, "c-8"));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(methods(s.frames).filter((m) => m === "event")).toHaveLength(1);
    expect(countMock).toHaveBeenLastCalledWith(resolved, { cursor: "c-3", sectors: ["mail"], kinds: undefined }); // the position held
    await vi.advanceTimersByTimeAsync(20_000);
    expect(methods(s.frames).filter((m) => m === "event")).toHaveLength(2);
    // Quiet: only heartbeats, at most every 15 s, carrying the position.
    countMock.mockResolvedValue(counted(0, "c-8"));
    const before = s.frames.length;
    await vi.advanceTimersByTimeAsync(31_000);
    const beats = s.frames.slice(before).filter((f) => f.method === "notifications/events/heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(2);
    expect(beats[0].params.cursor).toBe("c-8");
    s.abort();
    expect(await s.result).toEqual({ _meta: { "io.modelcontextprotocol/subscriptionId": 1 } });
  });

  it("a burst that never pauses is told once its first change has waited the interval", async () => {
    countMock.mockResolvedValueOnce(counted(0, "c-0"));
    const s = await open({ arguments: { intervalSeconds: 30 } });
    let n = 0;
    countMock.mockImplementation(async () => counted(++n * 10, `c-${n}`)); // new matches at every check
    await vi.advanceTimersByTimeAsync(25_000);
    expect(methods(s.frames)).not.toContain("event");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(methods(s.frames).filter((m) => m === "event")).toHaveLength(1);
    s.abort();
  });

  it("a cursor with a backlog is told at once; nothing matched moves the position; a reset says truncated", async () => {
    countMock.mockResolvedValueOnce(counted(4, "c-4"));
    const s = await open({ cursor: "c-old" });
    expect(methods(s.frames)).toEqual(["active", "event"]);
    expect(s.frames[0].params.cursor).toBe("c-from");
    countMock.mockResolvedValueOnce(counted(0, "c-9"));
    await vi.advanceTimersByTimeAsync(CHECK);
    countMock.mockResolvedValueOnce(counted(0, "c-fresh", { status: "reset", truncated: true }));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(countMock.mock.calls.at(-1)![1].cursor).toBe("c-9");
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/active", params: { cursor: "c-fresh", truncated: true } });
    s.abort();
  });

  for (const [why, denial, reason] of [
    ["revoked", new AccessDenied(undefined, "revoked"), "revoked"],
    ["rotated", new AccessDenied(undefined, "rotated"), "rotated"],
    ["expired", new AccessDenied(undefined, "expired"), "expired"],
  ] as const) {
    it(`ends at the next check when the key is ${why}: terminated (forbidden), removed, audited`, async () => {
      countMock.mockResolvedValue(counted(0, "c-0"));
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
    countMock.mockResolvedValue(counted(0, "c-0"));
    const s = await open();
    grantMock.mockResolvedValue(ctxOf("a", ["mail"], { expiresAt: new Date(Date.now() + 1_000) }));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
  });

  it("narrows when one of its named sectors is taken away, ends when the last one is", async () => {
    countMock.mockResolvedValue(counted(0, "c-0"));
    const s = await open({ arguments: { sectors: ["calendar", "mail"] } });
    resolved = ctxOf("a", ["mail"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(countMock.mock.calls.at(-1)![1].sectors).toEqual(["mail"]);
    expect(methods(s.frames)).not.toContain("terminated");
    resolved = ctxOf("a", ["home"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
    expect(audits.at(-1)).toMatchObject({ decision: "deny", denyReason: "sector" });
  });

  it("following every sector, it ends when the key has none left", async () => {
    countMock.mockResolvedValue(counted(0, "c-0"));
    const s = await open();
    resolved = ctxOf("a", []);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
  });

  it("an operator verb's sweep makes this process's streams of that key check at once, and only those", async () => {
    countMock.mockResolvedValue(counted(0, "c-0"));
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
    countMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (release = r));
      return counted(0, "c-0");
    });
    const s = await open();
    grantMock.mockRejectedValue(new AccessDenied(undefined, "revoked"));
    endAgentSessions("u-1", "a"); // while the open still reads
    release();
    await vi.advanceTimersByTimeAsync(0); // no check interval passes
    expect(methods(s.frames)).toEqual(["active", "terminated"]);
    countMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (release = r));
      return counted(0, "c-0");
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
    countMock.mockResolvedValue(counted(0, "c-0"));
    const s = await open();
    bridgeOn = false;
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(s.frames).at(-1)).toBe("terminated");
  });

  it("a database failure is said as a category and the stream goes on", async () => {
    countMock.mockResolvedValueOnce(counted(0, "c-0"));
    const s = await open();
    countMock.mockRejectedValueOnce(new Error("connection terminated unexpectedly, host 10.0.0.9"));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/error", params: { error: { code: -32603, message: "Internal error" } } });
    countMock.mockResolvedValue(counted(0, "c-1"));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(events.openStreamCount()).toBe(1);
    s.abort();
  });

  it("a remote caller without a grant to check again is refused; the operator over stdio is served", async () => {
    resolved = { userId: "u-1", agentId: "a", grantedSectors: new Set(["mail"]) };
    const refused = await open();
    expect(((await refused.result.catch((e: unknown) => e)) as ProtocolError).code).toBe(-32024);
    resolved = await resolveLocal();
    countMock.mockResolvedValue(counted(0, "c-0"));
    const local = await open();
    expect(methods(local.frames)).toEqual(["active"]);
    resolved = ctxOf("a", []);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(local.frames)).toEqual(["active"]); // no grant to lose: the operator's context stands
    expect(grantMock).not.toHaveBeenCalled();
    local.abort();
  });

  it("caps: 4 per key and 64 in the process, refused with resourceExhausted naming the limit; a key at its cap blocks no other", async () => {
    countMock.mockResolvedValue(counted(0, "c-0"));
    const held = [];
    for (let i = 0; i < 4; i++) held.push(await open({}, i));
    const fifth = await open({}, 99);
    const e5 = (await fifth.result.catch((e: unknown) => e)) as ProtocolError;
    expect(e5.code).toBe(-32025);
    expect(e5.data).toEqual({ limit: "keyStreams", max: 4 });
    resolved = ctxOf("b", ["mail"]);
    const otherKey = await open({}, 100);
    expect(methods(otherKey.frames)).toEqual(["active"]);
    for (let k = 0; events.openStreamCount() < 64; k++) {
      resolved = ctxOf(`k${k}`, ["mail"]);
      for (let i = 0; i < 4 && events.openStreamCount() < 64; i++) held.push(await open({}, 1000 + k * 10 + i));
    }
    resolved = ctxOf("fresh", ["mail"]);
    const over = await open({}, 5000);
    const e65 = (await over.result.catch((e: unknown) => e)) as ProtocolError;
    expect(e65.code).toBe(-32025);
    expect(e65.data).toEqual({ limit: "streams", max: 64 });
    // An end frees the place at once.
    held[0].abort();
    await vi.advanceTimersByTimeAsync(0);
    const after = await open({}, 5001);
    expect(methods(after.frames)).toEqual(["active"]);
  });

  it("two opens of one key at once cannot both pass the cap: the place is taken before the first read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    countMock.mockImplementation(async () => {
      await gate;
      return counted(0, "c-0");
    });
    const opens = [];
    for (let i = 0; i < 6; i++) opens.push(await open({}, i));
    release();
    await vi.advanceTimersByTimeAsync(0);
    const refused = await Promise.all(opens.slice(4).map((o) => o.result.catch((e: unknown) => (e as ProtocolError).code)));
    expect(refused).toEqual([-32025, -32025]);
    expect(events.openStreamCount()).toBe(4);
  });

  it("nothing is left behind: 200 streams opened and closed by every kind of end leave no entry and no timer", async () => {
    countMock.mockResolvedValue(counted(0, "c-0"));
    const kinds = ["client", "write", "revoke", "sector", "shutdown"] as const;
    for (let i = 0; i < 200; i++) {
      const kind = kinds[i % kinds.length];
      resolved = ctxOf(`k${i}`, ["mail"]);
      grantMock.mockImplementation(async () => resolved);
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
      } else events.endStreams(owner);
      await vi.advanceTimersByTimeAsync(0);
      await s.result.catch(() => {});
    }
    expect(events.openStreamCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const ends = audits.filter((a) => (a.args as { phase?: string }).phase === "end");
    expect(ends).toHaveLength(200);
    expect(new Set(ends.map((a) => (a.args as { reason: string }).reason))).toEqual(new Set(["client", "revoked", "sector", "shutdown"]));
  });

  it("is audited at its open and at its end, with the number of wake-ups, and nothing secret", async () => {
    countMock.mockResolvedValueOnce(counted(2, "c-2"));
    const s = await open({ cursor: "c-1", arguments: { sectors: ["mail"] } }, 42);
    s.abort();
    await s.result;
    expect(audits).toEqual([
      { userId: "u-1", agentId: "a", tool: "events_stream", sector: "mail", decision: "allow", outcome: "ok", args: { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor: "c-1", phase: "open" }, requestId: "42" },
      { userId: "u-1", agentId: "a", tool: "events_stream", sector: "mail", decision: "allow", outcome: "ok", args: { name: "changes.matched", arguments: { sectors: ["mail"] }, cursor: "c-1", phase: "end", reason: "client", events: 1 }, resultCount: 1, requestId: "42" },
    ]);
    expect(JSON.stringify(audits)).not.toContain("hash-");
  });
});
