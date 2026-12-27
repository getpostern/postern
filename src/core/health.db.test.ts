// The record of each connection's health word, the check that writes it, and the one read that every way of
// telling maps onto (ADR 0047; design note docs/specs/when-a-source-goes-quiet.design.md, sections 3 to 6),
// against a real Postgres (gated on DATABASE_URL, a *_test database). All data is invented.
//
// The check reads every connector of the database, so its `derive` here judges only this file's users and throws
// for every other row (a row it cannot judge is left as it is), and this file is the only one that runs the check.
// The words are scripted per connection: the one function that decides them in production
// (src/core/health-word.ts) has its own table, and the adapter from a row to its facts comes with part 1.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "../auth/index.js";
import type { HealthWord } from "./health-word.js";
import type { HealthRow } from "../wake/health-check.js";

const HAS_DB = !!process.env.DATABASE_URL;
const U1 = "00000000-0000-0000-0000-0000000048b1";
const U2 = "00000000-0000-0000-0000-0000000048b2";
const MINE = new Set([U1, U2]);
const all = (userId: string, sectors = ["finance", "mail", "calendar", "home"]): AuthContext => ({
  userId,
  agentId: "health-db-test",
  grantedSectors: new Set(sectors),
});

/** The word each of this file's connections has now; a connection not scripted reads from its status. */
const script = new Map<string, HealthWord>();
/** Every `now` a derive was given. */
const seen: Date[] = [];
let throwFor: string | null = null;
function derive(row: HealthRow, now: Date): HealthWord {
  if (!MINE.has(row.user_id)) throw new Error("not this file's connection");
  if (row.id === throwFor) throw new Error("this row cannot be judged");
  seen.push(now);
  if (row.status === "revoked") return "removed";
  if (row.status === "paused") return "paused";
  return script.get(row.id) ?? "delivering";
}

let pool: typeof import("../db.js").pool;
let health: typeof import("./health.js");
let check: typeof import("../wake/health-check.js");
const run = (opts: { hold?: boolean; prune?: boolean } = {}) => check.checkHealth({ derive, ...opts });

async function connector(userId: string, sector: string, status = "active"): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, status, external_item_id) values ($1, 'hl-test', 'static_token', 'active', $2) returning id`,
    [userId, randomUUID()],
  );
  const r = await pool.query(`insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, 'hl-test', $4) returning id`, [
    userId,
    cred.rows[0].id,
    sector,
    status,
  ]);
  return r.rows[0].id as string;
}

const stored = async (id: string) =>
  (await pool.query<{ word: string; place: string | null; since: Date }>(`select word, place::text as place, since from connection_health where connection_id = $1`, [id])).rows[0];

/** Read from a fresh start through the baseline, and return the position after it. */
async function settled(ctx: AuthContext, sectors?: string[]): Promise<string> {
  const start = await health.readHealth(ctx, { cursor: null, sectors });
  return (await health.readHealth(ctx, { cursor: start.cursor, sectors })).cursor;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  health = await import("./health.js");
  check = await import("../wake/health-check.js");
  for (const u of MINE) await pool.query(`insert into users (id, label) values ($1, 'health-db-test') on conflict (id) do nothing`, [u]);
});

beforeEach(async () => {
  if (!HAS_DB) return;
  script.clear();
  seen.length = 0;
  throwFor = null;
  check.__beforeHealthWriteForTests(null);
  check.__beforeHealthCommitForTests(null);
  // Every test starts from no connection of this file, and the record of earlier tests' rows already written.
  await pool.query(`delete from provider_credentials where user_id = any($1)`, [[...MINE]]);
  await run();
  await pool.query(`delete from connection_health where user_id = any($1)`, [[...MINE]]);
  await pool.query(`delete from connection_health_horizons where user_id = any($1)`, [[...MINE]]);
});

afterEach(() => vi.useRealTimers());

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from provider_credentials where user_id = any($1)`, [[...MINE]]);
  await pool.query(`delete from connection_health where user_id = any($1)`, [[...MINE]]);
});

// Review B1: checkHealth itself applies the hold of a connection not heard since a wake (the loop's test,
// src/wake/wake-fair.test.ts, runs the same rule over rows in memory). MUTATION: leave `wakeHeld` out of the
// wordToRecord call in checkHealth → red.
describe.skipIf(!HAS_DB)("after a wake, the check holds a connection that was not heard since", () => {
  it("holds its word for the worse, and records it once WAKE_HOLD_MAX_MS have passed", async () => {
    const { WAKE_HOLD_MAX_MS } = await import("../sync/resume.js");
    const fine = await connector(U1, "mail");
    await run();
    expect((await stored(fine)).word).toBe("delivering");
    script.set(fine, "stopped");

    const recent = new check.WakeMemory();
    recent.noteWake(Date.now() - 60_000);
    await check.checkHealth({ derive, wake: recent, wallNow: Date.now() });
    expect((await stored(fine)).word).toBe("delivering");

    const long = new check.WakeMemory();
    long.noteWake(Date.now() - WAKE_HOLD_MAX_MS - 60_000);
    await check.checkHealth({ derive, wake: long, wallNow: Date.now() });
    expect((await stored(fine)).word).toBe("stopped");
  });
});

