// A credential the source refused for good is not polled again until the person acts (docs/specs/
// small-debts-2026-12.md, item 1), against a real Postgres. Gated on DATABASE_URL (a *_test database).
//
// The runner's half: what a failed run writes (status, refused_at) for each kind of failure, and that
// "Sync now" is one deliberate attempt that brings the connection back when the source accepts again.
// The scheduler's half (it reads the row with `pollable` and drives no timer here) is in
// scheduler.test.ts, on a driven clock. All data is invented.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Connector, RawRecord, SyncContext, SyncPolicy } from "../connectors/types.js";
import type { AuthContext } from "../auth/index.js";
import { RetryableError } from "./errors.js";
import { AUTH_REFUSED_MESSAGE } from "../connectors/gmail.js";
import { TokenEndpointError } from "../oauth/exchange.js";

const HAS_DB = !!process.env.DATABASE_URL;
const SEED_USER = "00000000-0000-0000-0000-000000000001";
const CTX: AuthContext = { userId: SEED_USER, agentId: "operator", grantedSectors: new Set(["mail"]) };
const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 600, freshnessToleranceSec: 600, supportsIncremental: true };

/** What the fake source does on its next sync: null = it answers (an empty, good run). */
let next: (() => unknown) | null = null;
let calls = 0;

/** A mail connector under the provider name `gmail`, so the real gmail vocabulary classifies its throws. */
const fakeGmail: Connector = {
  provider: "gmail",
  sector: "mail",
  objectType: "message",
  policy: POLL,
  actions: [],
  async *sync(_ctx: SyncContext): AsyncIterable<RawRecord> {
    calls++;
    if (next) throw next();
    yield* []; // a good run that reads nothing
  },
  normalize: (raw: RawRecord) => ({ source_object_id: raw.externalId }),
  strongKeys: () => ({}),
  execute: async () => ({ ok: true }),
};

let pool: typeof import("../db.js").pool;
let credentialId: string;
let connectionId: string;

beforeAll(async () => {
  if (!HAS_DB) return;
  pool = (await import("../db.js")).pool;
  const { registerConnector } = await import("./index.js");
  registerConnector(fakeGmail);
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, username) values ($1, 'gmail', 'static_token', 'someone@example.com') returning id`,
    [SEED_USER],
  );
  credentialId = cred.rows[0].id as string;
  const conn = await pool.query(
    `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', 'gmail', 'active') returning id`,
    [SEED_USER, credentialId],
  );
  connectionId = conn.rows[0].id as string;
});

afterAll(async () => {
  if (!HAS_DB) return;
  await pool.query(`delete from provider_credentials where id = $1`, [credentialId]); // cascades the connector
  await pool.end();
});

beforeEach(async () => {
  if (!HAS_DB) return;
  next = null;
  calls = 0;
  await pool.query(`update connectors set status = 'active', last_error = null, last_error_at = null, refused_at = null where id = $1`, [
    connectionId,
  ]);
});

async function row(): Promise<{ status: string; refused_at: Date | null; last_error: string | null }> {
  const r = await pool.query(`select status, refused_at, last_error from connectors where id = $1`, [connectionId]);
  return r.rows[0];
}

