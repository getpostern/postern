// Microsoft calendar: the window moves, and the record of changes stays true (the claim,
// src/changes/claim.ts). Gated on DATABASE_URL (the ADR-0015 guard forces a *_test database). Graph is
// mocked; the writes go through the real runner and the real capture trigger. All data is invented.
//
// The rule: an appearance is not news ONLY when the source says the event has not changed since before
// Postern began to watch the connection. Everything made or changed while Postern watched is news, also
// when the window only now reaches it.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { MicrosoftConnector } from "./microsoft.js";
import { calPageWithDelta } from "./microsoft.fixtures.js";

const HAS_DB = !!process.env.DATABASE_URL;
const USER = "00000000-0000-0000-0000-0000000007c1";
const DAY = 86_400_000;
const GRAPH = "https://graph.microsoft.com/v1.0";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** A Graph calendarView event (zone-less UTC dateTime, as Graph sends it without a Prefer header). */
function event(id: string, subject: string, startInMs: number, modifiedAgoMs: number): Record<string, unknown> {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString().replace("Z", "0000");
  return {
    id,
    type: "singleInstance",
    subject,
    start: { dateTime: at(startInMs), timeZone: "UTC" },
    end: { dateTime: at(startInMs + 3_600_000), timeZone: "UTC" },
    isAllDay: false,
    isCancelled: false,
    lastModifiedDateTime: new Date(Date.now() - modifiedAgoMs).toISOString(),
  };
}

