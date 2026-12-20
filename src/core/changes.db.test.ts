// get_changes against a real Postgres (ADR 0042) — gated on DATABASE_URL (the ADR-0015 guard forces a
// *_test database). The entries come from REAL writes through the generated capture triggers, except where
// a test needs a time or a prune it cannot wait for; those plant entries, and say so. Each test works on its
// own invented user, so no other file's data can satisfy or break it. All data is invented.
//
// Every property here was run against the mutation named in its comment and went red (the record is in
// the pull request text).

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import pg from "pg";
import type { AuthContext } from "../auth/index.js";
import type { ChangesResult } from "./changes.js";

const HAS_DB = !!process.env.DATABASE_URL;

let pool: typeof import("../db.js").pool;
let getChanges: typeof import("./changes.js").getChanges;
const made: string[] = [];

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  getChanges = (await import("./changes.js")).getChanges;
});

afterAll(async () => {
  if (!HAS_DB) return;
  for (const u of made) {
    await pool.query(`delete from connectors where user_id = $1`, [u]);
    await pool.query(`delete from provider_credentials where user_id = $1`, [u]);
    await pool.query(`delete from change_log_horizon where user_id = $1`, [u]);
    await pool.query(`delete from agent_grants where user_id = $1`, [u]);
    await pool.query(`delete from users where id = $1`, [u]);
  }
  await pool.end();
});

// ── helpers ────────────────────────────────────────────────────────────────────────────────────────

async function newUser(): Promise<string> {
  const id = randomUUID();
  made.push(id);
  await pool.query(`insert into users (id, label) values ($1, 'get-changes-test')`, [id]);
  return id;
}

const ctxFor = (userId: string, sectors: string[], agentId = "changes-test-agent"): AuthContext => ({
  userId,
  agentId,
  grantedSectors: new Set(sectors),
});

/** A connection that has completed a sync, so its writes are news (rule R1 of the record). */
async function conn(userId: string, sector: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, 'chg_read_test', 'static_token', $2) returning id`,
    [userId, randomUUID()],
  );
  const k = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status, last_synced_at)
     values ($1, $2, $3, 'chg_read_test', 'active', now() - interval '1 minute') returning id`,
    [userId, cred.rows[0].id, sector],
  );
  return k.rows[0].id as string;
}

/** A contact, written through the capture trigger (one `appeared` entry). Returns its row id. */
async function addContact(userId: string, c: string, name: string): Promise<string> {
  const r = await pool.query(
    `insert into contacts (connection_id, user_id, source_object_id, display_name, primary_email, raw)
     values ($1, $2, $3, $4, $5, '{"note": "invented"}') returning id`,
    [c, userId, `contact-${randomUUID()}`, name, `${name.toLowerCase().replace(/\W/g, "")}@example.test`],
  );
  return r.rows[0].id as string;
}
const renameContact = (id: string, name: string, q: { query: pg.Pool["query"] } = pool) =>
  q.query(`update contacts set display_name = $2 where id = $1`, [id, name]);

async function addEvent(userId: string, c: string, summary: string): Promise<string> {
  const r = await pool.query(
    `insert into calendar_events (connection_id, user_id, source_object_id, summary, starts_at, attendees, raw)
     values ($1, $2, $3, $4, now() + interval '1 day', '[{"email": "guest@example.test"}]', '{}') returning id`,
    [c, userId, `event-${randomUUID()}`, summary],
  );
  return r.rows[0].id as string;
}

/** Plant one entry directly (for a time or a prune the test cannot wait for). */
async function plant(userId: string, c: string, sector: string, seenAt: Date, kind = "changed"): Promise<string> {
  const r = await pool.query(
    `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
     values ($1, $2, $3, 'contact', $4, $5) returning change_id`,
    [userId, c, sector, kind, seenAt],
  );
  return r.rows[0].change_id as string;
}

/** Plant one entry at an exact position (below the gate), as the record's own writer never could. */
async function plantAt(userId: string, c: string, txid: bigint, seq: bigint): Promise<string> {
  const r = await pool.query(
    `insert into change_log (txid, seq, user_id, connection_id, sector, object, kind)
     overriding system value values ($1::xid8, $2::bigint, $3, $4, 'contacts', 'contact', 'changed') returning change_id`,
    [txid.toString(), seq.toString(), userId, c],
  );
  return r.rows[0].change_id as string;
}

