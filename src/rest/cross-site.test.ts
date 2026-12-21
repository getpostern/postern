// The cross-site guard (ADR 0044), driven through the REAL application object over real HTTP — the
// same `createServer(createRestApp())` the gateway boots — never through a handler called directly.
// Every property below WALKS THE ROUTER'S OWN TABLE (`app.routes`), so a route added later is covered
// with no action by its author: it is either refused like every other no-bearer route, or it holds a
// written exemption that the exemption list below must name.
//
// DB-free by construction: the pool is replaced with one that records and refuses every query. That
// does two jobs. No handler can reach a real database, even in a mutation run that removes the guard
// (the default DATABASE_URL names a local `pci` database). And "the handler never ran" becomes a
// direct observation: a refused request leaves the record empty.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RestApp } from "./index.js";
import type { RouteEntry } from "./router.js";

const dbCalls: string[] = [];
vi.mock("../db.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../db.js")>();
  const refuse = async (sql?: unknown): Promise<never> => {
    dbCalls.push(String(sql));
    throw new Error("test: the database was touched");
  };
  return { ...real, pool: { query: refuse, connect: refuse, on: () => undefined, end: async () => undefined } };
});

// Every provider call goes through global fetch. Refuse and record it, so no run of this file — not
// even a mutation run with the guard removed — can contact a real provider.
const netCalls: string[] = [];
vi.stubGlobal("fetch", async (input: unknown): Promise<never> => {
  netCalls.push(String(input));
  throw new Error("test: a provider was contacted");
});

// A name the operator allowed, so the LAN and proxy shapes can be proved through the real allowlist.
// Read once at module load by host-allowlist.ts, hence set before the app is imported below.
vi.stubEnv("REST_ALLOWED_HOSTS", "gateway.example");

const { createRestApp } = await import("./index.js");
const { CROSS_SITE_REFUSAL } = await import("./cross-site.js");
const { JSON_BODY_REQUIRED } = await import("./router.js");

let app: RestApp;
let server: Server;
let port: number;
let staticDir: string;

beforeAll(async () => {
  staticDir = mkdtempSync(path.join(tmpdir(), "postern-cross-site-"));
  // A stand-in Console build: the document every client-side path falls back to, and one asset.
  writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>Console</title>");
  mkdirSync(path.join(staticDir, "assets"));
  writeFileSync(path.join(staticDir, "assets", "app.js"), "console.log('console');");
  app = createRestApp({ staticDir });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(staticDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ── request plumbing ──────────────────────────────────────────────────────────────────────────────

interface Reply {
  status: number; // -1 = no answer before the deadline
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * One request with every header under our control (`fetch` forbids setting Host, Origin and
 * Sec-Fetch-*, which is the whole point of them). With `holdOpen`, the body is declared in full but
 * one byte is withheld: a server that reads the body before deciding can never answer, so an answer
 * proves the decision came first.
 */
function send(opts: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  holdOpen?: boolean;
  deadlineMs?: number;
}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) headers["content-length"] = String(Buffer.byteLength(opts.body));
    const req = httpRequest(
      { host: "127.0.0.1", port, method: opts.method, path: opts.path, headers, setHost: false },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          clearTimeout(timer);
          req.destroy();
          resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers });
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      resolve({ status: -1, body: "", headers: {} });
    }, opts.deadlineMs ?? 3000);
    req.on("error", (err) => {
      // A destroy after the answer arrived is ours, not a failure.
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
      clearTimeout(timer);
      reject(err);
    });
    if (opts.body !== undefined) {
      req.write(opts.holdOpen ? opts.body.slice(0, -1) : opts.body);
      if (!opts.holdOpen) req.end();
    } else {
      req.end();
    }
  });
}

const UUID = "00000000-0000-4000-8000-000000000000";
const PARAMS: Record<string, string> = {
  provider: "google",
  sector: "finance",
  connectionId: UUID,
  credentialId: UUID,
  agentId: "agent-x",
  id: UUID,
};
/** A concrete path for a pattern. A param this map does not know still gets a value. */
const fill = (pattern: string): string =>
  pattern.replace(/:(\w+)/g, (_m, name: string) => encodeURIComponent(PARAMS[name] ?? "x"));

const guarded = (): RouteEntry[] => app.routes.filter((r) => r.crossSiteAllowed === null);
const errorOf = (r: Reply): string | undefined => {
  try {
    return (JSON.parse(r.body) as { error?: string }).error;
  } catch {
    return undefined;
  }
};
const label = (r: RouteEntry): string => `${r.method} ${r.pattern}`;