describe.skipIf(!HAS_DB)("Microsoft calendar: a window move is quiet, everything made or changed while Postern watched is recorded", () => {
  let pool: typeof import("../db.js").pool;
  let secretRef: string;
  const credentials: string[] = [];

  beforeAll(async () => {
    pool = (await import("../db.js")).pool;
    const { seal } = await import("../secrets/index.js");
    await pool.query(`insert into users (id, label) values ($1, 'microsoft-calendar-claims-test') on conflict (id) do nothing`, [USER]);
    secretRef = await seal({ userId: USER, provider: "microsoft", purpose: "access" }, "dummy-graph-access-token");
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new MicrosoftConnector());
  });

  afterAll(async () => {
    for (const c of credentials) await pool.query(`delete from provider_credentials where id = $1`, [c]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.end();
  });

  /**
   * A calendar connection made `ageDays` ago, last synced `lastSyncAgoMs` ago, with a stored window
   * `window`. Load fact, stated: the first load is OVER, and watching began `watchedDaysAgo` ago (null: a
   * loaded row that never stored it, read as the connection's creation).
   */
  async function conn(o: {
    ageDays: number;
    watchedDaysAgo: number | null;
    lastSyncAgoMs: number;
    window: { ws: string; we: string };
    link?: string;
  }): Promise<string> {
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, status, expires_at, external_item_id)
       values ($1, 'microsoft', 'first_party', $2, 'active', $3, $4) returning id`,
      [USER, secretRef, new Date(Date.now() + 3_600_000), `ms-cal-claims-${process.pid}-${credentials.length}`],
    );
    credentials.push(cred.rows[0].id as string);
    const c = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status, created_at, last_synced_at, cursor)
       values ($1, $2, 'calendar', 'microsoft', 'active', now() - make_interval(days => $3), $4, $5) returning id`,
      [
        USER,
        cred.rows[0].id,
        o.ageDays,
        new Date(Date.now() - o.lastSyncAgoMs),
        JSON.stringify({ ...o.window, link: `${GRAPH}/me/calendarView/delta?${o.link ?? "$deltatoken=CAL_OLD"}` }),
      ],
    );
    const id = c.rows[0].id as string;
    await pool.query(
      `insert into change_log_load (connection_id, loaded, watching_since)
       values ($1, true, case when $2::int is null then null else now() - make_interval(days => $2::int) end)`,
      [id, o.watchedDaysAgo],
    );
    return id;
  }
  /** The stored window ends 100 days ahead, so the next run re-anchors to now ± 365 days. */
  const reanchoring = () => ({ ws: new Date(Date.now() - 265 * DAY).toISOString(), we: new Date(Date.now() + 100 * DAY).toISOString() });
  const far = () => ({ ws: new Date(Date.now() - 300 * DAY).toISOString(), we: new Date(Date.now() + 300 * DAY).toISOString() });

  async function run(id: string, page: (url: string) => unknown) {
    const { syncConnection } = await import("../sync/index.js");
    globalThis.fetch = vi.fn(async (url: string) => {
      const body = page(url);
      if (body === undefined) throw new Error(`unexpected url: ${url}`);
      return new Response(JSON.stringify(body));
    }) as unknown as typeof globalThis.fetch;
    const r = await syncConnection(id, { attempts: 1 });
    expect(r.ok, r.error).toBe(true);
    const log = await pool.query(
      `select kind, source_object_id as soid, fields from change_log where connection_id = $1 order by txid, seq`,
      [id],
    );
    return log.rows as Array<{ kind: string; soid: string; fields: Record<string, unknown> | null }>;
  }
  const initial = (events: unknown[]) => (url: string) =>
    url.includes("/me/calendarView/delta") && url.includes("startDateTime=") ? calPageWithDelta(events, "CAL_NEW") : undefined;
  const stored = async (id: string) =>
    (await pool.query(`select source_object_id from calendar_events where connection_id = $1 and deleted_at is null order by 1`, [id])).rows.map(
      (r) => r.source_object_id as string,
    );

  // Mutations: Microsoft never claims (the quiet half goes red); it claims without the modified check (the
  // new far event goes quiet); the trigger reads the claim for `changed` too.
  it("re-anchor: an event from before watching is quiet; a new far event and a changed event in the same run are recorded", async () => {
    const id = await conn({ ageDays: 300, watchedDaysAgo: 300, lastSyncAgoMs: 3_600_000, window: far(), link: "$deltatoken=CAL_R1" });
    const planning = (subject: string, modifiedAgoMs: number) => event("ev-planning", subject, 10 * DAY, modifiedAgoMs);
    await run(id, (url) => (url.includes("$deltatoken=CAL_R1") ? calPageWithDelta([planning("Planning", 40 * DAY)], "CAL_R2") : undefined));

    await pool.query(`update connectors set cursor = $2 where id = $1`, [
      id,
      JSON.stringify({ ...reanchoring(), link: `${GRAPH}/me/calendarView/delta?$deltatoken=CAL_OLD` }),
    ]);
    const log = await run(
      id,
      initial([
        event("ev-quarterly", "Quarterly review", 200 * DAY, 400 * DAY), // last changed before watching began: quiet
        event("ev-offsite", "Team offsite", 250 * DAY, 5 * 60_000), // made at the source 5 min ago
        planning("Planning (room 4B)", 10 * 60_000), // changed at the source 10 min ago
      ]),
    );
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["appeared ev-planning", "appeared ev-offsite", "changed ev-planning"]);
    expect(Object.keys(log[2].fields ?? {})).toContain("summary");
    expect(await stored(id)).toEqual(["ev-offsite", "ev-planning", "ev-quarterly"]); // the cache stays faithful
    const cur = await pool.query(`select cursor from connectors where id = $1`, [id]);
    const c = JSON.parse(cur.rows[0].cursor) as { link: string; prior?: unknown };
    expect(c.link).toContain("$deltatoken=CAL_NEW");
    expect(c.prior).toBeUndefined();
  });

  // The review's case. Mutation: anchor on `since` (the first build): synced 5 min ago, so a 3-day-old
  // meeting counted as "already there".
  it("watched for 300 days, synced 5 minutes ago: a meeting made 3 days ago for a date 250 days ahead is recorded", async () => {
    const id = await conn({ ageDays: 300, watchedDaysAgo: 300, lastSyncAgoMs: 5 * 60_000, window: reanchoring() });
    const log = await run(id, initial([event("ev-made-3d-ago", "Invented review", 250 * DAY, 3 * DAY)]));
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["appeared ev-made-3d-ago"]);
    expect(await stored(id)).toEqual(["ev-made-3d-ago"]);
  });

  // Mutation: anchor on `since`.
  it("paused for 60 days: a meeting made 70 days ago, while Postern watched, is recorded", async () => {
    const id = await conn({ ageDays: 300, watchedDaysAgo: 300, lastSyncAgoMs: 60 * DAY, window: reanchoring() });
    const log = await run(id, initial([event("ev-made-70d-ago", "Invented sync", 250 * DAY, 70 * DAY)]));
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["appeared ev-made-70d-ago"]);
  });

  // Mutation: startFullRead drops the fall-back to the connection's creation (no claim, so this goes red).
  it("a row loaded before the start of watching was kept: an event changed before the connection existed is quiet", async () => {
    const id = await conn({ ageDays: 300, watchedDaysAgo: null, lastSyncAgoMs: 5 * 60_000, window: reanchoring() });
    const log = await run(id, initial([event("ev-old", "Invented old", 250 * DAY, 730 * DAY), event("ev-new", "Invented new", 250 * DAY, 30 * DAY)]));
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["appeared ev-new"]);
    expect(await stored(id)).toEqual(["ev-new", "ev-old"]);
  });

  // Control (the review's B4): no claim covers the sweep, so a real deletion inside the new window is recorded.
  // The row was written by an earlier run, so its ingested_at is before this run's fence: the column's
  // default now() can fall in the fence's own millisecond on a fast local server, where the fence reads a
  // tie as "written by this run".
  it("a real deletion inside the new window, at the old edge, is recorded by the sweep", async () => {
    const id = await conn({ ageDays: 300, watchedDaysAgo: 300, lastSyncAgoMs: 5 * 60_000, window: reanchoring() });
    await pool.query(
      `insert into calendar_events (connection_id, user_id, source_object_id, summary, starts_at, raw, ingested_at)
       values ($1, $2, 'ev-edge', 'Invented edge', now() + interval '99 days', '{}', now() - interval '5 minutes')`,
      [id, USER],
    );
    const log = await run(id, initial([event("ev-keep", "Invented keep", 50 * DAY, 400 * DAY)]));
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["appeared ev-edge", "appeared ev-keep", "removed ev-edge"]);
  });

  // Mutation: the runner stamps only a batch with a claimed row (the 7-day rule then hides this event).
  it("a connection made yesterday: an event made today for a date 10 days back is recorded, not hidden by the 7-day rule", async () => {
    const id = await conn({ ageDays: 1, watchedDaysAgo: 1, lastSyncAgoMs: 5 * 60_000, window: far(), link: "$deltatoken=CAL_Y1" });
    const log = await run(id, (url) =>
      url.includes("$deltatoken=CAL_Y1") ? calPageWithDelta([event("ev-10d-back", "Invented catch-up", -10 * DAY, 60_000)], "CAL_Y2") : undefined,
    );
    expect(log.map((e) => `${e.kind} ${e.soid}`)).toEqual(["appeared ev-10d-back"]);
  });
});
