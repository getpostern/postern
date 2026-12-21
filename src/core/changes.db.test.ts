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
// A cursor is sealed under a key derived from the vault's master key. This suite brings its own master key,
// so it never generates a key file in the working tree (as src/secrets/verify.db.test.ts does).
const ownMasterKey = process.env.PCI_MASTER_KEY === undefined;

beforeAll(async () => {
  if (!HAS_DB) return;
  if (ownMasterKey) process.env.PCI_MASTER_KEY = Buffer.alloc(32, 0x5c).toString("base64");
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
  if (ownMasterKey) delete process.env.PCI_MASTER_KEY;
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

/**
 * A connection whose first load is over, so its writes are news. Stated as the FACT the record reads
 * (`change_log_load`, src/changes/first-load.ts): a connection with no row there records nothing, so a test
 * that left it out would pass on an empty record for the wrong reason.
 */
async function conn(userId: string, sector: string): Promise<string> {
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, external_item_id)
     values ($1, 'chg_read_test', 'static_token', $2) returning id`,
    [userId, randomUUID()],
  );
  const k = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status)
     values ($1, $2, $3, 'chg_read_test', 'active') returning id`,
    [userId, cred.rows[0].id, sector],
  );
  const id = k.rows[0].id as string;
  await pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [id]);
  return id;
}

/**
 * A cursor at an exact position, following `filter` (default: every granted sector, every kind), sealed for
 * `userId` as the read seals one (a cursor opens only for the user it was made for).
 */
async function cursorAt(userId: string, txid: string, seq: string, filter = { sectors: "*", kinds: "*" }, told = "0"): Promise<string> {
  const { currentGeneration } = await import("../changes/position.js");
  const { encodeCursor } = await import("./changes.js");
  return encodeCursor({ position: { generation: (await currentGeneration(pool))!, txid, seq }, told, filter }, userId);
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
async function startNow(ctx: AuthContext, userId: string, params: Record<string, unknown> = {}, ms = 10_000): Promise<string> {
  const { decodeCursor } = await import("./changes.js");
  const last = (await pool.query(`select max(txid)::text as t from change_log where user_id = $1`, [userId])).rows[0].t as string | null;
  const end = Date.now() + ms;
  for (;;) {
    const cursor = (await getChanges(ctx, params)).cursor;
    if (last === null || BigInt(decodeCursor(cursor, userId)!.position.txid) > BigInt(last) || Date.now() > end) return cursor;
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

/**
 * Prune until `sector` of user `u` holds no entry past the age bound. A prune deletes only below the read
 * gate, and the gate is the whole Postgres server's: while another session on the shared test server holds
 * a write open, a prune runs and has nothing it may delete. So wait for the deletion, never for the run.
 */
async function pruneOld(u: string, sector: string, ms = 20_000): Promise<void> {
  const { pruneChangeLog } = await import("../changes/prune.js");
  const { CHANGE_BOUNDS } = await import("../changes/bounds.js");
  const end = Date.now() + ms;
  for (;;) {
    await pruneChangeLog();
    const left = (await pool.query(
      `select count(*)::int as n from change_log
        where user_id = $1 and sector = $2 and seen_at < now() - make_interval(days => $3)`,
      [u, sector, CHANGE_BOUNDS.maxAgeDays],
    )).rows[0].n as number;
    if (left === 0) return;
    if (Date.now() > end) throw new Error(`the prune left ${left} old ${sector} entries for ${ms} ms (a write held open elsewhere?)`);
    await sleep(100);
  }
}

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
    let cursor = await cursorAt(u, "0", "0");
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
    // Times lie between when this record began (its generation's start) and now, so the test holds on a
    // database made a second ago and on one that is a year old. Every planted time is in the PAST: a
    // writer stamps seen_at no later than its transaction takes its id, and the start from a time relies
    // on that (src/changes/position.ts, positionAtTime).
    const { started, now } = (await pool.query(`select started_at as started, now() as now from change_log_meta where id = 1`)).rows[0] as { started: Date; now: Date };
    const span = now.getTime() - started.getTime();
    const at = (fraction: number) => new Date(started.getTime() + Math.floor(span * fraction));
    const early = await plant(u, c, "contacts", at(0.2));
    const late = await plant(u, c, "contacts", at(0.6));
    const ctx = ctxFor(u, ["contacts", "calendar"]);

    const a = await settled(() => getChanges(ctx, { since: at(0.4).toISOString() }));
    expect(a.status).toBe("ok");
    expect(a.changes.map((x) => x.change_id)).toEqual([late]);
    expect(a.changes.map((x) => x.change_id)).not.toContain(early);

    const before = await settled(() => getChanges(ctx, { since: new Date(started.getTime() - 60_000).toISOString() }));
    expect(before).toMatchObject({ status: "too_old", truncated: true, too_old: ["calendar", "contacts"] });
    expect(before.message).toMatch(/Read the current state of calendar, contacts with query/);
    expect(before.changes.map((x) => x.change_id)).toEqual([early, late]); // what is held still comes

    // Pruning removed something seen at 0.5 in contacts (not in calendar).
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at) values ($1, 'contacts', '1', 1, $2)`,
      [u, at(0.5)],
    );
    const pruned = await settled(() => getChanges(ctx, { since: at(0.4).toISOString() }));
    expect(pruned).toMatchObject({ status: "too_old", too_old: ["contacts"] });
    expect(pruned.changes.map((x) => x.change_id)).toEqual([late]);
    expect((await getChanges(ctx, { since: at(0.55).toISOString() })).status).toBe("ok");
  });
});

// ── 3. Too old, reset, held back ────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: too old, reset, held back", () => {
  // Mutations: report every asked sector as too old; skip the per-sector horizon check (status ok).
  it("too old is per sector: the pruned sector is named, the others continue, nothing is withheld", async () => {
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    for (let i = 0; i < 3; i++) await plant(u, contacts, "contacts", new Date(Date.now() - 40 * 86_400_000));
    const keptContact = await plant(u, contacts, "contacts", new Date());
    const event = await addEvent(u, calendar, "Planning");
    await pruneOld(u, "contacts"); // the 40-day-old contacts entries go, and the contacts horizon moves past the cursor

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
    const { encodeCursor } = await import("./changes.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    await addContact(u, c, "Gale");
    const ctx = ctxFor(u, ["contacts"]);
    // A cursor from another record: sealed by this installation for this user, of another generation.
    const otherRecord = encodeCursor({ position: { generation: randomUUID(), txid: "1", seq: "0" }, told: "0", filter: { sectors: "*", kinds: "*" } }, u);
    for (const cursor of [otherRecord, "not-a-cursor"]) {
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

  // Mutations: drop `l.user_id = $1` from the page read (B's own cursor then gets A's change); leave the user
  // out of the cursor's associated data (A's cursor then opens for B).
  it("another user's cursor returns nothing of theirs", async () => {
    const a = await newUser();
    const b = await newUser();
    const ca = await conn(a, "contacts");
    const cb = await conn(b, "contacts");
    const cursorA = (await getChanges(ctxFor(a, ["contacts"]), {})).cursor;
    const cursorB = (await getChanges(ctxFor(b, ["contacts"]), {})).cursor;
    await addContact(a, ca, "Kai");
    const bRow = await addContact(b, cb, "Lu");
    const own = await settled(() => getChanges(ctxFor(b, ["contacts"]), { cursor: cursorB }));
    expect(own.changes.map((x) => x.record_id)).toEqual([bRow]);
    expect(own.changes.every((x) => x.connection_id === cb)).toBe(true);
    // A's cursor is not one Postern gave B: start again, with nothing of A's.
    const asB = await getChanges(ctxFor(b, ["contacts"]), { cursor: cursorA });
    expect(asB).toMatchObject({ status: "reset", count: 0, changes: [] });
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
    // One cursor per question: a cursor follows the sectors and kinds it was made with.
    const questions: Record<string, { kinds?: string[]; sectors?: string[] }> = {
      removed: { kinds: ["removed"] },
      calendar: { sectors: ["calendar"] },
      all: {},
      replaced: { kinds: ["replaced"] },
    };
    const cursors: Record<string, string> = {};
    for (const [name, q] of Object.entries(questions)) cursors[name] = (await getChanges(ctx, { ...q })).cursor;
    const id = await addContact(u, contacts, "Mo");
    await renameContact(id, "Mo Renamed");
    await pool.query(`update contacts set deleted_at = now() where id = $1`, [id]);
    await addEvent(u, calendar, "Standup");

    const removed = await settled(() => getChanges(ctx, { cursor: cursors.removed, ...questions.removed }));
    expect(removed.changes.map((x) => [x.kind, x.sector])).toEqual([["removed", "contacts"]]);
    expect(removed.changes[0]).not.toHaveProperty("fields"); // identity only
    const cal = await settled(() => getChanges(ctx, { cursor: cursors.calendar, ...questions.calendar }));
    expect(cal.changes.map((x) => [x.kind, x.sector, x.object])).toEqual([["appeared", "calendar", "calendar"]]);
    const all = await settled(() => getChanges(ctx, { cursor: cursors.all }));
    expect(all.changes.map((x) => x.kind)).toEqual(["appeared", "changed", "removed", "appeared"]);
    // Nothing matched: the cursor still moves past what was looked at.
    const none = await settled(() => getChanges(ctx, { cursor: cursors.replaced, ...questions.replaced }));
    expect(none.changes).toEqual([]);
    expect(none.cursor).not.toBe(cursors.replaced);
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
    const kinds = ["appeared", "changed"];
    const start = (await getChanges(await resolveBearer(key), { kinds })).cursor;
    const id = await addContact(u, c, "Pia");
    await renameContact(id, "Pia Q");
    // A full page (limit 1) so the cursor is the last entry, not the moving gate.
    const args = { cursor: start, limit: 1, includeCurrent: true, kinds };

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
    // The same answer. A cursor is sealed with a fresh nonce each time, so the same position never has the
    // same text twice: the two cursors are compared by what they hold.
    const { decodeCursor } = await import("./changes.js");
    const { cursor: mcpCursor, ...mcpRest } = viaMcp;
    const { cursor: restCursor, ...restRest } = viaRest;
    expect(restRest).toEqual(mcpRest);
    expect(decodeCursor(restCursor, u)).toEqual(decodeCursor(mcpCursor, u));
    expect(decodeCursor(mcpCursor, u)).not.toBeNull();
    await client.close();
  });
});

// ── 7. It stays fast ────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!HAS_DB)("get_changes: it stays fast", () => {
  // Mutation: write the held-back check as two bounds (`> from` and `txid >= gate`): the planner then walks
  // the whole record (a sequential scan, or the index from the cursor up to the gate) on every read.
  it("a page of 100 reads a few pages of the index, not the record: buffers do not grow with its size", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind)
       select $1, $2, 'contacts', 'contact', 'changed' from generate_series(1, 30000)`,
      [u, c],
    );
    await pool.query("analyze change_log");
    const first = (await pool.query(`select txid::text t, seq::text s from change_log where user_id = $1 order by txid, seq limit 1`, [u])).rows[0];
    const cursor = await cursorAt(u, first.t, first.s, { sectors: "contacts", kinds: "*" });

    // Capture every statement the call sends to the record, exactly as sent, then explain each.
    const { out: a, sent } = await capturing(
      () => settled(() => getChanges(ctxFor(u, ["contacts"]), { cursor, limit: 100, sectors: ["contacts"] })),
      (q) => q.includes("change_log l"),
    );
    expect(a.count).toBe(100);
    expect(sent.length).toBeGreaterThan(0);
    let blocks = 0;
    for (const [sql, values, prelude] of sent) blocks += await buffersOf(sql, values, prelude);
    // 30,000 entries span well over 100 index pages and several hundred heap pages; a bounded read is ~10.
    expect(blocks).toBeLessThan(60);
  });
});

// ── 8. The fix round: inputs, cost, holds, cursors (design note, section 14) ───────────────────────────

