// `connections.health` on the Events extension (events.ts) — DB-free. The handlers are driven directly; the core
// read of health is replaced by a small fake that keeps the read's own rules (src/core/health.ts: a sector it was
// answered for lists what changed after the mark, a sector it was not answered for lists the baseline, and every
// look narrows the position it hands back), positions are the fake's own names, and the clock is faked, so the
// burst rule, the narrowing, the baseline and the shared caps can be stepped through exactly. The end-to-end half,
// on the real read and the real edges, is events-health.db.test.ts.

import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ServerContext } from "@modelcontextprotocol/server";
import { AccessDenied, type AuthContext } from "../auth/index.js";
import type { HealthLook, HealthParams, HealthRead } from "../core/health.js";
import type { ChangesCount, CountChangesParams } from "../core/changes.js";
import type { HealthWord } from "../core/health-word.js";

const readMock = vi.fn<(ctx: AuthContext, p: HealthParams) => Promise<HealthRead>>();
const askMock = vi.fn<(ctx: AuthContext, p: HealthParams) => Promise<HealthLook>>();
const grantMock = vi.fn<(ref: unknown) => Promise<AuthContext>>();
vi.mock("../core/health.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/health.js")>();
  return { ...actual, readHealth: (...a: Parameters<typeof readMock>) => readMock(...a), healthChangedAfter: (...a: Parameters<typeof askMock>) => askMock(...a) };
});
// A changes stream beside them, over a record with nothing in it: enough to share the caps.
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  const empty = (p: CountChangesParams): ChangesCount => ({
    status: "ok",
    truncated: false,
    count: 0,
    more: false,
    kinds: {},
    sectors: [],
    objects: [],
    groups: [],
    first_seen_at: null,
    from: p.cursor ?? "chg-0",
    cursor: "chg-0",
  });
  return { ...actual, countChanges: async (_c: AuthContext, p: CountChangesParams) => empty(p), changesRecordedAfter: async () => false };
});
vi.mock("../auth/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/index.js")>();
  return { ...actual, resolveGrant: (r: unknown) => grantMock(r) };
});
vi.mock("./oauth-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./oauth-bridge.js")>();
  return { ...actual, bridgeTokensAcceptable: () => true };
});

const events = await import("./events.js");
type Audit = Parameters<import("./server.js").EdgeAudit>[0];

const ctxOf = (agent: string, sectors: string[]): AuthContext => ({
  userId: "u-1",
  agentId: agent,
  grantedSectors: new Set(sectors),
  grant: { id: `g-${agent}`, keyHash: `hash-${agent}` },
});

