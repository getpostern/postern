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
  CAL_TEAM,
  BOOK_DEFAULT,
  googleVcard,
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

/**
 * A message dated a day ago. The fake's SEARCH honours SINCE, as a server does, and the fixture messages
 * carry fixed dates from June 2026 that the 180-day window has since passed; this sync only needs mail.
 */
function recent<M extends typeof INBOX_MSG_1>(msg: M): M {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return { ...msg, internalDate: d, envelope: { ...msg.envelope, date: d } };
}

const MAIL_ROUND: FakeRound = { folders: [inbox({ messages: [recent(INBOX_MSG_1)] }), sent({ messages: [recent(SENT_MSG_1)] })] };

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
    // A separator Google never shows is not stripped into a password: "abcd-efgh-ijkl-mnop" is
    // somebody's own password as much as it is an app password.
    for (const appPassword of ["my-normal-Password-1", "abcd1234efgh5678", "abcdefghijklmno", "abcd-efgh-ijkl-mnop", "abcd efgh ijkl mnop!"]) {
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
    // It says that another address is stored, never which one: only the sentence and the code.
    expect(Object.keys(r1.json).sort()).toEqual(["code", "error"]);
    for (const a of [GOOGLE_ADDRESS, encodeURIComponent(GOOGLE_ADDRESS), OTHER_ADDRESS]) expect(r1.body).not.toContain(a);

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
    // The rule under test exists only for gmail.com, so the domain must be that one. The name has an
    // underscore, which Gmail does not allow in an address: no real account can be named here.
    server = fakeGoogle({ address: "pat_quill.test@gmail.com" });
    expect((await onboard({ address: "pat_quill.test@gmail.com", appPassword: SPACED })).status).toBe(201);
    const { postCredential } = await import("./admin.js");
    const { ctx, r } = ctxFor();
    await postCredential(ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: "Pat_QuillTest+x@gmail.com" });
    expect(r.status).toBe(201);
    expect((await gmailCredential())?.username).toBe("Pat_QuillTest+x@gmail.com");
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

  // Connecting adds what it names and leaves the rest as it is (the plan, "After the reviews").
  // MUTATION: ask for both sectors again on the stored path, or upsert `status = 'active'` → red.
  it("'Add contacts' from the stored password leaves a paused calendar paused, and never checks it", async () => {
    const { pool } = await import("../db.js");
    expect((await onboard(fresh())).status).toBe(201);
    const before = await connectorsOf("gmail");
    const cal = before.find((c) => c.sector === "calendar")!;
    const con = before.find((c) => c.sector === "contacts")!;
    await pool.query(`update connectors set status = 'paused' where id = $1`, [cal.id]);
    await pool.query(`delete from connectors where id = $1`, [con.id]);
    const davBefore = server.requests.length;

    const r = await onboard({ useStoredPassword: true });
    expect(r.status).toBe(201);
    expect(r.json.connectors.map((x: { sector: string }) => x.sector)).toEqual(["contacts"]);
    const after = await connectorsOf("gmail");
    expect(after.find((c) => c.sector === "calendar")?.status).toBe("paused");
    expect(after.find((c) => c.sector === "contacts")?.status).toBe("active");
    // Only contacts was checked with Google: no calendar request went out.
    expect(server.requests.slice(davBefore).some((q) => q.host === CALDAV_HOST)).toBe(false);
  });

  it("a new password heals a connection in an error state, and leaves a paused one paused", async () => {
    const { pool } = await import("../db.js");
    expect((await onboard(fresh())).status).toBe(201);
    const rows = await connectorsOf("gmail");
    const byS = (s: string) => rows.find((c) => c.sector === s)!.id;
    await pool.query(`update connectors set status = 'error', last_error = 'invented failure' where id = $1`, [byS("mail")]);
    await pool.query(`update connectors set status = 'paused' where id = $1`, [byS("calendar")]);

    const r = await onboard(fresh());
    expect(r.status).toBe(201);
    const served = Object.fromEntries(r.json.connectors.map((x: { sector: string; status: string }) => [x.sector, x.status]));
    expect(served).toEqual({ mail: "active", calendar: "paused", contacts: "active" });
    const after = Object.fromEntries((await connectorsOf("gmail")).map((c) => [c.sector, c.status]));
    expect(after).toEqual({ calendar: "paused", contacts: "active", mail: "active" });
    // The new password is the person's act (migration 0027): the healed connection reads calm until its first
    // run. Mutation: the upsert does not stamp activated_at → it reads overdue until then.
    const acted = await pool.query(`select activated_at from connectors where id = $1`, [byS("mail")]);
    expect(acted.rows[0].activated_at).toBeInstanceOf(Date);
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
    const { postCredential, postConnector } = await import("./admin.js");
    await registerWithMeanwhile(async () => {
      const c = ctxFor();
      await postCredential(c.ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS });
      await postConnector(ctxFor().ctx, { credentialId: c.r.json.credentialId, sector: "mail" });
    });
    const r = await onboard(fresh());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("another_address");
    expect((await gmailCredential())?.username).toBe(OTHER_ADDRESS);
    expect((await connectorsOf("gmail")).map((c) => c.sector)).toEqual(["mail"]);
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
    const { lockGoogleAccounts } = await import("../core/google-accounts.js");
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await lockGoogleAccounts(holder, LOCAL_USER);
      let done = false;
      const p = run().finally(() => {
        done = true;
      });
      for (let i = 0; i < 200 && !done; i++) {
        const w = await pool.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`);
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

    // Resume without the answer is refused; the person says it is another account (resume with the
    // answer); a later consent leaves it running.
    const { resumeConnection } = await import("../core/lifecycle.js");
    const cal = (await connectorsOf("google")).find((c) => c.sector === "calendar")!;
    await expect(resumeConnection(auth, cal.id)).rejects.toMatchObject({ code: "read_by_both_paths" });
    await resumeConnection(auth, cal.id, { anotherAccount: true });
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

// ── The record of changes (ADR 0042) on the app-password path ──────────────────────────────────

describe.skipIf(!HAS_DB)("the record of changes on a Google app-password connection (DB)", () => {
  beforeEach(async () => {
    await cleanup();
    server = fakeGoogle();
    globalThis.fetch = server.fetch;
    await register();
  });
  afterEach(() => {
    globalThis.fetch = trap.blocked;
  });

  async function entries(connectionId: string): Promise<string[]> {
    const { pool } = await import("../db.js");
    const r = await pool.query<{ kind: string; source_object_id: string }>(
      `select kind, source_object_id from change_log where connection_id = $1 order by txid, seq`,
      [connectionId],
    );
    return r.rows.map((e) => `${e.kind}:${e.source_object_id}`);
  }
  async function sync(connectionId: string) {
    const { syncConnection } = await import("../sync/runner.js");
    const res = await syncConnection(connectionId, { attempts: 1 });
    expect(res.ok, res.error).toBe(true);
    expect(res.unfinished).toBeUndefined();
  }

  // One event in two calendars of the account: when the shown copy goes, the row takes the other
  // copy's values. That is the SAME row updated (one `changed`), never a removal and an appearance.
  // MUTATION: write a tombstone before the other copy's values when the shown copy changes → red.
  it("the shown copy goes: one row, updated in place, recorded as changed", async () => {
    const { pool } = await import("../db.js");
    const r = await onboard(fresh());
    expect(r.status).toBe(201);
    const cal = (r.json.connectors as Array<{ connectionId: string; sector: string }>).find((c) => c.sector === "calendar")!;
    server.put(CAL_MAIN, "standup.ics", googleOnceTokyo("shared-1", "Standup"));
    server.put(CAL_TEAM, "standup.ics", googleOnceTokyo("shared-1", "Standup (team copy)"));
    await sync(cal.connectionId); // the first load: quiet
    const row = async () =>
      (
        await pool.query(`select id, summary, deleted_at from calendar_events where connection_id = $1 and source_object_id = 'shared-1'`, [
          cal.connectionId,
        ])
      ).rows;
    const before = await row();
    expect(before).toHaveLength(1);
    expect(before[0].summary).toBe("Standup");
    expect(await entries(cal.connectionId)).toEqual([]);

    server.remove(CAL_MAIN, "standup.ics");
    await sync(cal.connectionId);
    const after = await row();
    expect(after).toEqual([{ id: before[0].id, summary: "Standup (team copy)", deleted_at: null }]);
    expect(await entries(cal.connectionId)).toEqual(["changed:shared-1"]);
  });

  // "Use the stored password" makes NEW calendar and contacts connections: their first full read is
  // their first load, and history being loaded is not news. MUTATION: mark the new connections loaded
  // when they are created → red.
  it("calendar and contacts added with the stored password: the first full read records nothing; the next change does", async () => {
    const { postCredential, postConnector } = await import("./admin.js");
    const c = ctxFor();
    await postCredential(c.ctx, { provider: "gmail", secret: SPACED, username: GOOGLE_ADDRESS });
    await postConnector(ctxFor().ctx, { credentialId: c.r.json.credentialId, sector: "mail" });
    server.put(CAL_MAIN, "dinner.ics", googleOnceTokyo("dinner-1"));
    server.put(BOOK_DEFAULT, "r.vcf", googleVcard("robin-1", "Robin", "Ash"));

    const r = await onboard({ useStoredPassword: true });
    expect(r.status).toBe(201);
    const added = r.json.connectors as Array<{ connectionId: string; sector: string }>;
    expect(added.map((x) => x.sector)).toEqual(["calendar", "contacts"]);
    for (const x of added) {
      await sync(x.connectionId);
      expect(await entries(x.connectionId)).toEqual([]);
    }
    // Not a record that cannot fail: a change after the first load is news.
    const cal = added.find((x) => x.sector === "calendar")!;
    server.put(CAL_MAIN, "dinner.ics", googleOnceTokyo("dinner-1", "Dinner (moved)"));
    await sync(cal.connectionId);
    expect(await entries(cal.connectionId)).toEqual(["changed:dinner-1"]);
  });
});

// ── Security review of pull request 2: B1, B2, B3 and the exit for an unconnected credential ─────

/** The AAD patterns of the providers under test (the shared test database holds other suites' secrets). */
const GOOGLE_AAD = ["%|gmail|%", "%|google|%"];

/** Every secret of these providers that no row points to. After any request it must be none. */
async function strandedSecrets(aad: string[] = GOOGLE_AAD): Promise<number> {
  const { pool } = await import("../db.js");
  const res = await pool.query(
    `select count(*)::int as n from secrets s
      where s.user_id = $1 and s.aad like any($2)
        and not exists (select 1 from provider_credentials c
                         where c.secret_ref = s.ref or c.refresh_ref = s.ref or c.client_app_ref = s.ref)
        and not exists (select 1 from oauth_provider_apps a where a.client_secret_ref = s.ref)`,
    [LOCAL_USER, aad],
  );
  return res.rows[0].n as number;
}

/** Every secret of the two Google paths, referenced or not. */
async function secretCount(): Promise<number> {
  const { pool } = await import("../db.js");
  return (await pool.query(`select count(*)::int as n from secrets where user_id = $1 and aad like any($2)`, [LOCAL_USER, GOOGLE_AAD])).rows[0]
    .n as number;
}

async function callRoute(fn: (ctx: RouteContext) => Promise<void>, opts: { params?: Record<string, string> } = {}) {
  const { errorToStatus } = await import("./router.js");
  const { ctx, r } = ctxFor(opts);
  try {
    await fn(ctx);
  } catch (e) {
    const m = errorToStatus(e);
    return { status: m.status, json: m.body as Record<string, unknown> };
  }
  return { status: r.status, json: r.json as Record<string, unknown> };
}

describe.skipIf(!HAS_DB)("one Google account, one rule, an exact vault (DB)", () => {
  beforeEach(async () => {
    await cleanup();
    const { pool } = await import("../db.js");
    await pool.query(`delete from secrets where user_id = $1 and aad like any($2)`, [LOCAL_USER, GOOGLE_AAD]);
    server = fakeGoogle();
    tokenRequests = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenRequests++;
        return new Response(
          JSON.stringify({ access_token: `invented-access-${tokenRequests}`, refresh_token: `invented-refresh-${tokenRequests}`, expires_in: 3600, scope: tokenScopes.join(" ") }),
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

  // B1 — a second address never replaces the first through a race.

  /**
   * Run `write` while another transaction holds an uncommitted credential (with a mail connector) for
   * OTHER_ADDRESS. That writer takes NO lock (the shape of a writer outside the rule), so the locked
   * read sees nothing; the row commits while `write` waits on it in its upsert. Only the upsert's own
   * condition then stands between `write` and the other address.
   */
  async function withUncommittedOther<T>(write: () => Promise<T>): Promise<T> {
    const { pool } = await import("../db.js");
    const other = await pool.connect();
    try {
      await other.query("begin");
      const c = await other.query(
        `insert into provider_credentials (user_id, provider, custody, secret_ref, username, status)
         values ($1, 'gmail', 'static_token', null, $2, 'active') returning id`,
        [LOCAL_USER, OTHER_ADDRESS],
      );
      await other.query(`insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'mail', 'gmail', 'active')`, [
        LOCAL_USER,
        c.rows[0].id,
      ]);
      const p = write();
      for (let i = 0; i < 200; i++) {
        const w = await pool.query(
          `select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like 'insert into provider_credentials%'`,
        );
        if (w.rows[0].n > 0) break;
        await new Promise((res) => setTimeout(res, 20));
      }
      await other.query("commit");
      return await p;
    } finally {
      other.release();
    }
  }

  it("B1+B3: POST /api/credentials racing an uncommitted credential for another address: 409, no secret left", async () => {
    const { postCredential } = await import("./admin.js");
    const r = await withUncommittedOther(() =>
      callRoute((ctx) => postCredential(ctx, { provider: "gmail", secret: SPACED, username: GOOGLE_ADDRESS })),
    );
    expect(r.status).toBe(409);
    expect((await gmailCredential())?.username).toBe(OTHER_ADDRESS);
    expect(await secretCount()).toBe(0);
  });

  it("B1: a credential for another address committed between the connect's locked read and its write is not overwritten", async () => {
    const r = await withUncommittedOther(() => onboard(fresh()));
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("another_address");
    expect((await gmailCredential())?.username).toBe(OTHER_ADDRESS);
    expect((await connectorsOf("gmail")).map((c) => c.sector)).toEqual(["mail"]);
    expect(await strandedSecrets()).toBe(0);
  });

  it("B1: POST /api/credentials takes the same lock (it waits while it is held), then refuses another address", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const before = await gmailCredential();
    const { postCredential } = await import("./admin.js");
    const r = await whileLockHeldOutside(
      () => callRoute((ctx) => postCredential(ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS })),
      async () => {},
    );
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("another_address");
    expect(await gmailCredential()).toEqual(before);
    expect(await strandedSecrets()).toBe(0);
  });

  // The one Gmail credential write is the last guard, whatever its caller checked before it.
  it("the one credential write never deletes or takes over another account's credential that has connections", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const before = await gmailCredential();
    const sectorsBefore = (await connectorsOf("gmail")).map((c) => c.sector);
    const secretsBefore = await secretCount();
    const { pool } = await import("../db.js");
    const { storedGmail, writeGmailCredential } = await import("./google-onboard.js");
    const client = await pool.connect();
    try {
      await client.query("begin");
      const now = await storedGmail(client, LOCAL_USER, true);
      expect(now?.hasConnectors).toBe(true);
      expect(await writeGmailCredential(client, LOCAL_USER, now, OTHER_ADDRESS, "qwertyuiopasdfgh")).toBeNull();
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await gmailCredential()).toEqual(before);
    expect((await connectorsOf("gmail")).map((c) => c.sector)).toEqual(sectorsBefore);
    expect(await secretCount()).toBe(secretsBefore);
    expect(await strandedSecrets()).toBe(0);
  });

  // Fix 5 — a credential with nothing connected does not block another address for good.

  it("an unconnected credential for another address is removed, not taken over: new id, its secret gone", async () => {
    const { postCredential } = await import("./admin.js");
    const c = await callRoute((ctx) => postCredential(ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS }));
    expect(c.status).toBe(201);
    const old = await gmailCredential();
    const r = await onboard(fresh());
    expect(r.status).toBe(201);
    const now = await gmailCredential();
    expect(now?.username).toBe(GOOGLE_ADDRESS);
    expect(now?.id).not.toBe(old?.id);
    const { pool } = await import("../db.js");
    expect((await pool.query(`select 1 from secrets where ref = $1`, [old!.secret_ref])).rowCount).toBe(0);
    expect(await strandedSecrets()).toBe(0);
    // The old id names nothing any more: a connector cannot be made on it.
    const { postConnector } = await import("./admin.js");
    const k = await callRoute((ctx) => postConnector(ctx, { credentialId: old!.id, sector: "mail" }));
    expect(k.status).toBe(400);
  });

  // B2 — the two paths never both read one sector without the person's answer.

  it("B2: POST /api/connectors for a sign-in sector the app password reads starts it paused, and says why", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const g = await seedSignIn([]);
    const { postConnector } = await import("./admin.js");
    const r = await callRoute((ctx) => postConnector(ctx, { credentialId: g, sector: "calendar" }));
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ sector: "calendar", status: "paused", held: true });
    expect(String(r.json.message)).toContain("anotherAccount: true");
    expect((await connectorsOf("google")).map((c) => [c.sector, c.status])).toEqual([["calendar", "paused"]]);
    // A sector the app password does not read starts as before.
    const { pool } = await import("../db.js");
    await pool.query(`delete from connectors where provider = 'gmail' and sector = 'contacts' and user_id = $1`, [LOCAL_USER]);
    const k = await callRoute((ctx) => postConnector(ctx, { credentialId: g, sector: "contacts" }));
    expect(k.json).toMatchObject({ status: "active" });
    expect(k.json.held).toBeUndefined();
  });

  it("B2: POST /api/connectors never un-holds a sector the sign-in callback held", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const g = await seedSignIn([["calendar", "paused"]]);
    const { postConnector } = await import("./admin.js");
    const r = await callRoute((ctx) => postConnector(ctx, { credentialId: g, sector: "calendar" }));
    expect(r.json).toMatchObject({ status: "paused", held: true });
    expect((await connectorsOf("google")).map((c) => [c.sector, c.status])).toEqual([["calendar", "paused"]]);
  });

  it("B2: resume asks for the answer; with it, the sector runs; a sector read by one path resumes as before", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    await seedSignIn([["calendar", "paused"], ["contacts", "paused"]]);
    const { pool } = await import("../db.js");
    await pool.query(`delete from connectors where provider = 'gmail' and sector = 'contacts' and user_id = $1`, [LOCAL_USER]);
    const { resumeRoute } = await import("./lifecycle-routes.js");
    const [cal, con] = await connectorsOf("google");
    const asked = await callRoute((ctx) => resumeRoute(ctx, {}), { params: { connectionId: cal.id } });
    expect(asked.status).toBe(409);
    expect(asked.json.code).toBe("read_by_both_paths");
    expect((await connectorsOf("google")).find((c) => c.id === cal.id)?.status).toBe("paused");
    const answered = await callRoute((ctx) => resumeRoute(ctx, { anotherAccount: true }), { params: { connectionId: cal.id } });
    expect(answered.status).toBe(200);
    expect((await connectorsOf("google")).find((c) => c.id === cal.id)?.status).toBe("active");
    const plain = await callRoute((ctx) => resumeRoute(ctx, {}), { params: { connectionId: con.id } });
    expect(plain.status).toBe(200);
    // A wrong answer shape is a 400, not a resume.
    const odd = await callRoute((ctx) => resumeRoute(ctx, { anotherAccount: "yes" }), { params: { connectionId: cal.id } });
    expect(odd.status).toBe(400);
  });

  it("B2: the app-password side obeys the same rule on resume (the sign-in path reads the sector)", async () => {
    await seedSignIn([["calendar", "active"]]);
    expect((await onboard(fresh({ otherSignIn: "another-account" }))).status).toBe(201);
    const gcal = (await connectorsOf("gmail")).find((c) => c.sector === "calendar")!;
    const { pauseConnection, resumeConnection } = await import("../core/lifecycle.js");
    await pauseConnection(auth, gcal.id);
    await expect(resumeConnection(auth, gcal.id)).rejects.toMatchObject({ code: "read_by_both_paths" });
    await resumeConnection(auth, gcal.id, { anotherAccount: true });
  });

  it("B2: sync now on a held sector is refused: a manual pull would read it twice", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    await seedSignIn([["calendar", "paused"]]);
    const [cal] = await connectorsOf("google");
    const { syncNowConnection } = await import("../core/lifecycle.js");
    await expect(syncNowConnection(auth, cal.id)).rejects.toMatchObject({ code: "read_by_both_paths" });
    expect(tokenRequests).toBe(0);
  });

  it("B2: the scheduler never picks up a held row (its own selection, run against the database)", async () => {
    // The end-of-sync writes are proven by flow.db.test.ts ("status-guard class (#41)"): no sync
    // writer makes a paused row active. Here: the scheduler's selection itself leaves a held row out.
    expect((await onboard(fresh())).status).toBe(201);
    await seedSignIn([["calendar", "paused"]]);
    const [held] = await connectorsOf("google");
    const gmailCal = (await connectorsOf("gmail")).find((c) => c.sector === "calendar")!;
    const { pool } = await import("../db.js");
    const spy = vi.spyOn(pool, "query");
    let scanSql: string | undefined;
    try {
      const { startScheduler } = await import("../sync/scheduler.js");
      const stop = await startScheduler();
      stop();
      scanSql = spy.mock.calls.map((c) => c[0]).find((q): q is string => typeof q === "string" && /from connectors/.test(q));
    } finally {
      spy.mockRestore();
    }
    expect(scanSql).toBeDefined();
    const ids = (await pool.query(scanSql!)).rows.map((r) => r.id as string);
    expect(ids).toContain(gmailCal.id); // the control: a running row is selected
    expect(ids).not.toContain(held.id);
  });

  // B3 — after any request, refused or not, the vault holds exactly what rows point to.

  it("B3: a new password for the same address replaces the old one in the vault; after revoke, none is left", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const first = (await gmailCredential())!.secret_ref!;
    server = fakeGoogle({ password: "qwertyuiopasdfgh" });
    await register();
    const r2 = await onboard(fresh({ appPassword: "qwer tyui opas dfgh" }));
    expect(r2.status).toBe(201);
    const { pool } = await import("../db.js");
    expect((await pool.query(`select 1 from secrets where ref = $1`, [first])).rowCount).toBe(0);
    expect(await strandedSecrets()).toBe(0);
    const { revokeCredential } = await import("../core/lifecycle.js");
    await revokeCredential(auth, r2.json.credentialId);
    expect(await strandedSecrets()).toBe(0);
    expect(await secretCount()).toBe(0);
  });

  it("B3: a connect refused inside its transaction leaves no sealed password behind", async () => {
    const { postCredential, postConnector } = await import("./admin.js");
    await registerWithMeanwhile(async () => {
      const c = ctxFor();
      await postCredential(c.ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS });
      await postConnector(ctxFor().ctx, { credentialId: c.r.json.credentialId, sector: "mail" });
    });
    const before = await secretCount(); // 0: nothing yet, the meanwhile runs during the request
    expect(before).toBe(0);
    const r = await onboard(fresh());
    expect(r.status).toBe(409);
    expect(await secretCount()).toBe(1); // only the other address's password
    expect(await strandedSecrets()).toBe(0);
  });

  it("B3: POST /api/credentials refused by its own guard leaves no sealed password behind", async () => {
    expect((await onboard(fresh())).status).toBe(201);
    const { postCredential } = await import("./admin.js");
    const r = await callRoute((ctx) => postCredential(ctx, { provider: "gmail", secret: "qwer tyui opas dfgh", username: OTHER_ADDRESS }));
    expect(r.status).toBe(409);
    expect(await secretCount()).toBe(1);
    expect(await strandedSecrets()).toBe(0);
  });

  it("B3: re-pasting a token for any provider replaces its secret in the vault", async () => {
    const { postCredential } = await import("./admin.js");
    const before = await strandedSecrets(["%|homeassistant|%"]);
    for (const secret of ["invented-token-one", "invented-token-two"]) {
      const r = await callRoute((ctx) => postCredential(ctx, { provider: "homeassistant", secret, instanceUrl: "http://ha.example.test:8123" }));
      expect(r.status).toBe(201);
    }
    expect(await strandedSecrets(["%|homeassistant|%"])).toBe(before);
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where provider = 'homeassistant' and user_id = $1`, [LOCAL_USER]);
    await pool.query(`delete from secrets where user_id = $1 and aad like '%|homeassistant|%'`, [LOCAL_USER]);
  });

  it("B3: any provider: a credential write that fails after the seal leaves nothing in the vault", async () => {
    const { pool } = await import("../db.js");
    const { postCredential } = await import("./admin.js");
    const before = await strandedSecrets(["%|homeassistant|%"]);
    await pool.query(
      `create or replace function test_refuse_ha_credential() returns trigger language plpgsql as $$
       begin if new.provider = 'homeassistant' then raise exception 'test: refused'; end if; return new; end $$`,
    );
    await pool.query(
      `create trigger test_refuse_ha_credential before insert or update on provider_credentials for each row execute function test_refuse_ha_credential()`,
    );
    try {
      const r = await callRoute((ctx) => postCredential(ctx, { provider: "homeassistant", secret: "invented-token-three", instanceUrl: "http://ha.example.test:8123" }));
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(await strandedSecrets(["%|homeassistant|%"])).toBe(before);
    } finally {
      await pool.query(`drop trigger if exists test_refuse_ha_credential on provider_credentials`);
      await pool.query(`drop function if exists test_refuse_ha_credential()`);
    }
  });

  it("B3: a second Google sign-in replaces both tokens in the vault", async () => {
    await signInCallback([CAL_SCOPE, CON_SCOPE]);
    await signInCallback([CAL_SCOPE, CON_SCOPE]);
    expect(await strandedSecrets()).toBe(0);
    expect(await secretCount()).toBe(2); // one access token, one refresh token
  });

  it("B3: a write that fails after the seal leaves nothing in the vault (the seal is in the transaction)", async () => {
    // Make the credential write fail after the password is sealed: a connector insert that the
    // database refuses. A process that dies at the same point leaves the same: the transaction never
    // commits, so the sealed row never exists.
    const { pool } = await import("../db.js");
    await pool.query(
      `create or replace function test_refuse_gmail_connector() returns trigger language plpgsql as $$
       begin if new.provider = 'gmail' then raise exception 'test: refused'; end if; return new; end $$`,
    );
    await pool.query(`create trigger test_refuse_gmail_connector before insert on connectors for each row execute function test_refuse_gmail_connector()`);
    try {
      await expect(onboard(fresh())).rejects.toThrow();
      expect(await secretCount()).toBe(0);
      expect(await gmailCredential()).toBeNull();
    } finally {
      await pool.query(`drop trigger if exists test_refuse_gmail_connector on connectors`);
      await pool.query(`drop function if exists test_refuse_gmail_connector()`);
    }
  });

  // ── Second review of the gateway: B3 and the guards X1, X2, X3 ──────────────────────────────────

  // B3: `select … for update` locks nothing when there is no row yet, so two FIRST writes at once both
  // read "no prior secret" and the second upsert overwrites the first one's reference. Every credential
  // write takes the per-provider lock (core/credential-lock.ts). MUTATION: drop it from postCredential →
  // red (the reviewer saw an orphan in 9 of 10 pairs without it).
  it("B3: two first POST /api/credentials at once leave exactly the secret the row points to", async () => {
    const { pool } = await import("../db.js");
    const { postCredential } = await import("./admin.js");
    const HA = ["%|homeassistant|%"];
    const clean = async () => {
      await pool.query(`delete from provider_credentials where provider = 'homeassistant' and user_id = $1`, [LOCAL_USER]);
      await pool.query(`delete from secrets where user_id = $1 and aad like any($2)`, [LOCAL_USER, HA]);
    };
    const post = (secret: string) =>
      callRoute((ctx) => postCredential(ctx, { provider: "homeassistant", secret, instanceUrl: "http://ha.example.test:8123" }));
    try {
      // The second write waits for the first: it takes the lock the first holds.
      await clean();
      const waited = await whileHeld(
        (c) => lockOf(c, "homeassistant"),
        () => post("invented-held"),
      );
      expect(waited.status).toBe(201);
      for (let i = 0; i < 10; i++) {
        await clean();
        const [a, b] = await Promise.all([post(`invented-a-${i}`), post(`invented-b-${i}`)]);
        expect([a.status, b.status]).toEqual([201, 201]);
        expect(await strandedSecrets(HA)).toBe(0);
      }
    } finally {
      await clean();
    }
  });

  // B3, the OAuth callback: two first consents at once for a provider other than Google (Google's
  // consents also take the Google lock). MUTATION: drop lockCredential from the callback → red.
  it("B3: two first sign-ins at once (Microsoft) leave exactly the tokens the row points to", async () => {
    const { pool } = await import("../db.js");
    const { startPkce } = await import("../oauth/pkce.js");
    const { oauthCallback } = await import("./oauth-routes.js");
    const MS = ["%|microsoft|%"];
    process.env.MICROSOFT_OAUTH_CLIENT_ID = "invented-microsoft-client";
    const inner = globalThis.fetch;
    let n = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      if (url === "https://login.microsoftonline.com/common/oauth2/v2.0/token") {
        n++;
        return new Response(
          JSON.stringify({ access_token: `invented-ms-access-${n}`, refresh_token: `invented-ms-refresh-${n}`, expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return inner(input, init);
    }) as typeof fetch;
    const clean = async () => {
      await pool.query(`delete from provider_credentials where provider = 'microsoft' and user_id = $1`, [LOCAL_USER]);
      await pool.query(`delete from secrets where user_id = $1 and aad like any($2)`, [LOCAL_USER, MS]);
    };
    const consent = async () => {
      const { state } = startPkce("microsoft", "http://127.0.0.1:8787/api/oauth/microsoft/callback");
      const { ctx, r } = ctxFor({ params: { provider: "microsoft" }, query: `code=auth-code&state=${encodeURIComponent(state)}` });
      await oauthCallback(ctx);
      return r.status;
    };
    try {
      for (let i = 0; i < 10; i++) {
        await clean();
        expect(await Promise.all([consent(), consent()])).toEqual([302, 302]);
        expect(await strandedSecrets(MS)).toBe(0);
      }
    } finally {
      globalThis.fetch = inner;
      await clean();
      delete process.env.MICROSOFT_OAUTH_CLIENT_ID;
    }
  });

  // X1: the callback reads the row it replaces under a row lock, so a token refresh's write-back (which
  // locks the row, src/oauth/refresh.ts) and a re-consent wait for each other. Here the "refresh"
  // holds the row, seals a new access token and points the row at it while the re-consent waits; the
  // re-consent must then delete THAT secret, not the one it read before. MUTATION: drop `for update`
  // from the callback's read → red (the refreshed secret is left with no row).
  it("X1: a re-consent waits for a refresh's write-back and replaces what it wrote", async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    expect((await signInCallback([CAL_SCOPE, CON_SCOPE])).status).toBe(302);
    const cred = (await pool.query(`select id, secret_ref from provider_credentials where user_id = $1 and provider = 'google'`, [LOCAL_USER])).rows[0];
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query(`select 1 from provider_credentials where id = $1 for update`, [cred.id]);
      let done = false;
      const p = signInCallback([CAL_SCOPE, CON_SCOPE]).finally(() => {
        done = true;
      });
      await waitingOnALock();
      expect(done).toBe(false);
      // The refresh's write-back, in the holder's transaction.
      const refreshed = await seal({ userId: LOCAL_USER, provider: "google", purpose: "access" }, "invented-refreshed", holder);
      await holder.query(`update provider_credentials set secret_ref = $1 where id = $2`, [refreshed, cred.id]);
      await holder.query(`delete from secrets where ref = $1`, [cred.secret_ref]);
      await holder.query("commit");
      expect((await p).status).toBe(302);
    } finally {
      holder.release();
    }
    expect(await strandedSecrets()).toBe(0);
  });

  // X2: the callback seals the tokens inside its transaction. MUTATION: seal outside it → red (a
  // callback that fails after the seal leaves the tokens in the vault).
  it("X2: a sign-in callback that fails after the seal leaves nothing in the vault", async () => {
    const { pool } = await import("../db.js");
    await pool.query(
      `create or replace function test_refuse_google_connector() returns trigger language plpgsql as $$
       begin if new.provider = 'google' then raise exception 'test: refused'; end if; return new; end $$`,
    );
    await pool.query(
      `create trigger test_refuse_google_connector before insert on connectors for each row execute function test_refuse_google_connector()`,
    );
    try {
      await expect(signInCallback([CAL_SCOPE, CON_SCOPE])).rejects.toThrow();
      expect(await secretCount()).toBe(0);
      expect((await pool.query(`select 1 from provider_credentials where user_id = $1 and provider = 'google'`, [LOCAL_USER])).rows).toEqual([]);
    } finally {
      await pool.query(`drop trigger if exists test_refuse_google_connector on connectors`);
      await pool.query(`drop function if exists test_refuse_google_connector()`);
    }
  });

  // X3: POST /api/connectors takes the Google lock before it reads what the other path reads. While the
  // lock is held, an app password starts calendar; the sign-in connector must then see it and start
  // paused. MUTATION: drop lockGoogleAccounts from postConnector → red (it does not wait, and starts
  // the sector active while the app password reads it too).
  it("X3: POST /api/connectors waits for the Google lock, then sees the app password's sector", async () => {
    const { pool } = await import("../db.js");
    const { postConnector } = await import("./admin.js");
    const g = await seedSignIn([]);
    const r = await whileLockHeldOutside(
      () => callRoute((ctx) => postConnector(ctx, { credentialId: g, sector: "calendar" })),
      async () => {
        const c = await pool.query(
          `insert into provider_credentials (user_id, provider, custody, username, status)
           values ($1, 'gmail', 'static_token', $2, 'active') returning id`,
          [LOCAL_USER, GOOGLE_ADDRESS],
        );
        await pool.query(
          `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'calendar', 'gmail', 'active')`,
          [LOCAL_USER, c.rows[0].id],
        );
      },
    );
    expect(r.json).toMatchObject({ sector: "calendar", status: "paused", held: true });
  });
});