/**
 * Send `headers` to every guarded route. A non-GET route also gets a body: by default the attack's
 * shape (JSON text declared text/plain); a case that sets its own content-type sends `{}`, which every
 * JSON route rejects on validation, so a passing request still cannot seal, write or call out.
 */
async function walk(headers: (port: number) => Record<string, string>, holdOpen = false) {
  const out: { route: string; reply: Reply }[] = [];
  for (const route of guarded()) {
    const withBody = route.method !== "GET";
    const h = headers(port);
    const declared = h["content-type"] !== undefined;
    const reply = await send({
      method: route.method,
      path: fill(route.pattern),
      headers: { ...(withBody ? { "content-type": "text/plain;charset=UTF-8" } : {}), ...h },
      body: withBody ? (declared ? "{}" : JSON.stringify({ agentId: "a", sectors: ["mail"] })) : undefined,
      holdOpen: holdOpen && withBody,
    });
    out.push({ route: label(route), reply });
  }
  return out;
}

const refusedEverywhere = (results: { route: string; reply: Reply }[]) =>
  results.filter((x) => x.reply.status !== 403 || errorOf(x.reply) !== CROSS_SITE_REFUSAL).map((x) => x.route);
const passedEverywhere = (results: { route: string; reply: Reply }[]) =>
  results.filter((x) => x.reply.status === -1 || errorOf(x.reply) === CROSS_SITE_REFUSAL).map((x) => x.route);

// ── 1. The table walk: a cross-site simple request is refused on EVERY guarded route ──────────────

