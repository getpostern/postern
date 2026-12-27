// The hard case of docs/specs/an-agent-on-the-same-machine-is-told.design.md §4, against a real Postgres: run
// only through `npm run test:db` / `npm run test:db:file`. A proxy on this machine forwards a listed callback
// origin to one of Postern's own ports. The sender is the real one (signedPost: the same headers and body as a
// verification); the network is the test's (src/test-support/wake-net.ts), with the callback's name routed to
// the test's own TLS proxy on loopback, which forwards to the REAL REST app and the REAL agent edge on
// loopback. Every POST route of the REST app's own table is called with real ids, through four proxy shapes,
// and the whole store is compared before and after. All data is invented.
//
// Before the mark existed, a proxy that replaces the Host header let this request revoke an agent's key and a
// credential, pause a connection, rotate a push secret and start a sync (the design note's probe).
//
// Mutations, each turns a test here red: remove the REST gate (agent_grants, connectors and provider_credentials
// change); remove the agent edge's gate (its answers are 400, not the refusal); refuse on the user agent only,
// or on the headers only (one stripping shape gets through).

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { RestApp } from "../rest/index.js";
import { LOCAL_USER_ID as LOCAL_USER } from "../auth/sectors.js";
import { CALLBACK_HEADERS, CALLBACK_REFUSAL } from "../gateway/callback-mark.js";
import { NAMES, PUBLIC_A, TestNet } from "../test-support/wake-net.js";
import { testCerts } from "../test-support/tls.js";

const HAS_DB = !!process.env.DATABASE_URL;
const PROVIDER = "lp_proxy";
const SECRET = "whsec_" + Buffer.from("an invented secret for the local proxy test").toString("base64");
const CERTS = testCerts(NAMES, [PUBLIC_A]);
const REFUSED = { status: 403, body: JSON.stringify({ error: CALLBACK_REFUSAL }) };

// Nothing here may leave the machine.
vi.stubGlobal("fetch", async (input: unknown): Promise<Response> => {
  throw new Error(`test: unexpected outbound call to ${String(input)}`);
});

/** How the proxy treats a request: pass Host on, replace it, and drop the user agent or the webhook headers. */
type Shape = {
  name: string;
  replaceHost: boolean;
  dropAgent: boolean;
  dropHeaders: boolean;
  replaceAgent?: string;
};
const SHAPES: Shape[] = [
  { name: "passes Host on", replaceHost: false, dropAgent: false, dropHeaders: false },
  { name: "replaces Host", replaceHost: true, dropAgent: false, dropHeaders: false },
  { name: "replaces Host, drops the user agent", replaceHost: true, dropAgent: true, dropHeaders: false },
  {
    name: "replaces Host, drops the webhook headers",
    replaceHost: true,
    dropAgent: false,
    dropHeaders: true,
  },
];