// ── The fake read: each connection's present word and its place; a position is a name the fake hands out. ──
interface Row {
  connection_id: string;
  sector: string;
  word: HealthWord;
  at: string;
  place: number;
}
let rows: Map<string, Row>;
let top = 0;
const positions = new Map<string, { mark: number; answered: string[] }>();
let named = 0;
const positionOf = (mark: number, answered: string[]): string => {
  const p = `hp-${++named}`;
  positions.set(p, { mark, answered: [...answered].sort() });
  return p;
};
/** The check records a word for a connection (a place in the order, the time now). */
const record = (id: string, sector: string, word: HealthWord): void => {
  rows.set(id, { connection_id: id, sector, word, at: new Date().toISOString(), place: ++top });
};
function followedOf(ctx: AuthContext, sectors: unknown): string[] {
  if (sectors === undefined) return [...ctx.grantedSectors].sort();
  for (const s of sectors as string[]) if (!ctx.grantedSectors.has(s)) throw new AccessDenied(s);
  return [...(sectors as string[])].sort();
}
async function fakeRead(ctx: AuthContext, p: HealthParams): Promise<HealthRead> {
  const followed = followedOf(ctx, p.sectors);
  const restart = (reset: boolean): HealthRead => ({ entries: [], baseline: [], cursor: positionOf(top, []), reset });
  if (p.cursor == null) return restart(false);
  const o = positions.get(p.cursor);
  if (!o) return restart(true);
  const answered = followed.filter((s) => o.answered.includes(s));
  const fresh = followed.filter((s) => !answered.includes(s));
  const entries = [...rows.values()]
    .filter((r) => (answered.includes(r.sector) && r.place > o.mark) || (fresh.includes(r.sector) && r.word !== "delivering" && r.word !== "removed"))
    .sort((x, y) => x.place - y.place)
    .map(({ connection_id, sector, word, at }) => ({ connection_id, sector, word, at }));
  return { entries, baseline: fresh, cursor: positionOf(Math.max(top, o.mark), followed), reset: false };
}
async function fakeAsk(ctx: AuthContext, p: HealthParams): Promise<HealthLook> {
  const followed = followedOf(ctx, p.sectors);
  const given = typeof p.cursor === "string" ? p.cursor : null;
  const o = given ? positions.get(given) : undefined;
  if (!given || !o) return { changed: true, cursor: given ?? "" };
  const covered = o.answered.filter((s) => followed.includes(s));
  const cursor = covered.length === o.answered.length ? given : positionOf(o.mark, covered);
  const changed = followed.some((s) => !covered.includes(s)) || [...rows.values()].some((r) => covered.includes(r.sector) && r.place > o.mark);
  return { changed, cursor };
}

type Handler = (params: Record<string, unknown>, ctx: ServerContext) => Promise<Record<string, unknown>>;
let audits: Audit[];
let resolved: AuthContext;
function handlers(): Map<string, Handler> {
  const map = new Map<string, Handler>();
  const ext = events.eventsExtension({
    resolveCtx: async () => resolved,
    audit: (e) => void audits.push(e),
    streamOwner: {},
  });
  ext.setup({ setRequestHandler: (name: string, _s: unknown, h: Handler) => void map.set(name, h) } as never);
  return map;
}

interface Frame {
  method: string;
  params: Record<string, unknown>;
}
function requestCtx(id: number) {
  const ac = new AbortController();
  const frames: Frame[] = [];
  const ctx = { mcpReq: { id, signal: ac.signal, notify: async (n: Frame) => void frames.push(n) } } as unknown as ServerContext;
  return { ctx, frames, abort: () => ac.abort() };
}
const methods = (frames: Frame[]) => frames.map((f) => f.method.replace("notifications/events/", ""));
type Ev = { eventId: string; name: string; timestamp: string; cursor: string; data: { connections: { connection_id: string; word: string }[]; baseline: string[] } };
const eventsOf = (frames: Frame[]) => frames.filter((f) => f.method === "notifications/events/event").map((f) => f.params as unknown as Ev);
const listed = (ev: { data: Ev["data"] }) => ev.data.connections.map((c) => [c.connection_id, c.word]);

const CHECK = 5_000;
const NAME = "connections.health";

beforeEach(() => {
  audits = [];
  rows = new Map();
  top = 0;
  positions.clear();
  resolved = ctxOf("a", ["mail", "calendar"]);
  readMock.mockReset().mockImplementation(fakeRead);
  askMock.mockReset().mockImplementation(fakeAsk);
  grantMock.mockReset().mockImplementation(async () => resolved);
  events.__resetRecentWakesForTests();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-21T09:00:00Z"));
});
afterEach(async () => {
  events.endStreams();
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  expect(events.openStreamCount()).toBe(0);
});