/** A statement as get_changes sent it, with the session statements it sent before it on that connection. */
type Sent = [sql: string, values: unknown[], prelude: string[]];

/**
 * Run `call` while recording every statement get_changes sends that `pick` accepts — of its LAST read only:
 * each read takes one connection, and `settled` may read again while another session on the shared test
 * server holds the gate, so the statements of an earlier try are dropped, not summed. With each statement
 * come the `begin` and `set local` statements the read sent before it, so `buffersOf` explains it under
 * the same settings the read ran it with, and under no others.
 */
async function capturing<T>(call: () => Promise<T>, pick: (sql: string) => boolean): Promise<{ out: T; sent: Sent[] }> {
  const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const sent: Sent[] = [];
  const spy = vi.spyOn(pool, "connect").mockImplementation((async () => {
    sent.length = 0;
    const prelude: string[] = [];
    const client = await realConnect();
    const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = async (...a: unknown[]) => {
      if (typeof a[0] === "string") {
        if (/^\s*begin\b|\bset local\b/i.test(a[0])) prelude.push(a[0]);
        else if (pick(a[0])) sent.push([a[0], (a[1] as unknown[]) ?? [], [...prelude]]);
      }
      return realQuery(...a);
    };
    const realRelease = client.release.bind(client);
    client.release = (e?: Error | boolean) => {
      (client as unknown as { query: unknown }).query = realQuery;
      return realRelease(e);
    };
    return client;
  }) as unknown as typeof pool.connect);
  try {
    return { out: await call(), sent };
  } finally {
    spy.mockRestore();
  }
}

/**
 * Run `f` with a smaller scan bound: for the tests of how a walk crosses windows and where a start lands,
 * not of what a window costs (that test uses the real bound).
 */
async function withScanBound<T>(n: number, f: () => Promise<T>): Promise<T> {
  const { CHANGE_BOUNDS } = await import("../changes/bounds.js");
  const b = CHANGE_BOUNDS as { readScanEntries: number };
  const was = b.readScanEntries;
  b.readScanEntries = n;
  try {
    return await f();
  } finally {
    b.readScanEntries = was;
  }
}

/**
 * The shared buffers one statement reads, by EXPLAIN (ANALYZE, BUFFERS): what it touches, not how long it
 * takes. With a prelude (the read's own `begin` and `set local` statements), inside a transaction that
 * replays exactly those, then rolls back.
 */
