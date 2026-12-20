// The cross-site guard against a real database (ADR 0044), through the REAL application object over
// real HTTP. Gated on DATABASE_URL: run it with `npm run test:db`, which brings its own throwaway
// Postgres. Proves what a DB-free run cannot:
//   - a refused cross-site request WRITES NOTHING and SEALS NOTHING, while the same request from the
//     Console does write (so the refusal is the guard, not a validation failure);
//   - the OAuth callback still completes when it arrives as a navigation from the provider's site;
//   - push ingest still lands records, whatever type the pusher declares and whoever relays it;
//   - no GET route changes state: every GET in the router's own table is called with real ids and the
//     whole store is fingerprinted before and after.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Connector, RawRecord } from "../connectors/types.js";
import type { RestApp } from "./index.js";

const HAS_DB = !!process.env.DATABASE_URL;
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";
const PROVIDER = "cs_push"; // unique to this file, so it never collides with another suite's rows

// The token endpoint is the only outbound call any test here makes, and it is answered locally.
// Anything else that tries to leave the machine fails the run.
const ACCESS = "test-access-token";
vi.stubGlobal("fetch", async (input: unknown): Promise<Response> => {
  if (String(input).startsWith("https://oauth2.googleapis.com/token")) {
    return new Response(
      JSON.stringify({ access_token: ACCESS, expires_in: 3600, scope: "https://www.googleapis.com/auth/calendar.readonly" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  throw new Error(`test: unexpected outbound call to ${String(input)}`);
});
vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "test-google-client-id");

/** A push connector over the real health.sample sector, as in ingest.db.test.ts. */
class CrossSitePushConnector implements Connector {
  readonly provider = PROVIDER;
  readonly sector = "health";
  readonly objectType = "health_sample";
  readonly policy = { mode: "push" as const, supportsIncremental: false };
  readonly actions = [];
  async *sync(): AsyncIterable<RawRecord> {}
  decodePush(rawBody: unknown): RawRecord[] {
    const b = (rawBody ?? {}) as { records?: { id: string; value: number }[] };
    return (b.records ?? []).map((r) => ({ externalId: r.id, object: "health_sample", raw: r }));
  }
  normalize(raw: RawRecord): Record<string, unknown> {
    const r = raw.raw as { value: number };
    return {
      source_object_id: raw.externalId,
      metric_type: "heart_rate",
      value: r.value,
      unit: "count/min",
      window_start: new Date("2026-01-01T00:00:00Z"),
      source: "test",
    };
  }
  strongKeys(): Record<string, string> {
    return {};
  }
  async execute() {
    return { ok: false };
  }
}

interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

describe.skipIf(!HAS_DB)("cross-site guard against the real store (DB)", () => {
  let app: RestApp;
  let server: Server;
  let port: number;
  let credentialId: string;
  let connectionId: string;
  let ingestSecret: string;
  let agentKey: string;

  function send(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const h = { ...headers };
      if (body !== undefined) h["content-length"] = String(Buffer.byteLength(body));
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: h, setHost: false }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  const console_ = () => ({
    host: `localhost:${port}`,
    origin: `http://localhost:${port}`,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  });
  const evil = (type = "text/plain;charset=UTF-8") => ({
    host: `127.0.0.1:${port}`,
    origin: "https://evil.example",
    "sec-fetch-site": "cross-site",
    "content-type": type,
  });

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { pool } = await import("../db.js");
    return Number((await pool.query(sql, params)).rows[0].n);
  }

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    const { registerConnector } = await import("../sync/index.js");
    registerConnector(new CrossSitePushConnector());
    await pool.query(`delete from provider_credentials where user_id = $1 and provider in ($2, 'google')`, [LOCAL_USER, PROVIDER]);
    await pool.query(`delete from agent_grants where user_id = $1 and agent_id like 'cs-%'`, [LOCAL_USER]);

    const cred = await pool.query(
      `insert into provider_credentials (user_id, provider, custody, status) values ($1, $2, 'static_token', 'active') returning id`,
      [LOCAL_USER, PROVIDER],
    );
    credentialId = cred.rows[0].id as string;
    const conn = await pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'health', $3, 'active') returning id`,
      [LOCAL_USER, credentialId, PROVIDER],
    );
    connectionId = conn.rows[0].id as string;

    const { createRestApp } = await import("./index.js");
    app = createRestApp();
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;

    // Both minted the way the Console mints them.
    const mint = await send("POST", `/api/connectors/${connectionId}/webhook`, console_());
    expect(mint.status).toBe(201);
    ingestSecret = (JSON.parse(mint.body) as { secret: string }).secret;
    const agent = await send("POST", "/api/agents", console_(), JSON.stringify({ agentId: "cs-reader", sectors: ["health"] }));
    expect(agent.status).toBe(201);
    agentKey = (JSON.parse(agent.body) as { key: string }).key;
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query(`delete from provider_credentials where user_id = $1 and provider in ($2, 'google')`, [LOCAL_USER, PROVIDER]);
    await pool.query(`delete from agent_grants where user_id = $1 and agent_id like 'cs-%'`, [LOCAL_USER]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await pool.end();
  });

  it("a cross-site request writes nothing and seals nothing; the Console's identical request does", async () => {
    const secrets = () => count(`select count(*) as n from secrets`, []);
    const grants = (id: string) => count(`select count(*) as n from agent_grants where agent_id = $1`, [id]);
    const creds = () => count(`select count(*) as n from provider_credentials where user_id = $1 and provider = 'home_assistant'`, [LOCAL_USER]);
    const sealedBefore = await secrets();
    const credsBefore = await creds();

    // The review's attack, and the same with a JSON type (which a page could only send after a
    // preflight that is never approved — the guard must not lean on that).
    for (const type of ["text/plain;charset=UTF-8", "application/json"]) {
      const key = await send("POST", "/api/agents", evil(type), JSON.stringify({ agentId: "cs-evil", sectors: ["health"] }));
      expect(key.status).toBe(403);
      const cred = await send(
        "POST",
        "/api/credentials",
        evil(type),
        JSON.stringify({ provider: "home_assistant", secret: "attacker-token", instanceUrl: "http://ha.example:8123" }),
      );
      expect(cred.status).toBe(403);
    }
    expect(await grants("cs-evil")).toBe(0);
    expect(await creds()).toBe(credsBefore);
    expect(await secrets()).toBe(sealedBefore);

    // Control: the same body from the Console goes through, so the 403 above was the guard.
    const ok = await send("POST", "/api/agents", console_(), JSON.stringify({ agentId: "cs-evil", sectors: ["health"] }));
    expect(ok.status).toBe(201);
    expect(await grants("cs-evil")).toBe(1);
  });

  it("the OAuth callback completes as a cross-site navigation from the provider", async () => {
    const { startPkce } = await import("../oauth/pkce.js");
    const { callbackUrl } = await import("./oauth-routes.js");
    const { state } = startPkce("google", callbackUrl(undefined as never, "google"));
    const r = await send("GET", `/api/oauth/google/callback?code=c&state=${encodeURIComponent(state)}`, {
      host: `localhost:${port}`,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    });
    expect(r.status).toBe(302);
    expect(String(r.headers.location)).toMatch(/^\/sources\?credential_id=[0-9a-f-]{36}&provider=google$/);
    expect(
      await count(`select count(*) as n from connectors c join provider_credentials p on p.id = c.credential_id
                    where p.user_id = $1 and p.provider = 'google' and c.sector = 'calendar' and c.status = 'active'`, [LOCAL_USER]),
    ).toBe(1);
    expect(r.body).not.toContain(ACCESS);
  });

  it("push ingest still lands records: a phone, a pusher that declares text/plain, a web relay", async () => {
    const samples = () => count(`select count(*) as n from health_samples where connection_id = $1`, [connectionId]);
    const push = (headers: Record<string, string>, ids: string[]) =>
      send(
        "POST",
        `/api/ingest/${connectionId}`,
        { host: "box.tailnet.example", authorization: `Bearer ${ingestSecret}`, ...headers },
        JSON.stringify({ records: ids.map((id, i) => ({ id, value: 60 + i })) }),
      );
    expect((await push({ "content-type": "application/json" }, ["p1"])).status).toBe(200);
    expect((await push({ "content-type": "text/plain" }, ["p2"])).status).toBe(200);
    expect((await push({}, ["p3"])).status).toBe(200);
    expect((await push({ "content-type": "text/plain", origin: "https://relay.example", "sec-fetch-site": "cross-site" }, ["p4"])).status).toBe(200);
    expect(await samples()).toBe(4);
    // And the secret is still the gate: without it, nothing lands.
    const denied = await send("POST", `/api/ingest/${connectionId}`, { host: `127.0.0.1:${port}`, "content-type": "application/json" }, '{"records":[{"id":"p5","value":1}]}');
    expect(denied.status).toBe(401);
    expect(await samples()).toBe(4);
  });

  it("no GET route changes state: every GET in the table, called with real ids, leaves the store as it was", async () => {
    const { pool } = await import("../db.js");
    const tables = (
      await pool.query(
        `select table_name from information_schema.tables
          where table_schema = current_schema() and table_type = 'BASE TABLE' and table_name <> 'audit_log'
          order by table_name`,
      )
    ).rows.map((r) => r.table_name as string);
    expect(tables.length).toBeGreaterThan(10);
    const fingerprint = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      for (const t of tables) {
        const r = await pool.query(`select md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) as h from "${t}" x`);
        out[t] = r.rows[0].h as string;
      }
      return out;
    };

    // Real ids, so a route that WOULD write gets far enough to do it.
    const params: Record<string, string> = {
      connectionId,
      credentialId,
      agentId: "cs-reader",
      provider: "google",
      sector: "health",
      id: connectionId,
    };
    const fill = (pattern: string) => pattern.replace(/:(\w+)/g, (_m, n: string) => encodeURIComponent(params[n] ?? "x"));
    const gets = app.routes.filter((r) => r.method === "GET" && r.crossSiteAllowed !== "oauth-callback");
    expect(gets.length).toBeGreaterThan(15);

    const before = await fingerprint();
    const statuses: string[] = [];
    for (const route of gets) {
      const headers: Record<string, string> = { host: `localhost:${port}`, "sec-fetch-site": "same-origin" };
      if (route.crossSiteAllowed === "bearer") headers.authorization = `Bearer ${agentKey}`;
      const r = await send("GET", fill(route.pattern), headers);
      statuses.push(`${r.status} ${route.pattern}`);
    }
    // Let fire-and-forget work (audit, a stray background write) land before looking.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await fingerprint();
    const changed = tables.filter((t) => before[t] !== after[t]);
    expect(changed, statuses.join("\n")).toEqual([]);
    // The walk reached the handlers: most GETs answered 200, not a guard refusal.
    expect(statuses.filter((s) => s.startsWith("200 ")).length).toBeGreaterThan(15);
  });
});
