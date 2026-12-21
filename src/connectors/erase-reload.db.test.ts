// An erase clears the connection's cursor with its rows, so the next run is a full read, and it is quiet
// (src/changes/first-load.ts, resetFirstLoad). Shown here for the DAV calendar and contacts through the
// REAL runner, Postgres and record of changes, the REAL connectors over the REAL Google transport, against
// the fake Google server (dav-core.google.fixtures.ts); the mail connectors have their own cases in
// mail.changes.db.test.ts. `npm run test:db` only. Every name, address and event is invented.
//
// Before: the erase kept the stored sync token, the next run asked only for what changed since, found
// nothing, and the first load still ended. The cache stayed empty, and the next full read (a refused
// token, a re-read) reported the erased history as news.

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
const TEST_USER = "00000000-0000-0000-0000-0000000e7a60";
const DAY = 86_400_000;
const auth: AuthContext = {
  userId: TEST_USER,
  agentId: "operator",
  grantedSectors: new Set(["calendar", "contacts"]),
} as AuthContext;

let clock = 0;
let server: FakeGoogle;

/** The mail part is never synced here: only the DAV sectors of the one Google credential. */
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

describe.skipIf(!HAS_DB)("an erase clears the cursor: the DAV calendar and contacts read everything again, quietly", () => {
  let credentialId = "";
  let secretRef = "";
  let calId = "";
  let conId = "";

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { registerConnector } = await import("../sync/index.js");
    await pool.query(`insert into users (id, label) values ($1, 'erase-reload-test') on conflict (id) do nothing`, [TEST_USER]);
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
    // Made at the test clock's time: the invented events are dated in June 2026, and an event dated long
    // before its connection was made is history, never "appeared" (src/changes/capture.ts).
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
    globalThis.fetch = server.fetch;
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

  // Mutation: resetFirstLoad does not clear the cursor (the next run asks for changes only: 0 rows come back,
  // and the first load ends all the same).
  for (const sector of ["calendar", "contacts"] as const) {
    it(`${sector}: after an erase the next run reads every entry again, records nothing, and a new entry is news`, async () => {
      const { syncConnection } = await import("../sync/index.js");
      const { pool } = await import("../db.js");
      const { eraseData } = await import("../core/erase.js");
      const id = sector === "calendar" ? calId : conId;
      const table = sector === "calendar" ? "calendar_events" : "contacts";
      const collection = sector === "calendar" ? CAL_MAIN : BOOK_DEFAULT;
      const entry = (n: string) => (sector === "calendar" ? googleOnceTokyo(`${n}-1`, `Invented ${n}`) : googleVcard(`${n}-1`, "Robin", n));
      server.put(collection, sector === "calendar" ? "a.ics" : "a.vcf", entry("a"));
      server.put(collection, sector === "calendar" ? "b.ics" : "b.vcf", entry("b"));
      const live = async () =>
        Number((await pool.query(`select count(*)::int as n from ${table} where connection_id = $1 and deleted_at is null`, [id])).rows[0].n);
      const log = async () =>
        (await pool.query(`select kind from change_log where connection_id = $1 order by txid, seq`, [id])).rows.map((r) => r.kind as string);

      expect((await syncConnection(id, { attempts: 1 })).ok).toBe(true);
      expect(await live()).toBe(2);
      expect((await pool.query(`select cursor from connectors where id = $1`, [id])).rows[0].cursor).not.toBeNull();

      await eraseData(auth, { scope: "connection", connectionId: id });
      expect(await live()).toBe(0);
      expect((await pool.query(`select cursor from connectors where id = $1`, [id])).rows[0].cursor).toBeNull();

      clock += DAY;
      expect((await syncConnection(id, { attempts: 1 })).ok).toBe(true);
      expect(await live()).toBe(2); // the rows are back
      expect(await log()).toEqual([]); // quietly: the reload is the first load
      const load = (await pool.query(`select loaded from change_log_load where connection_id = $1`, [id])).rows[0];
      expect(load?.loaded).toBe(true);
      // An unchanged run after it: still nothing recorded, the rows still there (a calendar the reload met
      // in its first read is not new at the next run: its memory is in the cursor the reload wrote).
      clock += DAY;
      expect((await syncConnection(id, { attempts: 1 })).ok).toBe(true);
      expect(await log()).toEqual([]);
      expect(await live()).toBe(2);

      clock += DAY;
      server.put(collection, sector === "calendar" ? "c.ics" : "c.vcf", entry("c"));
      expect((await syncConnection(id, { attempts: 1 })).ok).toBe(true);
      expect(await log()).toEqual(["appeared"]);
    });
  }
});