async function buffersOf(sql: string, values: unknown[], prelude: string[] = []): Promise<number> {
  const client = await pool.connect();
  try {
    if (prelude.length === 0) await client.query("begin");
    for (const p of prelude) await client.query(p);
    const plan = (await client.query(`explain (analyze, buffers, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan;
    return (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
  } finally {
    await client.query("rollback").catch(() => {});
    client.release();
  }
}

/**
 * When this record began and the database's now. A time before the start is too old for every sector, and a
 * planted seen_at must be in the past, so tests that need "before" and "after" a time place both in between.
 */
async function recordSpan(): Promise<{ started: Date; now: Date }> {
  return (await pool.query(`select started_at as started, now() as now from change_log_meta where id = 1`)).rows[0];
}

/** The database's clock now, a few milliseconds after the last write (so "after it" is strictly after). */
async function dbNow(): Promise<Date> {
  await sleep(5);
  return (await pool.query(`select clock_timestamp() as t`)).rows[0].t as Date;
}

describe.skipIf(!HAS_DB)("get_changes: every input is checked at the edge", () => {
  // Mutations: decodeCursor takes any 20 digits (isXid8Text / isSeqText reduced to the digit test); parseSince
  // replaced by the old `Date.parse` check. Either makes a hostile input reach Postgres: a 500 over REST and raw
  // Postgres text over MCP.
  it("no cursor, since, sectors, kinds, limit or includeCurrent reaches a database error, in core, over REST, or over MCP", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { buildServer } = await import("../mcp/server.js");
    const { mirrorChanges } = await import("../rest/mirror.js");
    const { errorToStatus } = await import("../rest/router.js");
    const { QueryValidationError } = await import("./query.js");
    const { AccessDenied } = await import("../auth/index.js");
    const { currentGeneration } = await import("../changes/position.js");
    const u = await newUser();
    await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    const gen = (await currentGeneration(pool))!;
    const { encodeCursor, CURSOR_SECTOR_BITS } = await import("./changes.js");
    // A cursor sealed as the read seals one, at the numbers and the question given. The first build took
    // every case below as text; a number past 64 bits, or a name with no bit, cannot be sealed at all, so
    // those cases stay text (and are a reset for that reason too).
    const sealed = (txid: string, seq: string, told = "0", sectors = "*", kinds = "*", toldFor?: string[], user = u) =>
      encodeCursor({ position: { generation: gen, txid, seq }, told, toldFor, filter: { sectors, kinds } }, user);
    const changedOne = (c: string) => `${c.slice(0, 40)}${c[40] === "A" ? "B" : "A"}${c.slice(41)}`;
    const server = buildServer({ resolveCtx: async () => ctx, audit: () => {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    const hourAhead = new Date(Date.now() + 3_600_000).toISOString();
    // [label, arguments, what core must answer: a status, or the start of the refusal, and "schema" when the
    // adapters' input schemas refuse it before core (core itself takes only `includeCurrent: true`)]
    const cases: Array<[string, Record<string, unknown>, string, "schema"?]> = [
      ["seq 2^63", { cursor: sealed("1", "9223372036854775808") }, "reset"],
      ["seq twenty nines", { cursor: `c1.${gen}.1.99999999999999999999.0.0.*.*` }, "reset"],
      ["txid twenty nines", { cursor: `c1.${gen}.99999999999999999999.0.0.0.*.*` }, "reset"],
      ["txid xid8 max", { cursor: sealed("18446744073709551615", "0") }, "reset"],
      ["told twenty nines", { cursor: `c1.${gen}.1.0.99999999999999999999.0.*.*` }, "reset"],
      ["told xid8 max", { cursor: sealed("1", "0", "18446744073709551615") }, "reset"],
      ["negative", { cursor: `c1.${gen}.-1.0.0.0.*.*` }, "reset"],
      ["empty", { cursor: "" }, "reset"],
      ["huge", { cursor: `c1.${gen}.${"1".repeat(600)}` }, "reset"],
      ["unknown kind in cursor", { cursor: `c1.${gen}.1.0.0.0.*.nope` }, "reset"],
      ["unknown sector in cursor", { cursor: `c1.${gen}.1.0.0.0.weather.*` }, "reset"],
      ["told-for mask of five digits", { cursor: `c1.${gen}.1.0.0.fffff.*.*` }, "reset"],
      ["told-for mask not hex", { cursor: `c1.${gen}.1.0.0.zz.*.*` }, "reset"],
      ["told-for mask, every bit", { cursor: sealed("1", "0", "0", "*", "*", [...CURSOR_SECTOR_BITS]) }, "ok"],
      ["a wider question under a cursor", { cursor: sealed("1", "0", "0", "contacts"), sectors: ["calendar", "contacts"] }, "this cursor follows"],
      ["more kinds under a cursor", { cursor: sealed("1", "0", "0", "*", "removed"), kinds: ["changed", "removed"] }, "this cursor follows"],
      ["an ungranted sector under a cursor", { cursor: sealed("1", "0", "0", "contacts"), sectors: ["mail"] }, "access denied: mail. A cursor goes on without mail"],
      ["a cursor with one character changed", { cursor: changedOne(sealed("1", "0")) }, "reset"],
      ["another user's cursor", { cursor: sealed("1", "0", "0", "*", "*", undefined, randomUUID()) }, "reset"],
      ["a changed cursor and a wider question", { cursor: changedOne(sealed("1", "0", "0", "contacts")), sectors: ["calendar", "contacts"] }, "reset"],
      ["a changed cursor and an ungranted sector", { cursor: changedOne(sealed("1", "0", "0", "contacts")), sectors: ["mail"] }, "access denied: mail. A cursor goes on without mail"],
      ["year -10000", { since: "-010000-01-01T00:00:00Z" }, "since must be an ISO-8601 time"],
      ["year 275760", { since: "+275760-09-13T00:00:00.000Z" }, "since must be an ISO-8601 time"],
      ["a bare number", { since: "1" }, "since must be an ISO-8601 time"],
      ["no zone", { since: "2026-12-01T09:00:00" }, "since must be an ISO-8601 time"],
      ["date only", { since: "2026-12-01" }, "since must be an ISO-8601 time"],
      ["30 February", { since: "2026-02-30T00:00:00Z" }, "since names a time that does not exist"],
      ["hour 25", { since: "2026-12-01T25:00:00Z" }, "since names a time that does not exist"],
      ["second 60", { since: "2026-12-01T23:59:60Z" }, "since names a time that does not exist"],
      ["zone +24:00", { since: "2026-12-01T10:00:00+24:00" }, "since names a time that does not exist"],
      ["year 0000", { since: "0000-01-01T00:00:00Z" }, "since must be on or after 1970"],
      ["1969", { since: "1969-12-31T23:59:59Z" }, "since must be on or after 1970"],
      ["in an hour", { since: hourAhead }, "since is in the future"],
      ["year 2999", { since: "2999-01-01T00:00:00Z" }, "since is in the future"],
      ["29 February of a leap year", { since: "2024-02-29T12:00:00.123456789+05:30" }, "too_old"],
      ["the epoch", { since: "1970-01-01T00:00:00Z" }, "too_old"],
      ["sector __proto__", { sectors: ["__proto__"] }, "access denied"],
      ["sector empty", { sectors: [""] }, "access denied"],
      ["sector dotted", { sectors: ["contacts.x"] }, "sectors takes bare sector names"],
      ["kind __proto__", { kinds: ["__proto__"] }, "unknown kind"],
      ["limit 0", { limit: 0 }, "limit must be"],
      ["limit 1.5", { limit: 1.5 }, "limit must be"],
      ["limit 501", { limit: 501 }, "ok"], // capped at 500
      ["limit 1e308", { limit: 1e308 }, "ok", "schema"], // core caps it at 500; zod's int() refuses an unsafe integer
      ["cursor and since", { cursor: `c1.${gen}.1.0.0.0.*.*`, since: "2026-01-01T00:00:00Z" }, "give cursor or since"],
      ["includeCurrent on a reset", { includeCurrent: true, cursor: "x" }, "reset"],
      ["includeCurrent false", { includeCurrent: false }, "ok"],
      ["includeCurrent a string", { includeCurrent: "yes" }, "ok", "schema"],
      ["includeCurrent a number", { includeCurrent: 1 }, "ok", "schema"],
    ];
    for (const [label, args, want, schema] of cases) {
      // Core: a status, or one of the two refusals, never anything else.
      let core: string;
      let restWant = 200;
      try {
        core = (await getChanges(ctx, args as never)).status;
      } catch (e) {
        expect(e instanceof QueryValidationError || e instanceof AccessDenied, `${label}: ${String(e)}`).toBe(true);
        core = (e as Error).message;
        restWant = e instanceof AccessDenied ? 403 : 400;
      }
      expect(core.startsWith(want), `${label}: core said ${core}`).toBe(true);
      if (schema) restWant = 400;

      // REST: the handler, with the bearer already resolved to this ctx. Never a 500.
      const auth = await import("../auth/index.js");
      const rb = vi.spyOn(auth, "resolveBearer").mockResolvedValue(ctx);
      let status = 0;
      try {
        const res = {
          headersSent: false,
          writeHead(s: number) { status = s; return this; },
          setHeader() {},
          end() {},
        } as unknown as ServerResponse;
        const req = new EventEmitter() as unknown as IncomingMessage;
        req.headers = { authorization: "Bearer test", "content-type": "application/json" };
        await mirrorChanges({ req, res, params: {}, query: new URLSearchParams() }, args);
      } catch (e) {
        status = errorToStatus(e).status;
      } finally {
        rb.mockRestore();
      }
      expect(status, `${label}: REST`).toBe(restWant);

      // MCP: an answer, or an error whose text is ours (core's refusal, or the input schema's), never Postgres's.
      const r = await client.callTool({ name: "get_changes", arguments: args });
      const text = (r.content as Array<{ text: string }>)[0].text;
      const stamp = (t: string) => t.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>"); // the server's time moves on
      if (r.isError) expect(stamp(text) === stamp(core) || text.includes("Input validation error"), `${label}: MCP ${text}`).toBe(true);
      else expect(JSON.parse(text).status, `${label}: MCP`).toBe(core);
      if (schema) expect(r.isError, `${label}: MCP takes it`).toBe(true);
    }
    await client.close();
  }, 120_000);
});

describe.skipIf(!HAS_DB)("get_changes: one call costs about a page, whatever the inputs and the record", () => {
  // Mutations: the walk unbounded (its `limit` dropped); the kinds window unbounded; the since window
  // unbounded with the clock ignored (the first build's start); the read's walk plan not set (WALK_PLAN in
  // src/core/changes.ts: the planner then scans and sorts the whole table, here because another user's
  // entries are interleaved). Each then reads more than the bound allows. The sector is sized from the REAL
  // bound, so the test follows it.
  it("since and a kinds filter that matches nothing read at most the bound's share of a sector larger than it", async () => {
    const { markChangeClock } = await import("../changes/clock.js");
    const { CHANGE_BOUNDS } = await import("../changes/bounds.js");
    const n = 2 * CHANGE_BOUNDS.readScanEntries + 10_000; // more than two windows
    const u = await newUser();
    const c = await conn(u, "contacts");
    // Another user's entries interleaved with this one's, as on any record shared by several people: the
    // index's order then does not follow the table's, and a planner left to its estimates prefers reading
    // the whole table and sorting it to an ordered walk of 70,000 rows.
    const v = await newUser();
    const cv = await conn(v, "contacts");
    const { started } = await recordSpan();
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select case when g % 2 = 0 then $1::uuid else $5::uuid end, case when g % 2 = 0 then $2::uuid else $6::uuid end,
              'contacts', 'contact', 'changed', $3::timestamptz + interval '1 millisecond'
         from generate_series(1, 2 * $4) g`,
      [u, c, started, n, v, cv],
    );
    await pool.query("analyze change_log");
    await markChangeClock(); // the clock row the server writes every minute
    const ctx = ctxFor(u, ["contacts"]);
    const reads = (q: string) => q.includes("change_log l");
    const cost = async (sent: Sent[]) => {
      let b = 0;
      for (const [sql, values, prelude] of sent) b += await buffersOf(sql, values, prelude);
      return b;
    };
    // since now: every entry was seen before it. Exact: no change, status ok.
    const since = (await dbNow()).toISOString();
    const s = await capturing(() => settled(() => getChanges(ctx, { since })), reads);
    expect(s.out).toMatchObject({ status: "ok", count: 0 });
    const sinceBuffers = await cost(s.sent);

    // since before every entry: the first page comes at once, and the start stops at its first match.
    const e = await capturing(() => settled(() => getChanges(ctx, { since: started.toISOString(), limit: 100 })), reads);
    expect(e.out).toMatchObject({ count: 100, has_more: true });
    const earlyBuffers = await cost(e.sent);

    // kinds [replaced] from the start of the record: nothing matches. A short page whose cursor moved.
    const zero = await cursorAt(u, "0", "0", { sectors: "*", kinds: "replaced" });
    const k = await capturing(() => settled(() => getChanges(ctx, { cursor: zero, kinds: ["replaced"] })), reads);
    expect(k.out).toMatchObject({ count: 0, has_more: true });
    expect(k.out.cursor).not.toBe(zero);
    const kindsBuffers = await cost(k.sent);
    // The same call with the bound past the sector: what a read with no bound costs, in the same plan shape.
    const all = await withScanBound(n + 1, () =>
      capturing(() => settled(() => getChanges(ctx, { cursor: zero, kinds: ["replaced"] })), reads),
    );
    expect(all.out).toMatchObject({ count: 0, has_more: false });
    const wholeBuffers = await cost(all.sent);

    // A page of 100 with no filter, for the scale of "about a page".
    const zeroAll = await cursorAt(u, "0", "0");
    const p = await capturing(() => settled(() => getChanges(ctx, { cursor: zeroAll, limit: 100 })), reads);
    expect(p.out.count).toBe(100);
    const pageBuffers = await cost(p.sent);

    // A page, the since starts: a few pages of the index. The kinds call: one window, the bound's share of
    // the sector (about 0.47 here; measured 1,788 buffers against 3,829 for the whole sector).
    expect(pageBuffers).toBeLessThan(60);
    expect(sinceBuffers).toBeLessThan(60);
    expect(earlyBuffers).toBeLessThan(60);
    expect(kindsBuffers).toBeLessThan(wholeBuffers * 0.6);
    expect(kindsBuffers).toBeGreaterThan(wholeBuffers * 0.3); // the window is the real bound, not a smaller one
  }, 180_000);

  // Mutations: the walk with no limit — a kinds walk then reads the whole record in one call; the end of a
  // full window ignored — the walk then jumps to the gate and loses the matches after the window. And:
  // `has_more` without a moved cursor. The bound is 2,000 here, so 5,000 entries are more than two windows.
  it("a kinds walk over more than one window finds every match once, in order, and every call moves the cursor", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    // 5,000 changes with a removal every 1,250: more than two windows of plain changes between matches.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select $1, $2, 'contacts', 'contact', case when g % 1250 = 0 then 'removed' else 'changed' end, now() - interval '1 hour'
         from generate_series(1, 5000) g`,
      [u, c],
    );
    const want = (await pool.query(
      `select change_id from change_log where user_id = $1 and kind = 'removed' order by txid, seq`, [u],
    )).rows.map((r) => r.change_id as string);
    expect(want).toHaveLength(4);
    const ctx = ctxFor(u, ["contacts"]);
    let cursor = await cursorAt(u, "0", "0", { sectors: "*", kinds: "removed" });
    const got: string[] = [];
    let calls = 0;
    await withScanBound(2_000, async () => {
      for (;;) {
        const a = await getChanges(ctx, { cursor, kinds: ["removed"], limit: 3 });
        calls++;
        got.push(...a.changes.map((x) => x.change_id));
        if (a.has_more) expect(a.cursor, `call ${calls}`).not.toBe(cursor); // progress, always
        cursor = a.cursor;
        if (!a.has_more && !a.held_back) break;
        if (a.held_back) await sleep(100);
        if (calls > 200) throw new Error("did not converge");
      }
    });
    expect(got).toEqual(want);
    expect(calls).toBeGreaterThanOrEqual(3); // 5,000 entries do not fit one window of 2,000
  }, 60_000);
});

describe.skipIf(!HAS_DB)("get_changes: since, the clock and the gate", () => {
  // Mutation: the since window looks past the gate (`and l.txid < (select xmin from gate)` dropped): it then
  // finds the committed change above the open write, starts just before it, and the held change is never given.
  it("since while a lower write is open: the held change still comes, after it commits", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const x = await addContact(u, c, "X");
    const y = await addContact(u, c, "Y");
    const ctx = ctxFor(u, ["contacts"]);
    await sleep(50);
    const t0 = (await pool.query(`select now() as t`)).rows[0].t as Date;
    await sleep(20);
    const h = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await h.connect();
    let first: ChangesResult;
    try {
      await h.query("begin");
      await renameContact(x, "X held", h); // the lower transaction id, committed last
      await renameContact(y, "Y committed");
      first = await getChanges(ctx, { since: t0.toISOString() });
      await h.query("commit");
    } finally {
      await h.end();
    }
    const got = first.changes.map((e) => (e.fields as Record<string, unknown[]>).display_name[1]);
    const rest = await drain(ctx, first.cursor);
    const all = (await pool.query(`select change_id, fields from change_log where change_id = any($1)`, [rest.ids])).rows;
    const byId = new Map(all.map((r) => [r.change_id as string, (r.fields as Record<string, unknown[]>).display_name[1]]));
    got.push(...rest.ids.map((id) => byId.get(id)));
    expect(first.held_back).toBe(true);
    expect(got).toEqual(["X held", "Y committed"]);
  }, 60_000);

  // Mutation: the start takes the newest clock row whatever its time (`c.at <= since` dropped): a row written
  // after the change seen at `since` is above it, and the change is skipped.
  it("since starts from the newest clock row at or before it: nothing seen after it is skipped, nothing before it comes", async () => {
    const { markChangeClock } = await import("../changes/clock.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    const a = await addContact(u, c, "Before");
    await markChangeClock();
    await sleep(20);
    const t = (await pool.query(`select now() as t`)).rows[0].t as Date;
    await sleep(20);
    const b = await addContact(u, c, "After");
    await sleep(20);
    await markChangeClock();
    const answer = await settled(() => getChanges(ctxFor(u, ["contacts"]), { since: t.toISOString() }));
    expect(answer.status).toBe("ok");
    expect(answer.changes.map((x) => x.record_id)).toEqual([b]);
    expect(answer.changes.map((x) => x.record_id)).not.toContain(a);
  });

  // Mutation: ignore the clock (start the window from the oldest entry): the window (2,000 here) then ends
  // inside the 3,000 entries seen before `since`, and the answer is full of them.
  it("without scanning the record, since a recent time gives none of a large sector's older changes", async () => {
    const { markChangeClock } = await import("../changes/clock.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    const { started } = await recordSpan();
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select $1, $2, 'contacts', 'contact', 'changed', $3::timestamptz + interval '1 millisecond' from generate_series(1, 3000)`,
      [u, c, started],
    );
    await markChangeClock();
    const since = (await dbNow()).toISOString();
    const answer = await withScanBound(2_000, () => settled(() => getChanges(ctxFor(u, ["contacts"]), { since })));
    expect(answer).toMatchObject({ status: "ok", count: 0, has_more: false });
  });

  // Mutation: `h.seen_at >= $2` becomes `>` in positionAtTime: a time equal to the newest pruned one reads ok.
  it("a time equal to the newest pruned one is too old; a moment later is covered", async () => {
    const u = await newUser();
    await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const { started, now } = await recordSpan();
    // Whole milliseconds, like the since an agent sends; after the record began, so only the horizon decides.
    const prunedAt = new Date(started.getTime() + Math.ceil((now.getTime() - started.getTime()) / 2) + 1);
    await pool.query(`insert into change_log_horizon (user_id, sector, txid, seq, seen_at) values ($1, 'contacts', '1', 1, $2)`, [u, prunedAt]);
    expect((await getChanges(ctx, { since: prunedAt.toISOString() })).too_old).toEqual(["contacts"]);
    const later = new Date(prunedAt.getTime() + 1).toISOString();
    expect((await getChanges(ctx, { since: later })).status).toBe("ok");
  });

  // Mutation: the prune keeps clock rows past the age bound, or of another generation.
  it("the prune removes clock rows past the age bound and of another generation", async () => {
    const { pruneChangeLog } = await import("../changes/prune.js");
    const { currentGeneration } = await import("../changes/position.js");
    const gen = (await currentGeneration(pool))!;
    const other = randomUUID();
    await pool.query(
      `insert into change_log_clock (generation, at, txid) values ($1, now() - interval '40 days', '3'), ($2, now(), '3'), ($1, now(), '3')`,
      [gen, other],
    );
    let r = await pruneChangeLog();
    for (let i = 0; i < 50 && !r.ran; i++) { await sleep(100); r = await pruneChangeLog(); } // one prune at a time
    expect(r.ran).toBe(true);
    const left = (await pool.query(
      `select count(*) filter (where generation = $1 and at < now() - interval '30 days')::int as old,
              count(*) filter (where generation = $2)::int as other,
              count(*) filter (where generation = $1 and at > now() - interval '1 minute')::int as fresh
         from change_log_clock`, [gen, other],
    )).rows[0];
    expect(left).toMatchObject({ old: 0, other: 0 });
    expect(left.fresh).toBeGreaterThanOrEqual(1);
  });

  // Mutation: the clock row stores a later id than the snapshot's xmax (for instance its own transaction id + 1).
  it("a clock row is a lower bound: a transaction that starts after it takes an id at or above it", async () => {
    const { markChangeClock } = await import("../changes/clock.js");
    await markChangeClock();
    const row = (await pool.query(`select txid::text as txid, at from change_log_clock order by at desc limit 1`)).rows[0];
    const h = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await h.connect();
    try {
      await h.query("begin");
      const own = (await h.query(`select pg_current_xact_id()::text as id, now() as started`)).rows[0];
      expect(BigInt(own.id) >= BigInt(row.txid)).toBe(true);
      expect((own.started as Date).getTime()).toBeGreaterThanOrEqual((row.at as Date).getTime() - 1);
    } finally {
      await h.query("rollback").catch(() => {});
      await h.end();
    }
  });
});