describe.skipIf(!HAS_DB)("a refused credential is held from polling; Sync now is one attempt", () => {
  // Mutation: markError ignores `refused` (refused_at always null) → the scheduler would keep polling.
  it("a rejected app password: status 'error' as before, refused_at set, and the scheduler may not poll it", async () => {
    const { syncConnection } = await import("./index.js");
    const { pollable } = await import("./scheduler.js");
    next = () => new Error(AUTH_REFUSED_MESSAGE);
    const res = await syncConnection(connectionId);
    expect(res.ok).toBe(false);
    expect(calls).toBe(1); // terminal: no retry, as before
    const r = await row();
    expect(r.status).toBe("error");
    expect(r.last_error).toBe(AUTH_REFUSED_MESSAGE); // what the Console and describe_context read: unchanged
    expect(r.refused_at).toBeInstanceOf(Date);
    expect(pollable(r)).toBe(false);
  });

  // Review B1: an invalid_grant holds only once the refresh path checked it against the stored token.
  it("a revoked OAuth grant, checked against the stored token, is held the same way; an unchecked one is not", async () => {
    const { syncConnection } = await import("./index.js");
    const { pollable } = await import("./scheduler.js");
    next = () => new TokenEndpointError(400, "invalid_grant", "Token has been expired or revoked.");
    await syncConnection(connectionId);
    expect(pollable(await row())).toBe(true);
    next = () => Object.assign(new TokenEndpointError(400, "invalid_grant", "Token has been expired or revoked."), { storedCredentialChecked: true });
    await syncConnection(connectionId);
    const r = await row();
    expect(r.status).toBe("error");
    expect(pollable(r)).toBe(false);
  });

  // Review B1 rule 2. Mutation: pollable ignores refused_at's age → held for ever.
  it("a hold lasts a day: the next automatic attempt is HELD_RETRY_MS after the refusal", async () => {
    const { syncConnection } = await import("./index.js");
    const { pollable, HELD_RETRY_MS } = await import("./scheduler.js");
    next = () => new Error(AUTH_REFUSED_MESSAGE);
    await syncConnection(connectionId);
    const r = await row();
    const at = (r.refused_at as Date).getTime();
    expect(pollable(r, at + HELD_RETRY_MS - 1)).toBe(false);
    expect(pollable(r, at + HELD_RETRY_MS)).toBe(true);
  });

  // Review B1: invalid_client / unauthorized_client are the operator's app. Mutation: oauthAppSet does not
  // clear the provider's holds → the app is fixed and the rows stay held until their daily attempt.
  it("setting an OAuth provider's app again ends the holds of that provider's connections, and only those", async () => {
    const { oauthAppSet } = await import("../rest/oauth-routes.js");
    const { pollable } = await import("./scheduler.js");
    const { PassThrough } = await import("node:stream");
    const before = await pool.query(`select provider, client_id, client_secret_ref from oauth_provider_apps where provider = 'microsoft'`);
    const cred = await pool.query(`insert into provider_credentials (user_id, provider, custody) values ($1, 'microsoft', 'first_party') returning id`, [SEED_USER]);
    const ms = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status, refused_at) values ($1, $2, 'mail', 'microsoft', 'error', now()) returning id`,
      [SEED_USER, cred.rows[0].id],
    );
    await pool.query(`update connectors set status = 'error', refused_at = now() where id = $1`, [connectionId]); // a gmail hold
    try {
      const body = Buffer.from(JSON.stringify({ clientId: "00000000-0000-0000-0000-00000000a991" }));
      const req = new PassThrough();
      req.end(body);
      Object.assign(req, { headers: { "content-type": "application/json", "content-length": String(body.length) } });
      const res = { headersSent: false, writeHead() { this.headersSent = true; return this; }, setHeader() {}, end() {} };
      await oauthAppSet({ req, res, params: { provider: "microsoft" }, query: new URLSearchParams() } as never);
      const held = (await pool.query(`select status, refused_at, activated_at from connectors where id = $1`, [ms.rows[0].id])).rows[0];
      expect(held.status).toBe("error"); // its message stands until the next run…
      expect(pollable(held)).toBe(true); // …which the scheduler's next scan starts
      expect(pollable(await row())).toBe(false); // another provider's hold is untouched
      // The person's act (migration 0027): calm until that run ends. Mutation: oauthAppSet does not stamp it.
      expect(held.activated_at).toBeInstanceOf(Date);
      expect((await pool.query(`select activated_at from connectors where id = $1`, [connectionId])).rows[0].activated_at).toBeNull();
    } finally {
      await pool.query(`delete from provider_credentials where id = $1`, [cred.rows[0].id]);
      await pool.query(`delete from oauth_provider_apps where provider = 'microsoft'`);
      for (const r of before.rows) {
        await pool.query(`insert into oauth_provider_apps (provider, client_id, client_secret_ref) values ($1, $2, $3)`, [r.provider, r.client_id, r.client_secret_ref]);
      }
    }
  });

  // Mutation: markError stamps refused_at for every terminal failure → an unknown error stops polling.
  it("an error that is not a refusal keeps polling, and clears a refusal left from before", async () => {
    const { syncConnection } = await import("./index.js");
    const { pollable } = await import("./scheduler.js");
    next = () => new Error(AUTH_REFUSED_MESSAGE);
    await syncConnection(connectionId);
    expect(pollable(await row())).toBe(false);
    next = () => new Error("gmail: sync failed"); // cannot tell a blip from a refusal: unknown, terminal
    await syncConnection(connectionId);
    const r = await row();
    expect(r.status).toBe("error");
    expect(r.refused_at).toBeNull();
    expect(pollable(r)).toBe(true);
  });

  it("a passing failure keeps its retries and its polling (status 'syncing', no refusal)", async () => {
    const { syncConnection } = await import("./index.js");
    const { pollable } = await import("./scheduler.js");
    next = () => new RetryableError("gmail: calendar server returned 503");
    const slept: number[] = [];
    await syncConnection(connectionId, { sleep: async (ms) => void slept.push(ms) });
    expect(calls).toBe(3); // the retries it has today: three attempts, two backoffs
    expect(slept).toHaveLength(2);
    const r = await row();
    expect(r.status).toBe("syncing");
    expect(r.refused_at).toBeNull();
    expect(pollable(r)).toBe(true);
  });

  // Mutation: syncNowConnection refuses a held row → the one click that brings it back is gone.
  it("Sync now on a held connection is one attempt: still refused, it stays held; accepted, it polls again", async () => {
    const { syncConnection } = await import("./index.js");
    const { syncNowConnection } = await import("../core/lifecycle.js");
    const { pollable } = await import("./scheduler.js");
    next = () => new Error(AUTH_REFUSED_MESSAGE);
    await syncConnection(connectionId);
    calls = 0;

    const still = await syncNowConnection(CTX, connectionId);
    expect(still.ran).toBe(true);
    expect(still.ok).toBe(false);
    expect(calls).toBe(1); // one deliberate attempt, never a retry loop
    expect(pollable(await row())).toBe(false);

    next = null; // the person turned the app password back on at the source
    const back = await syncNowConnection(CTX, connectionId);
    expect(back.ok).toBe(true);
    expect(calls).toBe(2);
    const r = await row();
    expect(r.status).toBe("active");
    expect(pollable(r)).toBe(true);
  });
});
