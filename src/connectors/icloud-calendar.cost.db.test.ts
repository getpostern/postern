// What the record of changes costs the iCloud calendar connector, through the real runner: a first
// load of 5,000 events and a weekly re-read of 200 repeating events. Counts every statement node-postgres
// sends and every transaction it commits, and the change entries each run left. Gated on DATABASE_URL.
// All values are invented. The clock is fixed. Set COST_OUT to a file to have the numbers written there.
//
// Measured before the claims (main at 76e5542), three runs each: the first load took 30 statements and 30
// commits (25 upserts of 200 rows), 6.6–6.7 s; the weekly re-read wrote 400 rows in 7 statements and 7
// commits, 0.4–0.8 s, and recorded 400 entries, every one of them noise; a report of 100 new series
// (7,200 rows) is measured alongside.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { appendFileSync } from "node:fs";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { CAL_COLLECTION, FakeCalTransport, seriesIcs, singleEventIcs, type CalRound } from "./icloud-calendar.fixtures.js";
import type { DavObject } from "./dav-core.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USERS: Record<string, string> = {
  load: "00000000-0000-0000-0000-00000000ca71",
  reread: "00000000-0000-0000-0000-00000000ca72",
};
const DAY = 24 * 60 * 60 * 1000;
const TODAY = Date.parse("2026-12-19T12:00:00Z");
const URL = CAL_COLLECTION.url;

/** Where a measurement goes (COST_OUT), when set; nowhere otherwise. */
function report(what: string, out: unknown): void {
  if (process.env.COST_OUT) appendFileSync(process.env.COST_OUT, `${what}: ${JSON.stringify(out)}\n`);
}

/** Counts statements and commits on every pg client while `on`. */
function meter() {
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const original = proto.query;
  const inTx = new WeakSet<object>();
  const m = { on: false, statements: 0, commits: 0, upserts: 0 };
  proto.query = function (this: object, ...args: unknown[]) {
    if (m.on) {
      const q = args[0];
      const text = (typeof q === "string" ? q : ((q as { text?: string })?.text ?? "")).trim().toLowerCase();
      m.statements++;
      if (text.startsWith('insert into "calendar_events"')) m.upserts++;
      if (text === "begin") inTx.add(this);
      else if (text === "commit" || text === "rollback") {
        inTx.delete(this);
        if (text === "commit") m.commits++;
      } else if (!inTx.has(this)) m.commits++;
    }
    return original.apply(this, args);
  };
  return { m, restore: () => void (proto.query = original) };
}