describe.skipIf(!HAS_DB)("get_changes: a hold, the filter and the end of a walk", () => {
  // Mutation: the kinds filter dropped from the held-back check (`exists (select 1 from held h)`): a filtered
  // read then says held back for a change it will never give.
  it("held back counts only the changes the read would give", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const [x, y] = [await addContact(u, c, "Hal"), await addContact(u, c, "Ivy")];
    const ctx = ctxFor(u, ["contacts"]);
    const plain = await startNow(ctx, u);
    const removals = await startNow(ctx, u, { kinds: ["removed"] });
    const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await held.connect();
    try {
      await held.query("begin");
      await renameContact(x, "Hal (held)", held);
      await renameContact(y, "Ivy (committed)"); // a `changed` entry above the gate
      expect((await getChanges(ctx, { cursor: plain })).held_back).toBe(true);
      expect((await getChanges(ctx, { cursor: removals, kinds: ["removed"] })).held_back).toBe(false);
    } finally {
      await held.query("rollback").catch(() => {});
      await held.end();
    }
  });

  // Mutations: no held_since; held_since from the start of the transaction that holds the gate (that may be
  // another user's write, so it tells the caller about data it may not read); no message past
  // CHANGE_BOUNDS.heldWarnAfterMs; the hold's age taken from this process's clock (Date.now()).
  it("a hold says since when, and past the threshold tells the agent that a session must be ended", async () => {
    const { CHANGE_BOUNDS } = await import("../changes/bounds.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    const x = await addContact(u, c, "Lee");
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = await startNow(ctx, u);
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("begin");
      const mine = (await holder.query(`select pg_current_xact_id()::text as id, now() as started`)).rows[0];
      await sleep(30);
      await renameContact(x, "Lee (waiting)");
      const a = await getChanges(ctx, { cursor });
      expect(a.held_back).toBe(true);
      const since = new Date(a.held_since!);
      // Since the caller's OWN first waiting change was seen; never when the holder began (the holder here
      // stands for any session on the server: another user's sync, or a sector this key may not read).
      const waiting = (await pool.query(
        `select seen_at from change_log where user_id = $1 order by txid desc, seq desc limit 1`, [u],
      )).rows[0].seen_at as Date;
      expect(since.getTime()).toBe(waiting.getTime());
      expect(since.getTime()).toBeGreaterThan((mine.started as Date).getTime());
      // The hold is measured by the DATABASE's clock, the clock its start comes from: this process's clock an
      // hour ahead changes nothing. (Only while this test's hold is the gate: an older hold elsewhere on the
      // shared server may really be old. Wait a little for one to end.)
      const gateIs = async () => (await pool.query(`select pg_snapshot_xmin(pg_current_snapshot())::text as g`)).rows[0].g as string;
      for (let i = 0; i < 100 && (await gateIs()) !== mine.id; i++) await sleep(100);
      const ours = (await gateIs()) === mine.id;
      if (ours) expect(a.message).toBeUndefined(); // a fresh hold is not yet worth a message
      const ahead = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
      let skewed: ChangesResult;
      try {
        skewed = await getChanges(ctx, { cursor });
      } finally {
        ahead.mockRestore();
      }
      expect(skewed.held_back).toBe(true);
      if (ours) expect(skewed.message).toBeUndefined();
      // Past the threshold (set here to 1 ms), by the database's clock: the message.
      const b = CHANGE_BOUNDS as { heldWarnAfterMs: number };
      const was = b.heldWarnAfterMs;
      b.heldWarnAfterMs = 1;
      let late: ChangesResult;
      try {
        late = await getChanges(ctx, { cursor });
      } finally {
        b.heldWarnAfterMs = was;
      }
      expect(late.held_back).toBe(true);
      expect(late.message).toMatch(/held back since .*idle in a transaction.*pg_stat_activity.*keep your cursor/s);
    } finally {
      await holder.query("rollback").catch(() => {});
      await holder.end();
    }
  });

  // Mutations: the widening check in resolveRequest removed (a wider question then reads from where the narrow
  // one stopped, and skips the change the narrow one never looked at); the next cursor keeps the cursor's
  // filter instead of the narrowed one (the narrowed question then gets the wider one's changes back).
  it("a cursor narrows to fewer sectors or kinds, and the next cursor follows that; more is refused", async () => {
    const { QueryValidationError } = await import("./query.js");
    const { decodeCursor } = await import("./changes.js");
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const ctx = ctxFor(u, ["contacts", "calendar"]);

    // Wider is refused: sectors, and kinds (every kind named is no filter, so it is wider too).
    const narrow = await startNow(ctx, u, { sectors: ["contacts"] });
    const removals = await startNow(ctx, u, { kinds: ["removed"] });
    await addEvent(u, calendar, "Not looked at by the narrow question");
    const nia = await addContact(u, contacts, "Nia");
    const wider: Array<[string, { sectors?: string[]; kinds?: string[] }]> = [
      [narrow, { sectors: ["calendar", "contacts"] }],
      [narrow, { sectors: ["calendar"] }],
      [removals, { kinds: ["changed", "removed"] }],
      [removals, { kinds: ["replaced", "appeared", "changed", "removed", "returned"] }],
    ];
    for (const [cursor, other] of wider) {
      const e = await getChanges(ctx, { cursor, ...other }).catch((err: unknown) => err);
      expect(e, JSON.stringify(other)).toBeInstanceOf(QueryValidationError);
      expect((e as Error).message).toMatch(/this cursor follows .*and this call adds .*never more: a wider question would skip changes/);
    }
    // Left out: the cursor's own question.
    const kept = await settled(() => getChanges(ctx, { cursor: narrow }));
    expect(kept.changes.map((x) => x.record_id)).toEqual([nia]);
    expect(decodeCursor(kept.cursor, u)!.filter).toEqual({ sectors: "contacts", kinds: "*" });

    // Fewer: a cursor over every sector and kind narrows to contacts, then to removals; each next cursor
    // follows the narrower question, so leaving the filter out afterwards keeps it.
    const wide = await startNow(ctx, u);
    await addEvent(u, calendar, "Not in the narrowed question");
    const ora = await addContact(u, contacts, "Ora");
    const toContacts = await settled(() => getChanges(ctx, { cursor: wide, sectors: ["contacts"], limit: 1 }));
    expect(toContacts.changes.map((x) => x.record_id)).toEqual([ora]);
    expect(decodeCursor(toContacts.cursor, u)!.filter).toEqual({ sectors: "contacts", kinds: "*" });
    await addEvent(u, calendar, "Still not in it");
    await renameContact(ora, "Ora Renamed");
    await pool.query(`update contacts set deleted_at = now() where id = $1`, [ora]);
    const toRemovals = await settled(() => getChanges(ctx, { cursor: toContacts.cursor, kinds: ["removed"] }));
    expect(toRemovals.changes.map((x) => [x.kind, x.record_id])).toEqual([["removed", ora]]);
    expect(decodeCursor(toRemovals.cursor, u)!.filter).toEqual({ sectors: "contacts", kinds: "removed" });
    await addEvent(u, calendar, "And not now");
    const pia = await addContact(u, contacts, "Pia");
    await pool.query(`update contacts set deleted_at = now() where id = $1`, [pia]);
    const after = await settled(() => getChanges(ctx, { cursor: toRemovals.cursor }));
    expect(after.changes.map((x) => [x.kind, x.sector, x.record_id])).toEqual([["removed", "contacts", pia]]);
  });

  // Mutations: a cursor that names its sectors keeps a sector taken away (every call is then a 403, and the
  // change committed after the last read is never given); the 403 without its way on.
  it("a sector taken away never strands a cursor: it goes on with the sectors still granted, and misses nothing", async () => {
    const { AccessDenied } = await import("../auth/index.js");
    const { decodeCursor } = await import("./changes.js");
    const { errorToStatus } = await import("../rest/router.js");
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    await conn(u, "calendar");
    const both = ctxFor(u, ["contacts", "calendar"]);
    const start = await startNow(both, u, { sectors: ["contacts", "calendar"] });
    const first = await addContact(u, contacts, "Quin");
    const r1 = await settled(() => getChanges(both, { cursor: start, sectors: ["calendar", "contacts"] }));
    expect(r1.changes.map((x) => x.record_id)).toEqual([first]);
    const e = await addContact(u, contacts, "Rae"); // committed after the agent's last read
    const contactsOnly = ctxFor(u, ["contacts"]); // the person takes calendar away

    // Naming the sector taken away: a 403 that says how to go on, over REST too.
    const denied = await getChanges(contactsOnly, { cursor: r1.cursor, sectors: ["calendar", "contacts"] }).catch((x: unknown) => x);
    expect(denied).toBeInstanceOf(AccessDenied);
    expect((denied as Error).message).toMatch(/^access denied: calendar\. A cursor goes on without calendar: call again naming only sectors you are granted, or leave sectors out/);
    const rest = errorToStatus(denied);
    expect(rest.status).toBe(403);
    expect(rest.body.error).toMatch(/A cursor goes on without calendar/);

    // Both ways on deliver the change committed after the last read.
    const named = await settled(() => getChanges(contactsOnly, { cursor: r1.cursor, sectors: ["contacts"] }));
    expect(named.changes.map((x) => x.record_id)).toEqual([e]);
    const left = await settled(() => getChanges(contactsOnly, { cursor: r1.cursor }));
    expect(left.changes.map((x) => x.record_id)).toEqual([e]);
    // It says so without naming calendar: an answer names only sectors this key is granted or named.
    expect(left.message).toMatch(/This cursor now follows contacts: any sector it followed that this key is not granted is left out\./);
    expect(left.message).not.toMatch(/calendar/);
    expect(decodeCursor(left.cursor, u)!.filter.sectors).toBe("contacts");
    // Given back later, calendar is not in this cursor: it never looked at calendar while it was away.
    const after = await settled(() => getChanges(both, { cursor: left.cursor }));
    expect(after.message).toBeUndefined();
    expect(decodeCursor(after.cursor, u)!.filter.sectors).toBe("contacts");

    // None of the cursor's sectors still granted: a 403 that says to start a new cursor.
    const none = await getChanges(ctxFor(u, ["mail"]), { cursor: r1.cursor }).catch((x: unknown) => x);
    expect(none).toBeInstanceOf(AccessDenied);
    expect((none as Error).message).toMatch(/follows only sectors this key is not granted: start a new cursor/);
    expect((none as Error).message).not.toMatch(/calendar|contacts/);
    // Naming one of them then says the same: leaving sectors out would not help. It names only that one.
    const namedNone = await getChanges(ctxFor(u, ["mail"]), { cursor: r1.cursor, sectors: ["contacts"] }).catch((x: unknown) => x);
    expect(namedNone).toBeInstanceOf(AccessDenied);
    expect((namedNone as Error).message).toMatch(/^access denied: contacts\. This cursor follows only sectors this key is not granted/);
    expect((namedNone as Error).message).not.toMatch(/calendar/);
  });

  // A walk past the horizon is not told again whatever `told` says: its position is above the horizon. The
  // test below covers the case where `told` decides.
  it("too old is said once per cursor walk, and again only when the record is pruned again", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    for (let i = 0; i < 3; i++) await plant(u, c, "contacts", new Date(Date.now() - 40 * 86_400_000));
    const young: string[] = [];
    for (let i = 0; i < 4; i++) young.push(await plant(u, c, "contacts", new Date()));
    await pruneOld(u, "contacts");

    const first = await settled(() => getChanges(ctx, { cursor, limit: 1 }));
    expect(first).toMatchObject({ status: "too_old", too_old: ["contacts"] });
    const second = await settled(() => getChanges(ctx, { cursor: first.cursor, limit: 1 }));
    expect(second.status).toBe("ok"); // the walk continues below the horizon: not said again
    expect(second.message).toBeUndefined();
    const rest = await drain(ctx, second.cursor);
    expect([...first.changes, ...second.changes].map((x) => x.change_id).concat(rest.ids)).toEqual(young);

    // A later prune moves the horizon past the second cursor: that is new loss, and it is said again.
    const last = (await pool.query(`select txid::text as t, seq::text as s from change_log where change_id = $1`, [young[3]])).rows[0];
    await pool.query(
      `update change_log_horizon set txid = $2::xid8, seq = $3::bigint, moved_by = pg_current_xact_id() where user_id = $1 and sector = 'contacts'`,
      [u, last.t, last.s],
    );
    expect((await getChanges(ctx, { cursor: second.cursor, limit: 1 })).too_old).toEqual(["contacts"]);
  });

  // Mutations: `told` ignored (`h.moved_by > $5` dropped); `told` not carried into the next cursor. One
  // cursor over two sectors: its pages of calendar entries end below the contacts horizon, so without `told`
  // every page says too old again for the same prune. (A prune deletes only below the gate, so a cursor that
  // reads a sector is above that sector's horizon after one call; it is the OTHER sectors' pages that stay
  // below it.)
  it("a cursor over several sectors is told of one prune once, while its pages are still below the horizon", async () => {
    const u = await newUser();
    const calendar = await conn(u, "calendar");
    const contacts = await conn(u, "contacts");
    const ctx = ctxFor(u, ["calendar", "contacts"]);
    const cursor = (await getChanges(ctx, {})).cursor;
    const cal: string[] = [];
    for (let i = 0; i < 3; i++) cal.push(await plant(u, calendar, "calendar", new Date()));
    for (let i = 0; i < 2; i++) await plant(u, contacts, "contacts", new Date(Date.now() - 40 * 86_400_000));
    const kept = await plant(u, contacts, "contacts", new Date());
    await pruneOld(u, "contacts");

    const pages: ChangesResult[] = [];
    let next = cursor;
    for (let i = 0; i < 4; i++) {
      const a = await settled(() => getChanges(ctx, { cursor: next, limit: 1 }));
      pages.push(a);
      next = a.cursor;
    }
    expect(pages.map((a) => a.status)).toEqual(["too_old", "ok", "ok", "ok"]);
    expect(pages[0].too_old).toEqual(["contacts"]);
    expect(pages.flatMap((a) => a.changes.map((x) => x.change_id))).toEqual([...cal, kept]);
  });

  // Mutation: the prune's upsert leaves moved_by alone when it moves a horizon again: the second prune then
  // looks already told, and the walk loses changes without a word.
  it("a later prune of the same sector is reported to a cursor that was told of the first", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const prune = () => pruneOld(u, "contacts");
    const cursor = (await getChanges(ctx, {})).cursor;
    await plant(u, c, "contacts", new Date(Date.now() - 40 * 86_400_000));
    await prune();
    const first = await settled(() => getChanges(ctx, { cursor }));
    expect(first.too_old).toEqual(["contacts"]);
    await plant(u, c, "contacts", new Date(Date.now() - 40 * 86_400_000));
    await prune();
    const second = await settled(() => getChanges(ctx, { cursor: first.cursor }));
    expect(second.too_old).toEqual(["contacts"]);
    expect((await settled(() => getChanges(ctx, { cursor: second.cursor }))).status).toBe("ok");
  });

  // Mutation: the since answer's cursor carries told = 0 instead of the newest move: the walk after it then
  // reports a horizon that since already weighed (it only removed changes seen before since), on every page.
  it("after a start from a time, a horizon that only removed older changes is not reported on the walk", async () => {
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const ctx = ctxFor(u, ["calendar", "contacts"]);
    const { started, now } = await recordSpan();
    const t = (f: number) => new Date(started.getTime() + Math.floor((now.getTime() - started.getTime()) * f));
    const x = await plant(u, calendar, "calendar", t(0.6));
    const xp = (await pool.query(`select txid::text as t, seq::text as s from change_log where change_id = $1`, [x])).rows[0];
    // Contacts was pruned up to just after x, and what went was seen before `since`.
    await pool.query(
      `insert into change_log_horizon (user_id, sector, txid, seq, seen_at, moved_by)
       values ($1, 'contacts', $2::xid8, $3::bigint + 1, $4, pg_current_xact_id())`,
      [u, xp.t, xp.s, t(0.3)],
    );
    const y = await plant(u, contacts, "contacts", t(0.7));
    const first = await settled(() => getChanges(ctx, { since: t(0.5).toISOString(), limit: 1 }));
    expect(first).toMatchObject({ status: "ok", count: 1 });
    expect(first.changes[0].change_id).toBe(x);
    const second = await settled(() => getChanges(ctx, { cursor: first.cursor, limit: 1 }));
    expect(second.status).toBe("ok");
    expect(second.changes.map((e) => e.change_id)).toEqual([y]);
  });

  // Mutation: has_more = a page of exactly `limit` rows (no extra row read): the last page then says more, and
  // costs one empty call.
  it("an exactly full last page says has_more false", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = await startNow(ctx, u);
    for (const n of ["Oli", "Pat", "Quin"]) await addContact(u, c, n);
    const a = await settled(() => getChanges(ctx, { cursor, limit: 3 }));
    expect(a).toMatchObject({ count: 3, has_more: false });
    const b = await settled(() => getChanges(ctx, { cursor, limit: 2 }));
    expect(b).toMatchObject({ count: 2, has_more: true });
    const c2 = await settled(() => getChanges(ctx, { cursor: b.cursor, limit: 2 }));
    expect(c2).toMatchObject({ count: 1, has_more: false });
  });
});