describe.skipIf(!HAS_DB)("the check writes each connection's present word", () => {
  // Mutation: a connection first seen calm gets a place → a new healthy connection is told.
  it("first seen: delivering and removed get no place; any other word gets one; an idle check writes nothing", async () => {
    const fine = await connector(U1, "mail");
    const paused = await connector(U1, "calendar", "paused");
    const gone = await connector(U1, "finance", "revoked");
    const first = await run();
    expect(first.ran).toBe(true);
    expect((await stored(fine)).word).toBe("delivering");
    expect((await stored(fine)).place).toBeNull();
    expect((await stored(paused)).word).toBe("paused");
    expect((await stored(paused)).place).not.toBeNull();
    expect((await stored(gone)).word).toBe("removed");
    expect((await stored(gone)).place).toBeNull();
    // Mutation: write every row at every check → an idle check writes, and every word moves in the order.
    const idle = await run();
    expect(idle).toEqual({ ran: true, written: 0, pruned: 0 });
  });

  it("a changed word gets a new place, later than every place before it, and the database's time", async () => {
    const a = await connector(U1, "mail");
    const b = await connector(U1, "home");
    await run();
    script.set(a, "stopped");
    await run();
    const p1 = BigInt((await stored(a)).place!);
    script.set(b, "needs_person");
    script.set(a, "delivering");
    await run();
    const pa = BigInt((await stored(a)).place!);
    const pb = BigInt((await stored(b)).place!);
    expect(pa > p1 && pb > p1).toBe(true);
    const at = (await stored(a)).since.getTime();
    const db = (await pool.query<{ now: Date }>(`select now()`)).rows[0].now.getTime();
    expect(Math.abs(db - at)).toBeLessThan(60_000);
  });

  // Mutation: compare by since as well as by word → a held credential's daily attempt is announced every day.
  it("the same word again is not a change, whatever else moved on the row", async () => {
    const a = await connector(U1, "mail");
    script.set(a, "needs_person");
    await run();
    const before = await stored(a);
    await pool.query(`update connectors set last_error_at = now(), refused_at = now() where id = $1`, [a]); // the daily attempt re-stamps
    expect((await run()).written).toBe(0);
    expect(await stored(a)).toEqual(before);
  });

  // Mutation: a deleted connector's row is dropped, or left as it was → an agent that was away never hears of the removal.
  it("a deleted connector is removed, with a place; its row stays", async () => {
    const a = await connector(U1, "mail");
    await run();
    await pool.query(`delete from connectors where id = $1`, [a]);
    await run();
    const s = await stored(a);
    expect(s.word).toBe("removed");
    expect(s.place).not.toBeNull();
    expect((await run()).written).toBe(0);
  });

  it("a revoked connection that is connected again with the same id is told both ways", async () => {
    const a = await connector(U1, "mail");
    await run();
    await pool.query(`update connectors set status = 'revoked' where id = $1`, [a]);
    await run();
    const removed = await stored(a);
    expect(removed.word).toBe("removed");
    await pool.query(`update connectors set status = 'active' where id = $1`, [a]);
    await run();
    const back = await stored(a);
    expect(back.word).toBe("delivering");
    expect(BigInt(back.place!) > BigInt(removed.place!)).toBe(true);
  });

  // Mutation: the start hold is ignored, or holds every word, or holds a return to delivering.
  it("the start hold: a word that time alone can begin waits; a word a write began, and a return, do not", async () => {
    const late = await connector(U1, "mail");
    const refused = await connector(U1, "calendar");
    const healed = await connector(U1, "home");
    const fresh = await connector(U1, "finance");
    script.set(healed, "stopped");
    await run();
    script.set(late, "stopped");
    script.set(refused, "needs_person");
    script.set(healed, "delivering");
    await run({ hold: true });
    expect((await stored(late)).word).toBe("delivering");
    expect((await stored(refused)).word).toBe("needs_person");
    expect((await stored(healed)).word).toBe("delivering");
    script.set(fresh, "quiet");
    await pool.query(`delete from connection_health where connection_id = $1`, [fresh]); // seen for the first time now
    await run({ hold: true });
    expect(await stored(fresh)).toBeUndefined();
    await run({ hold: false });
    expect((await stored(late)).word).toBe("stopped");
    expect((await stored(fresh)).word).toBe("quiet");
  });

  // Mutation: the lock is a session lock left on the pool, or none → two checks write at once.
  it("one process checks at a time; the other skips", async () => {
    const a = await connector(U1, "mail");
    await run();
    script.set(a, "stopped");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const entered = new Promise<void>((r) => (inside = r));
    check.__beforeHealthWriteForTests(async () => {
      inside();
      await held;
    });
    const first = run();
    await entered;
    check.__beforeHealthWriteForTests(null);
    expect((await run()).ran).toBe(false);
    release();
    expect((await first).written).toBe(1);
    expect((await run()).ran).toBe(true);
  });

  it("a check that fails part way holds nothing: the next one runs, and nothing of the failed one was written", async () => {
    const a = await connector(U1, "mail");
    await run();
    script.set(a, "stopped");
    check.__beforeHealthWriteForTests(async () => {
      throw new Error("the process stopped here");
    });
    await expect(run()).rejects.toThrow("the process stopped here");
    check.__beforeHealthWriteForTests(null);
    expect((await stored(a)).word).toBe("delivering");
    const next = await run();
    expect(next.ran).toBe(true);
    expect((await stored(a)).word).toBe("stopped");
  });

  it("a connection that cannot be judged is left as it is; the others are written", async () => {
    const a = await connector(U1, "mail");
    const b = await connector(U1, "home");
    await run();
    script.set(a, "stopped");
    script.set(b, "stopped");
    throwFor = a;
    await run();
    expect((await stored(a)).word).toBe("delivering");
    expect((await stored(b)).word).toBe("stopped");
  });

  // Mutation: the prune takes rows whose connector still exists, or leaves the horizon where it was.
  // Mutation: the prune moves one horizon for every user and sector, or none.
  it("the prune: a removed connection's row goes after its bound, and the horizon of its own user and sector moves past it", async () => {
    const old = await connector(U1, "mail");
    const young = await connector(U1, "home");
    const revoked = await connector(U1, "calendar");
    await run();
    await pool.query(`delete from connectors where id = any($1)`, [[old, young]]);
    await pool.query(`update connectors set status = 'revoked' where id = $1`, [revoked]);
    await run();
    const placeOld = BigInt((await stored(old)).place!);
    await pool.query(`update connection_health set since = now() - interval '31 days' where connection_id = any($1)`, [[old, revoked]]);
    await pool.query(`update connection_health set since = now() - interval '29 days' where connection_id = $1`, [young]);
    expect((await run({ prune: false })).pruned).toBe(0);
    const p = await run({ prune: true });
    expect(p.pruned).toBe(1);
    expect(await stored(old)).toBeUndefined();
    expect((await stored(young)).word).toBe("removed");
    expect((await stored(revoked)).word).toBe("removed"); // its connector row is still there
    const horizons = (await pool.query(`select sector, place::text as p from connection_health_horizons where user_id = $1 order by sector`, [U1])).rows;
    expect(horizons.map((h) => h.sector)).toEqual(["mail"]); // only the sector of the row that went
    expect(BigInt(horizons[0].p) >= placeOld).toBe(true);
    expect((await pool.query(`select count(*)::int as n from connection_health_horizons where user_id = $1`, [U2])).rows[0].n).toBe(0);
  });

  // Mutation: the check's transaction sets no bound of its own on the server.
  it("a check frozen inside its transaction loses its session within the bound, and the next check runs", async () => {
    const a = await connector(U1, "mail");
    await run();
    script.set(a, "stopped");
    check.__setCheckBoundForTests(400);
    let release!: () => void;
    const frozen = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const entered = new Promise<void>((r) => (inside = r));
    check.__beforeHealthWriteForTests(async () => {
      inside();
      await frozen; // the process stops answering while it holds the lock
    });
    try {
      const first = run().then(
        () => "committed",
        () => "ended by the server",
      );
      await entered;
      check.__beforeHealthWriteForTests(null);
      let other = await run();
      for (let i = 0; i < 100 && !other.ran; i++) {
        await new Promise((r) => setTimeout(r, 50));
        other = await run();
      }
      expect(other.ran).toBe(true); // another check got the lock while the first was still frozen
      expect((await stored(a)).word).toBe("stopped");
      release();
      expect(await first).toBe("ended by the server");
    } finally {
      release();
      check.__setCheckBoundForTests(null);
    }
  });

  // Mutation: the loop's first check waits a full period, or its stop does not wait for the check in hand.
  it("the loop checks at once when it starts, and its stop waits for the check in hand", async () => {
    const a = await connector(U1, "mail");
    script.set(a, "stopped");
    const stop = check.startHealthCheck({ derive, everyMs: 3_600_000, holdMs: 0 });
    await vi.waitFor(async () => expect((await stored(a))?.word).toBe("stopped"), { timeout: 10_000, interval: 20 });
    await stop();
  });

  // Mutation: the check judges on the process clock.
  it("judges on the database's clock", async () => {
    await connector(U1, "mail");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 3 * 86_400_000));
    await run();
    vi.useRealTimers();
    const db = (await pool.query<{ now: Date }>(`select now()`)).rows[0].now.getTime();
    expect(seen.length).toBeGreaterThan(0);
    for (const d of seen) expect(Math.abs(db - d.getTime())).toBeLessThan(60_000);
  });
});