/**
 * Ask again until nothing is held back, as the contract tells an agent to. The gate is the CLUSTER's
 * xmin: an open write anywhere on it (another suite running on the shared test cluster, in another
 * database) holds every reader back for as long as it stays open.
 */
async function settled(read: () => Promise<ChangesResult>, ms = 30_000): Promise<ChangesResult> {
  const end = Date.now() + ms;
  for (;;) {
    const a = await read();
    if (!a.held_back || Date.now() > end) return a;
    await sleep(100);
  }
}

/**
 * A "now" cursor that is past this user's own earlier writes. "Now" is the gate, so while a transaction
 * that began before those writes is still open anywhere on the cluster, a "now" cursor is behind them and
 * they come again (at least once around the start). Wait, as long as that lasts, for "now" to pass them.
 */
async function startNow(ctx: AuthContext, userId: string, ms = 10_000): Promise<string> {
  const { decodePosition } = await import("../changes/position.js");
  const last = (await pool.query(`select max(txid)::text as t from change_log where user_id = $1`, [userId])).rows[0].t as string | null;
  const end = Date.now() + ms;
  for (;;) {
    const cursor = (await getChanges(ctx, {})).cursor;
    if (last === null || BigInt(decodePosition(cursor)!.txid) > BigInt(last) || Date.now() > end) return cursor;
    await sleep(100);
  }
}

/** Follow cursors from `cursor` until a read has nothing more and nothing held back. */
async function drain(ctx: AuthContext, cursor: string, opts: Record<string, unknown> = {}) {
  const ids: string[] = [];
  let c = cursor;
  for (let i = 0; i < 200; i++) {
    const a = await getChanges(ctx, { cursor: c, limit: 50, ...opts });
    ids.push(...a.changes.map((x) => x.change_id));
    c = a.cursor;
    if (!a.has_more && !a.held_back) break;
    if (a.held_back) await sleep(100);
  }
  return { ids, cursor: c };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── 1. Every entry once, while writers commit ───────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: every entry once", () => {
  // Mutations: drop the gate from readChangesAfter; advance an unfilled page's cursor to the cluster's
  // xmax instead of the gate (it would jump over the held writer's entry); order by seq only.
  it("across pages of 3, with five writers committing and one held open across reads", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ids = await Promise.all(["Ada", "Bo", "Cy", "Di", "Ed", "Flo"].map((n) => addContact(u, c, n)));
    const ctx = ctxFor(u, ["contacts"]);
    let cursor = await startNow(ctx, u); // start from now, past the six contacts above

    const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await held.connect();
    await held.query("begin");
    await renameContact(ids[0], "Ada (held)", held); // the lowest transaction id, committed last

    let writing = true;
    const writers = ids.slice(1).map(async (id, w) => {
      for (let i = 0; i < 6; i++) {
        await renameContact(id, `writer ${w} round ${i}`);
        await sleep(3 + ((w * 7 + i * 5) % 11));
      }
    });
    const all = Promise.all(writers).then(() => (writing = false));

    const seen: string[] = [];
    let sawHeld = false;
    let reads = 0;
    let heldOpen = true;
    for (;;) {
      const a = await getChanges(ctxFor(u, ["contacts"], `agent-${reads % 3}`), { cursor, limit: 3 }); // any agent, same user
      reads++;
      seen.push(...a.changes.map((x) => x.change_id));
      cursor = a.cursor;
      if (a.held_back) sawHeld = true;
      if (heldOpen && reads === 8) {
        await held.query("commit");
        heldOpen = false;
      }
      if (!writing && !heldOpen && !a.has_more && !a.held_back) break;
      if (!a.has_more) await sleep(5);
      if (reads > 2000) throw new Error("did not converge");
    }
    await all;
    await held.end();
    // One more read after everything committed: nothing new.
    const tail = await drain(ctx, cursor);
    seen.push(...tail.ids);

    const truth = await pool.query<{ change_id: string }>(
      `select change_id from change_log where user_id = $1 and kind = 'changed' order by txid, seq`,
      [u],
    );
    expect(sawHeld).toBe(true);
    expect(new Set(seen).size).toBe(seen.length); // none twice
    expect(seen).toEqual(truth.rows.map((r) => r.change_id)); // none skipped, in position order
    expect(seen).toHaveLength(1 + 5 * 6);
  }, 60_000);
});

