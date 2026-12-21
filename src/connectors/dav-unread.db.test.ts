// One entry that cannot be read never holds back the rest (src/connectors/dav-unread.ts), composed: the
// REAL runner, Postgres and the record of changes, the REAL calendar and contacts connectors over the
// REAL Google transport, against the fake Google server (dav-core.google.fixtures.ts). Only the server
// is fake, and one entry on it fails every time. `npm run test:db` only. Every name, address and event
// is invented.
//
// What it proves, for calendar and for contacts (one shared rule):
//   - one permanent bad entry, then five polls days apart, then a new entry: the connection is active
//     on every poll, its first load is over, the new entry has its change recorded, and the count says 1,
//     on the row and where a person (the connections list) and an agent (describe_context) read health;
//   - B1: an entry that failed once and then comes back unreadable is the same case as one that never
//     failed: the connection is not left syncing, and its record of changes works;
//   - an entry read late, after the first load ended, is recorded as appeared.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import type { AuthContext } from "../auth/index.js";
import { GmailAccountConnector, GOOGLE_NAMES, type GmailMailPart } from "./gmail-account.js";
import { IcloudCalendarConnector } from "./icloud-calendar.js";
import { IcloudContactsConnector } from "./icloud-contacts.js";
import { googleDavTransportFactory } from "./dav-core.js";
import {
  fakeGoogle,
  googleOnceTokyo,
  googleVcard,
  GOOGLE_ADDRESS,
  GOOGLE_APP_PASSWORD,
  CAL_MAIN,
  BOOK_DEFAULT,
  type FakeGoogle,
} from "./dav-core.google.fixtures.js";
import type { SyncContext } from "./types.js";

// tsdav binds the global fetch at import: trap it before any import runs.
const trap = vi.hoisted(() => {
  const real = globalThis.fetch;
  const blocked = (async () => {
    throw new Error("test: a request bypassed the fake server");
  }) as typeof fetch;
  globalThis.fetch = blocked;
  return { real, blocked };
});

const HAS_DB = !!process.env.DATABASE_URL;
const TEST_USER = "00000000-0000-0000-0000-0000000d4e01";
const DAY = 86_400_000;
const auth: AuthContext = {
  userId: TEST_USER,
  agentId: "dav-unread-test",
  grantedSectors: new Set(["calendar", "contacts"]),
} as AuthContext;

let clock = 0;
let server: FakeGoogle;
/** File names whose own entry in every multiget answer is a 500 (the entry that fails every time). */
let failing = new Set<string>();

const mail: GmailMailPart = {
  provider: "gmail",
  sector: "mail",
  objectType: "message",
  policy: { mode: "poll", defaultIntervalSec: 600, minIntervalSec: 300, freshnessToleranceSec: 600, supportsIncremental: true },
  actions: [],
  async *sync(_ctx: SyncContext) {},
  normalize: () => ({}),
  strongKeys: () => ({}),
  async execute() {
    throw new Error("test: no actions");
  },
  async checkSignIn() {
    return "ok" as const;
  },
};

/** The fake server, with each failing entry's multiget answer replaced by a 500 on that entry alone. */
function serve(): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const resp = await server.fetch(input, init);
    const body = String(init?.body ?? "");
    if (failing.size === 0 || !/(calendar|addressbook)-multiget/.test(body)) return resp;
    let text = await resp.text();
    for (const name of failing) {
      text = text.replace(
        new RegExp(`<D:response><D:href>([^<]*${name.replace(".", "\\.")})</D:href>[\\s\\S]*?</D:response>`),
        "<D:response><D:href>$1</D:href><D:status>HTTP/1.1 500 Internal Server Error</D:status></D:response>",
      );
    }
    const r = new Response(text, { status: resp.status, headers: resp.headers });
    Object.defineProperty(r, "url", { value: resp.url });
    return r;
  }) as typeof fetch;
}

const NO_UID = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Invented//Test//EN",
  "BEGIN:VEVENT",
  "DTSTART:20260601T100000Z",
  "DTEND:20260601T110000Z",
  "SUMMARY:no uid",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