describe.skipIf(!HAS_DB)("the read from a position", () => {
  it("a start says nothing and owes the baseline: then every connection that is not delivering, and no removal", async () => {
    const ok = await connector(U1, "mail");
    const stopped = await connector(U1, "mail");
    const paused = await connector(U1, "calendar", "paused");
    const gone = await connector(U1, "home");
    const healed = await connector(U1, "finance");
    script.set(healed, "stopped");
    await run();
    script.set(stopped, "stopped");
    script.set(healed, "delivering"); // delivering again, with a place in the order
    await pool.query(`delete from connectors where id = $1`, [gone]);
    await run();
    expect((await stored(healed)).place).not.toBeNull();
    const ctx = all(U1);
    const start = await health.readHealth(ctx, { cursor: null });
    expect(start.entries).toEqual([]);
    expect(start.reset).toBe(false);
    expect(start.cursor).toHaveLength(health.HEALTH_CURSOR_CHARS);
    const base = await health.readHealth(ctx, { cursor: start.cursor });
    expect(base.baseline).toEqual(["calendar", "finance", "home", "mail"]);
    expect(base.entries.map((e) => e.connection_id).sort()).toEqual([stopped, paused].sort());
    expect(base.entries.some((e) => [ok, gone, healed].includes(e.connection_id))).toBe(false);
    const after = await health.readHealth(ctx, { cursor: base.cursor });
    expect(after).toMatchObject({ entries: [], baseline: [], reset: false });
  });

  it("after the baseline: every connection whose word changed after the mark, whatever the word, once", async () => {
    const a = await connector(U1, "mail");
    const b = await connector(U1, "home");
    await run();
    script.set(a, "stopped");
    await run();
    const ctx = all(U1);
    let cursor = await settled(ctx);
    script.set(a, "needs_person");
    await run();
    script.set(a, "delivering");
    await pool.query(`delete from connectors where id = $1`, [b]);
    await run();
    const r = await health.readHealth(ctx, { cursor });
    expect(r.baseline).toEqual([]);
    expect(r.entries.map((e) => [e.connection_id, e.word]).sort()).toEqual(
      [
        [a, "delivering"],
        [b, "removed"],
      ].sort(),
    );
    cursor = r.cursor;
    expect((await health.readHealth(ctx, { cursor })).entries).toEqual([]);
  });

  // Mutation: an entry carries the place → an id or a body tells the order of every user's changes.
  it("an entry carries exactly its id, sector, word and the time the word was recorded", async () => {
    const a = await connector(U1, "mail");
    script.set(a, "stopped");
    await run();
    const ctx = all(U1);
    const base = await health.readHealth(ctx, { cursor: (await health.readHealth(ctx, { cursor: null })).cursor });
    expect(base.entries).toHaveLength(1);
    const e = base.entries[0];
    expect(Object.keys(e).sort()).toEqual(["at", "connection_id", "sector", "word"]);
    expect(e).toMatchObject({ connection_id: a, sector: "mail", word: "stopped" });
    expect(new Date(e.at).getTime()).toBe((await stored(a)).since.getTime());
  });

  // Mutation: the read is not scoped to the user, or not to the sectors followed.
  it("never another user's connections, never a sector the key does not hold; another sector moves nothing", async () => {
    const mine = await connector(U1, "mail");
    const cal = await connector(U1, "calendar");
    const theirs = await connector(U2, "mail");
    await run();
    const mailOnly = all(U1, ["mail"]);
    const cursor = await settled(mailOnly);
    script.set(theirs, "stopped");
    script.set(cal, "stopped");
    await run();
    const r = await health.readHealth(mailOnly, { cursor });
    expect(r.entries).toEqual([]);
    script.set(mine, "stopped");
    await run();
    const r2 = await health.readHealth(mailOnly, { cursor });
    expect(r2.entries.map((e) => e.connection_id)).toEqual([mine]);
    const theirsRead = await health.readHealth(all(U2), { cursor: (await health.readHealth(all(U2), { cursor: null })).cursor });
    expect(theirsRead.entries.map((e) => e.connection_id)).toEqual([theirs]);
  });

  // ADR 0047 decision 8, its first half. Mutation: a look that does not narrow its position (the read gives back the
  // sectors it was answered for, or the cheap question gives back the old position) → the steps of the gap are read.
  for (const look of ["a read", "the cheap question"] as const) {
    it(`a sector given back after a look without it (${look}) gets the baseline only, not the steps of the time it was away`, async () => {
      await connector(U1, "mail");
      const calGone = await connector(U1, "calendar");
      const calStopped = await connector(U1, "calendar");
      await run();
      const both = all(U1, ["mail", "calendar"]);
      const held = await settled(both); // answered for mail and calendar
      // Calendar is taken away, and the key looks without it.
      const mailOnly = all(U1, ["mail"]);
      const after =
        look === "a read" ? (await health.readHealth(mailOnly, { cursor: held })).cursor : (await health.healthChangedAfter(mailOnly, { cursor: held })).cursor;
      expect(health.decodeHealthCursor(after, U1)!.answered).toEqual(["mail"]);
      // While the key cannot see calendar: one calendar connection is removed, another stops.
      await pool.query(`delete from connectors where id = $1`, [calGone]);
      script.set(calStopped, "stopped");
      await run();
      const back = await health.readHealth(both, { cursor: after }); // calendar given back
      expect(back.baseline).toEqual(["calendar"]);
      expect(back.entries.map((e) => [e.connection_id, e.word])).toEqual([[calStopped, "stopped"]]);
    });
  }

  // ADR 0047 decision 8, its second half, pinned as it is: nothing records when a key lost a sector, so a position
  // held across that time with no look in between reads that sector from its mark, as a get_changes position does.
  it("a position held across the time a sector was away, with no look in between, reads that sector's words from its mark", async () => {
    await connector(U1, "mail");
    const calGone = await connector(U1, "calendar");
    const calStopped = await connector(U1, "calendar");
    await run();
    const both = all(U1, ["mail", "calendar"]);
    const held = await settled(both);
    await pool.query(`delete from connectors where id = $1`, [calGone]);
    script.set(calStopped, "stopped");
    await run();
    const back = await health.readHealth(both, { cursor: held });
    expect(back.baseline).toEqual([]);
    expect(back.entries.map((e) => [e.connection_id, e.word]).sort()).toEqual(
      [
        [calGone, "removed"],
        [calStopped, "stopped"],
      ].sort(),
    );
  });

  it("a sector taken away is not read, and is a baseline again when it comes back", async () => {
    const cal = await connector(U1, "calendar");
    script.set(cal, "stopped");
    await run();
    const both = all(U1, ["mail", "calendar"]);
    const cursor = await settled(both);
    const away = await health.readHealth(all(U1, ["mail"]), { cursor });
    expect(away.entries).toEqual([]);
    const again = await health.readHealth(both, { cursor: away.cursor });
    expect(again.baseline).toEqual(["calendar"]);
    expect(again.entries.map((e) => e.connection_id)).toEqual([cal]);
  });

  // Mutation: each reset check dropped in turn (another user, the seal, the generation, the sequence, the horizon).
  it("a position that cannot be continued is a reset: nothing listed, and the baseline next", async () => {
    const a = await connector(U1, "mail");
    script.set(a, "stopped");
    await run();
    const ctx = all(U1);
    const good = await settled(ctx);
    const gen = (await pool.query(`select generation::text as g from change_log_meta where id = 1`)).rows[0].g as string;
    const handed = (await pool.query(`select last_value::text as v from connection_health_place`)).rows[0].v as string;
    const bad = [
      ["another user's", await settled(all(U2))],
      ["tampered", good.slice(0, -2) + (good.endsWith("AA") ? "BA" : "AA")],
      ["another generation", health.encodeHealthCursor({ ...health.decodeHealthCursor(good, U1)!, generation: randomUUID() }, U1)],
      ["ahead of every place", health.encodeHealthCursor({ generation: gen, mark: (BigInt(handed) + 1000n).toString(), answered: ["mail"] }, U1)],
    ] as const;
    for (const [what, cursor] of bad) {
      const r = await health.readHealth(ctx, { cursor });
      expect({ what, reset: r.reset, entries: r.entries }).toEqual({ what, reset: true, entries: [] });
      const next = await health.readHealth(ctx, { cursor: r.cursor });
      expect({ what, baseline: next.baseline.includes("mail") }).toEqual({ what, baseline: true });
      expect((await health.healthChangedAfter(ctx, { cursor })).changed).toBe(true);
    }
    // Below the horizon of its own user and sector: a removal it may have missed was pruned. A mark that has seen
    // every place, below a horizon moved past it: only the horizon says "too old".
    const old = health.encodeHealthCursor({ generation: gen, mark: handed, answered: ["mail"] }, U1);
    const mailOnly = all(U1, ["mail"]); // it owes no baseline: only the horizon can say there is something to tell
    const past = (BigInt(handed) + 5n).toString();
    await pool.query(`insert into connection_health_horizons (user_id, sector, place) values ($1, 'mail', $2)`, [U1, past]);
    expect((await health.readHealth(mailOnly, { cursor: old })).reset).toBe(true);
    expect((await health.healthChangedAfter(mailOnly, { cursor: old })).changed).toBe(true);
  });

  // Mutation: the mark taken from the sequence's last value → a word written by a check that has not committed
  // yet is behind the mark when it commits, and is never told.
  it("a read while a check is writing takes a mark before that check's places: nothing it writes is lost", async () => {
    const a = await connector(U1, "mail");
    await run();
    const ctx = all(U1);
    const cursor = await settled(ctx);
    script.set(a, "stopped");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const written = new Promise<void>((r) => (inside = r));
    check.__beforeHealthCommitForTests(async () => {
      inside();
      await held;
    });
    const writing = run();
    await written;
    check.__beforeHealthCommitForTests(null);
    const during = await health.readHealth(ctx, { cursor });
    expect(during.entries).toEqual([]);
    release();
    await writing;
    const after = await health.readHealth(ctx, { cursor: during.cursor });
    expect(after.entries.map((e) => [e.connection_id, e.word])).toEqual([[a, "stopped"]]);
  });

  // S1. Mutation: one horizon for every user and sector, or "too old" read from every sector of the user.
  it("another sector's or another user's removal, once pruned, changes no answer, no reset and no cheap question", async () => {
    await connector(U1, "mail");
    const cal = await connector(U1, "calendar");
    const theirs = await connector(U2, "mail");
    await run();
    const mailOnly = all(U1, ["mail"]);
    const stash = [await settled(mailOnly), await settled(mailOnly)];
    const observe = async (cursor: string) => {
      const r = await health.readHealth(mailOnly, { cursor });
      return { reset: r.reset, entries: r.entries, baseline: r.baseline, changed: (await health.healthChangedAfter(mailOnly, { cursor })).changed };
    };
    const before = await Promise.all(stash.map(observe));
    expect(before.every((o) => !o.reset && !o.changed)).toBe(true);
    await pool.query(`delete from connectors where id = any($1)`, [[cal, theirs]]);
    await run();
    stash.push(await settled(mailOnly));
    await pool.query(`update connection_health set since = now() - interval '31 days' where connection_id = any($1)`, [[cal, theirs]]);
    expect((await run({ prune: true })).pruned).toBe(2);
    const after = await Promise.all(stash.map(observe));
    expect(after).toEqual([...before, before[0]]);
  });

  // Mutation: entries ordered by anything but their place.
  it("entries come in the order their words were recorded", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await connector(U1, "mail"));
    await run();
    const ctx = all(U1, ["mail"]);
    const cursor = await settled(ctx);
    // One change per check, in an order that is not the order of the ids.
    const order = [...ids].sort().reverse();
    for (const id of order) {
      script.set(id, "stopped");
      await run();
    }
    expect((await health.readHealth(ctx, { cursor })).entries.map((e) => e.connection_id)).toEqual(order);
  });

  // Mutation: a start or a reset hands out a mark other than the newest committed place (0, or the sequence's
  // last value). The next answer is a baseline either way, so only the sealed position shows it.
  it("a start and a reset hand out the newest committed place as their mark", async () => {
    const a = await connector(U1, "mail");
    script.set(a, "stopped");
    await run();
    const top = (await pool.query(`select max(place)::text as p from connection_health`)).rows[0].p as string;
    const ctx = all(U1, ["mail"]);
    const start = await health.readHealth(ctx, { cursor: null });
    expect(health.decodeHealthCursor(start.cursor, U1)).toMatchObject({ mark: top, answered: [] });
    const reset = await health.readHealth(ctx, { cursor: "x".repeat(health.HEALTH_CURSOR_CHARS) });
    expect(reset.reset).toBe(true);
    expect(health.decodeHealthCursor(reset.cursor, U1)).toMatchObject({ mark: top, answered: [] });
  });

  // Mutation: the mark handed out is not floored at the caller's own horizons → every position of a user whose
  // removed row held the newest place is too old the moment it is handed out, for ever.
  it("a position handed out is never below a horizon of its own followed sectors", async () => {
    const a = await connector(U1, "mail");
    const b = await connector(U1, "mail");
    script.set(a, "stopped");
    await run();
    await pool.query(`delete from connectors where id = $1`, [b]); // its removal holds the newest place
    await run();
    await pool.query(`update connection_health set since = now() - interval '31 days' where connection_id = $1`, [b]);
    expect((await run({ prune: true })).pruned).toBe(1);
    const horizon = BigInt((await pool.query(`select place::text as p from connection_health_horizons where user_id = $1 and sector = 'mail'`, [U1])).rows[0].p);
    const top = BigInt((await pool.query(`select max(place)::text as p from connection_health`)).rows[0].p as string);
    expect(top < horizon).toBe(true); // the row that held the newest place is gone
    const ctx = all(U1, ["mail"]);
    const settledAt = await settled(ctx);
    expect(BigInt(health.decodeHealthCursor(settledAt, U1)!.mark) >= horizon).toBe(true);
    expect((await health.readHealth(ctx, { cursor: settledAt })).reset).toBe(false);
  });

  // Mutation: the sectors list is walked before it is bounded.
  it("bounds the sectors list itself, before any statement", async () => {
    const { capturing } = await import("../test-support/plans.js");
    const ctx = all(U1, ["mail"]);
    const many = Array.from({ length: health.MAX_SECTORS + 1 }, () => "mail");
    const { sent } = await capturing(pool, () => health.readHealth(ctx, { sectors: many }).catch((e: Error) => e), () => true);
    expect(sent).toEqual([]);
    await expect(health.readHealth(ctx, { sectors: many })).rejects.toThrow(`at most ${health.MAX_SECTORS}`);
    await expect(health.healthChangedAfter(ctx, { sectors: many, cursor: null })).rejects.toThrow(`at most ${health.MAX_SECTORS}`);
    await expect(health.readHealth(ctx, { sectors: ["m".repeat(65)] })).rejects.toThrow("at most 64 characters");
  });

  // Mutation: the newest place read with a scan of the whole table (an expression the place index cannot serve).
  it("the newest place is an index read: another user's rows are never scanned", async () => {
    const { capturing } = await import("../test-support/plans.js");
    const other = randomUUID();
    await pool.query(`insert into users (id, label) values ($1, 'health-db-test-bulk')`, [other]);
    try {
      await pool.query(
        `insert into connection_health (connection_id, user_id, sector, word, since, place)
         select gen_random_uuid(), $1, 'mail', 'stopped', now(), nextval('connection_health_place') from generate_series(1, 20000)`,
        [other],
      );
      await pool.query(`analyze connection_health`);
      const ctx = all(U1, ["mail"]);
      const cursor = await settled(ctx);
      const { sent } = await capturing(pool, () => health.readHealth(ctx, { cursor }), (sql) => sql.includes("connection_health"));
      expect(sent).toHaveLength(1);
      const [sql, values] = sent[0];
      const plan = (await pool.query(`explain (analyze, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan;
      const scans: Array<{ type: string; rel: string; rows: number }> = [];
      const walk = (n: Record<string, unknown>) => {
        if (n["Relation Name"]) scans.push({ type: n["Node Type"] as string, rel: n["Relation Name"] as string, rows: (n["Actual Rows"] as number) * ((n["Actual Loops"] as number) || 1) });
        for (const c of (n.Plans as Record<string, unknown>[] | undefined) ?? []) walk(c);
      };
      walk(plan);
      const onRecord = scans.filter((x) => x.rel === "connection_health");
      expect(onRecord.length).toBeGreaterThan(0);
      expect(onRecord.filter((x) => x.type === "Seq Scan")).toEqual([]);
      expect(Math.max(...onRecord.map((x) => x.rows))).toBeLessThan(100);
    } finally {
      await pool.query(`delete from users where id = $1`, [other]); // its rows go by the cascade
    }
  });

  it("two positions for one mark share nothing, and every position has one length", async () => {
    const ctx = all(U1);
    const x = (await health.readHealth(ctx, { cursor: null })).cursor;
    const y = (await health.readHealth(ctx, { cursor: null })).cursor;
    expect(x).not.toBe(y);
    expect(x).toHaveLength(health.HEALTH_CURSOR_CHARS);
    expect(health.decodeHealthCursor(x, U1)).toEqual(health.decodeHealthCursor(y, U1));
    expect(health.decodeHealthCursor(x, U2)).toBeNull();
  });

  // The read's refusals are get_changes's, word for word.
  it("refuses a sector as get_changes refuses it, before any SQL", async () => {
    const { getChanges } = await import("./changes.js");
    const ctx = all(U1, ["mail"]);
    for (const sectors of [[], ["banana"], ["home"], ["mail.message"], [1], "mail"] as unknown[]) {
      const theirs = await getChanges(ctx, { sectors: sectors as string[] }).then(() => null, (e: Error) => [e.name, e.message]);
      const ours = await health.readHealth(ctx, { sectors }).then(() => null, (e: Error) => [e.name, e.message]);
      expect({ sectors, ours }).toEqual({ sectors, ours: theirs });
    }
  });

  // Mutation: the cheap question ignores the sectors, or the user, or the baseline owed.
  it("the cheap question: something to tell only for a change in a followed sector, a baseline owed, or a reset", async () => {
    const mail = await connector(U1, "mail");
    const home = await connector(U1, "home");
    const theirs = await connector(U2, "mail");
    await run();
    const mailOnly = all(U1, ["mail"]);
    const start = (await health.readHealth(mailOnly, { cursor: null })).cursor;
    expect((await health.healthChangedAfter(mailOnly, { cursor: start })).changed).toBe(true); // the baseline is owed
    const cursor = (await health.readHealth(mailOnly, { cursor: start })).cursor;
    expect((await health.healthChangedAfter(mailOnly, { cursor })).changed).toBe(false);
    script.set(home, "stopped");
    script.set(theirs, "stopped");
    await run();
    expect((await health.healthChangedAfter(mailOnly, { cursor })).changed).toBe(false);
    script.set(mail, "stopped");
    await run();
    expect((await health.healthChangedAfter(mailOnly, { cursor })).changed).toBe(true);
  });
});

describe.skipIf(!HAS_DB)("the same truth: the word recorded is the word describe_context serves", () => {
  // Mutation: the check's production derive decides the word another way than describe_context (here: from the
  // tuple's state word alone) → the two disagree for an overdue, a resumed or a bank connection.
  it("after a check with the production derive, every connection's stored word is the one describe_context serves", async () => {
    const { registerConnector } = await import("../sync/index.js");
    const { describeContext } = await import("./context.js");
    const { pauseConnection, resumeConnection } = await import("./lifecycle.js");
    registerConnector({
      provider: "hl-poll",
      sector: "mail",
      objectType: "message",
      policy: { mode: "poll", defaultIntervalSec: 600, freshnessToleranceSec: 600, supportsIncremental: true },
      actions: [],
      // eslint-disable-next-line require-yield
      async *sync() {
        return;
      },
      normalize: (raw: { externalId: string }) => ({ source_object_id: raw.externalId }),
      strongKeys: () => ({}),
      execute: async () => ({ ok: true }),
    } as never);
    const row = async (set: string, provider = "hl-poll", itemStatus: string | null = null) => {
      const cred = await pool.query(
        `insert into provider_credentials (user_id, provider, custody, status, external_item_id, item_status) values ($1, $2, 'static_token', 'active', $3, $4) returning id`,
        [U1, provider, randomUUID(), itemStatus],
      );
      const r = await pool.query(`insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', $3, 'active') returning id`, [U1, cred.rows[0].id, provider]);
      await pool.query(`update connectors set ${set} where id = $1`, [r.rows[0].id]); // a fixed literal of this file
      return r.rows[0].id as string;
    };
    const ids = {
      healthy: await row(`last_synced_at = now() - interval '1 minute'`),
      overdue: await row(`last_synced_at = now() - interval '30 hours'`),
      refused: await row(`status = 'error', last_error = 'invented refusal', last_error_at = now(), failing_since = now(), refused_at = now()`),
      failing: await row(`status = 'syncing', last_synced_at = now() - interval '4 hours', last_error = 'invented 503', last_error_at = now(), failing_since = now() - interval '3 hours'`),
      // Postern polls it again, and its failure's classification says a human must act (an API not enabled).
      humanMustAct: await row(`status = 'error', last_synced_at = now() - interval '5 minutes', last_error = 'invented: API not enabled', last_error_at = now(), failing_since = now(), needs_person = true`),
      // A first load whose every run has failed for three hours: only the start of its run of failures says so.
      firstLoad: await row(`status = 'syncing', last_error = 'invented 503', last_error_at = now(), failing_since = now() - interval '3 hours'`),
      bank: await row(`last_synced_at = now() - interval '1 minute'`, "plaid", "action_required"),
      paused: await row(`last_synced_at = now() - interval '1 minute'`),
      resumed: await row(`last_synced_at = now() - interval '30 hours'`),
    };
    await pauseConnection(all(U1), ids.paused);
    await pauseConnection(all(U1), ids.resumed);
    await resumeConnection(all(U1), ids.resumed);
    const production = (r: HealthRow, now: Date) => {
      if (!MINE.has(r.user_id)) throw new Error("not this file's connection");
      return check.deriveHealthWord(r, now);
    };
    await check.checkHealth({ derive: production });
    const served = Object.fromEntries((await describeContext(all(U1))).connections.map((c) => [c.connection_id, c.health_word]));
    const recorded: Record<string, string> = {};
    for (const [k, id] of Object.entries(ids)) {
      recorded[k] = (await stored(id)).word;
      expect({ k, served: served[id] }).toEqual({ k, served: recorded[k] });
    }
    expect(recorded).toEqual({
      healthy: "delivering",
      overdue: "stopped",
      refused: "needs_person",
      failing: "stopped",
      humanMustAct: "needs_person",
      firstLoad: "stopped",
      bank: "needs_person",
      paused: "paused",
      resumed: "delivering",
    });
  });
});