describe.skipIf(!HAS_DB)("get_changes: positions are numbers, never text", () => {
  // Mutations: page in text order (`order by u.txid::text, u.seq::text`); compare positions as strings in
  // comparePositions (an unfilled page then keeps `from` when the gate has one digit more: the next read
  // hands the same entries out again).
  it("pages in numeric order across a power of ten in the transaction id and in the sequence", async () => {
    const { encodePosition, currentGeneration } = await import("../changes/position.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    // Place the entries just under the largest power of ten below the gate, so this holds on a fresh CI
    // cluster and on a long-lived one. The sequence is moved forward (never back) so a cursor at these
    // seq values is not "ahead of the sequence".
    await pool.query(
      `select setval(pg_get_serial_sequence('change_log', 'seq'), 100000)
        where coalesce(pg_sequence_last_value(pg_get_serial_sequence('change_log', 'seq')::regclass), 0) < 100000`,
    );
    const gate = BigInt((await pool.query(`select pg_snapshot_xmin(pg_current_snapshot())::text as x`)).rows[0].x);
    let P = 100n;
    while (P * 10n < gate) P *= 10n;
    const t = P / 10n;
    const at: Array<[bigint, bigint]> = [
      [t - 1n, 9n], [t - 1n, 10n], [t, 99n], [t, 100n], [P - 1n, 999n], [P - 1n, 10000n], [P, 9n], [P, 10n],
    ];
    const want: string[] = [];
    for (const [x, q] of at) want.push(await plantAt(u, c, x, q));
    const ctx = ctxFor(u, ["contacts"]);
    let cursor = encodePosition({ generation: (await currentGeneration(pool))!, txid: "0", seq: "0" });
    const seen: string[] = [];
    // Pages of 3: [t-1,9 t-1,10 t,99] [t,100 P-1,999 P-1,10000] then an unfilled page from (P-1, 10000).
    for (let i = 0; i < 5; i++) {
      const a = await getChanges(ctx, { cursor, limit: 3 });
      expect(a.status).toBe("ok");
      seen.push(...a.changes.map((x) => x.change_id));
      cursor = a.cursor;
      if (!a.has_more) break;
    }
    expect(seen).toEqual(want);
    expect((await getChanges(ctx, { cursor, limit: 3 })).changes).toEqual([]); // nothing handed out twice
  });
});

// ── 2. Where a read starts ──────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: where a read starts", () => {
  // Mutation: "start from now" reads from position zero.
  it("no cursor starts from now: no changes, a cursor, and only later changes after it", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const id = await addContact(u, c, "Before");
    const ctx = ctxFor(u, ["contacts"]);
    const first = await getChanges(ctx, {});
    expect(first).toMatchObject({ status: "ok", truncated: false, count: 0, changes: [], has_more: false, held_back: false });
    const nullCursor = await getChanges(ctx, { cursor: null });
    expect(nullCursor.changes).toEqual([]);
    const cursor = await startNow(ctx, u);
    await renameContact(id, "After");
    const next = await settled(() => getChanges(ctx, { cursor }));
    expect(next.changes.map((x) => [x.kind, x.fields])).toEqual([["changed", { display_name: ["Before", "After"] }]]);
  }, 60_000);

  // Mutations: ignore `since` (read from zero); drop the record-start check; drop the horizon seen_at check.
  it("since: what was seen at or after the time; too old before the record began, or past a prune", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    // Times are anchored to when this record began (its generation's start), so the test holds on a
    // database made a second ago and on one that is a year old. Planted entries may carry later times.
    const started = (await pool.query(`select started_at from change_log_meta where id = 1`)).rows[0].started_at as Date;
    const at = (minutes: number) => new Date(started.getTime() + minutes * 60_000);
    const early = await plant(u, c, "contacts", at(10));
    const late = await plant(u, c, "contacts", at(30));
    const ctx = ctxFor(u, ["contacts", "calendar"]);

    const a = await settled(() => getChanges(ctx, { since: at(20).toISOString() }));
    expect(a.status).toBe("ok");
    expect(a.changes.map((x) => x.change_id)).toEqual([late]);
    expect(a.changes.map((x) => x.change_id)).not.toContain(early);

    const before = await settled(() => getChanges(ctx, { since: at(-1).toISOString() }));
    expect(before).toMatchObject({ status: "too_old", truncated: true, too_old: ["calendar", "contacts"] });
    expect(before.message).toMatch(/Read the current state of calendar, contacts with query/);
    expect(before.changes.map((x) => x.change_id)).toEqual([early, late]); // what is held still comes

    // Pruning removed something seen at minute 25 in contacts (not in calendar).
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at) values ($1, 'contacts', '1', 1, $2)`,
      [u, at(25)],
    );
    const pruned = await settled(() => getChanges(ctx, { since: at(20).toISOString() }));
    expect(pruned).toMatchObject({ status: "too_old", too_old: ["contacts"] });
    expect(pruned.changes.map((x) => x.change_id)).toEqual([late]);
    expect((await getChanges(ctx, { since: at(26).toISOString() })).status).toBe("ok");
  });
});

// ── 3. Too old, reset, held back ────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: too old, reset, held back", () => {
  // Mutations: report every asked sector as too old; skip the per-sector horizon check (status ok).
  it("too old is per sector: the pruned sector is named, the others continue, nothing is withheld", async () => {
    const { pruneChangeLog } = await import("../changes/prune.js");
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    for (let i = 0; i < 3; i++) await plant(u, contacts, "contacts", new Date(Date.now() - 40 * 86_400_000));
    const keptContact = await plant(u, contacts, "contacts", new Date());
    const event = await addEvent(u, calendar, "Planning");
    await pruneChangeLog(); // the 40-day-old contacts entries go, and the contacts horizon moves past the cursor

    const a = await settled(() => getChanges(ctx, { cursor }));
    expect(a).toMatchObject({ status: "too_old", truncated: true, too_old: ["contacts"] });
    expect(a.bounds).toEqual({ max_age_days: 30, max_entries_per_sector: 500_000 });
    expect(a.changes.map((x) => x.change_id)).toContain(keptContact);
    expect(a.changes.find((x) => x.sector === "calendar")?.record_id).toBe(event);
    const calendarOnly = await getChanges(ctxFor(u, ["calendar"]), { cursor });
    expect(calendarOnly.status).toBe("ok");
  });

  // Mutation: read the check and the page in separate snapshots (`begin` instead of `begin isolation level
  // repeatable read read only`): the prune between them deletes three entries the check said were held,
  // and the answer comes back short and `ok`.
  it("a prune that commits between the position check and the page cannot make a short answer look complete", async () => {
    const { pruneChangeLog } = await import("../changes/prune.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    const old: string[] = [];
    for (let i = 0; i < 3; i++) old.push(await plant(u, c, "contacts", new Date(Date.now() - 40 * 86_400_000)));
    const young = await plant(u, c, "contacts", new Date());
    // Nothing held back before the armed read (an open write elsewhere on the cluster would hide them).
    expect((await settled(() => getChanges(ctx, { cursor }))).count).toBe(4);

    // Run a real prune on another connection right after get_changes checks the position.
    const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    let armed = true;
    let pruned: { ran: boolean; deleted: number } | null = null;
    const spy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      const client = await realConnect();
      if (!armed) return client;
      armed = false;
      const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      const patched = async (...a: unknown[]) => {
        const r = await realQuery(...a);
        if (pruned === null && typeof a[0] === "string" && a[0].includes("change_log_horizon")) {
          pruned = await pruneChangeLog();
        }
        return r;
      };
      (client as unknown as { query: unknown }).query = patched;
      const realRelease = client.release.bind(client);
      client.release = (e?: Error | boolean) => {
        (client as unknown as { query: unknown }).query = realQuery;
        return realRelease(e);
      };
      return client;
    }) as unknown as typeof pool.connect);
    let a;
    try {
      a = await getChanges(ctx, { cursor });
    } finally {
      spy.mockRestore();
    }
    expect(pruned).toMatchObject({ ran: true });
    expect(pruned!.deleted).toBeGreaterThanOrEqual(3); // the witness: the prune did delete them in between
    expect(a.status).toBe("ok");
    expect(a.changes.map((x) => x.change_id)).toEqual([...old, young]); // all of it, as of one moment
    // Read again from the same cursor, after the prune: now it is too old, and says so.
    const again = await settled(() => getChanges(ctx, { cursor }));
    expect(again).toMatchObject({ status: "too_old", too_old: ["contacts"] });
    expect(again.changes.map((x) => x.change_id)).toEqual([young]);
  });

  // Mutation: treat a cursor from another generation as ok.
  it("a cursor from another record, or not a cursor at all, is a reset: no changes and a fresh cursor", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    await addContact(u, c, "Gale");
    const ctx = ctxFor(u, ["contacts"]);
    for (const cursor of [`c1.${randomUUID()}.1.0`, "not-a-cursor"]) {
      const a = await getChanges(ctx, { cursor });
      expect(a).toMatchObject({ status: "reset", truncated: true, count: 0, changes: [] });
      expect(a.message).toMatch(/restored from a backup/);
      expect((await getChanges(ctx, { cursor: a.cursor })).status).toBe("ok");
    }
  });

  // Mutation: has_more = more || heldBack.
  it("held back is its own signal: has_more stays false, the cursor does not pass the open write", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const [x, y] = [await addContact(u, c, "Hal"), await addContact(u, c, "Ivy")];
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = await startNow(ctx, u);
    const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await held.connect();
    try {
      await held.query("begin");
      await renameContact(x, "Hal (held)", held);
      await renameContact(y, "Ivy (committed)");
      const a = await getChanges(ctx, { cursor });
      expect(a).toMatchObject({ status: "ok", count: 0, has_more: false, held_back: true });
      await held.query("commit");
      const b = await settled(() => getChanges(ctx, { cursor: a.cursor }));
      expect(b.changes.map((e) => (e.fields as Record<string, unknown[]>).display_name[1])).toEqual([
        "Hal (held)",
        "Ivy (committed)",
      ]);
      expect(b.held_back).toBe(false);
    } finally {
      await held.end();
    }
  });
});

