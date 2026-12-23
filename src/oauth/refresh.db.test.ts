// resolveAccessToken DB round-trip — gated on DATABASE_URL so CI stays green without Postgres.
// Uses the REAL vault (seal/open/deleteSecret) and the REAL pool; only the provider token endpoint
// (global fetch) is mocked, since we obviously can't reach Whoop's servers. Proves the full
// refresh → re-seal → repoint-row → retire-old-rows path against actual Postgres + the AEAD vault:
//   - the credential row's secret_ref / refresh_ref / expires_at are repointed
//   - the new refs open to the fresh tokens at the right purposes
//   - the superseded secret rows are gone (deleteSecret retired them)

import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";

const HAS_DB = !!process.env.DATABASE_URL;
const SEED_USER = "00000000-0000-0000-0000-000000000001";
// 'whoop' so we don't collide with admin.db.test.ts (which uses 'google') on unique(user_id, provider).
const PROVIDER = "whoop";

let originalFetch: typeof globalThis.fetch;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  process.env.WHOOP_OAUTH_CLIENT_ID = "test-whoop-client-id";
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  if (!HAS_DB) return;
  const { pool } = await import("../db.js");
  await pool.query(`delete from provider_credentials where provider = $1 and user_id = $2`, [PROVIDER, SEED_USER]);
  await pool.end();
});