describe.skipIf(!HAS_DB)("a wake-up lists exactly what the read returns", () => {
  // The pin: every way of telling builds its wake-up with healthOccurrence over one read.
  it("its data is the read's entries and baseline, in the published shape; a read with nothing gives no wake-up", async () => {
    const { healthOccurrence, HEALTH_PAYLOAD_SCHEMA, parseHealthArguments } = await import("../wake/health-event.js");
    const { schemaErrors } = await import("../test-support/schema-check.js");
    const a = await connector(U1, "mail");
    const b = await connector(U1, "calendar", "paused");
    script.set(a, "stopped");
    await run();
    const ctx = all(U1);
    const args = parseHealthArguments(undefined);
    const start = await health.readHealth(ctx, { cursor: null });
    expect(healthOccurrence(args, start)).toBeNull();
    const read = await health.readHealth(ctx, { cursor: start.cursor });
    const o = healthOccurrence(args, read)!;
    expect(o.data).toEqual({ connections: read.entries, baseline: read.baseline });
    expect(schemaErrors(HEALTH_PAYLOAD_SCHEMA, o.data)).toEqual([]);
    expect(o.name).toBe("connections.health");
    expect(o.timestamp).toBe(read.entries.map((e) => e.at).sort()[0]);
    expect((o.data.connections as unknown[]).length).toBe(2);
    void b;
  });

  it("a replay of the same position gives the same entries and the same id, whatever others wrote between; a change gives another", async () => {
    const { healthOccurrence, parseHealthArguments } = await import("../wake/health-event.js");
    const a = await connector(U1, "mail");
    const other = await connector(U2, "mail");
    const otherSector = await connector(U1, "home");
    await run();
    const ctx = all(U1, ["mail"]);
    const cursor = await settled(ctx);
    script.set(a, "stopped");
    await run();
    const args = parseHealthArguments({ sectors: ["mail"] });
    const first = healthOccurrence(args, await health.readHealth(ctx, { cursor }))!;
    script.set(other, "stopped");
    script.set(otherSector, "needs_person");
    await run();
    const replay = healthOccurrence(args, await health.readHealth(ctx, { cursor }))!;
    expect(replay).toEqual(first);
    script.set(a, "needs_person");
    await run();
    const changed = healthOccurrence(args, await health.readHealth(ctx, { cursor }))!;
    expect(changed.eventId).not.toBe(first.eventId);
  });

  // MUTATION: the cheap question forgets the rule for a position ahead of every place handed out → red.
  it("a position ahead of every place handed out is something to tell (a reset), by the cheap question and by the read", async () => {
    const ctx = all(U1, ["mail"]);
    await connector(U1, "mail");
    await run();
    const kept = await settled(ctx, ["mail"]);
    const p = health.decodeHealthCursor(kept, U1)!;
    const handed = (await pool.query(`select last_value::text as v from connection_health_place`)).rows[0].v as string;
    const ahead = health.encodeHealthCursor({ ...p, mark: (BigInt(handed) + 1000n).toString() }, U1);
    expect((await health.healthChangedAfter(ctx, { cursor: ahead, sectors: ["mail"] })).changed).toBe(true);
    expect((await health.readHealth(ctx, { cursor: ahead, sectors: ["mail"] })).reset).toBe(true);
    expect((await health.healthChangedAfter(ctx, { cursor: kept, sectors: ["mail"] })).changed).toBe(false);
  });
});