// ── 4. Permission ───────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: permission", () => {
  // Mutation: check the sectors after reading the record (or not at all).
  it("an ungranted sector is denied before any SQL runs", async () => {
    const { AccessDenied } = await import("../auth/index.js");
    const u = await newUser();
    const q = vi.spyOn(pool, "query");
    const k = vi.spyOn(pool, "connect");
    try {
      for (const params of [{ sectors: ["mail"] }, { sectors: ["contacts", "mail"], cursor: "c1.x" }, { sectors: ["mail"], kinds: ["nope"] }]) {
        await expect(getChanges(ctxFor(u, ["contacts"]), params)).rejects.toBeInstanceOf(AccessDenied);
      }
      expect(q).not.toHaveBeenCalled();
      expect(k).not.toHaveBeenCalled();
    } finally {
      q.mockRestore();
      k.mockRestore();
    }
  });

  // Mutation: with no `sectors`, read every sector the record holds instead of the granted ones.
  it("a sector taken away hides its changes at once, old ones too", async () => {
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const both = ctxFor(u, ["contacts", "calendar"]);
    const cursor = (await getChanges(both, {})).cursor;
    await addContact(u, contacts, "Jo");
    await addEvent(u, calendar, "Review");
    expect((await settled(() => getChanges(both, { cursor }))).changes.map((x) => x.sector).sort()).toEqual(["calendar", "contacts"]);
    const narrowed = ctxFor(u, ["calendar"]); // the grant now: calendar only
    expect((await settled(() => getChanges(narrowed, { cursor }))).changes.map((x) => x.sector)).toEqual(["calendar"]);
  });

  // Mutation: drop `l.user_id = $1` from the page read.
  it("another user's cursor returns nothing of theirs", async () => {
    const a = await newUser();
    const b = await newUser();
    const ca = await conn(a, "contacts");
    const cb = await conn(b, "contacts");
    const cursorA = (await getChanges(ctxFor(a, ["contacts"]), {})).cursor;
    await addContact(a, ca, "Kai");
    const bRow = await addContact(b, cb, "Lu");
    const asB = await settled(() => getChanges(ctxFor(b, ["contacts"]), { cursor: cursorA }));
    expect(asB.changes.map((x) => x.record_id)).toEqual([bRow]);
    expect(asB.changes.every((x) => x.connection_id === cb)).toBe(true);
  });
});