// ── 9. The second review round (design note, section 16) ────────────────────────────────────────────

/**
 * How many entries of the record one statement examined, by EXPLAIN (ANALYZE): the rows every scan of
 * change_log produced, over all its loops. That is what the read's bound counts, and unlike buffers it does
 * not depend on how the rows lie on disk. Replayed under the read's own prelude, like `buffersOf`.
 */
async function examinedOf(sent: Sent[]): Promise<number> {
  let n = 0;
  const walk = (node: Record<string, unknown>): void => {
    if (node["Relation Name"] === "change_log") n += Number(node["Actual Rows"] ?? 0) * Number(node["Actual Loops"] ?? 1);
    for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
  };
  for (const [sql, values, prelude] of sent) {
    const client = await pool.connect();
    try {
      if (prelude.length === 0) await client.query("begin");
      for (const p of prelude) await client.query(p);
      walk((await client.query(`explain (analyze, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  }
  return n;
}

/**
 * What a statement CAN touch, whatever plan the planner picks: each statement is replayed under the read's
 * own settings three times, as sent and with its joins forced each way (no nested loop; nested loop only).
 * `most`: the most entries any of those plans examined (summed over the statements). `conds`: the index
 * condition of every scan of change_log in every plan ("" for a scan with none).
 */
async function examinedEveryPlan(sent: Sent[]): Promise<{ most: number; conds: string[] }> {
  const ways = ["", "set local enable_nestloop = off", "set local enable_mergejoin = off; set local enable_hashjoin = off"];
  const conds: string[] = [];
  let most = 0;
  for (const [sql, values, prelude] of sent) {
    let top = 0;
    for (const way of ways) {
      let n = 0;
      const walk = (node: Record<string, unknown>): void => {
        if (node["Relation Name"] === "change_log") {
          n += Number(node["Actual Rows"] ?? 0) * Number(node["Actual Loops"] ?? 1);
          conds.push(String(node["Index Cond"] ?? ""));
        }
        for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
      };
      const client = await pool.connect();
      try {
        if (prelude.length === 0) await client.query("begin");
        for (const p of prelude) await client.query(p);
        if (way) await client.query(way);
        walk((await client.query(`explain (analyze, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan);
      } finally {
        await client.query("rollback").catch(() => {});
        client.release();
      }
      top = Math.max(top, n);
    }
    most += top;
  }
  return { most, conds };
}

/** Follow a cursor to the end, as the contract says: again while has_more or held_back. */
async function walkAll(ctx: AuthContext, cursor: string, opts: Record<string, unknown>) {
  const ids: string[] = [];
  let c = cursor;
  for (let i = 0; i < 2000; i++) {
    const a = await getChanges(ctx, { cursor: c, ...opts });
    ids.push(...a.changes.map((x) => x.change_id));
    if (a.has_more && a.cursor === c) throw new Error(`has_more with a cursor that did not move, call ${i}`);
    c = a.cursor;
    if (!a.has_more && !a.held_back) return { ids, cursor: c, calls: i + 1 };
    if (a.held_back && !a.has_more) await sleep(50);
  }
  throw new Error("the walk did not end");
}

describe.skipIf(!HAS_DB)("get_changes: one budget per call, and the cursor's memory", () => {
  // Mutations: the held-back walk run on every call (also when has_more throws its answer away), or with its
  // own full window; the page given its own full window after a `since` start. Each adds a second window of
  // examined entries to one call. Counted as entries examined (EXPLAIN ANALYZE rows), not as time.
  it("every shape of call examines one budget of entries, never two", async () => {
    const B = 3_000;
    const u = await newUser();
    const c = await conn(u, "contacts");
    const { started, now } = await recordSpan();
    const t = (f: number) => new Date(started.getTime() + Math.floor((now.getTime() - started.getTime()) * f));
    // 2B entries below the gate, all seen before `since`; then B committed entries ABOVE the gate, as a long
    // hold leaves them. They are planted at a transaction id far past the cluster's, so no session on the
    // shared server is held for this test, and deleted after it.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select $1, $2, 'contacts', 'contact', 'changed', $3 from generate_series(1, $4)`,
      [u, c, t(0.2), 2 * B],
    );
    const rows = (await pool.query(`select txid::text t, seq::text s from change_log where user_id = $1 order by txid, seq`, [u])).rows;
    const xmax = (await pool.query(`select pg_snapshot_xmax(pg_current_snapshot())::text as x`)).rows[0].x as string;
    await pool.query(
      `insert into change_log (txid, user_id, connection_id, sector, object, kind, seen_at)
       select $3::xid8, $1, $2, 'contacts', 'contact', 'changed', $4 from generate_series(1, $5)`,
      [u, c, (BigInt(xmax) + 50_000_000n).toString(), t(0.3), B],
    );
    try {
      await pool.query("analyze change_log");
      const ctx = ctxFor(u, ["contacts"]);
      const reads = (q: string) => q.includes("change_log l");
      const since = t(0.5).toISOString();
      const fromZero = await cursorAt(u, "0", "0", { sectors: "*", kinds: "replaced" });
      const mid = rows[Math.floor(1.5 * B)]; // half a budget below the gate, then the entries above it
      const fromMid = await cursorAt(u, mid.t, mid.s, { sectors: "*", kinds: "replaced" });
      const fromZeroAll = await cursorAt(u, "0", "0");
      const shapes: Array<[string, () => Promise<ChangesResult>]> = [
        ["kinds, a full window below the gate", () => getChanges(ctx, { cursor: fromZero, kinds: ["replaced"] })],
        ["kinds, half below the gate and the rest above it", () => getChanges(ctx, { cursor: fromMid, kinds: ["replaced"] })],
        ["since with no match in a full window", () => getChanges(ctx, { since, limit: 100 })],
        ["since and kinds", () => getChanges(ctx, { since, kinds: ["replaced"] })],
        ["a page of 100", () => getChanges(ctx, { cursor: fromZeroAll, limit: 100 })],
      ];
      const seen: string[] = [];
      for (const [label, call] of shapes) {
        const r = await withScanBound(B, () => capturing(call, reads));
        const n = await examinedOf(r.sent);
        seen.push(`${label}: ${n}`);
        // One budget, plus the page (a page without kinds is not part of the budget: it is what was asked
        // for) and the one row each walk looks past its end.
        expect(n, seen.join("; ")).toBeLessThanOrEqual(B + 100 + 10);
      }
      // The kinds call below the gate is the whole budget (so the bound in use is the one set here).
      expect(Number(seen[0].split(": ")[1])).toBeGreaterThanOrEqual(B);
    } finally {
      await pool.query(`delete from change_log where user_id = $1 and txid > $2::xid8`, [u, xmax]);
    }
  }, 120_000);

  // Mutation: each sector's walk given a share of the window (window / sectors) in place of the whole window.
  // The merged window then ends past entries of the dense sector that no walk examined, and the matches
  // among them are lost; a plain walk loses the entries themselves.
  it("a window over sectors of very different density examines every entry of each, in order", async () => {
    const u = await newUser();
    const ca = await conn(u, "contacts");
    const cb = await conn(u, "calendar");
    // One transaction, in order: contacts dense (a removal every 97th), calendar sparse across the whole span.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind)
       select $1, case when g % 40 = 0 then $3::uuid else $2::uuid end,
              case when g % 40 = 0 then 'calendar' else 'contacts' end, 'contact',
              case when g % 97 = 0 and g % 40 <> 0 then 'removed' else 'changed' end
         from generate_series(1, 1200) g order by g`,
      [u, ca, cb],
    );
    const want = async (kind?: string) => (await pool.query(
      `select change_id from change_log where user_id = $1 ${kind ? "and kind = $2" : ""} order by txid, seq`,
      kind ? [u, kind] : [u],
    )).rows.map((r) => r.change_id as string);
    const removed = await want("removed");
    expect(removed.length).toBeGreaterThan(10);
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    await withScanBound(200, async () => {
      for (const sectors of [["calendar", "contacts"], undefined]) {
        for (const limit of [1, 100]) {
          const filter = { sectors: sectors ? "calendar,contacts" : "*", kinds: "removed" };
          const r = await walkAll(ctx, await cursorAt(u, "0", "0", filter), { kinds: ["removed"], limit, ...(sectors ? { sectors } : {}) });
          expect(r.ids, `${filter.sectors} limit ${limit}`).toEqual(removed);
        }
      }
      const all = await walkAll(ctx, await cursorAt(u, "0", "0"), { limit: 7 });
      expect(all.ids).toEqual(await want());
    });
  }, 120_000);

  // Mutation: has_more from a full window alone, without looking one entry past it: a window that ends
  // exactly at the last entry below the gate then says more, and costs one empty call.
  it("under kinds, a window that ends exactly at the last entry says has_more false", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    // 50 entries, removals at the 48th, 49th and 50th: the last match is the window's last entry.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind)
       select $1, $2, 'contacts', 'contact', case when g >= 48 then 'removed' else 'changed' end
         from generate_series(1, 50) g order by g`,
      [u, c],
    );
    await withScanBound(50, async () => {
      const start = await cursorAt(u, "0", "0", { sectors: "*", kinds: "removed" });
      const a = await settled(() => getChanges(ctx, { cursor: start, kinds: ["removed"], limit: 3 }));
      expect(a).toMatchObject({ count: 3, has_more: false });
      const b = await settled(() => getChanges(ctx, { cursor: start, kinds: ["removed"], limit: 2 }));
      expect(b).toMatchObject({ count: 2, has_more: true });
      const b2 = await settled(() => getChanges(ctx, { cursor: b.cursor, kinds: ["removed"], limit: 2 }));
      expect(b2).toMatchObject({ count: 1, has_more: false });
      // One entry more: the window is full and something lies past it, so has_more stays true.
      await plant(u, c, "contacts", new Date(), "changed");
      const more = await settled(() => getChanges(ctx, { cursor: start, kinds: ["removed"], limit: 3 }));
      expect(more).toMatchObject({ count: 3, has_more: true });
    });
  });

  // Mutation: a `since` window that fills with no entry seen at or after `since` starts at the gate (it
  // must start after the last entry examined): every entry past that window is skipped.
  it("since: a window that holds only older entries goes on from its end, and finds what came after", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const { started, now } = await recordSpan();
    const t = (f: number) => new Date(started.getTime() + Math.floor((now.getTime() - started.getTime()) * f));
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select $1, $2, 'contacts', 'contact', 'changed', $3 from generate_series(1, 120)`,
      [u, c, t(0.2)],
    );
    const later: string[] = [];
    for (let i = 0; i < 5; i++) later.push(await plant(u, c, "contacts", t(0.8)));
    const ctx = ctxFor(u, ["contacts"]);
    await withScanBound(50, async () => {
      const first = await settled(() => getChanges(ctx, { since: t(0.5).toISOString(), limit: 500 }));
      expect(first.status).toBe("ok");
      const rest = await walkAll(ctx, first.cursor, { limit: 500 });
      const got = [...first.changes.map((x) => x.change_id), ...rest.ids];
      expect(got.slice(-5)).toEqual(later);
    });
  });

  // Mutation: `>` for `>=` in the since walk. A since is cut to milliseconds and seen_at keeps microseconds,
  // so only an entry seen on a whole millisecond can tie: this one is planted on one.
  it("since: an entry seen exactly at the time comes, and the one before it does not", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const { started, now } = await recordSpan();
    const at = new Date(started.getTime() + Math.floor((now.getTime() - started.getTime()) / 2)); // a whole millisecond
    const before = await plant(u, c, "contacts", new Date(at.getTime() - 1));
    const tie = await plant(u, c, "contacts", at);
    const after = await plant(u, c, "contacts", new Date(at.getTime() + 1));
    const a = await settled(() => getChanges(ctxFor(u, ["contacts"]), { since: at.toISOString() }));
    expect(a.changes.map((x) => x.change_id)).toEqual([tie, after]);
    expect(a.changes.map((x) => x.change_id)).not.toContain(before);
  });

  // Mutations: the walk plan set for the session (`set` in place of `set local`): the next read on that
  // pooled connection, any read, then runs without table scans; the defaults not restored before the current
  // values are read (QUERY_PLAN dropped): query's own statement then runs under the walks' plan.
  it("the walks' plan holds for the walks only: the current values and the next user of the connection get the defaults", async () => {
    const SHOW = `select pg_backend_pid() as pid, current_setting('enable_seqscan') || '/' ||
                         current_setting('enable_bitmapscan') || '/' || current_setting('jit') as plan`;
    const defaults = async () => {
      const k = await pool.connect();
      try {
        return (await k.query(SHOW)).rows[0] as { pid: number; plan: string };
      } finally {
        k.release();
      }
    };
    const base = (await defaults()).plan;
    expect(base.startsWith("on/on/")).toBe(true);
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = await startNow(ctx, u);
    await addContact(u, c, "Sol");
    const realConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    const during: string[] = [];
    let pid = -1;
    const spy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      during.length = 0;
      const client = await realConnect();
      const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      pid = ((await realQuery(SHOW)) as { rows: { pid: number }[] }).rows[0].pid;
      (client as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        const sql = typeof a[0] === "string" ? a[0] : "";
        const what = sql.includes("change_log l") ? "walk" : /\bfrom\s+"?contacts"?/i.test(sql) ? "current" : null;
        if (what) during.push(`${what}:${((await realQuery(SHOW)) as { rows: { plan: string }[] }).rows[0].plan}`);
        return realQuery(...a);
      };
      const realRelease = client.release.bind(client);
      client.release = (e?: Error | boolean) => {
        (client as unknown as { query: unknown }).query = realQuery;
        return realRelease(e);
      };
      return client;
    }) as unknown as typeof pool.connect);
    let out: ChangesResult;
    try {
      out = await settled(() => getChanges(ctx, { cursor, includeCurrent: true }));
    } finally {
      spy.mockRestore();
    }
    expect(out.changes[0].current).toMatchObject({ display_name: "Sol" });
    expect(during.some((d) => d.startsWith("current:")), during.join(" ")).toBe(true);
    for (const d of during) expect(d, during.join(" ")).toBe(d.startsWith("walk:") ? "walk:off/off/off" : `current:${base}`);
    // The pool hands the same idle connection out next (last in, first out): it has the defaults.
    const next = await defaults();
    expect(next.pid).toBe(pid);
    expect(next.plan).toBe(base);
  });

  // Mutation: `told` advanced on every call (to the newest move over the asked sectors), not only when a
  // prune was reported: a call while calendar was taken away then counts calendar's prune as told.
  it("told moves only when something is said: a prune made while a sector was away is said when it returns", async () => {
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const both = ctxFor(u, ["contacts", "calendar"]);
    const x0 = await plant(u, contacts, "contacts", new Date()); // below the cursor
    const cursor = await startNow(both, u);
    const y1 = await plant(u, contacts, "contacts", new Date());
    for (let i = 0; i < 2; i++) await plant(u, calendar, "calendar", new Date(Date.now() - 40 * 86_400_000));
    await plant(u, calendar, "calendar", new Date());
    await plant(u, contacts, "contacts", new Date());
    // Calendar is taken away; its prune moves its horizon past the cursor. Then a prune of contacts that
    // removed only what lies below the cursor (a later move, so a higher moved_by).
    const contactsOnly = ctxFor(u, ["contacts"]);
    await pruneOld(u, "calendar");
    await pool.query(`update change_log set seen_at = now() - interval '40 days' where change_id = $1`, [x0]);
    await pruneOld(u, "contacts");
    const away = await settled(() => getChanges(contactsOnly, { cursor, limit: 1 }));
    expect(away).toMatchObject({ status: "ok" }); // contacts lost nothing after the cursor
    expect(away.changes.map((x) => x.change_id)).toEqual([y1]);
    const back = await settled(() => getChanges(both, { cursor: away.cursor, limit: 1 }));
    expect(back.too_old).toEqual(["calendar"]);
  });

  // Mutation: `told` applied to every asked sector (toldFor ignored): a sector granted after the cursor was
  // told of another sector's later prune looks told of its own older one, and its loss is never said.
  it("a sector granted after the cursor was told of a prune is told of its own older prune", async () => {
    const u = await newUser();
    const contacts = await conn(u, "contacts");
    const calendar = await conn(u, "calendar");
    const contactsOnly = ctxFor(u, ["contacts"]);
    const cursor = await startNow(contactsOnly, u);
    const gone = [await plant(u, contacts, "contacts", new Date()), await plant(u, contacts, "contacts", new Date())];
    const young = await plant(u, contacts, "contacts", new Date());
    for (let i = 0; i < 2; i++) await plant(u, calendar, "calendar", new Date(Date.now() - 40 * 86_400_000));
    const kept = await plant(u, calendar, "calendar", new Date());
    const later = await plant(u, contacts, "contacts", new Date()); // keeps the first page below calendar's horizon
    await pruneOld(u, "calendar"); // the older move
    await pool.query(`update change_log set seen_at = now() - interval '40 days' where change_id = any($1::uuid[])`, [gone]);
    await pruneOld(u, "contacts"); // the later one, so a higher moved_by
    const first = await settled(() => getChanges(contactsOnly, { cursor, limit: 1 }));
    expect(first).toMatchObject({ status: "too_old", too_old: ["contacts"], has_more: true });
    expect(first.changes.map((x) => x.change_id)).toEqual([young]);
    // The person grants calendar: the cursor was never told about it, whatever `told` says.
    const granted = await settled(() => getChanges(ctxFor(u, ["contacts", "calendar"]), { cursor: first.cursor }));
    expect(granted.too_old).toEqual(["calendar"]);
    expect(granted.changes.map((x) => x.change_id)).toEqual([kept, later]);
  });
});

// ── 10. A position tells nothing about what the caller may not read (plan, "A position tells nothing") ──

/** `n` new mails, through the capture trigger (one `appeared` each). */
async function addMail(userId: string, c: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pool.query(
      `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
       values ($1, $2, $3, 'invented subject', 'sender@example.test', now(), '{}')`,
      [c, userId, `mail-${randomUUID()}`],
    );
  }
}

/** The answer to a cursor, without the cursor (a fresh one each time); and that cursor opens for `userId`. */
async function answerTo(ctx: AuthContext, cursor: string): Promise<Omit<ChangesResult, "cursor">> {
  const { decodeCursor } = await import("./changes.js");
  const { cursor: fresh, ...rest } = await getChanges(ctx, { cursor });
  expect(decodeCursor(fresh, ctx.userId)).not.toBeNull();
  return rest;
}

/** THE one answer to a cursor that Postern did not give this caller (or that a restore made stale). */
const START_AGAIN = {
  status: "reset", truncated: true, count: 0, changes: [], has_more: false, held_back: false,
  message:
    "This cursor is not one that this store gave you (the store was restored from a backup or its key was changed, " +
    "or the cursor was changed). Read the current state of the sectors you follow with query, then continue from cursor.",
  bounds: { max_age_days: 30, max_entries_per_sector: 500_000 },
};

describe.skipIf(!HAS_DB)("get_changes: a position tells nothing about what the caller may not read", () => {
  // The first build answered made-up numbers with an oracle; a review bisected the record's counters with
  // about 40 calls. Now a caller cannot make or change a cursor at all, and this attacks exactly that: the
  // seal. Every case below is a genuine cursor of this user with its BYTES changed, and most keep the
  // real length (75 bytes, 100 characters) and the form's version, so they reach the seal and are refused
  // there, not by a check of their shape. Mutations: the tag not checked (a flipped bit of the sealed
  // fields then opens as other numbers); the user left out of the associated data.
  it("a caller cannot make or change a cursor: every bit flipped, every cut and every extension, gets the one answer", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { buildServer } = await import("../mcp/server.js");
    const { mirrorChanges } = await import("../rest/mirror.js");
    const { resolveBearer } = await import("../auth/index.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    const key = randomBytes(32).toString("base64url");
    await pool.query(
      `insert into agent_grants (user_id, agent_id, key_hash, sectors) values ($1, 'position-seal-agent', $2, '{contacts}')`,
      [u, createHash("sha256").update(key).digest("hex")],
    );
    const ctx = await resolveBearer(key);
    const start = await startNow(ctx, u);
    for (const n of ["Abe", "Bea"]) await addContact(u, c, n);
    const honest = (await settled(() => getChanges(ctx, { cursor: start, limit: 1 }))).cursor; // a cursor after a page
    expect((await answerTo(ctx, honest)).status).toBe("ok");
    const bytes = Buffer.from(honest, "base64url");
    expect(bytes).toHaveLength(75);

    const made: Array<[string, Buffer]> = [];
    for (let i = 0; i < bytes.length; i++) {
      for (let bit = 0; bit < 8; bit++) {
        const b = Buffer.from(bytes);
        b[i] ^= 1 << bit;
        made.push([`byte ${i} bit ${bit} flipped`, b]);
      }
    }
    for (let n = 0; n < bytes.length; n++) {
      made.push([`cut to ${n} bytes`, bytes.subarray(0, n)]);
      made.push([`cut to ${n} bytes, filled back to the real length`, Buffer.concat([bytes.subarray(0, n), Buffer.alloc(bytes.length - n)])]);
      made.push([`a byte inserted at ${n}, at the real length`, Buffer.concat([bytes.subarray(0, n), Buffer.of(0), bytes.subarray(n, bytes.length - 1)])]);
    }
    for (const extra of [1, 2, 3, 75]) made.push([`made longer by ${extra} bytes`, Buffer.concat([bytes, Buffer.alloc(extra, 7)])]);
    const atRealLength = made.filter(([, b]) => b.length === bytes.length && b[0] === bytes[0]).length;
    expect(atRealLength).toBeGreaterThan(600); // most of them reach the seal

    for (const [label, b] of made) expect(await answerTo(ctx, b.toString("base64url")), label).toEqual(START_AGAIN);

    // The same answer over the MCP tool and the REST mirror, for a spread of them.
    const server = buildServer({ resolveCtx: () => resolveBearer(key), audit: () => {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      for (const [label, b] of made.filter((_m, i) => i % 37 === 0)) {
        const cursor = b.toString("base64url");
        const viaMcp = JSON.parse(((await client.callTool({ name: "get_changes", arguments: { cursor } })).content as Array<{ text: string }>)[0].text);
        let body = "";
        let status = 0;
        const res = {
          headersSent: false,
          writeHead(x: number) { status = x; return this; },
          setHeader() {},
          end(p?: string) { body += p ?? ""; },
        } as unknown as ServerResponse;
        const req = new EventEmitter() as unknown as IncomingMessage;
        req.headers = { authorization: `Bearer ${key}` };
        await mirrorChanges({ req, res, params: {}, query: new URLSearchParams() }, { cursor });
        const viaRest = JSON.parse(body);
        expect(status, label).toBe(200);
        for (const a of [viaMcp, viaRest]) {
          const { cursor: _fresh, ...rest } = a;
          expect(rest, label).toEqual(START_AGAIN);
        }
      }
    } finally {
      await client.close();
    }
  }, 120_000);

  // A restore is the honest way to a stale cursor: an agent holds a GENUINE cursor, sealed by this
  // installation for this user, whose position the restored record never reached (an older dump restored
  // in place: the cluster's transaction ids, or the record's entry numbers, are behind it), or that is of
  // another record (another generation). Each is the one answer. Mutations: a cursor ahead of the sequence
  // answered `ok`; ahead of the cluster answered `ok`; the generation not compared.
  it("a genuine cursor ahead of the sequence, ahead of the cluster, or of another record, is the one answer", async () => {
    const { encodeCursor } = await import("./changes.js");
    const { currentGeneration } = await import("../changes/position.js");
    const u = await newUser();
    await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const gen = (await currentGeneration(pool))!;
    const facts = (await pool.query(
      `select pg_snapshot_xmin(pg_current_snapshot())::text as gate, pg_snapshot_xmax(pg_current_snapshot())::text as xmax,
              coalesce(pg_sequence_last_value(pg_get_serial_sequence('change_log', 'seq')::regclass), 0)::text as seq`,
    )).rows[0] as { gate: string; xmax: string; seq: string };
    const at = (txid: string, seq: string, told = "0", generation = gen) =>
      encodeCursor({ position: { generation, txid, seq }, told, filter: { sectors: "*", kinds: "*" } }, u);
    // The same cursor, not ahead: what the stale ones are compared with.
    expect((await answerTo(ctx, at(facts.gate, facts.seq))).status).toBe("ok");
    const stale: Array<[string, string]> = [
      ["one entry ahead of the sequence", at(facts.gate, (BigInt(facts.seq) + 1n).toString())],
      ["far ahead of the sequence", at(facts.gate, (1n << 62n).toString())],
      ["ahead of the cluster", at((BigInt(facts.xmax) + 1_000_000_000n).toString(), "0")],
      ["far ahead of the cluster", at((1n << 62n).toString(), "0")],
      ["told of a prune the cluster never ran", at(facts.gate, "0", (1n << 62n).toString())],
      ["of another record", at(facts.gate, "0", "0", randomUUID())],
    ];
    for (const [label, cursor] of stale) expect(await answerTo(ctx, cursor), label).toEqual(START_AGAIN);
  });

  // Mutation: a fixed nonce (the same position then seals to the same text, and two positions share every
  // byte their numbers share). Red on the first build: the text is the position, numbers in the clear.
  it("two fresh positions tell nothing: a quiet key cannot see that another sector or another user was busy", async () => {
    const u = await newUser();
    const other = await newUser();
    await conn(u, "contacts"); // quiet
    const mail = await conn(u, "mail");
    const otherMail = await conn(other, "mail");
    const otherContacts = await conn(other, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const first = await getChanges(ctx, {});
    await addMail(u, mail, 5);
    await addMail(other, otherMail, 3);
    await addContact(other, otherContacts, "Busy Elsewhere");
    const second = await getChanges(ctx, {});
    // Opaque: one alphabet, no parts, one length whatever the numbers behind it.
    for (const c of [first.cursor, second.cursor]) expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(second.cursor.length).toBe(first.cursor.length);
    // Unrelated: about one character in 64 agrees by place, as for two random strings (the first byte is
    // the form's version, so it always agrees).
    const same = [...first.cursor].filter((ch, i) => second.cursor[i] === ch).length;
    expect(same, `${first.cursor} / ${second.cursor}`).toBeLessThan(first.cursor.length / 4);
    // And the answers to both are the same answer: nothing is new for this key.
    const strip = ({ cursor: _c, ...rest }: ChangesResult) => rest;
    const a = await getChanges(ctx, { cursor: first.cursor });
    const b = await getChanges(ctx, { cursor: second.cursor });
    expect(strip(a)).toEqual(strip(b));
    expect(strip(a)).toEqual({ status: "ok", truncated: false, count: 0, changes: [], has_more: false, held_back: false });
  });

  // The evidence that the length of a walk, and so the time of a call, does not follow other sectors' or
  // other users' entries, WHATEVER PLAN the planner picks: every statement is replayed with its joins forced
  // each way (nested loop only; no nested loop), and (1) every scan of change_log in every plan must be
  // bounded to this user AND one sector by its index condition, (2) the most entries any plan examined must
  // not change when others write. Red on the first build: under `kinds`, the page's entries were fetched by
  // key with a plain join, which the planner may run as a merge or hash join over EVERY entry of the user,
  // in every sector (28 examined, then 1,528 after the user's mail took 1,500); whether it did depended on
  // the table's statistics. Mutation: that plain join back in place of the probe per key (`join lateral`).
  it("the walks of a quiet key examine the same entries however busy another sector or another user is", async () => {
    const u = await newUser();
    const other = await newUser();
    const contacts = await conn(u, "contacts");
    const mail = await conn(u, "mail");
    const otherContacts = await conn(other, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const { started, now } = await recordSpan();
    const t = (f: number) => new Date(started.getTime() + Math.floor((now.getTime() - started.getTime()) * f));
    const start = await startNow(ctx, u);
    for (let i = 0; i < 20; i++) await plant(u, contacts, "contacts", t(0.5));
    const page = (await settled(() => getChanges(ctx, { cursor: start, limit: 5 }))).cursor;
    const atEnd = (await settled(() => getChanges(ctx, { cursor: page, limit: 500 }))).cursor;
    const reads = (q: string) => q.includes("change_log l");
    const shapes: Array<[string, () => Promise<ChangesResult>]> = [
      ["a page", () => settled(() => getChanges(ctx, { cursor: start, limit: 5 }))],
      ["a filtered page", () => settled(() => getChanges(ctx, { cursor: page, kinds: ["changed"], limit: 5 }))],
      ["a start from a time", () => settled(() => getChanges(ctx, { since: t(0.4).toISOString(), limit: 5 }))],
      ["an empty poll", () => settled(() => getChanges(ctx, { cursor: atEnd }))],
    ];
    const examined = async () => {
      const out: number[] = [];
      for (const [label, call] of shapes) {
        const every = await examinedEveryPlan((await capturing(call, reads)).sent);
        for (const cond of every.conds) {
          expect(cond, `${label}: a scan of change_log not bounded to one user and one sector`).toMatch(/\buser_id = /);
          expect(cond, `${label}: a scan of change_log not bounded to one user and one sector`).toMatch(/\bsector = /);
        }
        out.push(every.most);
      }
      return out;
    };
    const quiet = await examined();
    // Busy: the same user's mail and another user's contacts, interleaved with this key's own entries in
    // the table, and more of them than of this key's own. First with the statistics from before (as after
    // a bulk load, before autovacuum analyzes the table), then with fresh ones.
    await pool.query(
      `insert into change_log (user_id, connection_id, sector, object, kind, seen_at)
       select case when g % 2 = 0 then $1::uuid else $3::uuid end, case when g % 2 = 0 then $2::uuid else $4::uuid end,
              case when g % 2 = 0 then 'mail' else 'contacts' end, 'contact', 'changed', $5
         from generate_series(1, 3000) g`,
      [u, mail, other, otherContacts, t(0.5)],
    );
    const stale = await examined();
    expect(stale, shapes.map(([l], i) => `${l}: ${quiet[i]} -> ${stale[i]}`).join("; ")).toEqual(quiet);
    await pool.query("analyze change_log");
    const busy = await examined();
    expect(busy, shapes.map(([l], i) => `${l}: ${quiet[i]} -> ${busy[i]}`).join("; ")).toEqual(quiet);
  }, 60_000);

  // Mutations: the tag not checked (a changed character then opens as other numbers); the user left out of
  // the associated data; a second refusal for a cursor that does not open (a 400 for a malformed cursor, or
  // a reset with other fields or words); the cursor key derived from something other than the vault's key.
  it("every position Postern did not give this caller gets the one answer: start again", async () => {
    const { decodeCursor, CURSOR_CHARS } = await import("./changes.js");
    const { currentGeneration } = await import("../changes/position.js");
    const { config } = await import("../config.js");
    const u = await newUser();
    const other = await newUser();
    const c = await conn(u, "contacts");
    await conn(other, "contacts");
    const ctx = ctxFor(u, ["contacts", "calendar"]);
    const start = await startNow(ctx, u);
    for (const n of ["Una", "Vic", "Wyn"]) await addContact(u, c, n);
    const honest = (await settled(() => getChanges(ctx, { cursor: start, limit: 1 }))).cursor; // after a page
    const narrow = (await settled(() => getChanges(ctx, { cursor: start, sectors: ["contacts"], kinds: ["appeared"], limit: 1 }))).cursor;
    const theirs = (await getChanges(ctxFor(other, ["contacts"]), {})).cursor;
    const gen = (await currentGeneration(pool))!;
    expect(honest).toHaveLength(CURSOR_CHARS);

    const answer = async (cursor: string, label: string) => {
      const r = await getChanges(ctx, { cursor });
      expect(decodeCursor(r.cursor, u), label).not.toBeNull(); // a fresh cursor that works
      const { cursor: _fresh, ...rest } = r;
      return rest;
    };
    const one = await answer("not-a-cursor", "not a cursor");
    expect(one).toEqual({
      status: "reset", truncated: true, count: 0, changes: [], has_more: false, held_back: false,
      message: expect.stringMatching(/^This cursor is not one that this store gave you \(the store was restored from a backup/),
      bounds: { max_age_days: 30, max_entries_per_sector: 500_000 },
    });

    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const bad: Array<[string, string]> = [];
    for (let i = 0; i < honest.length; i++) {
      const ch = ALPHABET[(ALPHABET.indexOf(honest[i]) + 1 + (i % 62)) % 64]; // another character of the alphabet
      bad.push([`character ${i} changed`, `${honest.slice(0, i)}${ch}${honest.slice(i + 1)}`]);
    }
    for (const i of [0, 50, 99]) {
      for (const ch of [".", "=", "+", "/", " ", "é", "\u0000"]) bad.push([`character ${i} is ${JSON.stringify(ch)}`, `${honest.slice(0, i)}${ch}${honest.slice(i + 1)}`]);
    }
    for (const n of [0, 1, 4, 50, 96, 99]) bad.push([`cut to ${n}`, honest.slice(0, n)]);
    for (const tail of ["A", "AAAA", honest]) bad.push([`made longer by ${tail.length}`, honest + tail]);
    for (const cut of [1, 2, 4, 16, 18, 40, 60, 78, 80, 96]) {
      // (A cut inside the version's characters can give back one of the two honest cursors whole.)
      for (const [label, x] of [[`swapped at ${cut}`, honest.slice(0, cut) + narrow.slice(cut)], [`swapped back at ${cut}`, narrow.slice(0, cut) + honest.slice(cut)]]) {
        if (x !== honest && x !== narrow) bad.push([label, x]);
      }
    }
    bad.push(["another user's cursor", theirs]);
    for (let i = 0; i < 5; i++) bad.push([`made up ${i}`, randomBytes(75).toString("base64url")]);
    const p = honest.split(".");
    bad.push(["the review's forged form", [p[0], p[1], p[2], "12345", p[4], p[5], p[6], p[7]].join(".")]);
    for (const old of [`c1.${gen}.1.0.0.0.*.*`, `c1.${gen}.1.0.0.0.contacts.*`, `c1.${gen}.1.0`]) bad.push([`the first build's form ${old.slice(-10)}`, old]);

    // Another installation's master key, or the vault's key rotated: the cursors made before do not open,
    // and the other installation's do not open here.
    const was = { key: config.masterKey, id: config.masterKeyId };
    let elsewhere: string;
    let rotated: Awaited<ReturnType<typeof answer>>;
    try {
      config.masterKey = randomBytes(32).toString("base64");
      config.masterKeyId = "position-test-rotated";
      rotated = await answer(honest, "after a rotation");
      elsewhere = (await getChanges(ctx, {})).cursor;
    } finally {
      config.masterKey = was.key;
      config.masterKeyId = was.id;
    }
    expect(rotated, "after a rotation").toEqual(one);
    bad.push(["another installation's cursor", elsewhere]);

    for (const [label, cursor] of bad) expect(await answer(cursor, label), label).toEqual(one);
    // The same refusals over a wider question: still the one answer, never the 400 an honest cursor gets.
    for (const [label, cursor] of bad.slice(0, 10)) {
      expect(await getChanges(ctx, { cursor, sectors: ["calendar", "contacts"], kinds: ["removed", "changed"] }).then(({ cursor: _f, ...r }) => r), label).toEqual(one);
    }
    // And the honest cursor still works, unchanged by all of it.
    expect((await settled(() => getChanges(ctx, { cursor: honest }))).status).toBe("ok");
  }, 120_000);

  // A cursor made by a wider key of the same user, presented by a narrower one: the answers give only what
  // the narrower key may read (the plan), and NAME only the sectors it is granted or names in this call.
  // Mutations: the left-out sectors named in the answer's message; the 403 naming the cursor's sectors; the
  // 400 for a wider question quoting the cursor's sectors.
  it("a wider key's cursor in a narrower key's hands names no sector the narrower key may not read", async () => {
    const { errorToStatus } = await import("../rest/router.js");
    const u = await newUser();
    const c = await conn(u, "contacts");
    const m = await conn(u, "mail");
    const wide = ctxFor(u, ["contacts", "mail"], "wide-agent");
    const narrow = ctxFor(u, ["contacts"], "narrow-agent");
    const both = await startNow(wide, u, { sectors: ["contacts", "mail"] });
    const mailOnly = await startNow(wide, u, { sectors: ["mail"] });
    const star = await startNow(wide, u);
    await addMail(u, m, 2);
    const id = await addContact(u, c, "Seen By Both");
    // Every text an answer or a refusal gives the narrower key: core's (the MCP tool's text) and REST's.
    const texts: string[] = [];
    const said = async (params: Record<string, unknown>) => {
      try {
        const a = await settled(() => getChanges(narrow, params));
        texts.push(JSON.stringify(a));
        return a;
      } catch (err) {
        texts.push((err as Error).message, JSON.stringify(errorToStatus(err).body));
        return err;
      }
    };
    const viaBoth = (await said({ cursor: both })) as ChangesResult;
    expect(viaBoth.changes.map((x) => [x.sector, x.record_id])).toEqual([["contacts", id]]);
    expect(viaBoth.message).toMatch(/This cursor now follows contacts: any sector it followed that this key is not granted is left out/);
    const viaStar = (await said({ cursor: star })) as ChangesResult;
    expect(viaStar.changes.map((x) => x.sector)).toEqual(["contacts"]);
    expect(await said({ cursor: mailOnly })).toBeInstanceOf(Error); // follows nothing this key is granted: 403
    expect(await said({ cursor: mailOnly, sectors: ["contacts"] })).toBeInstanceOf(Error); // a wider question: 400
    expect(await said({ cursor: both, kinds: ["removed"], sectors: ["contacts"] })).toMatchObject({ status: "ok" });
    for (const t of texts) expect(t, t).not.toMatch(/mail/);
    expect(texts.length).toBeGreaterThanOrEqual(7);
    // Named in the call, a sector may be named back: the refusal is about what the caller asked.
    const asked = await getChanges(narrow, { cursor: mailOnly, sectors: ["mail"] }).catch((x: unknown) => x as Error);
    expect((asked as Error).message).toMatch(/^access denied: mail\./);
  });

  // Mutation: the cursor key taken straight from the vault (no fixed sentence): the agent then reads the
  // key file's path in the tool's text.
  it("a vault key that cannot be read reaches the agent as one fixed sentence, with no path", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { buildServer } = await import("../mcp/server.js");
    const { config } = await import("../config.js");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const u = await newUser();
    await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const honest = (await getChanges(ctx, {})).cursor;
    const dir = mkdtempSync(join(tmpdir(), "pci-cursor-key-"));
    const keyFile = join(dir, "short-vault.key");
    writeFileSync(keyFile, Buffer.alloc(5)); // not a key: the wrong length
    const server = buildServer({ resolveCtx: async () => ctx, audit: () => {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const was = { key: config.masterKey, id: config.masterKeyId, path: config.secretsKeyPath };
    const quiet = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      config.masterKey = undefined;
      config.masterKeyId = undefined;
      config.secretsKeyPath = keyFile;
      for (const args of [{}, { cursor: honest }]) {
        const r = await client.callTool({ name: "get_changes", arguments: args });
        const text = (r.content as Array<{ text: string }>)[0].text;
        expect(r.isError).toBe(true);
        expect(text).toBe("get_changes is unavailable: Postern cannot read its vault key. Tell the person who runs Postern.");
        expect(text).not.toContain(dir);
        expect(text).not.toMatch(/short-vault|\.key|master/);
      }
    } finally {
      config.masterKey = was.key;
      config.masterKeyId = was.id;
      config.secretsKeyPath = was.path;
      quiet.mockRestore();
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // LAST in this file: it resets the module registry, and a later `import()` would get its ended pool.
  // Mutation: the cursor key made fresh in each process (random at start) instead of derived from the vault's
  // master key: a cursor then does not survive a restart, or a second Postern process on the same database.
  it("a position works across a restart and in another Postern process that shares the vault", async () => {
    const u = await newUser();
    const c = await conn(u, "contacts");
    const ctx = ctxFor(u, ["contacts"]);
    const cursor = await startNow(ctx, u);
    const id = await addContact(u, c, "Xia");
    const here = await settled(() => getChanges(ctx, { cursor }));
    expect(here.changes.map((x) => x.record_id)).toEqual([id]);
    // A fresh module graph: what a restart, or another process on the same vault and database, starts from.
    vi.resetModules();
    const fresh = await import("./changes.js");
    const freshDb = await import("../db.js");
    try {
      const there = await settled(() => fresh.getChanges(ctx, { cursor }));
      expect(there.status).toBe("ok");
      expect(there.changes.map((x) => x.change_id)).toEqual(here.changes.map((x) => x.change_id));
      // And a cursor that process gives works here.
      expect((await settled(() => getChanges(ctx, { cursor: there.cursor }))).status).toBe("ok");
    } finally {
      await freshDb.pool.end();
    }
  });
});
