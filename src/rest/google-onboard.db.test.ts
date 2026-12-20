// One Google account by ONE app password (ADR 0043) — the connect request, the sign-in callback, an
// upgrade and a revoke, against a real Postgres (`npm run test:db` only). Mail runs the REAL
// GmailConnector over a fake IMAP server, calendar and contacts the REAL Google DAV transport over
// the fake Google server (connectors/dav-core.google.fixtures.ts). No request leaves the process:
// the global fetch is the fake, and anything else falls into a trap. Every name, address and event
// is invented.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RouteContext } from "./router.js";
import type { AuthContext } from "../auth/index.js";
import {
  fakeGoogle,
  googleUnauthorized,
  googleStatus,
  googleHtml,
  googleOnceTokyo,
  GOOGLE_ADDRESS,
  GOOGLE_APP_PASSWORD,
  CAL_MAIN,
  CALDAV_HOST,
  CARDDAV_HOST,
  type FakeGoogle,
} from "../connectors/dav-core.google.fixtures.js";
import {
  makeFakeImap,
  INBOX_MSG_1,
  SENT_MSG_1,
  INBOX_PATH,
  SENT_PATH,
  UIDVALIDITY_INBOX,
  UIDVALIDITY_SENT,
  type FakeRound,
  type FakeImapHandle,
} from "../connectors/gmail.fixtures.js";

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
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";
const SPACED = "zxqv bnml kjhg fdsa"; // GOOGLE_APP_PASSWORD as Google shows it
const OTHER_ADDRESS = "robin.ash@example.org";
const auth: AuthContext = { userId: LOCAL_USER, agentId: "google-onboard-test", grantedSectors: new Set(["mail", "calendar", "contacts"]) } as AuthContext;

// ── Harness ───────────────────────────────────────────────────────────────────────────────

function fakeRes() {
  let status = 0;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    headersSent: false,
    writeHead(s: number, h?: Record<string, string>) {
      status = s;
      if (h) Object.assign(headers, h);
      this.headersSent = true;
      return this;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    end(payload?: string) {
      if (payload) body += payload;
      this.headersSent = true;
    },
  };
  return {
    res: res as unknown as ServerResponse,
    get status() {
      return status;
    },
    get body() {
      return body;
    },
    get json() {
      return JSON.parse(body);
    },
    get headers() {
      return headers;
    },
  };
}

function ctxFor(opts: { params?: Record<string, string>; query?: string } = {}) {
  const r = fakeRes();
  const req = new EventEmitter() as unknown as IncomingMessage;
  // A Host header value only (the loopback guard reads it); no request is made anywhere.
  req.headers = { host: "127.0.0.1:8787" };
  const ctx: RouteContext = { req, res: r.res, params: opts.params ?? {}, query: new URLSearchParams(opts.query ?? "") };
  return { ctx, r };
}

const inbox = (over: Partial<FakeRound["folders"][number]> = {}): FakeRound["folders"][number] => ({
  path: INBOX_PATH,
  specialUse: "\\Inbox",
  uidValidity: UIDVALIDITY_INBOX,
  highestModseq: 55n,
  ...over,
});
const sent = (over: Partial<FakeRound["folders"][number]> = {}): FakeRound["folders"][number] => ({
  path: SENT_PATH,
  specialUse: "\\Sent",
  uidValidity: UIDVALIDITY_SENT,
  highestModseq: 77n,
  ...over,
});
const MAIL_ROUND: FakeRound = { folders: [inbox({ messages: [INBOX_MSG_1] }), sent({ messages: [SENT_MSG_1] })] };

let server: FakeGoogle;
let imap: FakeImapHandle;
let tokenScopes: string[] = [];
/** Every request the sign-in token exchange made (it is the only non-Google-DAV request allowed). */
let tokenRequests = 0;
const warmPools: Array<{ closeAll(): Promise<void> }> = [];