describe.skipIf(!HAS_DB)("a callback through a TLS proxy on this machine to Postern's own edges", () => {
  let app: RestApp;
  let rest: Server;
  let restPort = 0;
  let edge: { port: number; close(): Promise<void> } | null = null;
  let proxy: HttpsServer;
  const upstream: { port: number; shape: Shape } = { port: 0, shape: SHAPES[0] };
  let connectionId = "";
  let credentialId = "";
  let tables: string[] = [];

  function consoleSend(
    method: string,
    path: string,
    body?: string,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const h: Record<string, string> = {
        host: `localhost:${restPort}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      };
      if (body !== undefined) h["content-length"] = String(Buffer.byteLength(body));
      const req = httpRequest(
        { host: "127.0.0.1", port: restPort, method, path, headers: h, setHost: false },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  async function fingerprint(): Promise<Record<string, string>> {
    const { pool } = await import("../db.js");
    const out: Record<string, string> = {};
    for (const t of tables) {
      const r = await pool.query(
        `select md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) as h from "${t}" x`,
      );
      out[t] = r.rows[0].h as string;
    }
    return out;
  }

  /** The sender's own request, a signed verification, to `path` under the proxy's origin. */
  async function callback(path: string): Promise<{ status: number; body: string } | { error: string }> {
    const { signedPost } = await import("./deliver.js");
    const { secretKey, newWebhookId } = await import("./sign.js");
    const o = await signedPost(
      `https://a.hooks.test${path}`,
      "sub_invented",
      [secretKey(SECRET)!],
      newWebhookId("verification"),
      JSON.stringify({ type: "verification", challenge: "invented-challenge" }),
    );
    return "status" in o ? { status: o.status, body: o.body } : { error: o.error };
  }

  beforeAll(async () => {
    const { pool } = await import("../db.js");
    await pool.query(`delete from provider_credentials where user_id = $1 and provider = $2`, [
      LOCAL_USER,
      PROVIDER,
    ]);
    await pool.query(`delete from agent_grants where user_id = $1 and agent_id like 'lp-%'`, [LOCAL_USER]);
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
    tables = (
      await pool.query(
        `select table_name from information_schema.tables
          where table_schema = current_schema() and table_type = 'BASE TABLE' and table_name <> 'audit_log'
          order by table_name`,
      )
    ).rows.map((r) => r.table_name as string);

    const { createRestApp } = await import("../rest/index.js");
    app = createRestApp({ staticDir: "/nonexistent-console" });
    rest = createServer(app);
    await new Promise<void>((r) => rest.listen(0, "127.0.0.1", r));
    restPort = (rest.address() as AddressInfo).port;
    expect(
      (
        await consoleSend(
          "POST",
          "/api/agents",
          JSON.stringify({ agentId: "lp-victim", sectors: ["health"] }),
        )
      ).status,
    ).toBe(201);
    expect((await consoleSend("POST", `/api/connectors/${connectionId}/webhook`)).status).toBe(201);

    // The proxy: TLS for the callback's name, then plain HTTP to the upstream, in the shape the test sets.
    proxy = createHttpsServer({ key: CERTS.key, cert: CERTS.cert }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const headers: Record<string, string | string[] | undefined> = {
          ...req.headers,
          "content-length": String(body.length),
        };
        const s = upstream.shape;
        if (s.replaceHost) headers.host = `127.0.0.1:${upstream.port}`;
        if (s.dropAgent) delete headers["user-agent"];
        if (s.replaceAgent) headers["user-agent"] = s.replaceAgent;
        if (s.dropHeaders) for (const h of CALLBACK_HEADERS) delete headers[h];
        const out = httpRequest(
          {
            host: "127.0.0.1",
            port: upstream.port,
            method: req.method,
            path: req.url,
            headers,
            setHost: false,
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        out.on("error", () => res.writeHead(502).end());
        out.end(body);
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const { __setWakeNetworkForTests } = await import("./network.js");
    const net = new TestNet(CERTS);
    net.answer("a.hooks.test", [PUBLIC_A]);
    net.route(PUBLIC_A, (proxy.address() as AddressInfo).port); // what a proxy on this machine's own address is, to the sender
    __setWakeNetworkForTests(net);
  });

  afterAll(async () => {
    const { pool } = await import("../db.js");
    const { __setWakeNetworkForTests } = await import("./network.js");
    __setWakeNetworkForTests(null);
    await edge?.close();
    if (proxy) await new Promise<void>((r) => proxy.close(() => r()));
    if (rest) await new Promise<void>((r) => rest.close(() => r()));
    await pool.query(`delete from provider_credentials where user_id = $1 and provider = $2`, [
      LOCAL_USER,
      PROVIDER,
    ]);
    await pool.query(`delete from agent_grants where user_id = $1 and agent_id like 'lp-%'`, [LOCAL_USER]);
    vi.unstubAllGlobals();
    await pool.end();
  });

  const params = (): Record<string, string> => ({
    connectionId,
    credentialId,
    agentId: "lp-victim",
    provider: "google",
    sector: "health",
    id: "sub_invented",
  });
  const fill = (pattern: string) =>
    pattern.replace(/:(\w+)/g, (_m, n: string) => encodeURIComponent(params()[n] ?? "x"));

  it("every POST route of the REST app, in every proxy shape, answers the refusal, and the store is unchanged", async () => {
    upstream.port = restPort;
    const posts = app.routes.filter((r) => r.method === "POST");
    expect(posts.length).toBeGreaterThan(30);
    for (const shape of SHAPES) {
      upstream.shape = shape;
      const before = await fingerprint();
      for (const route of posts)
        expect(await callback(fill(route.pattern)), `${shape.name}: ${route.pattern}`).toEqual(REFUSED);
      await new Promise((r) => setTimeout(r, 150)); // fire-and-forget work lands before the look
      const after = await fingerprint();
      expect(
        tables.filter((t) => before[t] !== after[t]),
        shape.name,
      ).toEqual([]);
    }
  }, 120_000);

  it("the agent edge, with the bridge on, answers the refusal in every proxy shape", async () => {
    const { startHttpEdge } = await import("../mcp/http.js");
    edge = startHttpEdge({ port: 0, audit: () => {}, bridge: { publicUrl: "https://a.hooks.test" } });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    upstream.port = edge.port;
    for (const shape of SHAPES) {
      upstream.shape = shape;
      const before = await fingerprint();
      for (const path of ["/mcp", "/register", "/authorize", "/token", "/mcp?x=1"])
        expect(await callback(path), `${shape.name}: ${path}`).toEqual(REFUSED);
      const after = await fingerprint();
      expect(
        tables.filter((t) => before[t] !== after[t]),
        shape.name,
      ).toEqual([]);
    }
  }, 60_000);

  // Shape S6 of the security review: a proxy that replaces the user agent and drops the four headers, so
  // nothing of the mark is left. The body is what still arrives: every route that reads no body refuses one
  // (refuseBody), and every route that reads a body refuses the body Postern sends. MUTATION: remove the
  // refuseBody call from the REST dispatch → RED (the five routes act again: agent_grants, connectors and
  // provider_credentials change).
  it("S6: a proxy that strips the whole mark: every route refuses, and the store is unchanged", async () => {
    const { BODY_NOT_TAKEN } = await import("../rest/router.js");
    upstream.port = restPort;
    upstream.shape = {
      name: "S6 replaces Host and the user agent, drops the webhook headers",
      replaceHost: true,
      dropAgent: false,
      dropHeaders: true,
      replaceAgent: "invented-proxy/1.0",
    };
    const before = await fingerprint();
    for (const route of app.routes.filter((r) => r.method === "POST")) {
      const answer = await callback(fill(route.pattern));
      if (!route.readsBody) {
        expect(answer, route.pattern).toEqual({
          status: 400,
          body: JSON.stringify({ error: BODY_NOT_TAKEN }),
        });
      } else {
        expect(
          "status" in answer && [400, 401, 403, 404, 415].includes(answer.status),
          `${route.pattern}: ${JSON.stringify(answer)}`,
        ).toBe(true);
      }
    }
    await new Promise((r) => setTimeout(r, 150));
    const after = await fingerprint();
    expect(tables.filter((t) => before[t] !== after[t])).toEqual([]);
  }, 120_000);
});
