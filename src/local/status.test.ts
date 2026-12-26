import { describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import { healthz } from "./status.js";
import { locatePrograms } from "./programs.js";
import { resolveHome, LocalRefusal } from "./home.js";

function serve(status: number, body: string): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as { port: number }).port }),
    ),
  );
}

describe("healthy means Postern said so, not that something answered 200", () => {
  it("a 200 that is not {status: ok} is not healthy", async () => {
    for (const [status, body, want] of [
      [200, '{"status":"ok"}', true],
      [200, '{"status":"nope"}', false],
      [200, "<html>someone else's server</html>", false],
      [503, '{"status":"unavailable"}', false],
    ] as const) {
      const { server, port } = await serve(status, body);
      try {
        expect(await healthz(port)).toBe(want);
      } finally {
        await new Promise((r) => server.close(r));
      }
    }
  });
});

describe("missing database programs read as that, not as a crash (acceptance 19)", () => {
  it("says the platform package is not installed, and names what works", async () => {
    const facts = {
      platform: "linux" as const,
      arch: "x64",
      uid: 1000,
      glibc: "2.36",
      nodeVersion: "22.12.0",
    };
    const p = locatePrograms(facts, resolveHome({ home: "/srv/h" }), () =>
      Promise.reject(new Error("not found")),
    );
    await expect(p).rejects.toThrow(LocalRefusal);
    await expect(p).rejects.toThrow(
      /@embedded-postgres\/linux-x64.*not installed.*your own Postgres \(DATABASE_URL in settings\.env\)/s,
    );
    // MUTATION: send the person to the container image, which is no longer published → red.
    await expect(p).rejects.not.toThrow(/image|container|docker/i);
  });
});
