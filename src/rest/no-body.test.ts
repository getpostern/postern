// A route that reads no request body refuses a request that carries one, before it acts
// (docs/specs/an-agent-on-the-same-machine-is-told.design.md §9; RouteOptions.readsBody and refuseBody in
// router.ts). DB-free: the refusal comes before any handler, so no handler runs here.
//
// The rule: no body, or exactly the two bytes `{}`, passes (the Console sends none; the release proof and the
// agent guide send `{}`); anything else is a 400 with one fixed sentence. Postern's own sender never sends
// either form (src/wake/sender.ts), so its callback is refused here even through a proxy that strips its mark.
//
// Mutations, each turns a test here red: remove the refuseBody call from the REST dispatch; let refuseBody
// accept any short body, or whitespace around `{}`; drop the guard that makes readJson refuse a request whose
// route declared no body.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRestApp, type RestApp } from "./index.js";
import { BODY_NOT_TAKEN, readJson, refuseBody } from "./router.js";

type Reply = { status: number; body: string };

function send(
  port: number,
  method: string,
  path: string,
  body: string | null,
  chunked = false,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `localhost:${port}`, "content-type": "application/json" };
    // Framed explicitly, for every method: Node's client sends a GET's or a DELETE's body unframed unless told.
    if (body !== null) {
      if (chunked) headers["transfer-encoding"] = "chunked";
      else headers["content-length"] = String(Buffer.byteLength(body));
    }
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, setHost: false }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const REFUSED: Reply = { status: 400, body: JSON.stringify({ error: BODY_NOT_TAKEN }) };
/** What Postern's own sender posts, and other bodies a route that reads none must refuse. */
const BODIES: [string, string, boolean][] = [
  ["the sender's verification", '{"type":"verification","challenge":"invented-challenge"}', false],
  ["the same, chunked", '{"type":"verification","challenge":"invented-challenge"}', true],
  ["{} with a space inside", "{ }", false],
  ["{} with a line break after", "{}\n", false],
  ["an array", "[]", false],
  ["null", "null", false],
  ["one byte", "x", false],
];

describe("every route that reads no body refuses one, before it acts", () => {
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

  it("walks the route table: each route that declares no body, with each body", async () => {
    const quiet = app.routes.filter((r) => !r.readsBody);
    // The five routes a stripped callback once drove are among them, and so is every GET and DELETE.
    for (const p of [
      "/api/agents/:agentId/revoke",
      "/api/connectors/:connectionId/webhook",
      "/api/connectors/:connectionId/pause",
      "/api/connectors/:connectionId/sync",
      "/api/credentials/:credentialId/revoke",
    ]) {
      expect(
        quiet.some((r) => r.method === "POST" && r.pattern === p),
        p,
      ).toBe(true);
    }
    expect(quiet.length).toBeGreaterThan(30);
    for (const route of quiet) {
      const path = route.pattern.replace(/:(\w+)/g, "x");
      for (const [what, body, chunked] of BODIES) {
        expect(
          await send(port, route.method, path, body, chunked),
          `${route.method} ${route.pattern}: ${what}`,
        ).toEqual(REFUSED);
      }
    }
  });
});

describe("refuseBody: no body or exactly {}, nothing else; and a route cannot read a body it did not declare", () => {
  let server: Server;
  let port = 0;
  let after: (req: IncomingMessage) => Promise<unknown> = async () => undefined;
  beforeAll(async () => {
    server = createServer((req, res) => {
      void refuseBody(req)
        .then(() => after(req))
        .then(
          () => res.writeHead(204).end(),
          (e: Error) => res.writeHead(e.name === "BodyNotTakenError" ? 400 : 500).end(e.message),
        );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("passes no body, an empty body and exactly {} (also chunked); refuses the rest, a large body too", async () => {
    after = async () => undefined;
    expect((await send(port, "POST", "/", null)).status).toBe(204);
    expect((await send(port, "POST", "/", "")).status).toBe(204);
    expect((await send(port, "POST", "/", "{}")).status).toBe(204);
    expect((await send(port, "POST", "/", "{}", true)).status).toBe(204);
    for (const [what, body, chunked] of BODIES)
      expect((await send(port, "POST", "/", body, chunked)).status, what).toBe(400);
    expect(await send(port, "POST", "/", "y".repeat(2 * 1024 * 1024))).toEqual({
      status: 400,
      body: BODY_NOT_TAKEN,
    });
  });

  it("readJson on a request whose route declared no body is an internal error, not a read", async () => {
    after = (req) => readJson(req);
    const r = await send(port, "POST", "/", "{}");
    expect(r.status).toBe(500);
    expect(r.body).toMatch(/did not declare/);
  });
});
