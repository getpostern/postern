// A commit that was acknowledged survives a power cut on macOS, as far as the system allows it
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 10, acceptance 11). The bundled server,
// started for real on a throwaway home, says which way it flushes its write-ahead log.
//
// MUTATION: remove the `wal_sync_method=fsync_writethrough` argument in cluster.ts (BundledServer.args) → the
// macOS case goes red. On Linux the server keeps Postgres's default, and the Linux case holds that.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHome, resolveHome } from "./home.js";
import { BundledServer, clientFor, createDataDir, ensurePassword } from "./cluster.js";
import { locatePrograms } from "./programs.js";
import { platformFacts } from "./preflight.js";
import { segmentGuard } from "./segments.fixtures.js";
import type { PosternHome } from "./seams.js";

const PKG = `@embedded-postgres/${process.platform}-${process.arch}`;
let present = true;
try {
  await import(PKG);
} catch {
  present = false;
}
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!present && process.env.CI) {
  throw new Error(
    `${PKG} is not installed: in CI the durability case must run, not skip (npm ci installs it).`,
  );
}

describe.skipIf(!present || isRoot)("the bundled server's write-ahead log on this system", () => {
  let base: string;
  let home: PosternHome;
  let server: BundledServer | null = null;
  let guard: ReturnType<typeof segmentGuard> | null = null;

  beforeAll(async () => {
    guard = segmentGuard();
    base = realpathSync(mkdtempSync(path.join(process.env.POSTERN_TEST_HOME_BASE || tmpdir(), "owch-wal-")));
    home = resolveHome({ home: path.join(base, "h") });
    ensureHome(home);
    const programs = await locatePrograms(platformFacts(), home);
    await createDataDir(programs, home, home.dataDir);
    server = new BundledServer(programs, home, home.dataDir, ensurePassword(home));
    await server.start();
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
    await guard?.finish();
    if (base) rmSync(base, { recursive: true, force: true });
  }, 120_000);

  it("flushes through the drive's cache on macOS, and keeps the default elsewhere", async () => {
    const c = clientFor(home, ensurePassword(home), "postgres");
    await c.connect();
    try {
      const r = await c.query<{ m: string; f: string }>(
        "select current_setting('wal_sync_method') as m, current_setting('fsync') as f",
      );
      expect(r.rows[0].f).toBe("on");
      if (process.platform === "darwin") expect(r.rows[0].m).toBe("fsync_writethrough");
      else expect(r.rows[0].m).not.toBe("fsync_writethrough");
    } finally {
      await c.end();
    }
  });
});
