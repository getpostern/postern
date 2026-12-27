// The callback mark at the first act of both edges (docs/specs/an-agent-on-the-same-machine-is-told.design.md
// §4), DB-free: every route of the REST app's own table, every path of the agent edge with the bridge on, and
// paths that match no route, each sent once with each part of the mark alone. The answer is the one refusal,
// before anything else reads the request. Controls show that an unmarked request reaches the routes.
//
// Mutations, each turns a test here red: move the REST check below the early return for routes that name their
// own gate (bearer, push secret, OAuth callback, health probe); remove the agent edge's check, or move it below
// the bridge's routes; refuse on the user agent only, or on the headers only.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRestApp, type RestApp } from "../rest/index.js";
import { startHttpEdge } from "../mcp/http.js";
import type { BridgePool } from "../mcp/oauth-bridge.js";
import {
  CALLBACK_HEADERS,
  CALLBACK_REFUSAL,
  CALLBACK_USER_AGENT,
  carriesCallbackMark,
} from "./callback-mark.js";

/** Every part of the mark, alone. */
const PARTS: [string, Record<string, string>][] = [
  ["the user agent", { "user-agent": CALLBACK_USER_AGENT }],
  [
    "the user agent behind a proxy that adds to it",
    { "user-agent": `${CALLBACK_USER_AGENT} via-invented-proxy/1.0` },
  ],
  ...CALLBACK_HEADERS.map((h): [string, Record<string, string>] => [h, { [h]: "msg_invented" }]),
];

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const h: Record<string, string> = { host: `127.0.0.1:${port}`, ...headers };
    if (body !== undefined) {
      h["content-type"] = "application/json";
      h["content-length"] = String(Buffer.byteLength(body));
    }
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: h, setHost: false }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const REFUSED = { status: 403, body: JSON.stringify({ error: CALLBACK_REFUSAL }) };

describe("carriesCallbackMark", () => {
  it("any part of the mark, in any case, and nothing else", () => {
    for (const [what, h] of PARTS) expect(carriesCallbackMark(h), what).toBe(true);
    expect(carriesCallbackMark({ "user-agent": "postern-callback" })).toBe(true);
    expect(carriesCallbackMark({ "webhook-id": "" })).toBe(true); // present, even empty
    for (const ua of [
      "Mozilla/5.0 (invented)",
      "curl/8.7.1",
      "node",
      "Health Export/1.0",
      "claude-user (invented)",
    ]) {
      expect(
        carriesCallbackMark({
          "user-agent": ua,
          authorization: "Bearer invented",
          "x-pci-webhook-secret": "invented",
        }),
        ua,
      ).toBe(false);
    }
    expect(carriesCallbackMark({})).toBe(false);
  });
});

describe("the REST app refuses a marked request first, on every route", () => {
  let app: RestApp;
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    app = createRestApp({ staticDir: "/nonexistent-console" });
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("every route of its own table, and paths that match none, with each part of the mark alone", async () => {
    const fill = (pattern: string) => pattern.replace(/:(\w+)/g, "x");
    const targets: [string, string][] = [
      ...app.routes.map((r): [string, string] => [r.method, fill(r.pattern)]),
      ["GET", "/"],
      ["GET", "/sources"],
      ["POST", "/api/no-such-route"],
      ["GET", "/api/%zz"],
      ["PUT", "/api/agents"],
    ];
    expect(app.routes.length).toBeGreaterThan(50);
    // The routes that name their own gate are in the walk: they are the ones a careless check would miss.
    expect(app.routes.filter((r) => r.crossSiteAllowed !== null).length).toBeGreaterThan(6);
    for (const [method, path] of targets) {
      for (const [what, h] of PARTS) {
        const body = method === "GET" ? undefined : '{"type":"verification","challenge":"invented"}';
        expect(await send(port, method, path, h, body), `${method} ${path}: ${what}`).toEqual(REFUSED);
      }
    }
  });

  it("control: the same requests without the mark reach the routes", async () => {
    expect((await send(port, "GET", "/api/no-such-route", { "user-agent": "curl/8.7.1" })).status).toBe(404);
    expect((await send(port, "POST", "/api/query", {}, "{}")).status).toBe(401); // the bearer's own gate
    expect(
      (await send(port, "POST", "/api/ingest/x", { "x-pci-webhook-secret": "invented" }, "{}")).status,
    ).toBe(401);
  });
});

describe("the agent edge refuses a marked request first, on every path", () => {
  const stubPool: BridgePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
  };
  let edge: ReturnType<typeof startHttpEdge>;
  beforeAll(async () => {
    edge = startHttpEdge({
      port: 0,
      audit: () => {},
      bridge: { publicUrl: "https://gate.example.test" },
      bridgeDeps: { pool: stubPool },
    });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
  });
  afterAll(async () => {
    await edge.close();
  });

  it("the agent route, the bridge's routes and an unknown path, with each part of the mark alone", async () => {
    const targets: [string, string][] = [
      ["POST", "/mcp"],
      ["GET", "/mcp"],
      ["DELETE", "/mcp"],
      ["GET", "/.well-known/oauth-protected-resource"],
      ["GET", "/.well-known/oauth-authorization-server"],
      ["POST", "/register"],
      ["GET", "/authorize"],
      ["POST", "/authorize"],
      ["POST", "/token"],
      ["POST", "/no-such-path"],
    ];
    for (const [method, path] of targets) {
      for (const [what, h] of PARTS) {
        const body = method === "POST" ? '{"type":"verification","challenge":"invented"}' : undefined;
        expect(await send(edge.port, method, path, h, body), `${method} ${path}: ${what}`).toEqual(REFUSED);
      }
    }
  });

  it("control: without the mark, the routes answer as they always did", async () => {
    expect((await send(edge.port, "POST", "/mcp", {}, '{"type":"verification"}')).status).toBe(400);
    expect((await send(edge.port, "GET", "/.well-known/oauth-authorization-server", {})).status).toBe(200);
    expect((await send(edge.port, "POST", "/register", {}, "{}")).status).toBe(400);
  });
});