// ── 5. Filters and current values ───────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: filters and current values", () => {
  // Mutations: ignore `kinds`; ignore `sectors` (read every granted sector).
  it("kinds and sectors narrow the answer, and a filtered read still advances", async () => {
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    const id = await addContact(u, contacts, "Mo");
    await renameContact(id, "Mo Renamed");
    await pool.query(`update contacts set deleted_at = now() where id = $1`, [id]);
    await addEvent(u, calendar, "Standup");

    const removed = await settled(() => getChanges(ctx, { cursor, kinds: ["removed"] }));
    expect(removed.changes.map((x) => [x.kind, x.sector])).toEqual([["removed", "contacts"]]);
    expect(removed.changes[0]).not.toHaveProperty("fields"); // identity only
    const cal = await settled(() => getChanges(ctx, { cursor, sectors: ["calendar"] }));
    expect(cal.changes.map((x) => [x.kind, x.sector, x.object])).toEqual([["appeared", "calendar", "calendar"]]);
    const all = await settled(() => getChanges(ctx, { cursor }));
    expect(all.changes.map((x) => x.kind)).toEqual(["appeared", "changed", "removed", "appeared"]);
    // Nothing matched: the cursor still moves past what was looked at.
    const none = await settled(() => getChanges(ctx, { cursor, kinds: ["replaced"] }));
    expect(none.changes).toEqual([]);
    expect(none.cursor).not.toBe(cursor);
  });

  // Mutations: fetch current values with `select *` instead of query()'s buildSelect; drop the live-row rule.
  it("current values follow query's rules: query's default fields, no raw or jsonb, null once removed", async () => {
    const { query } = await import("./query.js");
    const { REGISTRY } = await import("./schema.js");
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    const kept = await addContact(u, contacts, "Ned");
    const gone = await addContact(u, contacts, "Oz");
    await pool.query(`update contacts set deleted_at = now() where id = $1`, [gone]);
    const ev = await addEvent(u, calendar, "Lunch");

    const a = await settled(() => getChanges(ctx, { cursor, includeCurrent: true }));
    const byRecord = (rid: string, kind = "appeared") => a.changes.find((x) => x.record_id === rid && x.kind === kind)!;
    const served = (await query(ctx, { sector: "contacts", where: { id: kept } })).rows?.[0];
    expect(byRecord(kept).current).toEqual(served);
    expect(Object.keys(byRecord(kept).current!).sort()).toEqual(Object.keys(REGISTRY.contacts.fields).sort());
    expect(byRecord(gone).current).toBeNull();
    expect(byRecord(gone, "removed").current).toBeNull();
    const event = byRecord(ev).current!;
    expect(event).not.toHaveProperty("raw");
    expect(event).not.toHaveProperty("attendees");
    expect(event.summary).toBe("Lunch");
    // Without includeCurrent there is no `current` at all.
    expect((await settled(() => getChanges(ctx, { cursor }))).changes[0]).not.toHaveProperty("current");
  });
});