describe.skipIf(!HAS_DB)("one entry that cannot be read, through the runner and Postgres (DB)", () => {
  let credentialId = "";
  let secretRef = "";
  let calId = "";
  let conId = "";

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { registerConnector } = await import("../sync/index.js");
    await pool.query(`insert into users (id, label) values ($1, 'dav-unread-test') on conflict (id) do nothing`, [TEST_USER]);
    secretRef = await seal({ userId: TEST_USER, provider: "gmail", purpose: "access" }, GOOGLE_APP_PASSWORD);
    credentialId = (
      await pool.query(
        `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
         values ($1, 'gmail', 'static_token', $2, $3, 'active') returning id`,
        [TEST_USER, secretRef, GOOGLE_ADDRESS],
      )
    ).rows[0].id;
    registerConnector(
      new GmailAccountConnector({
        mail,
        calendar: new IcloudCalendarConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => clock }),
        contacts: new IcloudContactsConnector(googleDavTransportFactory, { names: GOOGLE_NAMES, now: () => clock }),
      }),
    );
  });

  beforeEach(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from connectors where credential_id = $1`, [credentialId]);
    // Made at the test clock's time: an event dated before a connection was made is history, never
    // "appeared" (src/changes/capture.ts), and the invented events are dated in June 2026.
    clock = Date.UTC(2026, 4, 25, 12, 0, 0);
    const ins = async (sector: string) =>
      (
        await pool.query(
          `insert into connectors (user_id, credential_id, sector, provider, status, created_at)
           values ($1, $2, $3, 'gmail', 'active', $4) returning id`,
          [TEST_USER, credentialId, sector, new Date(clock)],
        )
      ).rows[0].id as string;
    calId = await ins("calendar");
    conId = await ins("contacts");
    server = fakeGoogle();
    failing = new Set();
    globalThis.fetch = serve();
  });

  afterAll(async () => {
    globalThis.fetch = trap.real;
    if (!HAS_DB) return;
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where id = $1`, [credentialId]);
    await pool.query(`delete from secrets where ref = $1`, [secretRef]);
    await pool.query(`delete from users where id = $1`, [TEST_USER]);
    await pool.end();
  });

  async function connection(id: string) {
    const { pool } = await import("../db.js");
    const row = (await pool.query(`select status, last_error, unreadable_count from connectors where id = $1`, [id])).rows[0];
    const load = (await pool.query(`select loaded, watching_since from change_log_load where connection_id = $1`, [id])).rows[0];
    const changes = (
      await pool.query(`select kind, source_object_id from change_log where connection_id = $1 order by seq`, [id])
    ).rows as Array<{ kind: string; source_object_id: string }>;
    return { ...row, loaded: load?.loaded === true, watchingSince: (load?.watching_since ?? null) as Date | null, changes };
  }

  /** What a person (the connections list) and an agent (describe_context) read for this connection. */
  async function seen(id: string) {
    const { listConnectorsEnriched } = await import("../core/lifecycle.js");
    const { describeContext } = await import("../core/context.js");
    const listed = (await listConnectorsEnriched(auth)).find((c) => c.connectionId === id);
    const described = (await describeContext(auth)).connections.find((c) => c.connection_id === id);
    return { person: listed?.freshness, agent: described?.freshness };
  }

  for (const [sector, put, name, newName, newId] of [
    ["calendar", () => server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner")), "b.ics", "n.ics", "n-1"],
    ["contacts", () => server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash")), "k.vcf", "n.vcf", "nia-1"],
  ] as const) {
    // MUTATION: report the run as unfinished again (ctx.unfinished for an entry not read), or skip the
    // count, or never give up → red.
    it(`${sector}: one permanent bad entry, five polls days apart, then a new entry: active, first load over, the change recorded, the count 1`, async () => {
      const { syncConnection } = await import("../sync/index.js");
      const id = sector === "calendar" ? calId : conId;
      put();
      if (sector === "calendar") server.put(CAL_MAIN, name, googleOnceTokyo("b-1", "Lunch"));
      else server.put(BOOK_DEFAULT, name, googleVcard("kim-1", "Kim", "Lee"));
      failing.add(name);

      const first = await syncConnection(id);
      expect(first.ok).toBe(true);
      let c = await connection(id);
      expect(c.status).toBe("active");
      expect(c.last_error).toBeNull();
      expect(c.loaded).toBe(true);
      expect(c.unreadable_count).toBe(1);

      for (let i = 0; i < 5; i++) {
        clock += 2 * DAY;
        const r = await syncConnection(id);
        expect(r.ok).toBe(true);
        c = await connection(id);
        expect(c.status).toBe("active");
        expect(c.unreadable_count).toBe(1);
      }
      // Given up by now (more than a week since its first failure): it is not asked for any more.
      const asked = () =>
        server.requests.filter((q) => /(calendar|addressbook)-multiget/.test(q.body) && q.body.includes(name)).length;
      const before = asked();
      clock += DAY;
      await syncConnection(id);
      expect(asked()).toBe(before);

      // A real change after connecting: a new entry.
      if (sector === "calendar") server.put(CAL_MAIN, newName, googleOnceTokyo(newId, "Board meeting"));
      else server.put(BOOK_DEFAULT, newName, googleVcard(newId, "Nia", "Moss"));
      clock += DAY;
      expect((await syncConnection(id)).ok).toBe(true);
      c = await connection(id);
      expect(c.status).toBe("active");
      expect(c.loaded).toBe(true);
      expect(c.changes).toEqual([{ kind: "appeared", source_object_id: newId }]);
      expect(c.unreadable_count).toBe(1);

      // Where a person and an agent look: healthy, with the count and its sentence.
      const s = await seen(id);
      for (const f of [s.person, s.agent]) {
        expect(f?.state).toBe("ok");
        expect(f?.error).toBeNull();
        expect(f?.unreadable?.count).toBe(1);
        expect(f?.unreadable?.message).toMatch(/^1 entry could not be read/);
      }
    });
  }

  // B1 (second review): an owed entry whose body then comes back unreadable must not hold the
  // connection "syncing" for ever; without the earlier 500 the same body is the same case.
  it("calendar: an entry that 500s once and then comes back unreadable is the same case as one never owed", async () => {
    const { syncConnection } = await import("../sync/index.js");
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    failing.add("b.ics");
    expect((await syncConnection(calId)).ok).toBe(true);
    failing = new Set();
    server.put(CAL_MAIN, "b.ics", NO_UID); // from now on b.ics comes back, and cannot be read
    for (let i = 0; i < 4; i++) {
      clock += 2 * DAY;
      expect((await syncConnection(calId)).ok).toBe(true);
      const c = await connection(calId);
      expect(c.status).toBe("active");
      expect(c.unreadable_count).toBe(1);
    }
    server.put(CAL_MAIN, "n.ics", googleOnceTokyo("n-1", "Board meeting"));
    clock += DAY;
    await syncConnection(calId);
    const c = await connection(calId);
    expect(c.loaded).toBe(true);
    expect(c.changes).toEqual([{ kind: "appeared", source_object_id: "n-1" }]);
  });

  // MUTATION: end the first load only once every entry is read → red (the late entry is not recorded).
  // An entry the first load listed and could not read is still of that first read when it is read: the
  // source's own time decides (icloud-calendar.ts, CLAIMS). Lunch was last changed before watching began
  // (quiet); Tea was changed at the source since (recorded).
  it("calendar: an entry read late, after the first load ended, is recorded as appeared when the source changed it since watching began", async () => {
    const { syncConnection } = await import("../sync/index.js");
    const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    server.put(CAL_MAIN, "a.ics", googleOnceTokyo("a-1", "Dinner"));
    server.put(CAL_MAIN, "b.ics", googleOnceTokyo("b-1", "Lunch"));
    server.put(CAL_MAIN, "t.ics", googleOnceTokyo("t-1", "Tea").replace("DTSTAMP:20260501T000000Z", `DTSTAMP:${utc(Date.now() + DAY)}`));
    failing.add("b.ics");
    failing.add("t.ics");
    const runStart = Date.now();
    await syncConnection(calId);
    // The first load ended with this run, and watching began at its start (src/changes/first-load.ts).
    const first = await connection(calId);
    expect(first.loaded).toBe(true);
    expect(first.watchingSince).not.toBeNull();
    expect(Math.abs(first.watchingSince!.getTime() - runStart)).toBeLessThan(60_000);
    failing = new Set();
    clock += 20 * 60 * 1000; // the next poll asks again, and it comes back
    await syncConnection(calId);
    const c = await connection(calId);
    expect(c.unreadable_count).toBeNull();
    expect(c.changes).toEqual([{ kind: "appeared", source_object_id: "t-1" }]);
    const rows = await (await import("../db.js")).pool.query(
      `select source_object_id from calendar_events where connection_id = $1 and deleted_at is null order by 1`,
      [calId],
    );
    expect(rows.rows.map((r) => r.source_object_id)).toEqual(["a-1", "b-1", "t-1"]);
  });
});