describe("connections.health by poll", () => {
  const poll = (params: Record<string, unknown>) => handlers().get("events/poll")!({ name: NAME, ...params }, requestCtx(7).ctx);

  // MUTATION: the start answers the baseline (or the next answer skips it) → red.
  it("a start answers nothing and owes the baseline: the next answer is it; after that only changes, each connection once, with its word now", async () => {
    record("c-mail-1", "mail", "needs_person");
    record("c-mail-2", "mail", "delivering");
    record("c-cal-1", "calendar", "stopped");
    const start = await poll({ cursor: null });
    expect(start).toEqual({ events: [], cursor: expect.any(String), truncated: false, hasMore: false, nextPollMs: 60_000 });
    const base = await poll({ cursor: start.cursor });
    expect((base.events as Ev[]).map((e) => [e.name, listed(e), e.data.baseline])).toEqual([
      [NAME, [["c-mail-1", "needs_person"], ["c-cal-1", "stopped"]], ["calendar", "mail"]],
    ]);
    // Nothing new: no event, and the answer is not a reset.
    const quiet = await poll({ cursor: base.cursor });
    expect(quiet).toMatchObject({ events: [], truncated: false, hasMore: false });
    // One connection changes twice and another once: each is listed once, with its word now, in the order recorded.
    record("c-mail-2", "mail", "stopped");
    record("c-cal-1", "calendar", "delivering");
    record("c-mail-2", "mail", "delivering");
    const later = await poll({ cursor: quiet.cursor });
    expect((later.events as Ev[]).map((e) => [listed(e), e.data.baseline])).toEqual([[[["c-cal-1", "delivering"], ["c-mail-2", "delivering"]], []]]);
  });

  // MUTATION: the event id leaves out the entries' words (or carries a position) → red.
  it("a replay of the same answer has the same event id; another answer has another; the id is hl_ and never a position", async () => {
    record("c-1", "mail", "stopped");
    const start = (await poll({ cursor: null })).cursor;
    const a = (await poll({ cursor: start })).events as Ev[];
    const b = (await poll({ cursor: start })).events as Ev[];
    expect(a[0].eventId).toMatch(/^hl_[A-Za-z0-9_-]{22}$/);
    expect(b[0].eventId).toBe(a[0].eventId);
    record("c-1", "mail", "needs_person");
    const c = (await poll({ cursor: start })).events as Ev[];
    expect(c[0].eventId).not.toBe(a[0].eventId);
    for (const p of positions.keys()) expect(a[0].eventId).not.toContain(p);
  });

  it("a position that cannot be continued: truncated, a fresh position and no event; the next answer is the baseline", async () => {
    record("c-1", "mail", "stopped");
    const r = await poll({ cursor: "not-a-position" });
    expect(r).toMatchObject({ events: [], truncated: true, hasMore: false });
    const next = await poll({ cursor: r.cursor });
    expect((next.events as Ev[])[0].data.baseline).toEqual(["calendar", "mail"]);
  });

  // MUTATION: parse the arguments after the read (or not at all) → red.
  it("the arguments are checked and bounded before anything is read, in the words changes.matched uses", async () => {
    const refusal = async (name: string, args: unknown) => {
      try {
        await handlers().get("events/poll")!({ name, arguments: args, cursor: null }, requestCtx(1).ctx);
      } catch (e) {
        return { code: (e as { code: number }).code, message: (e as Error).message };
      }
      throw new Error("not refused");
    };
    const bad: unknown[] = [
      { sectors: "mail" },
      { sectors: [] },
      { sectors: Array.from({ length: 17 }, (_, i) => `s${i}`) },
      { intervalSeconds: 9 },
      { intervalSeconds: 86_401 },
      { intervalSeconds: 1.5 },
      "mail",
      [],
    ];
    for (const args of bad) {
      const mine = await refusal(NAME, args);
      expect(mine).toEqual(await refusal("changes.matched", args));
      expect(mine.code).toBe(-32602);
    }
    const unknown = await refusal(NAME, { kinds: ["appeared"] });
    expect(unknown).toEqual({ code: -32602, message: "unknown argument: kinds (allowed: sectors, intervalSeconds)" });
    expect((await refusal("changes.matched", { bogus: 1 })).message).toMatch(/^unknown argument: bogus \(allowed: /);
    expect(readMock).not.toHaveBeenCalled();
    expect(askMock).not.toHaveBeenCalled();
    // A refused call is still audited under its caller.
    expect(audits.filter((a) => (a.args as { name?: string }).name === NAME).every((a) => a.agentId === "a" && a.outcome === "error")).toBe(true);
  });

  // MUTATION: a saved health request parsed by the changes parser → red.
  it("a saved request is parsed by its own parser, before anything is read or saved", async () => {
    for (const method of ["events/subscribe", "events/unsubscribe"]) {
      await expect(
        handlers().get(method)!({ name: NAME, arguments: { kinds: ["appeared"] }, delivery: { mode: "webhook", url: "https://agent.example.test/hook", secret: "x".repeat(32) } }, requestCtx(1).ctx),
      ).rejects.toMatchObject({ code: -32602, message: "unknown argument: kinds (allowed: sectors, intervalSeconds)" });
    }
    expect(readMock).not.toHaveBeenCalled();
    expect(JSON.stringify(audits)).not.toContain("/hook"); // the audit keeps the origin, never the path
    // MUTATION: audit the refusal before the caller is resolved (with nobody) → red.
    // Each refusal names its user and its agent, as every other refusal does.
    const refused = audits.filter((x) => x.tool === "events_subscribe" || x.tool === "events_unsubscribe");
    expect(refused.map((x) => [x.tool, x.userId, x.agentId, x.outcome])).toEqual([
      ["events_subscribe", "u-1", "a", "error"],
      ["events_unsubscribe", "u-1", "a", "error"],
    ]);
  });
});

describe("connections.health by stream", () => {
  async function open(params: Record<string, unknown> = {}, id = 1) {
    const r = requestCtx(id);
    const result = handlers().get("events/stream")!({ name: NAME, cursor: null, ...params }, r.ctx);
    result.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    return { ...r, result };
  }

  // MUTATION: no read of the baseline at the open (it waits for the burst rule) → red.
  it("a start sends `active`, then the baseline at once, as the first frame after it", async () => {
    record("c-1", "mail", "needs_person");
    record("c-2", "calendar", "delivering");
    const s = await open({ arguments: { intervalSeconds: 60 } });
    expect(methods(s.frames)).toEqual(["active", "event"]);
    expect(s.frames[0].params).toMatchObject({ truncated: false, heartbeatMs: 15_000 });
    const [base] = eventsOf(s.frames);
    expect([listed(base), base.data.baseline]).toEqual([[["c-1", "needs_person"]], ["calendar", "mail"]]);
    expect(typeof base.cursor).toBe("string"); // every event carries a cursor
    s.abort();
  });

  it("a start with nothing that is not delivering sends `active` and no event; its position still moves", async () => {
    record("c-1", "mail", "delivering");
    const s = await open();
    expect(methods(s.frames)).toEqual(["active"]);
    await vi.advanceTimersByTimeAsync(15_000);
    const beat = s.frames.find((f) => f.method === "notifications/events/heartbeat")!;
    expect(positions.get(beat.params.cursor as string)?.answered).toEqual(["calendar", "mail"]);
    s.abort();
  });

  // MUTATION: the burst rule sends at the first look (or never waits the interval) → red.
  it("a change is told at the second look, once the list has settled, and never sooner than the interval after the last wake-up", async () => {
    const s = await open({ arguments: { intervalSeconds: 60 } });
    expect(methods(s.frames)).toEqual(["active"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    record("c-1", "mail", "stopped");
    await vi.advanceTimersByTimeAsync(CHECK); // seen
    expect(eventsOf(s.frames)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(CHECK); // the same list again: told
    expect(eventsOf(s.frames).map(listed)).toEqual([[["c-1", "stopped"]]]);
    record("c-1", "mail", "delivering");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(eventsOf(s.frames)).toHaveLength(1); // within the interval: held
    await vi.advanceTimersByTimeAsync(30_000);
    expect(eventsOf(s.frames).map(listed)).toEqual([[["c-1", "stopped"]], [["c-1", "delivering"]]]);
    expect(eventsOf(s.frames)[1].data.baseline).toEqual([]);
    s.abort();
  });

  // MUTATION: the stream does not keep the position its look hands back → red.
  it("every look narrows its position: after a look without a sector, that sector given back gets the baseline only, with no step of the time it was away", async () => {
    record("c-cal-gone", "calendar", "delivering");
    record("c-cal-stops", "calendar", "delivering");
    const s = await open({ arguments: { intervalSeconds: 10 } });
    await vi.advanceTimersByTimeAsync(CHECK);
    // The person takes calendar away. The next look follows mail only, and nothing in mail changed: there is
    // nothing to tell, and the position it keeps (said in the heartbeat) is answered for mail only.
    resolved = ctxOf("a", ["mail"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    await vi.advanceTimersByTimeAsync(15_000);
    const beat = s.frames.filter((f) => f.method === "notifications/events/heartbeat").at(-1)!;
    expect(positions.get(beat.params.cursor as string)?.answered).toEqual(["mail"]);
    expect(eventsOf(s.frames)).toHaveLength(0);
    // While the key cannot see calendar: one calendar connection is removed, another stops.
    record("c-cal-gone", "calendar", "removed");
    record("c-cal-stops", "calendar", "stopped");
    await vi.advanceTimersByTimeAsync(CHECK);
    // Given back: the baseline of calendar, which lists what is not delivering now, and no removal.
    resolved = ctxOf("a", ["mail", "calendar"]);
    await vi.advanceTimersByTimeAsync(3 * CHECK);
    expect(eventsOf(s.frames).map((e) => [listed(e), e.data.baseline])).toEqual([[[["c-cal-stops", "stopped"]], ["calendar"]]]);
    s.abort();
  });

  it("a stream opened with a position that cannot be continued: `active` with truncated, then the baseline", async () => {
    record("c-1", "mail", "stopped");
    const s = await open({ cursor: "not-a-position" });
    expect(methods(s.frames)).toEqual(["active", "event"]);
    expect(s.frames[0].params.truncated).toBe(true);
    expect(eventsOf(s.frames)[0].data.baseline).toEqual(["calendar", "mail"]);
    s.abort();
  });

  it("a stream opened with its last cursor tells what changed since at once, and nothing when nothing did", async () => {
    record("c-1", "mail", "stopped");
    const first = await open();
    const kept = eventsOf(first.frames)[0].cursor;
    first.abort();
    await vi.advanceTimersByTimeAsync(0);
    events.__resetRecentWakesForTests();
    const again = await open({ cursor: kept }, 2);
    expect(methods(again.frames)).toEqual(["active"]);
    again.abort();
    await vi.advanceTimersByTimeAsync(0);
    record("c-1", "mail", "delivering");
    const third = await open({ cursor: kept }, 3);
    expect(methods(third.frames)).toEqual(["active", "event"]);
    expect(eventsOf(third.frames).map(listed)).toEqual([[["c-1", "delivering"]]]);
    third.abort();
  });

  // MUTATION: the reconnect bound shares no memory with the stream (a reconnect gets the baseline at once) → red.
  it("a client that reconnects in a loop is held to its interval: the baseline is not told again at once", async () => {
    record("c-1", "mail", "stopped");
    const first = await open({ arguments: { intervalSeconds: 60 } });
    expect(eventsOf(first.frames)).toHaveLength(1);
    first.abort();
    await vi.advanceTimersByTimeAsync(0);
    const again = await open({ arguments: { intervalSeconds: 60 } }, 2);
    expect(methods(again.frames)).toEqual(["active"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(eventsOf(again.frames)).toHaveLength(1);
    again.abort();
  });

  // MUTATION: a health stream counts in a cap of its own → red.
  it("the caps are shared with changes.matched: a key's fifth stream replaces its oldest, of either type; the registry names each one's event", async () => {
    const opened = [];
    opened.push(await open({ name: "changes.matched", arguments: {} }, 1));
    for (let i = 2; i <= 4; i++) opened.push(await open({}, i));
    expect(events.listStreams("u-1").map((v) => [v.name, v.arguments])).toEqual([
      ["changes.matched", { sectors: null, kinds: null, intervalSeconds: 60 }],
      [NAME, { sectors: null, intervalSeconds: 60 }],
      [NAME, { sectors: null, intervalSeconds: 60 }],
      [NAME, { sectors: null, intervalSeconds: 60 }],
    ]);
    const fifth = await open({ arguments: { sectors: ["mail"], intervalSeconds: 30 } }, 5);
    await vi.advanceTimersByTimeAsync(0);
    expect(opened[0].frames.at(-1)).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32025, data: { limit: "keyStreams", max: 4 } } } });
    expect(events.listStreams("u-1").map((v) => v.name)).toEqual([NAME, NAME, NAME, NAME]);
    expect(events.listStreams("u-1").at(-1)!.arguments).toEqual({ sectors: ["mail"], intervalSeconds: 30 });
    for (const s of [...opened, fifth]) s.abort();
  });

  it("ends as a changes stream ends: its only sector taken away, once, with forbidden; its key revoked", async () => {
    const s = await open({ arguments: { sectors: ["calendar"] } });
    resolved = ctxOf("a", ["mail"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(s.frames.filter((f) => f.method === "notifications/events/terminated")).toEqual([
      { method: "notifications/events/terminated", params: { error: { code: -32024, message: "access denied: calendar. none of the sectors this stream named is granted any more" }, _meta: { "io.modelcontextprotocol/subscriptionId": 1 } } },
    ]);
    await expect(s.result).resolves.toBeDefined();
    resolved = ctxOf("a", ["mail"]);
    const t = await open({}, 2);
    grantMock.mockImplementation(async () => {
      throw new AccessDenied(undefined, "revoked");
    });
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(methods(t.frames).filter((m) => m === "terminated")).toHaveLength(1);
    expect(audits.filter((a) => a.tool === "events_stream" && (a.args as { phase?: string }).phase === "end").map((a) => [a.decision, a.denyReason])).toEqual([
      ["deny", "sector"],
      ["deny", "revoked"],
    ]);
    expect(methods([...s.frames, ...t.frames])).not.toContain("gap");
  });

  it("a check that fails in passing says only a category, keeps its position, and goes on", async () => {
    record("c-1", "mail", "stopped");
    const s = await open();
    expect(eventsOf(s.frames)).toHaveLength(1);
    askMock.mockRejectedValueOnce(new Error("connection terminated: planted driver text"));
    await vi.advanceTimersByTimeAsync(CHECK);
    expect(s.frames.at(-1)).toMatchObject({ method: "notifications/events/error", params: { error: { code: -32603, message: "Internal error" } } });
    expect(JSON.stringify(s.frames)).not.toContain("planted");
    record("c-1", "mail", "delivering");
    await vi.advanceTimersByTimeAsync(80_000);
    expect(eventsOf(s.frames).map(listed)).toEqual([[["c-1", "stopped"]], [["c-1", "delivering"]]]);
    s.abort();
  });

  // MUTATION: the refusal is audited without resolving its caller → red.
  it("a stream refused for its arguments is audited under its caller, as a refused poll is, and reads nothing", async () => {
    for (const args of [{ bogus: 1 }, { intervalSeconds: 1 }]) {
      await expect(handlers().get("events/stream")!({ name: NAME, arguments: args, cursor: null }, requestCtx(1).ctx)).rejects.toMatchObject({ code: -32602 });
    }
    expect(audits.map((a) => [a.tool, a.userId, a.agentId, a.decision, a.outcome])).toEqual([
      ["events_stream", "u-1", "a", "allow", "error"],
      ["events_stream", "u-1", "a", "allow", "error"],
    ]);
    expect(readMock).not.toHaveBeenCalled();
    expect(askMock).not.toHaveBeenCalled();
    expect(events.openStreamCount()).toBe(0);
  });

  // MUTATION: the narrowed position waits for the next heartbeat (or every look writes a frame, or `active` carries
  // the position from before the baseline) → red.
  it("a look that narrows the position writes it at once; a look that leaves it as it is writes nothing", async () => {
    record("c-1", "mail", "delivering");
    const s = await open({ arguments: { intervalSeconds: 10 } });
    // Two looks, nothing narrowed and nothing to tell: no frame after `active`, which carries the position kept.
    await vi.advanceTimersByTimeAsync(2 * CHECK);
    expect(methods(s.frames)).toEqual(["active"]);
    expect(positions.get(s.frames[0].params.cursor as string)?.answered).toEqual(["calendar", "mail"]);
    // Calendar is taken away, and the stream looks at once (as after endAgentSessions), well before its heartbeat.
    resolved = ctxOf("a", ["mail"]);
    events.recheckAgentStreams("u-1", "a");
    await vi.advanceTimersByTimeAsync(0);
    expect(methods(s.frames)).toEqual(["active", "heartbeat"]);
    expect(positions.get(s.frames[1].params.cursor as string)?.answered).toEqual(["mail"]);
    // Looks that keep that position write nothing more.
    await vi.advanceTimersByTimeAsync(2 * CHECK);
    expect(methods(s.frames)).toEqual(["active", "heartbeat"]);
    s.abort();
  });

  // MUTATION: the open's baseline, a look, or the read after a look follows every granted sector instead of the
  // named ones → red.
  it("a stream that names its sectors keeps to them at every look: another granted sector is never told, before the open or after", async () => {
    record("c-cal-before", "calendar", "stopped");
    const s = await open({ arguments: { sectors: ["mail"], intervalSeconds: 10 } });
    expect(methods(s.frames)).toEqual(["active"]);
    await vi.advanceTimersByTimeAsync(CHECK);
    const reads = readMock.mock.calls.length;
    record("c-cal-after", "calendar", "needs_person");
    await vi.advanceTimersByTimeAsync(3 * CHECK);
    // Nothing told, the position never moved (every frame carries the cursor of `active`), and nothing read: each
    // look asked only about mail, which did not change.
    expect(eventsOf(s.frames)).toEqual([]);
    expect(new Set(s.frames.map((f) => f.params.cursor))).toEqual(new Set([s.frames[0].params.cursor]));
    expect(readMock.mock.calls.length).toBe(reads);
    // Not vacuous: a step of the named sector is told, alone, and as no baseline.
    record("c-mail", "mail", "stopped");
    await vi.advanceTimersByTimeAsync(3 * CHECK);
    expect(eventsOf(s.frames).map((e) => [listed(e), e.data.baseline])).toEqual([[[["c-mail", "stopped"]], []]]);
    s.abort();
  });
});

describe("what an agent reads about connections.health", () => {
  // MUTATION: a second rule for asking the person, or a sentence of these left out → red.
  it("names the six words, follows describe_context's one rule for asking the person and states no second one, and says what the baseline, the cursor, a missing payload and silence mean", async () => {
    const { HEALTH_WORDS } = await import("../core/health-word.js");
    const d = events.HEALTH_EVENT_DESCRIPTION;
    for (const w of HEALTH_WORDS) expect(d).toContain(`${w} (`);
    expect(d).toContain("needs_person (Postern knows of something that only the person can fix; it does not say whether data still arrives");
    expect(d).toContain("follow describe_context's rule for asking the person");
    expect(d).not.toMatch(/must act|ask (them|the person) to/);
    expect(d).toContain("carries no names, accounts, providers or errors");
    expect(d).toContain("A start owes you the baseline for the sectors you follow");
    // A start whose sectors all deliver gets no wake-up: the text says so, and does not promise one.
    expect(d).toContain("when every one is delivering, no wake-up is sent for it");
    expect(d).not.toContain("The first wake-up after you start");
    expect(d).toContain("a sector given back to your key after a look without it");
    expect(d).toContain("Keep the `cursor` of your last poll answer or stream frame, and give it back");
    expect(d).toContain("A wake-up without data: call describe_context");
    expect(d).toMatch(/Silence means that nothing changed only up to a bound: .*own cadence and retries.*five minutes down.*within about a minute.*your interval.*only after two days/);
    expect(d).toContain("Postern cannot tell you that Postern itself stopped: watch your poll or your stream fail");
    // MUTATION: leave out the clause for an agent told only by callback → red.
    expect(d).toContain("Told only through a callback address, you get no such sign: poll now and then, or read describe_context, to check.");
    // The sentence on silence, once, at the end of the two texts that tell of changes.
    const { GET_CHANGES_DESCRIPTION } = await import("./server.js");
    for (const t of [events.WAKE_EVENT_DESCRIPTION, GET_CHANGES_DESCRIPTION]) {
      expect(t.endsWith(` ${events.SILENCE_SENTENCE}`)).toBe(true);
      expect(t.split(events.SILENCE_SENTENCE)).toHaveLength(2);
    }
    // True for a client of an older revision too, which cannot ask for an event: describe_context first.
    expect(events.SILENCE_SENTENCE).toBe("No change can mean that a source stopped delivering: read describe_context, or ask for connections.health where your client can, before you trust silence.");
  });

  // MUTATION: the rule stated on error.needs_person and action_required alone (a dead bank link is not a case of it),
  // or stated twice → red.
  it("describe_context states the one rule for asking the person on health_word, once, and a dead bank link is a case of it", async () => {
    // What a client receives (the pin, which server.published.test.ts keeps equal to what is served).
    const pinned = JSON.parse(readFileSync(new URL("./published-tools.json", import.meta.url), "utf8")) as { toolsList: { tools: { name: string; description: string }[] } };
    const d = pinned.toolsList.tools.find((t) => t.name === "describe_context")!.description;
    expect(d.split("THE RULE for asking the person")).toHaveLength(2);
    expect(d).toContain("ask them to act only when health_word is 'needs_person'");
    expect(d).toContain("whenever error.needs_person is true or health.status is 'action_required', 'dead' or 'removed'");
    expect(d).toContain("When health_word is null, error.needs_person decides");
    expect(d).toContain("Otherwise Postern does not know that the person must act, so do not tell them they must; if alarm is true, tell them the source has not synced since that time");
    // What the rule says the word is, the one derivation says too: a bank link that needs re-consent or is dead,
    // and a tuple that asks the person, are `needs_person`, unless the person paused the connection.
    const { healthWordOf, itemStanding } = await import("../core/health-word.js");
    const facts = (o: Partial<Parameters<typeof healthWordOf>[0]>) => ({ removed: false, paused: false, tone: "calm" as const, loud: null, failureBoundMs: null, silent: false, finance: null, ...o });
    const now = new Date();
    for (const item of ["action_required", "dead"]) {
      expect(healthWordOf(facts({ finance: itemStanding("plaid", item) }), now), item).toBe("needs_person");
      expect(healthWordOf(facts({ finance: itemStanding("plaid", item), paused: true }), now), `${item}, paused`).toBe("paused");
    }
    expect(healthWordOf(facts({ tone: "person" }), now)).toBe("needs_person");
    // The texts that send an agent to the rule state no second one; describe_context names the event, once.
    expect(events.HEALTH_EVENT_DESCRIPTION).toContain("follow describe_context's rule for asking the person");
    expect(d.split("connections.health")).toHaveLength(2);
    expect(d).toContain("where your client can, ask for the event connections.health to be told when this word changes");
  });
});