// ── 6. MCP and REST answer the same thing ───────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: the MCP tool and the REST mirror", () => {
  // Mutation: the REST mirror drops one parameter (e.g. includeCurrent) before calling core, or the MCP
  // tool does; the two answers then differ.
  it("answer the same thing for the same bearer and the same arguments", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { buildServer } = await import("../mcp/server.js");
    const { mirrorChanges } = await import("../rest/mirror.js");
    const { resolveBearer } = await import("../auth/index.js");

    const u = await newUser();
    const c = await conn(u, "contacts");
    const key = randomBytes(32).toString("base64url");
    await pool.query(
      `insert into agent_grants (user_id, agent_id, key_hash, sectors) values ($1, 'changes-edge-agent', $2, '{contacts}')`,
      [u, createHash("sha256").update(key).digest("hex")],
    );
    const start = (await getChanges(await resolveBearer(key), {})).cursor;
    const id = await addContact(u, c, "Pia");
    await renameContact(id, "Pia Q");
    // A full page (limit 1) so the cursor is the last entry, not the moving gate.
    const args = { cursor: start, limit: 1, includeCurrent: true, kinds: ["appeared", "changed"] };

    const server = buildServer({ resolveCtx: () => resolveBearer(key), audit: () => {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const viaMcpOnce = async () =>
      JSON.parse(((await client.callTool({ name: "get_changes", arguments: args })).content as Array<{ text: string }>)[0].text);
    const viaRestOnce = async () => {
      let status = 0;
      let body = "";
      const res = {
        headersSent: false,
        writeHead(s: number) {
          status = s;
          return this;
        },
        setHeader() {},
        end(p?: string) {
          body += p ?? "";
        },
      } as unknown as ServerResponse;
      const req = new EventEmitter() as unknown as IncomingMessage;
      req.headers = { authorization: `Bearer ${key}` };
      await mirrorChanges({ req, res, params: {}, query: new URLSearchParams() }, args);
      expect(status).toBe(200);
      return JSON.parse(body);
    };
    // Both edges from one settled state (an open write elsewhere on the cluster holds every reader back).
    let viaMcp = await viaMcpOnce();
    let viaRest = await viaRestOnce();
    for (let i = 0; i < 300 && (viaMcp.held_back || viaRest.held_back); i++) {
      await sleep(100);
      viaMcp = await viaMcpOnce();
      viaRest = await viaRestOnce();
    }

    expect(viaMcp.changes).toHaveLength(1);
    expect(viaMcp.changes[0].current.display_name).toBe("Pia Q");
    expect(viaRest).toEqual(viaMcp);
    await client.close();
  });
});