/** Register the composite with the real mail code over a fake IMAP server. */
async function register(imapOpts: { failConnectAuth?: boolean; failConnect?: boolean } = {}) {
  const { registerConnector } = await import("../sync/registry.js");
  const { GmailAccountConnector } = await import("../connectors/gmail-account.js");
  const { GmailConnector } = await import("../connectors/gmail.js");
  const { WarmImapPool } = await import("../connectors/imap-warm.js");
  imap = makeFakeImap({ rounds: [MAIL_ROUND, MAIL_ROUND, MAIL_ROUND], ...imapOpts });
  const warm = new WarmImapPool({ liveness: null });
  warmPools.push(warm);
  registerConnector(new GmailAccountConnector({ mail: new GmailConnector(imap.factory, warm) }));
}

/**
 * Register the composite with a mail part that runs `during` while the password is checked: what a
 * second request (or the sign-in callback) could do between the check and the write.
 */
async function registerWithMeanwhile(during: () => Promise<void>) {
  const { registerConnector } = await import("../sync/registry.js");
  const { GmailAccountConnector } = await import("../connectors/gmail-account.js");
  const { GmailConnector } = await import("../connectors/gmail.js");
  const { WarmImapPool } = await import("../connectors/imap-warm.js");
  imap = makeFakeImap({ rounds: [MAIL_ROUND] });
  const warm = new WarmImapPool({ liveness: null });
  warmPools.push(warm);
  class MeanwhileMail extends GmailConnector {
    override async checkSignIn(address: string, password: string) {
      await during();
      return super.checkSignIn(address, password);
    }
  }
  registerConnector(new GmailAccountConnector({ mail: new MeanwhileMail(imap.factory, warm) }));
}

async function cleanup() {
  const { pool } = await import("../db.js");
  await pool.query(`delete from provider_credentials where provider in ('gmail', 'google') and user_id = $1`, [LOCAL_USER]);
}

async function connectorsOf(provider: string): Promise<Array<{ id: string; sector: string; status: string }>> {
  const { pool } = await import("../db.js");
  const res = await pool.query(
    `select id, sector, status from connectors where user_id = $1 and provider = $2 order by sector`,
    [LOCAL_USER, provider],
  );
  return res.rows;
}

async function gmailCredential(): Promise<{ id: string; username: string; secret_ref: string | null } | null> {
  const { pool } = await import("../db.js");
  const res = await pool.query(
    `select id, username, secret_ref from provider_credentials where user_id = $1 and provider = 'gmail'`,
    [LOCAL_USER],
  );
  return res.rows[0] ?? null;
}

async function onboard(body: unknown) {
  const { postGoogleOnboard } = await import("./google-onboard.js");
  const { ctx, r } = ctxFor();
  await postGoogleOnboard(ctx, body);
  return r;
}

const fresh = (extra: Record<string, unknown> = {}) => ({ address: GOOGLE_ADDRESS, appPassword: SPACED, ...extra });