describe.skipIf(!HAS_DB)("iCloud calendar: cost of a first load and of a weekly re-read (DB, DAV faked)", () => {
  let pool: typeof import("../db.js").pool;
  const secretRefs: string[] = [];
  const credentialIds: string[] = [];
  let clockMs = TODAY;
  const rounds: Record<string, Array<Record<string, CalRound>>> = { load: [], reread: [] };
  const conns: Record<string, string> = {};
  const metered = meter();

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    const { seal } = await import("../secrets/index.js");
    for (const k of ["load", "reread"]) {
      const user = USERS[k];
      await pool.query(`insert into users (id, label) values ($1, 'icloud-cal-cost') on conflict (id) do nothing`, [user]);
      const secretRef = await seal({ userId: user, provider: "apple", purpose: "access" }, "dummy-apple-asp");
      secretRefs.push(secretRef);
      const credentialId = (
        await pool.query(
          `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
           values ($1, 'apple', 'static_token', $2, 'someone@example.com', 'active') returning id`,
          [user, secretRef],
        )
      ).rows[0].id as string;
      credentialIds.push(credentialId);
      conns[k] = (
        await pool.query(
          `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
           values ($1, $2, 'calendar', 'apple', 'active', $3) returning id`,
          [user, credentialId, new Date(TODAY - 30 * DAY)],
        )
      ).rows[0].id as string;
    }
  });

  afterAll(async () => {
    metered.restore();
    for (const id of credentialIds) await pool.query(`delete from provider_credentials where id = $1`, [id]);
    for (const ref of secretRefs) await pool.query(`delete from secrets where ref = $1`, [ref]);
    for (const user of Object.values(USERS)) await pool.query(`delete from users where id = $1`, [user]);
    await pool.end();
  });

  async function measured(key: string) {
    const { registerConnector, syncConnection } = await import("../sync/index.js");
    const transport = new FakeCalTransport([CAL_COLLECTION], rounds[key]);
    registerConnector(new IcloudCalendarConnector(() => transport, { now: () => clockMs }));
    return async () => {
      metered.m.statements = 0;
      metered.m.commits = 0;
      metered.m.upserts = 0;
      metered.m.on = true;
      const t0 = performance.now();
      const r = await syncConnection(conns[key], { attempts: 1 });
      const ms = performance.now() - t0;
      metered.m.on = false;
      expect(r.ok, r.error).toBe(true);
      const entries = Number(
        (await pool.query(`select count(*) n from change_log where connection_id = $1`, [conns[key]])).rows[0].n,
      );
      return {
        upserted: r.upserted,
        upsertStatements: metered.m.upserts,
        statements: metered.m.statements,
        commits: metered.m.commits,
        ms: Math.round(ms),
        entries,
      };
    };
  }

  it("a first load of 5,000 events", async () => {
    const objs: DavObject[] = Array.from({ length: 5000 }, (_, i) => ({
      href: `${URL}one-${i}.ics`,
      etag: `e-${i}`,
      body: singleEventIcs(`ONE-${i}`, new Date(TODAY + (i % 400) * DAY + (i % 24) * 3_600_000)),
    }));
    rounds.load.push({ [URL]: { changed: objs, nextToken: "t1", ctag: "c1" } });
    const run = await measured("load");
    const out = await run();
    report("first load 5000", out);
    expect(out.upserted).toBe(5000);
    expect(out.entries).toBe(0); // a first load is quiet
    // Mutation: a claim splits a batch, or a batch that claims nothing is stamped (the calendar object has
    // no history date, so only a batch carrying a claimed row needs its own transaction).
    expect(out.upsertStatements).toBe(25); // 200 rows a statement, as before claims
    expect(out.statements).toBe(out.commits); // no explicit transaction: as on main
    expect(out.commits).toBe(30);
  }, 120_000);

  it("a weekly re-read of 200 repeating events", async () => {
    const objs: DavObject[] = Array.from({ length: 200 }, (_, i) => ({
      href: `${URL}weekly-${i}.ics`,
      etag: `w-${i}`,
      body: seriesIcs(`WEEKLY-${i}`, ["DTSTART:20260105T090000Z", "DURATION:PT30M", "RRULE:FREQ=WEEKLY"], {
        summary: `Weekly ${i}`,
      }),
    }));
    rounds.reread.push({ [URL]: { changed: objs, nextToken: "t1", ctag: "c1" } });
    const first = await measured("reread");
    await first(); // the first load: quiet
    const cur = JSON.parse((await pool.query(`select cursor from connectors where id = $1`, [conns.reread])).rows[0].cursor);
    const due = Math.max(...(Object.values(cur.collections[URL].rereadAt) as number[]));
    clockMs = due;
    rounds.reread.push({ [URL]: { present: objs, nextToken: "t1", ctag: "c1" } });
    const before = Number((await pool.query(`select count(*) n from change_log where connection_id = $1`, [conns.reread])).rows[0].n);
    const out = await first();
    report("weekly re-read 200", { ...out, entriesThisRun: out.entries - before });
    expect(out.upserted).toBeGreaterThanOrEqual(200);
    // Mutation: the connector claims nothing (every next date is recorded, as on main: 400).
    expect(out.entries - before).toBe(0);
    expect(out.upsertStatements).toBe(Math.ceil(out.upserted / 200));
    expect(out.commits).toBe(7);

    // A report that brings 100 new series (7,200 rows) claims nothing: no stamp, as on main.
    const added: DavObject[] = Array.from({ length: 100 }, (_, i) => ({
      href: `${URL}added-${i}.ics`,
      etag: `a-${i}`,
      body: seriesIcs(`ADDED-${i}`, ["DTSTART:20260105T100000Z", "DURATION:PT30M", "RRULE:FREQ=WEEKLY"], { summary: `Added ${i}` }),
    }));
    rounds.reread.push({ [URL]: { changed: added, present: objs, nextToken: "t2", ctag: "c2" } });
    clockMs += 60 * 60 * 1000;
    const brought = await first();
    report("report of 100 new series", { ...brought, entriesThisRun: brought.entries - out.entries });
    expect(brought.entries - out.entries).toBe(brought.upserted); // every row is news
    expect(brought.statements).toBe(brought.commits);
  }, 120_000);
});