// ── 7. It stays fast ────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: it stays fast", () => {
  // Mutation: write the held-back check as two bounds (`> from` and `txid >= gate`): the planner then walks
  // the whole record (a sequential scan, or the index from the cursor up to the gate) on every read.
  it("a page of 100 reads a few pages of the index, not the record: buffers do not grow with its size", async () => {
    const { encodePosition, currentGeneration } = await import("../changes/position.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind)
       select $1, $2, 'contacts', 'contact', 'changed' from generate_series(1, 30000)`,
      [u, c],
    );
    await pool.query("analyze change_log");
    const first = (await pool.query(`select txid::text t, seq::text s from change_log where user_id = $1 order by txid, seq limit 1`, [u])).rows[0];
    const cursor = encodePosition({ generation: (await currentGeneration(pool))!, txid: first.t, seq: first.s });

    // Capture the page statement exactly as get_changes sends it, then explain it.
    const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    let captured: [string, unknown[]] | null = null;
    const spy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      const client = await realConnect();
      const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      (client as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        if (typeof a[0] === "string" && a[0].includes("with gate as materialized")) captured = [a[0], a[1] as unknown[]];
        return realQuery(...a);
      };
      const realRelease = client.release.bind(client);
      client.release = (e?: Error | boolean) => {
        (client as unknown as { query: unknown }).query = realQuery;
        return realRelease(e);
      };
      return client;
    }) as unknown as typeof pool.connect);
    let a;
    try {
      a = await settled(() => getChanges(ctxFor(u, ["contacts"]), { cursor, limit: 100, sectors: ["contacts"] }));
    } finally {
      spy.mockRestore();
    }
    expect(a.count).toBe(100);
    expect(captured).not.toBeNull();
    const [sql, values] = captured!;
    const plan = (await pool.query(`explain (analyze, buffers, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan;
    const blocks = (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
    // 30,000 entries span well over 100 index pages and several hundred heap pages; a bounded read is ~10.
    expect(blocks).toBeLessThan(60);
  });
});
