// A database driver's message raised INSIDE a sync never reaches the agent through fetch_live's errors[]
// (small-debts item 3, review B3) — DB-free: the pool fails only for the sync's own credential load, as a
// driver does; the REAL core, runner and stdio edge run above it. All values are invented.

import { it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";

const FAKE_HOST = "db-7.internal.invalid";
const DRIVER = `connect ECONNREFUSED ${FAKE_HOST}:6543 at /srv/postern/node_modules/pg/lib/client.js:132`;
const ROW = {
  id: "00000000-0000-0000-0000-0000000f0001", provider: "plaid", sector: "finance", status: "active", last_synced_at: null,
  last_error: null, last_error_at: null, sync_interval_sec: null, stream_state: null, stream_error: null, stream_changed_at: null, unreadable_count: null,
};
vi.mock("../db.js", () => {
  const q = async (sql: string) => {
    if (/join provider_credentials pc/.test(sql)) throw Object.assign(new Error(DRIVER), { code: "ECONNREFUSED" });
    if (/from connectors c\s+where c\.user_id = \$1 and c\.sector = \$2 and c\.status = 'active'/.test(sql)) return { rows: [ROW], rowCount: 1 };
    if (/select status from connectors where id/.test(sql)) return { rows: [{ status: "active" }], rowCount: 1 };
    if (/count\(|max\(/.test(sql)) return { rows: [{ n: 0, ts: null }], rowCount: 1 };
    if (/where c\.id = any\(\$1\)/.test(sql)) return { rows: [ROW], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  return { pool: { query: q, connect: async () => ({ query: q, release: () => {} }) } };
});
vi.mock("../audit/index.js", async (o) => ({ ...(await o<typeof import("../audit/index.js")>()), audit: () => {} }));

// Mutation: the runner records the thrown message as it is (before review B3) → the host reaches errors[].
it("fetch_live's errors[] carries the fixed sentence, never the driver's text", async () => {
  const { registerConnector } = await import("../sync/index.js");
  const { INTERNAL_ERROR_MESSAGE } = await import("../core/errors.js");
  registerConnector({
    provider: "plaid", sector: "finance", objectType: "transaction",
    policy: { mode: "poll", defaultIntervalSec: 600, freshnessToleranceSec: 600, supportsIncremental: true },
    actions: [], async *sync() {}, normalize: (r: { externalId: string }) => ({ source_object_id: r.externalId }),
    strongKeys: () => ({}), execute: async () => ({ ok: true }),
  } as never);
  const logged: string[] = [];
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((c: unknown, ...r: unknown[]) => {
    if (String(c).startsWith("[pci-gateway] internal error")) {
      logged.push(String(c));
      return true;
    }
    return (real as (...a: unknown[]) => boolean)(c, ...r);
  }) as typeof process.stderr.write;
  try {
    const { startStdioEdge } = await import("./stdio.js");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => void (out += c.toString("utf8")));
    const stdio = await startStdioEdge({ stdin, stdout });
    const send = (m: unknown) => stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "s", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "fetch_live", arguments: { sector: "finance" } } });
    for (let i = 0; i < 2000 && !out.includes('"id":7'); i++) await new Promise((r) => setTimeout(r, 10));
    const line = out.split("\n").find((l) => l.includes('"id":7'))!;
    const result = JSON.parse(JSON.parse(line).result.content[0].text) as { synced: boolean; errors?: string[] };
    expect(result.synced).toBe(false);
    expect(result.errors).toEqual([INTERNAL_ERROR_MESSAGE]);
    for (const part of [FAKE_HOST, "6543", "/srv/postern", "node_modules", "ECONNREFUSED"]) expect(line, part).not.toContain(part);
    expect(logged.join("")).toContain(FAKE_HOST); // the detail is in the log
    stdin.end();
    await stdio.close();
  } finally {
    process.stderr.write = real;
  }
}, 30_000);
