// The record of this process's own edges (src/gateway/listeners.ts), and the unit pin of the edges' default
// bind (docs/specs/an-agent-on-the-same-machine-is-told.design.md §7, test 13): with no host given, the REST
// edge and the agent edge listen on 127.0.0.1, as the operating system reports the bound address. The release
// proof checks the same from the network (scripts/release-proof/prove.mjs); this one fails in the unit suite.
//
// Mutations, each turns a test here red: a default of "::1" for either edge (a test must never widen a bind,
// so the mutation does not use 0.0.0.0); record the configured host and not the bound address; never forget
// a closed edge; drop the record from startRestEdge, startRestServer or startHttpEdge.

import { describe, it, expect, afterEach } from "vitest";
import { createServer } from "node:net";
import { startRestEdge } from "../bootstrap.js";
import { startRestServer } from "../rest/index.js";
import { startHttpEdge } from "../mcp/http.js";
import { ownListeners } from "./listeners.js";

const saved = { port: process.env.REST_PORT, host: process.env.REST_HOST };
afterEach(() => {
  if (saved.port === undefined) delete process.env.REST_PORT;
  else process.env.REST_PORT = saved.port;
  if (saved.host === undefined) delete process.env.REST_HOST;
  else process.env.REST_HOST = saved.host;
});

/** A free high port on loopback (bound and released). */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const has = (port: number) => ownListeners().filter((l) => l.port === port);

describe("the edges of this process, as bound", () => {
  it("the REST edge with no REST_HOST listens on 127.0.0.1, is recorded so, and is forgotten when it closes", async () => {
    const port = await freePort();
    process.env.REST_PORT = String(port);
    delete process.env.REST_HOST;
    const edge = startRestEdge();
    expect(edge).not.toBeNull();
    expect(await edge!.ready).toBe(true);
    expect(has(port)).toEqual([{ address: "127.0.0.1", port }]);
    await edge!.close();
    expect(has(port)).toEqual([]);
  });

  it("the agent edge with no host listens on 127.0.0.1, is recorded so, and is forgotten when it closes", async () => {
    const edge = startHttpEdge({ port: 0, audit: () => {}, bridge: null });
    for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const port = edge.port;
    expect(port).toBeGreaterThan(0);
    expect(has(port)).toEqual([{ address: "127.0.0.1", port }]);
    await edge.close();
    expect(has(port)).toEqual([]);
  });

  it("the REST server records the address the system bound, not the name it was given", async () => {
    const port = await freePort();
    const server = startRestServer({ host: "localhost", port });
    for (let i = 0; i < 200 && has(port).length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const got = has(port);
    expect(got).toHaveLength(1);
    expect(["127.0.0.1", "::1"]).toContain(got[0].address); // a number, never "localhost"
    await server.close();
    expect(has(port)).toEqual([]);
  });
});