describe.skipIf(!HAS_DB)("resolveAccessToken DB round-trip (real vault + pool, mocked endpoint)", () => {
  it("refreshes an expiring OAuth credential: repoints the row, re-seals, retires the old rows", async () => {
    const { pool } = await import("../db.js");
    const { seal, open, SecretNotFound } = await import("../secrets/index.js");
    const { resolveAccessToken } = await import("./refresh.js");

    // clean slate for this provider on the seeded user
    await pool.query(`delete from provider_credentials where provider = $1 and user_id = $2`, [PROVIDER, SEED_USER]);

    // seal an initial access + refresh token in the real vault
    const oldAccessRef = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "access" }, "stale-access-token");
    const oldRefreshRef = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "refresh" }, "the-stored-refresh");

    // a credential row whose access expires in 60s (within the 120s margin → must refresh)
    const expiringAt = new Date(Date.now() + 60_000);
    const ins = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, refresh_ref, expires_at, status)
         values ($1, $2, 'first_party', $3, $4, $5, 'active')
       returning id`,
      [SEED_USER, PROVIDER, oldAccessRef, oldRefreshRef, expiringAt],
    );
    const credentialId = ins.rows[0].id as string;

    // mock the token endpoint: returns a fresh access + a ROTATED refresh token
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      // assert the request actually carried the stored refresh token (proves we opened it)
      const body = new URLSearchParams(String(init?.body ?? ""));
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("the-stored-refresh");
      return new Response(
        JSON.stringify({ access_token: "fresh-db-access", refresh_token: "rotated-db-refresh", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;

    const before = Date.now();
    const resolved = await resolveAccessToken({
      credentialId,
      userId: SEED_USER,
      provider: PROVIDER,
      secretRef: oldAccessRef,
      refreshRef: oldRefreshRef,
      expiresAt: expiringAt,
    });
    const after = Date.now();

    // returned the fresh access token
    expect(resolved.token).toBe("fresh-db-access");

    // the credential row was repointed to NEW refs + an updated expiry
    const row = (
      await pool.query(`select secret_ref, refresh_ref, expires_at from provider_credentials where id = $1`, [credentialId])
    ).rows[0];
    expect(row.secret_ref).not.toBe(oldAccessRef);
    expect(row.refresh_ref).not.toBe(oldRefreshRef);
    // …and the returned secretRef IS the row's CURRENT (new) ref — the one callers must thread on.
    expect(resolved.secretRef).toBe(row.secret_ref);
    const exp = new Date(row.expires_at).getTime();
    expect(exp).toBeGreaterThanOrEqual(before + 3600_000 - 2000);
    expect(exp).toBeLessThanOrEqual(after + 3600_000 + 2000);

    // the NEW refs open to the fresh tokens at the right purposes
    const newAccess = await open(row.secret_ref, { userId: SEED_USER, provider: PROVIDER, purpose: "access" });
    const newRefresh = await open(row.refresh_ref, { userId: SEED_USER, provider: PROVIDER, purpose: "refresh" });
    expect(newAccess.toString("utf8")).toBe("fresh-db-access");
    expect(newRefresh.toString("utf8")).toBe("rotated-db-refresh");

    // the superseded rows were retired (deleteSecret) — opening them now throws SecretNotFound
    await expect(open(oldAccessRef, { userId: SEED_USER, provider: PROVIDER, purpose: "access" })).rejects.toBeInstanceOf(
      SecretNotFound,
    );
    await expect(open(oldRefreshRef, { userId: SEED_USER, provider: PROVIDER, purpose: "refresh" })).rejects.toBeInstanceOf(
      SecretNotFound,
    );
  });

  // Also-fix 2 of the second review: a re-consent (the OAuth callback) that commits while the token is
  // traded replaces the row and deletes the refs it replaced. The refresh must not write its refs over
  // it: that pointed the row at a deleted refresh secret (a foreign-key failure, one failed sync) and
  // left the refresh's own access secret with no row. MUTATION: write back without comparing the refs
  // the row holds → red.
  for (const rotates of [false, true]) {
    it(`a re-consent during the trade wins (${rotates ? "a rotated" : "the same"} refresh token): no failure, the vault exact`, async () => {
      const { pool } = await import("../db.js");
      const { seal, open } = await import("../secrets/index.js");
      const { resolveAccessToken } = await import("./refresh.js");
      await pool.query(`delete from provider_credentials where provider = $1 and user_id = $2`, [PROVIDER, SEED_USER]);
      await pool.query(`delete from secrets where user_id = $1 and aad like $2`, [SEED_USER, `%|${PROVIDER}|%`]);
      const oldAccessRef = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "access" }, "stale-access-token");
      const oldRefreshRef = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "refresh" }, "the-stored-refresh");
      const expiringAt = new Date(Date.now() + 60_000);
      const credentialId = (
        await pool.query(
          `insert into provider_credentials (user_id, provider, custody, secret_ref, refresh_ref, expires_at, status)
             values ($1, $2, 'first_party', $3, $4, $5, 'active') returning id`,
          [SEED_USER, PROVIDER, oldAccessRef, oldRefreshRef, expiringAt],
        )
      ).rows[0].id as string;

      // The token endpoint answers after a re-consent committed (what the callback writes).
      globalThis.fetch = (async () => {
        const a = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "access" }, "consent-access");
        const r = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "refresh" }, "consent-refresh");
        await pool.query(
          `update provider_credentials set secret_ref = $1, refresh_ref = $2, expires_at = $3 where id = $4`,
          [a, r, new Date(Date.now() + 3600_000), credentialId],
        );
        await pool.query(`delete from secrets where ref = any($1)`, [[oldAccessRef, oldRefreshRef]]);
        return new Response(
          JSON.stringify({ access_token: "refresh-access", ...(rotates ? { refresh_token: "refresh-rotated" } : {}), expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof globalThis.fetch;

      const resolved = await resolveAccessToken({
        credentialId,
        userId: SEED_USER,
        provider: PROVIDER,
        secretRef: oldAccessRef,
        refreshRef: oldRefreshRef,
        expiresAt: expiringAt,
      });
      // The consent's token is the one in use, and the row still points at the consent's secrets.
      expect(resolved.token).toBe("consent-access");
      const row = (await pool.query(`select secret_ref, refresh_ref from provider_credentials where id = $1`, [credentialId])).rows[0];
      expect(resolved.secretRef).toBe(row.secret_ref);
      expect((await open(row.refresh_ref, { userId: SEED_USER, provider: PROVIDER, purpose: "refresh" })).toString("utf8")).toBe(
        "consent-refresh",
      );
      // Exactly what the row points to is in the vault: nothing of the refresh was kept.
      const refs = (await pool.query(`select ref from secrets where user_id = $1 and aad like $2`, [SEED_USER, `%|${PROVIDER}|%`])).rows.map(
        (x) => x.ref as string,
      );
      expect(refs.sort()).toEqual([row.secret_ref, row.refresh_ref].sort());
    });
  }
});

// small-debts item 1, review B1: an invalid_grant is the person's grant only if the refresh token traded is
// still the stored one. Two Postern processes can trade one token at once; a provider that rotates refresh
// tokens refuses the second. Here the "other process" commits its rotation while this one's trade is in
// flight, and the endpoint then answers invalid_grant.
describe.skipIf(!HAS_DB)("resolveAccessToken: invalid_grant against the stored token (review B1)", () => {
  async function setup(): Promise<{ credentialId: string; accessRef: string; refreshRef: string; expiresAt: Date }> {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    await pool.query(`delete from provider_credentials where provider = $1 and user_id = $2`, [PROVIDER, SEED_USER]);
    const accessRef = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "access" }, "stale-access");
    const refreshRef = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "refresh" }, "traded-refresh");
    const expiresAt = new Date(Date.now() + 60_000);
    const ins = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, secret_ref, refresh_ref, expires_at, status)
         values ($1, $2, 'first_party', $3, $4, $5, 'active') returning id`,
      [SEED_USER, PROVIDER, accessRef, refreshRef, expiresAt],
    );
    return { credentialId: ins.rows[0].id as string, accessRef, refreshRef, expiresAt };
  }
  const invalidGrant = () =>
    new Response(JSON.stringify({ error: "invalid_grant", error_description: "refresh token already used" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });

  // Mutation: drop the re-read (treat every invalid_grant as the person's) → this throws instead.
  it("another process rotated the token first: its tokens are used, and nothing is refused", async () => {
    const { pool } = await import("../db.js");
    const { seal } = await import("../secrets/index.js");
    const { resolveAccessToken } = await import("./refresh.js");
    const c = await setup();
    globalThis.fetch = (async () => {
      // The winner's write lands while this trade is in flight.
      const newAccess = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "access" }, "winner-access");
      const newRefresh = await seal({ userId: SEED_USER, provider: PROVIDER, purpose: "refresh" }, "winner-refresh");
      await pool.query(`update provider_credentials set secret_ref = $1, refresh_ref = $2, expires_at = $3 where id = $4`, [
        newAccess,
        newRefresh,
        new Date(Date.now() + 3_600_000),
        c.credentialId,
      ]);
      return invalidGrant();
    }) as unknown as typeof globalThis.fetch;
    const resolved = await resolveAccessToken({ credentialId: c.credentialId, userId: SEED_USER, provider: PROVIDER, secretRef: c.accessRef, refreshRef: c.refreshRef, expiresAt: c.expiresAt });
    expect(resolved.token).toBe("winner-access");
  });

  // Mutation: never set storedCredentialChecked → the classifier never holds a dead grant.
  it("the stored token is the one refused: the error says it was checked, and the classifier holds it", async () => {
    const { resolveAccessToken } = await import("./refresh.js");
    const { explainSyncError } = await import("../sync/retryability.js");
    const c = await setup();
    globalThis.fetch = (async () => invalidGrant()) as unknown as typeof globalThis.fetch;
    const err = await resolveAccessToken({ credentialId: c.credentialId, userId: SEED_USER, provider: PROVIDER, secretRef: c.accessRef, refreshRef: c.refreshRef, expiresAt: c.expiresAt }).catch((e: unknown) => e);
    expect((err as { name?: string }).name).toBe("TokenEndpointError");
    expect((err as { storedCredentialChecked?: boolean }).storedCredentialChecked).toBe(true);
    expect(explainSyncError(PROVIDER, err)).toEqual({ class: "terminal", refused: true, needsPerson: true });
  });
});