/** A Google sign-in credential (provider "google") that already reads the given sectors. */
async function seedSignIn(sectors: Array<[string, string]>): Promise<string> {
  const { pool } = await import("../db.js");
  const cred = await pool.query(
    `insert into provider_credentials (user_id, provider, custody, status) values ($1, 'google', 'first_party', 'active') returning id`,
    [LOCAL_USER],
  );
  const id = cred.rows[0].id as string;
  for (const [sector, status] of sectors) {
    await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, 'google', $4)`,
      [LOCAL_USER, id, sector, status],
    );
  }
  return id;
}

/** Run the Google sign-in callback with a mocked token answer granting `scopes`. */
async function signInCallback(scopes: string[]) {
  const { startPkce } = await import("../oauth/pkce.js");
  const { oauthCallback } = await import("./oauth-routes.js");
  tokenScopes = scopes;
  const { state } = startPkce("google", "http://127.0.0.1:8787/api/oauth/google/callback");
  const { ctx, r } = ctxFor({ params: { provider: "google" }, query: `code=auth-code&state=${encodeURIComponent(state)}` });
  await oauthCallback(ctx);
  return r;
}

const CAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const CON_SCOPE = "https://www.googleapis.com/auth/contacts.readonly";

afterAll(async () => {
  globalThis.fetch = trap.real;
  if (!HAS_DB) return;
  await cleanup();
  for (const w of warmPools) await w.closeAll();
  const { pool } = await import("../db.js");
  await pool.end();
});

describe.skipIf(!HAS_DB)("POST /api/onboard/google (DB)", () => {
  beforeEach(async () => {
    await cleanup();
    server = fakeGoogle();
    tokenRequests = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenRequests++;
        return new Response(
          JSON.stringify({ access_token: "invented-access", refresh_token: "invented-refresh", expires_in: 3600, scope: tokenScopes.join(" ") }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return server.fetch(input, init);
    }) as typeof fetch;
    process.env.GOOGLE_OAUTH_CLIENT_ID = "invented-client-id";
    await register();
  });
  afterEach(() => {
    globalThis.fetch = trap.blocked;
  });

  // ── A new connect ──────────────────────────────────────────────────────────────────────

  it("one address and app password: one credential, three connectors, the password sealed without spaces", async () => {
    const r = await onboard(fresh());
    expect(r.status).toBe(201);
    expect(r.json.connectors.map((c: { sector: string }) => c.sector)).toEqual(["mail", "calendar", "contacts"]);
    expect(r.json.refused).toEqual([]);
    expect(r.json.leftOut).toEqual([]);
    for (const s of [GOOGLE_APP_PASSWORD, SPACED, GOOGLE_ADDRESS, encodeURIComponent(GOOGLE_ADDRESS)]) expect(r.body).not.toContain(s);

    expect((await connectorsOf("gmail")).map((c) => [c.sector, c.status])).toEqual([
      ["calendar", "active"],
      ["contacts", "active"],
      ["mail", "active"],
    ]);
    const cred = await gmailCredential();
    expect(cred?.username).toBe(GOOGLE_ADDRESS);
    const { open } = await import("../secrets/index.js");
    const opened = await open(cred!.secret_ref!, { userId: LOCAL_USER, provider: "gmail", purpose: "access" });
    expect(opened.toString("utf8")).toBe(GOOGLE_APP_PASSWORD);

    // The check: one IMAP sign-in (in and out, nothing read), then a listing per DAV sector.
    expect(imap.connects).toBe(1);
    expect(imap.opens).toEqual([]);
    expect(server.requests.every((q) => q.method === "PROPFIND" || q.method === "GET")).toBe(true);
    expect(server.requests.some((q) => q.host === CALDAV_HOST)).toBe(true);
    expect(server.requests.some((q) => q.host === CARDDAV_HOST)).toBe(true);
    expect(server.writes()).toEqual([]);
  });

  it("a password not shaped like an app password is refused before it is sent anywhere", async () => {
    for (const appPassword of ["my-normal-Password-1", "abcd1234efgh5678", "abcdefghijklmno"]) {
      const r = await onboard(fresh({ appPassword }));
      expect(r.status).toBe(422);
      expect(r.json.code).toBe("not_an_app_password");
      expect(r.body).not.toContain(appPassword);
    }
    expect(server.requests).toEqual([]);
    expect(imap.connects).toBe(0);
    expect(await gmailCredential()).toBeNull();
  });

  it("Google refuses calendar: mail and contacts connect, calendar is not created, and the answer says what to do", async () => {
    server.answer((q) => (q.host === CALDAV_HOST ? googleUnauthorized() : undefined));
    const r = await onboard(fresh());
    expect(r.status).toBe(201);
    expect(r.json.connectors.map((c: { sector: string }) => c.sector)).toEqual(["mail", "contacts"]);
    expect(r.json.refused).toEqual([
      { sector: "calendar", message: expect.stringContaining("Connect calendar with Google sign-in instead") },
    ]);
    // No calendar row, so nothing will ever poll Google's CalDAV with the refused password.
    expect((await connectorsOf("gmail")).map((c) => c.sector)).toEqual(["contacts", "mail"]);
  });

  it("IMAP refuses the password: 422 with the causes, no DAV request, nothing written", async () => {
    await register({ failConnectAuth: true });
    const r = await onboard(fresh());
    expect(r.status).toBe(422);
    expect(r.json.code).toBe("app_password_refused");
    const { APP_PASSWORD_REFUSED } = await import("./google-onboard.js");
    expect(r.json.error).toBe(APP_PASSWORD_REFUSED);
    expect(server.requests).toEqual([]);
    expect(await gmailCredential()).toBeNull();
  });

  it("the mail server cannot be reached: 502, nothing written", async () => {
    await register({ failConnect: true });
    const r = await onboard(fresh());
    expect(r.status).toBe(502);
    expect(r.json).toMatchObject({ code: "google_unreachable", sector: "mail" });
    expect(r.body).not.toContain(GOOGLE_APP_PASSWORD);
    expect(await gmailCredential()).toBeNull();
  });

  it("a DAV server error stops everything (try again); an answer that cannot be read too; nothing written", async () => {
    server.answer((q) => (q.host === CARDDAV_HOST ? googleStatus(503) : undefined));
    const r1 = await onboard(fresh());
    expect(r1.status).toBe(502);
    expect(r1.json).toMatchObject({ code: "google_unreachable", sector: "contacts" });
    server.answer((q) => (q.host === CALDAV_HOST ? googleHtml(200) : undefined));
    const r2 = await onboard(fresh());
    expect(r2.status).toBe(502);
    expect(r2.json).toMatchObject({ code: "google_unreadable", sector: "calendar" });
    expect(await gmailCredential()).toBeNull();
    expect(await connectorsOf("gmail")).toEqual([]);
  });

  // ── One Google account by app password ────────────────────────────────────────────────

  it("a second address is refused on both routes, and the stored credential is left as it was", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const before = await gmailCredential();

    const r1 = await onboard({ address: OTHER_ADDRESS, appPassword: "qwer tyui opas dfgh" });
    expect(r1.status).toBe(409);
    expect(r1.json.code).toBe("another_address");

    const { postCredential } = await import("./admin.js");
    const { ctx, r: r2 } = ctxFor();
    await postCredential(ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS });
    expect(r2.status).toBe(409);
    expect(r2.json.code).toBe("another_address");

    expect(await gmailCredential()).toEqual(before);
    // The other account's password was never sent anywhere: not to IMAP, not to DAV.
    const otherBasic = "Basic " + Buffer.from(`${OTHER_ADDRESS}:qwertyuiopasdfgh`).toString("base64");
    expect(server.requests.filter((q) => q.authorization === otherBasic)).toEqual([]);
    expect(imap.clientOptions.some((o) => (o.auth as { user?: string } | undefined)?.user === OTHER_ADDRESS)).toBe(false);
  });

  it("the same gmail.com account written another way is the same account", async () => {
    server = fakeGoogle({ address: "pat.quill@gmail.com" });
    expect((await onboard({ address: "pat.quill@gmail.com", appPassword: SPACED })).status).toBe(201);
    const { postCredential } = await import("./admin.js");
    const { ctx, r } = ctxFor();
    await postCredential(ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: "PatQuill@gmail.com" });
    expect(r.status).toBe(201);
    expect((await gmailCredential())?.username).toBe("PatQuill@gmail.com");
  });

  it("POST /api/connectors cannot add calendar or contacts to a gmail credential", async () => {
    const { postCredential, postConnector } = await import("./admin.js");
    const { ValidationError } = await import("./router.js");
    const c = ctxFor();
    await postCredential(c.ctx, { provider: "gmail", secret: SPACED, username: GOOGLE_ADDRESS });
    const credentialId = c.r.json.credentialId as string;
    for (const sector of ["calendar", "contacts"]) {
      await expect(postConnector(ctxFor().ctx, { credentialId, sector })).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await connectorsOf("gmail")).toEqual([]);
    const m = ctxFor();
    await postConnector(m.ctx, { credentialId, sector: "mail" });
    expect((await connectorsOf("gmail")).map((x) => x.sector)).toEqual(["mail"]);
    expect(server.requests).toEqual([]);
  });

  // ── Add calendar and contacts to a Gmail connection with a stored password ─────────────

  it("useStoredPassword: calendar and contacts are added, mail is left exactly as it was", async () => {
    const { pool } = await import("../db.js");
    const { postCredential, postConnector } = await import("./admin.js");
    const c = ctxFor();
    await postCredential(c.ctx, { provider: "gmail", secret: SPACED, username: GOOGLE_ADDRESS });
    await postConnector(ctxFor().ctx, { credentialId: c.r.json.credentialId, sector: "mail" });
    await pool.query(`update connectors set cursor = '{"kept":true}' where user_id = $1 and provider = 'gmail'`, [LOCAL_USER]);
    const mailBefore = (await pool.query(`select * from connectors where user_id = $1 and provider = 'gmail'`, [LOCAL_USER])).rows[0];
    const credBefore = await gmailCredential();

    const r = await onboard({ useStoredPassword: true });
    expect(r.status).toBe(201);
    expect(r.json.connectors.map((x: { sector: string }) => x.sector)).toEqual(["calendar", "contacts"]);
    const mailAfter = (await pool.query(`select * from connectors where id = $1`, [mailBefore.id])).rows[0];
    expect(mailAfter).toEqual(mailBefore);
    expect(await gmailCredential()).toEqual(credBefore);
    // The stored password was the one checked, mail first.
    expect(imap.clientOptions[0]?.auth).toMatchObject({ user: GOOGLE_ADDRESS, pass: GOOGLE_APP_PASSWORD });
  });

  it("useStoredPassword with no stored password: 409, nothing sent", async () => {
    const r = await onboard({ useStoredPassword: true });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("no_stored_password");
    expect(server.requests).toEqual([]);
    expect(imap.connects).toBe(0);
  });

  // ── What changes while the password is being checked ───────────────────────────────────

  it("the stored password changes while it is being checked: 409, nothing added", async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { postCredential } = await import("./admin.js");
    await postCredential(ctxFor().ctx, { provider: "gmail", secret: SPACED, username: GOOGLE_ADDRESS });
    await registerWithMeanwhile(async () => {
      const ref = await seal({ userId: LOCAL_USER, provider: "gmail", purpose: "access" }, "qwertyuiopasdfgh");
      await pool.query(`update provider_credentials set secret_ref = $2 where user_id = $1 and provider = 'gmail'`, [LOCAL_USER, ref]);
    });
    const r = await onboard({ useStoredPassword: true });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("changed_meanwhile");
    expect(await connectorsOf("gmail")).toEqual([]);
  });

  it("another address is stored while a new one is being checked: 409, the other is left as it was", async () => {
    const { postCredential } = await import("./admin.js");
    await registerWithMeanwhile(async () => {
      await postCredential(ctxFor().ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS });
    });
    const r = await onboard(fresh());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("another_address");
    expect((await gmailCredential())?.username).toBe(OTHER_ADDRESS);
    expect(await connectorsOf("gmail")).toEqual([]);
  });

  it("Google sign-in starts calendar while the app password is being checked: 409, nothing written", async () => {
    await registerWithMeanwhile(async () => {
      await seedSignIn([["calendar", "active"]]);
    });
    const r = await onboard(fresh());
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: "signed_in_overlap", sectors: ["calendar"] });
    expect(await gmailCredential()).toBeNull();
    expect(await connectorsOf("gmail")).toEqual([]);
  });

  // ── The two paths at the same moment: one lock serializes them ─────────────────────────

  /**
   * Hold the Google-accounts lock in another transaction, start `run`, wait until it waits on that
   * lock (or finishes, when nothing makes it wait), then do `meanwhile` and let go.
   */
  async function whileLockHeld<T>(run: () => Promise<T>, meanwhile: (q: import("pg").PoolClient) => Promise<void>): Promise<T> {
    const { pool } = await import("../db.js");
    const { lockGoogleAccounts } = await import("./google-accounts.js");
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await lockGoogleAccounts(holder, LOCAL_USER);
      let done = false;
      const p = run().finally(() => {
        done = true;
      });
      for (let i = 0; i < 200 && !done; i++) {
        const w = await pool.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`);
        if (w.rows[0].n > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await meanwhile(holder);
      await holder.query("commit");
      return await p;
    } catch (e) {
      await holder.query("rollback").catch(() => {});
      throw e;
    } finally {
      holder.release();
    }
  }

  it("app-password side: a sign-in that commits while the connect waits on the lock is seen (409)", async () => {
    const r = await whileLockHeld(
      () => onboard(fresh()),
      async (q) => {
        const cred = await q.query(
          `insert into provider_credentials (user_id, provider, custody, status) values ($1, 'google', 'first_party', 'active') returning id`,
          [LOCAL_USER],
        );
        await q.query(
          `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'calendar', 'google', 'active')`,
          [LOCAL_USER, cred.rows[0].id],
        );
      },
    );
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: "signed_in_overlap", sectors: ["calendar"] });
    expect(await connectorsOf("gmail")).toEqual([]);
  });

  it("sign-in side: an app password that commits while the callback waits on the lock is seen (held)", async () => {
    const { seal } = await import("../secrets/index.js");
    const ref = await seal({ userId: LOCAL_USER, provider: "gmail", purpose: "access" }, GOOGLE_APP_PASSWORD);
    const r = await whileLockHeld(
      () => signInCallback([CAL_SCOPE]),
      async (q) => {
        const cred = await q.query(
          `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
           values ($1, 'gmail', 'static_token', $2, $3, 'active') returning id`,
          [LOCAL_USER, ref, GOOGLE_ADDRESS],
        );
        await q.query(
          `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'calendar', 'gmail', 'active')`,
          [LOCAL_USER, cred.rows[0].id],
        );
      },
    );
    expect(new URL(r.headers.location, "http://x").searchParams.get("held")).toBe("calendar");
    expect((await connectorsOf("google")).map((c) => [c.sector, c.status])).toEqual([["calendar", "paused"]]);
  });

  // ── The same account by both paths: the app-password side ──────────────────────────────

  it("Google sign-in already reads calendar: 409 naming it, before anything is sent", async () => {
    await seedSignIn([["calendar", "active"]]);
    const r = await onboard(fresh());
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: "signed_in_overlap", sectors: ["calendar"] });
    expect(r.json.error).toContain("Google sign-in already reads calendar here");
    expect(server.requests).toEqual([]);
    expect(imap.connects).toBe(0);
    expect(await gmailCredential()).toBeNull();
  });

  it("a paused or revoked sign-in connection counts too (its rows are still served)", async () => {
    await seedSignIn([["calendar", "paused"], ["contacts", "revoked"]]);
    const r = await onboard(fresh());
    expect(r.status).toBe(409);
    expect(r.json.sectors).toEqual(["calendar", "contacts"]);
  });

  it("leave-out connects only what sign-in does not read; another-account connects all three", async () => {
    await seedSignIn([["calendar", "active"]]);
    const r1 = await onboard(fresh({ otherSignIn: "leave-out" }));
    expect(r1.status).toBe(201);
    expect(r1.json.connectors.map((c: { sector: string }) => c.sector)).toEqual(["mail", "contacts"]);
    expect(r1.json.leftOut).toEqual(["calendar"]);
    expect(server.requests.some((q) => q.host === CALDAV_HOST)).toBe(false);
    expect((await connectorsOf("google")).map((c) => [c.sector, c.status])).toEqual([["calendar", "active"]]);

    const r2 = await onboard(fresh({ otherSignIn: "another-account" }));
    expect(r2.status).toBe(201);
    expect((await connectorsOf("gmail")).map((c) => c.sector)).toEqual(["calendar", "contacts", "mail"]);
  });

  // ── The same account by both paths: the sign-in side ───────────────────────────────────

  it("sign-in after the app password: a sector the app password reads starts paused, and the redirect names it", async () => {
    server.answer((q) => (q.host === CARDDAV_HOST ? googleUnauthorized() : undefined)); // contacts refused
    expect((await onboard(fresh())).status).toBe(201); // gmail: mail + calendar

    const r1 = await signInCallback([CAL_SCOPE, CON_SCOPE]);
    expect(r1.status).toBe(302);
    expect(new URL(r1.headers.location, "http://x").searchParams.get("held")).toBe("calendar");
    expect((await connectorsOf("google")).map((c) => [c.sector, c.status])).toEqual([
      ["calendar", "paused"],
      ["contacts", "active"],
    ]);

    // A second consent keeps it paused: the person has not answered.
    const r2 = await signInCallback([CAL_SCOPE, CON_SCOPE]);
    expect(new URL(r2.headers.location, "http://x").searchParams.get("held")).toBe("calendar");
    expect((await connectorsOf("google")).find((c) => c.sector === "calendar")?.status).toBe("paused");

    // The person says it is another account (resume); a later consent leaves it running.
    const { resumeConnection } = await import("../core/lifecycle.js");
    const cal = (await connectorsOf("google")).find((c) => c.sector === "calendar")!;
    await resumeConnection(auth, cal.id);
    const r3 = await signInCallback([CAL_SCOPE, CON_SCOPE]);
    expect(new URL(r3.headers.location, "http://x").searchParams.get("held")).toBeNull();
    expect((await connectorsOf("google")).map((c) => [c.sector, c.status])).toEqual([
      ["calendar", "active"],
      ["contacts", "active"],
    ]);
    expect(tokenRequests).toBe(3);
  });

  it("sign-in with no app password anywhere: nothing is held", async () => {
    const r = await signInCallback([CAL_SCOPE, CON_SCOPE]);
    expect(new URL(r.headers.location, "http://x").searchParams.get("held")).toBeNull();
    expect((await connectorsOf("google")).map((c) => c.status)).toEqual(["active", "active"]);
  });

  // ── Upgrade and revoke ─────────────────────────────────────────────────────────────────

  it("upgrade: a Gmail connection made before this change syncs mail only, sends nothing to Google, and gains no sector", async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { syncConnection } = await import("../sync/runner.js");
    const secretRef = await seal({ userId: LOCAL_USER, provider: "gmail", purpose: "access" }, GOOGLE_APP_PASSWORD);
    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
       values ($1, 'gmail', 'static_token', $2, $3, 'active') returning id`,
      [LOCAL_USER, secretRef, GOOGLE_ADDRESS],
    );
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', 'gmail', 'active') returning id`,
      [LOCAL_USER, cred.rows[0].id],
    );
    server.put(CAL_MAIN, "dinner.ics", googleOnceTokyo("dinner-1"));

    const res = await syncConnection(conn.rows[0].id, { attempts: 1 });
    expect(res.ok).toBe(true);
    expect(res.upserted).toBeGreaterThan(0);
    expect(server.requests).toEqual([]);
    expect((await connectorsOf("gmail")).map((c) => c.sector)).toEqual(["mail"]);
  });

  it("revoke stops all three: every connector revoked, no request to Google or IMAP, and they stay revoked", async () => {
    const { syncConnection } = await import("../sync/runner.js");
    const { revokeCredential } = await import("../core/lifecycle.js");
    const r = await onboard(fresh());
    expect(r.status).toBe(201);
    const connects = imap.connects;
    const requests = server.requests.length;

    await revokeCredential(auth, r.json.credentialId);
    const after = await connectorsOf("gmail");
    expect(after.map((c) => c.status)).toEqual(["revoked", "revoked", "revoked"]);
    expect((await gmailCredential())?.secret_ref).toBeNull();

    for (const c of after) {
      const res = await syncConnection(c.id, { attempts: 1 });
      expect(res.ok).toBe(false);
    }
    expect(imap.connects).toBe(connects);
    expect(server.requests.length).toBe(requests);
    expect((await connectorsOf("gmail")).map((c) => c.status)).toEqual(["revoked", "revoked", "revoked"]);
  });
});