/** Hold the Google-accounts lock from outside while `run` starts, then let go (B1 serialization). */
async function whileLockHeldOutside<T>(run: () => Promise<T>, meanwhile: () => Promise<void>): Promise<T> {
  const { pool } = await import("../db.js");
  const { lockGoogleAccounts } = await import("../core/google-accounts.js");
  const holder = await pool.connect();
  try {
    await holder.query("begin");
    await lockGoogleAccounts(holder, LOCAL_USER);
    let done = false;
    const p = run().finally(() => {
      done = true;
    });
    for (let i = 0; i < 200 && !done; i++) {
      const w = await pool.query(`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`);
      if (w.rows[0].n > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    // The write must be waiting on the lock: it takes the same one as the connect.
    expect(done).toBe(false);
    await meanwhile();
    await holder.query("commit");
    return await p;
  } catch (e) {
    await holder.query("rollback").catch(() => {});
    throw e;
  } finally {
    holder.release();
  }
}

/** Until some statement of THIS database waits on a lock (or two seconds pass). */
async function waitingOnALock(): Promise<void> {
  const { pool } = await import("../db.js");
  for (let i = 0; i < 100; i++) {
    const w = await pool.query(
      `select count(*)::int as n from pg_locks l
        where not l.granted and l.database = (select oid from pg_database where datname = current_database())`,
    );
    if (w.rows[0].n > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The per-provider credential lock (core/credential-lock.ts), taken by a holder from outside. */
async function lockOf(client: import("pg").PoolClient, provider: string): Promise<void> {
  const { lockCredential } = await import("../core/credential-lock.js");
  await lockCredential(client, LOCAL_USER, provider);
}

/** Run `run` while a holder takes `lock`: it must wait for the holder, then complete. */
async function whileHeld<T>(lock: (c: import("pg").PoolClient) => Promise<void>, run: () => Promise<T>): Promise<T> {
  const { pool } = await import("../db.js");
  const holder = await pool.connect();
  try {
    await holder.query("begin");
    await lock(holder);
    let done = false;
    const p = run().finally(() => {
      done = true;
    });
    await waitingOnALock();
    expect(done).toBe(false);
    await holder.query("commit");
    return await p;
  } catch (e) {
    await holder.query("rollback").catch(() => {});
    throw e;
  } finally {
    holder.release();
  }
}