describe("route table walk — the attack from the security review, on every route with no bearer", () => {
  it("refuses a cross-site text/plain POST before the body is read, with no handler run", async () => {
    // The table is the real one and it is not empty (a walk over nothing passes vacuously).
    expect(guarded().length).toBeGreaterThan(40);
    dbCalls.length = 0;
    netCalls.length = 0;
    const results = await walk(
      (p) => ({ host: `127.0.0.1:${p}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" }),
      true,
    );
    // Every route answered while one byte of its body was still unsent, with the ONE refusal.
    expect(refusedEverywhere(results)).toEqual([]);
    // No handler ran: nothing asked the database for anything (no row, no seal), and nothing called out.
    expect(dbCalls).toEqual([]);
    expect(netCalls).toEqual([]);
    // The answer is identical everywhere and grants no cross-origin read.
    expect(new Set(results.map((x) => x.reply.body)).size).toBe(1);
    for (const x of results) {
      expect(Object.keys(x.reply.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    }
  });

  it("an /api path with no route, or the wrong method, gets the same refusal (nothing to map)", async () => {
    const attack = { host: `127.0.0.1:${port}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" };
    for (const [method, p] of [
      ["POST", "/api/does-not-exist"],
      ["GET", "/api/does-not-exist"],
      ["PUT", "/api/agents"],
      ["OPTIONS", "/api/credentials"],
      ["GET", "/api/ingest/x"],
    ]) {
      const r = await send({ method, path: p, headers: attack });
      expect([r.status, errorOf(r)], `${method} ${p}`).toEqual([403, CROSS_SITE_REFUSAL]);
    }
    // The same paths without browser facts keep their old answers.
    expect((await send({ method: "POST", path: "/api/does-not-exist", headers: { host: `127.0.0.1:${port}` } })).status).toBe(404);
    expect((await send({ method: "PUT", path: "/api/agents", headers: { host: `127.0.0.1:${port}` } })).status).toBe(405);
  });

  it("a request outside the table and outside /api meets the same gate (a hand-written route could not escape it)", async () => {
    // The gate runs before dispatch, so it decides for paths the Router has never heard of: any method
    // but a Console GET, on any path, is refused when another site sent it.
    const attack = { host: `127.0.0.1:${port}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" };
    for (const [method, p] of [
      ["POST", "/debug"],
      ["DELETE", "/"],
      ["PUT", "/sectors/health"],
      ["HEAD", "/"],
    ]) {
      const r = await send({ method, path: p, headers: attack });
      expect(r.status, `${method} ${p}`).toBe(403);
      if (method !== "HEAD") expect(errorOf(r), `${method} ${p}`).toBe(CROSS_SITE_REFUSAL);
    }
    expect((await send({ method: "POST", path: "/debug", headers: { host: `127.0.0.1:${port}` } })).status).toBe(404);
  });
});

// ── 2. The exemptions: named one by one, each with its own gate ──────────────────────────────────

describe("route table walk — exemptions are written down and each one has its own gate", () => {
  it("only these routes may be reached from another site, each for the named reason", () => {
    const exempt = app.routes
      .filter((r) => r.crossSiteAllowed !== null)
      .map((r) => `${label(r)} — ${r.crossSiteAllowed}`)
      .sort();
    expect(exempt).toEqual(
      [
        "GET /healthz — health-probe",
        "GET /api/oauth/:provider/callback — oauth-callback",
        "POST /api/ingest/:connectionId — webhook-secret",
        "GET /api/context — bearer",
        "GET /api/schema — bearer",
        "POST /api/query — bearer",
        "GET /api/records/:sector/:id — bearer",
        "POST /api/changes — bearer",
        "POST /api/fetch_live — bearer",
      ].sort(),
    );
  });

  it("the wake-up routes are admin routes behind the guard, with no exemption (design note §17)", () => {
    const wake = app.routes
      .filter((r) => r.pattern.startsWith("/api/wake-ups") || r.pattern === "/api/private-origins")
      .map((r) => `${label(r)} — ${r.crossSiteAllowed ?? "guarded"}`);
    expect(wake).toEqual([
      "GET /api/wake-ups — guarded",
      "POST /api/wake-ups/:id/pause — guarded",
      "POST /api/wake-ups/:id/resume — guarded",
      "DELETE /api/wake-ups/:id — guarded",
      "DELETE /api/wake-ups/streams/:id — guarded",
      "GET /api/private-origins — guarded",
      "POST /api/private-origins — guarded",
    ]);
  });

  const crossSite = () => ({ host: `127.0.0.1:${port}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" });

  it("every bearer route still answers 401 to a request without a bearer (the bearer is the gate)", async () => {
    for (const route of app.routes.filter((r) => r.crossSiteAllowed === "bearer")) {
      const r = await send({
        method: route.method,
        path: fill(route.pattern),
        headers: { ...crossSite(), "content-type": "text/plain" },
        body: route.method === "GET" ? undefined : "{}",
      });
      expect([r.status, errorOf(r)], label(route)).toEqual([401, "unauthorized"]);
    }
  });

  it("push ingest answers 401 without its secret, before the body, whoever sent it", async () => {
    const r = await send({
      method: "POST",
      path: "/api/ingest/not-a-connection",
      headers: { ...crossSite(), "content-type": "text/plain" },
      body: '{"records":[]}',
      holdOpen: true,
    });
    expect([r.status, errorOf(r)]).toEqual([401, "unauthorized"]);
  });

  it("the OAuth callback is reachable as a navigation from the provider's site; its state binds it", async () => {
    // What a browser sends when Google redirects it back: a cross-site top-level GET, no Origin.
    const navigation = {
      host: `localhost:${port}`,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };
    const unknownState = await send({ method: "GET", path: "/api/oauth/google/callback?code=c&state=never-minted", headers: navigation });
    expect([unknownState.status, errorOf(unknownState)]).toEqual([400, "invalid or expired state"]);
    const denied = await send({ method: "GET", path: "/api/oauth/google/callback?error=access_denied", headers: navigation });
    expect(denied.status).toBe(302);
    expect(denied.headers.location).toBe("/connect/google?oauth_error=access_denied&provider=google");
    // It keeps the Host allowlist.
    const rebound = await send({ method: "GET", path: "/api/oauth/google/callback?code=c&state=s", headers: { ...navigation, host: "evil.example" } });
    expect([rebound.status, errorOf(rebound)]).toEqual([403, "forbidden host"]);
  });

  it("the health probe answers a cross-site GET (it reads nothing and writes nothing)", async () => {
    const r = await send({ method: "GET", path: "/healthz", headers: crossSite() });
    expect(errorOf(r)).not.toBe(CROSS_SITE_REFUSAL);
    expect([200, 503]).toContain(r.status);
  });
});

// ── 3. Which browser facts refuse, on every guarded route ─────────────────────────────────────────

describe("browser facts that mean another site — refused on every guarded route", () => {
  const cases: [string, (p: number) => Record<string, string>][] = [
    ["Origin: null (sandboxed frame, data: page), no Sec-Fetch-Site", (p) => ({ host: `127.0.0.1:${p}`, origin: "null" })],
    ["Origin: null with Sec-Fetch-Site: cross-site", (p) => ({ host: `127.0.0.1:${p}`, origin: "null", "sec-fetch-site": "cross-site" })],
    ["Origin: null even with Sec-Fetch-Site: same-origin", (p) => ({ host: `127.0.0.1:${p}`, origin: "null", "sec-fetch-site": "same-origin" })],
    [
      "Sec-Fetch-Site: same-site from another port on the same host",
      (p) => ({ host: `127.0.0.1:${p}`, origin: `http://127.0.0.1:${p + 1}`, "sec-fetch-site": "same-site" }),
    ],
    ["Sec-Fetch-Site: same-site with no Origin (an image from another port)", (p) => ({ host: `localhost:${p}`, "sec-fetch-site": "same-site" })],
    ["Sec-Fetch-Site: cross-site with no Origin (a link or an image)", (p) => ({ host: `localhost:${p}`, "sec-fetch-site": "cross-site" })],
    ["a foreign Origin with a loopback Host, no Sec-Fetch-Site", (p) => ({ host: `127.0.0.1:${p}`, origin: "https://evil.example" })],
    ["Sec-Fetch-Site: none does not excuse a foreign Origin", (p) => ({ host: `localhost:${p}`, origin: "https://evil.example", "sec-fetch-site": "none" })],
    ["a loopback alias on another port is another program (localhost page, 127.0.0.1 Host)", (p) => ({ host: `127.0.0.1:${p}`, origin: `http://localhost:${p + 1}` })],
    ["a loopback alias on another port is another program ([::1] page, localhost Host)", (p) => ({ host: `localhost:${p}`, origin: `http://[::1]:${p + 1}` })],
    ["a loopback alias with no port against our port", (p) => ({ host: `127.0.0.1:${p}`, origin: "http://localhost" })],
    ["another port on localhost, no Sec-Fetch-Site", (p) => ({ host: `localhost:${p}`, origin: `http://localhost:${p + 1}` })],
    ["a port that merely starts with ours", (p) => ({ host: `localhost:${p}`, origin: `http://localhost:${p}0` })],
    ["a suffix trap on the name", (p) => ({ host: `localhost:${p}`, origin: `http://evil-localhost:${p}` })],
    ["a prefix trap on the name", (p) => ({ host: `127.0.0.1:${p}`, origin: `http://127.0.0.1.evil.example:${p}` })],
    ["a subdomain of localhost is another site", (p) => ({ host: `localhost:${p}`, origin: `http://evil.localhost:${p}` })],
    ["an Origin carrying a path is not an origin", (p) => ({ host: `localhost:${p}`, origin: `http://localhost:${p}/x` })],
    ["a non-web scheme (an extension page)", (p) => ({ host: `localhost:${p}`, origin: "chrome-extension://abcdefgh" })],
    ["a scheme that is not http(s) but parses as an origin", (p) => ({ host: `localhost:${p}`, origin: `ws://localhost:${p}` })],
    ["an unknown Sec-Fetch-Site value", (p) => ({ host: `localhost:${p}`, "sec-fetch-site": "cross-origin" })],
    ["two Sec-Fetch-Site values", (p) => ({ host: `localhost:${p}`, "sec-fetch-site": "same-origin, cross-site" })],
    [
      "a proxy that rewrote Host: the page's origin is not the Host Postern sees",
      (p) => ({ host: `127.0.0.1:${p}`, origin: "https://gateway.example", "sec-fetch-site": "same-origin" }),
    ],
    ["a Host with no port against an Origin on a non-default port", () => ({ host: "gateway.example", origin: "https://gateway.example:8443" })],
  ];
  for (const [name, headers] of cases) {
    it(name, async () => {
      expect(refusedEverywhere(await walk(headers))).toEqual([]);
    });
  }
});

// ── 4. What the Console and programs send — passes on every guarded route ────────────────────────

describe("the Console's own requests and programs — not refused on any guarded route", () => {
  const cases: [string, (p: number) => Record<string, string>][] = [
    ["Console on 127.0.0.1 (POST: Origin + same-origin)", (p) => ({ host: `127.0.0.1:${p}`, origin: `http://127.0.0.1:${p}`, "sec-fetch-site": "same-origin" })],
    ["Console on localhost (POST: Origin + same-origin)", (p) => ({ host: `localhost:${p}`, origin: `http://localhost:${p}`, "sec-fetch-site": "same-origin" })],
    ["Console on [::1]", (p) => ({ host: `[::1]:${p}`, origin: `http://[::1]:${p}`, "sec-fetch-site": "same-origin" })],
    ["Console GET (same-origin, no Origin)", (p) => ({ host: `localhost:${p}`, "sec-fetch-site": "same-origin" })],
    ["page on localhost, request names 127.0.0.1 (no fetch metadata)", (p) => ({ host: `127.0.0.1:${p}`, origin: `http://localhost:${p}` })],
    ["page on 127.0.0.1, request names localhost (no fetch metadata)", (p) => ({ host: `localhost:${p}`, origin: `http://127.0.0.1:${p}` })],
    ["page on [::1], request names localhost (no fetch metadata)", (p) => ({ host: `localhost:${p}`, origin: `http://[::1]:${p}` })],
    ["upper case and a trailing dot are the same name", (p) => ({ host: `LocalHost:${p}`, origin: `http://localhost.:${p}` })],
    ["a REST_ALLOWED_HOSTS name over plain http (no Sec-Fetch-*)", (p) => ({ host: `gateway.example:${p}`, origin: `http://gateway.example:${p}` })],
    ["a proxy that forwards Host, TLS on the default port", () => ({ host: "gateway.example", origin: "https://gateway.example", "sec-fetch-site": "same-origin" })],
    ["a proxy that forwards Host on its own port", () => ({ host: "gateway.example:8443", origin: "https://gateway.example:8443", "sec-fetch-site": "same-origin" })],
    ["the person typed the address (Sec-Fetch-Site: none)", (p) => ({ host: `localhost:${p}`, "sec-fetch-site": "none" })],
    ["curl, an agent, a script: no Origin and no Sec-Fetch-*", (p) => ({ host: `localhost:${p}` })],
  ];
  for (const [name, headers] of cases) {
    it(name, async () => {
      expect(passedEverywhere(await walk((p) => ({ ...headers(p), "content-type": "application/json" })))).toEqual([]);
    });
  }
});

// ── 5. The JSON rule — a body is JSON only when the request says so ───────────────────────────────

describe("a route that reads JSON refuses a body not declared as JSON", () => {
  const local = () => ({ host: `localhost:${port}` }); // no browser facts: the guard lets it in

  it("no guarded route reads a non-JSON body: each answers while the body is still unsent", async () => {
    // A route that reads JSON answers 415 at once; a route that reads no body answers from its
    // handler. A route that READ the text/plain body could not answer before it ended.
    const results = await walk(local, true);
    expect(results.filter((x) => x.reply.status === -1).map((x) => x.route)).toEqual([]);
    expect(results.filter((x) => x.reply.status === 415).length).toBeGreaterThan(15);
  });

  for (const [method, p] of [
    ["POST", "/api/credentials"], // withBody
    ["POST", "/api/agents"], // withBody
    ["PATCH", `/api/agents/agent-x`], // withBody
    ["DELETE", `/api/connectors/${UUID}`], // withBody: the confirm token rides in the body
    ["POST", "/api/oauth/google/app"], // reads its own body
    ["POST", "/api/exposure"], // reads its own body
    ["POST", "/api/private-origins"], // withBody
    ["POST", "/api/plaid/poll"], // reads its own body
    ["POST", "/api/data/finance"], // reads its own body
  ] as const) {
    for (const type of ["text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "text/plain; x=application/json", undefined]) {
      it(`${method} ${p} with ${type ?? "no Content-Type"} → 415`, async () => {
        const r = await send({
          method,
          path: p,
          headers: { ...local(), ...(type ? { "content-type": type } : {}) },
          body: JSON.stringify({ a: 1 }),
          holdOpen: true,
        });
        expect([r.status, errorOf(r)]).toEqual([415, JSON_BODY_REQUIRED]);
      });
    }
  }

  it("a JSON route takes the body when it is declared JSON (it reaches the handler)", async () => {
    dbCalls.length = 0;
    const r = await send({
      method: "POST",
      path: "/api/connectors",
      headers: { ...local(), "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ credentialId: UUID, sector: "finance" }),
    });
    expect(r.status).not.toBe(415);
    expect(dbCalls.length).toBeGreaterThan(0); // the handler ran and went for the database
  });
});

// ── 6. Framing — the Console is never shown inside another site's page ──────────────────────────

describe("the Console refuses to be framed, on every response that can carry it", () => {
  const FRAME_DENIED = { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" };
  const framing = (r: Reply) => ({
    "x-frame-options": r.headers["x-frame-options"],
    "content-security-policy": r.headers["content-security-policy"],
  });
  const consoleGet = (p: string, extra: Record<string, string> = {}) =>
    send({ method: "GET", path: p, headers: { host: `localhost:${port}`, ...extra } });

  for (const [what, p, type] of [
    ["the index document", "/", "text/html"],
    ["a deep Console path (falls back to the index document)", "/sectors/health", "text/html"],
    ["a static asset", "/assets/app.js", "text/javascript"],
  ] as const) {
    it(`${what}: both framing refusals, on the 200 and on a 304 revalidation`, async () => {
      const r = await consoleGet(p);
      expect(r.status).toBe(200);
      expect(String(r.headers["content-type"])).toContain(type);
      expect(framing(r)).toEqual(FRAME_DENIED);
      const again = await consoleGet(p, { "if-none-match": String(r.headers.etag) });
      expect(again.status).toBe(304);
      expect(framing(again)).toEqual(FRAME_DENIED);
    });
  }

  it("a JSON answer, a 404 and a refusal carry them too (the gate sets them on every response)", async () => {
    const local = { host: `localhost:${port}` };
    const answers = [
      await send({ method: "GET", path: "/api/does-not-exist", headers: local }),
      await send({ method: "GET", path: "/assets/missing.js", headers: local }),
      await send({ method: "POST", path: "/api/agents", headers: { ...local, origin: "https://evil.example" } }),
      await send({ method: "GET", path: "/healthz", headers: local }),
    ];
    for (const r of answers) expect(framing(r)).toEqual(FRAME_DENIED);
  });

  it("a Console document another site loads into a frame or an embed is not sent at all", async () => {
    for (const dest of ["iframe", "frame", "embed", "object", "fencedframe"]) {
      for (const site of ["cross-site", "same-site"]) {
        for (const p of ["/", "/sectors/health"]) {
          const r = await consoleGet(p, { "sec-fetch-dest": dest, "sec-fetch-site": site, "sec-fetch-mode": "navigate" });
          expect([r.status, errorOf(r)], `${dest} ${site} ${p}`).toEqual([403, CROSS_SITE_REFUSAL]);
          expect(r.body).not.toContain("<title>Console</title>");
          expect(framing(r)).toEqual(FRAME_DENIED);
        }
      }
    }
  });

  it("a normal navigation still opens the Console: a link from another site, the provider's redirect, a typed address", async () => {
    const navigations: Record<string, string>[] = [
      { "sec-fetch-dest": "document", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      { "sec-fetch-dest": "document", "sec-fetch-site": "none", "sec-fetch-mode": "navigate" },
      { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" },
      // The Console's own origin is not refused by the server; DENY still stops the browser showing it.
      { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" },
      { "sec-fetch-dest": "script", "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors" },
      {},
    ];
    for (const facts of navigations) {
      const r = await consoleGet("/sources?credential_id=x&provider=google", facts);
      expect(r.status, JSON.stringify(facts)).toBe(200);
      expect(r.body).toContain("<title>Console</title>");
    }
  });
});

// ── 7. A path that is not valid percent-encoding — the guard first, then 400, never 500 ───────────

describe("a malformed path gets the guard's answer first and a 400, never a 500", () => {
  const attack = () => ({ host: `127.0.0.1:${port}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  const local = () => ({ host: `127.0.0.1:${port}` });

  for (const [method, p] of [
    ["PATCH", "/api/agents/%E0%A4%A"], // a guarded route
    ["DELETE", "/api/connectors/%ZZ"], // a guarded route
    ["POST", "/api/ingest/%"], // an exempt route: the exemption is not known until the path decodes
    ["GET", "/api/records/finance/%C0"], // an exempt (bearer) route
    ["GET", "http://["], // not a URL at all
  ] as const) {
    it(`${method} ${p}`, async () => {
      dbCalls.length = 0;
      const refused = await send({ method, path: p, headers: attack(), body: method === "GET" ? undefined : "{}" });
      expect([refused.status, errorOf(refused)]).toEqual([403, CROSS_SITE_REFUSAL]);
      const local400 = await send({ method, path: p, headers: { ...local(), "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
      expect([local400.status, errorOf(local400)]).toEqual([400, "malformed request path"]);
      expect(dbCalls).toEqual([]);
    });
  }
});
