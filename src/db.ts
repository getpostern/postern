import pg from "pg";
import { config } from "./config.js";

/**
 * Tuning for the one process-wide pool, separated from the DSN so a test can read it without ever
 * touching the credential-bearing connection string.
 *
 * KEEP ONE CONNECTION WARM. This used to be `max: 10, idleTimeoutMillis: 10_000` and no `min`, which
 * meant pg-pool reaped the LAST idle client ten seconds after it was released (pg-pool 3.14
 * index.js: `_isAboveMin()` is `clients.length > min`, and `min` defaults to 0, so every client is
 * always "above min" and always gets an idle timer). Nothing this gateway does on its own keeps a
 * connection inside that window — the Console's freshness poll is 15 s and the sync scheduler's scan
 * is 60 s — so on an idle single-user box essentially every agent read after a quiet moment paid a
 * fresh TCP connect + a SCRAM-SHA-256 handshake (PBKDF2, 4096 iterations, both sides — postgres:16
 * defaults to scram) + a backend fork BEFORE the first byte of its SQL was planned. Measured against
 * the compose Postgres: 2.6–4 ms of setup in front of the 0.33 ms query it preceded. That is the
 * single largest term in a cached read for a loopback or tailnet agent, and it sits directly under
 * the product's "reads from local cache in ms" claim. (Behind claude.ai's WAN hop the Funnel RTT
 * hides it — which is exactly why it survived this long.)
 *
 * `min: 1` is what fixes it: pg-pool only schedules the idle reaper while `_isAboveMin()` holds, so
 * the last client is kept and the next read finds a live backend. `min` does NOT pre-open anything —
 * pg-pool never eagerly fills to `min` — so boot is unchanged and a process that never queries never
 * connects. The raised `idleTimeoutMillis` covers the clients ABOVE min: a burst that opens four
 * connections should not have three of them thrown away ten seconds later, because the next burst is
 * usually seconds behind. Do NOT express this as `idleTimeoutMillis: 0`; that disables reaping
 * entirely and lets a burst pin `max` connections open forever.
 *
 * `keepAlive` is the price of holding a socket open for minutes-to-forever: without it, a NAT,
 * conntrack or Docker idle timer can drop the connection silently, and the next query then blocks on
 * TCP retransmits (minutes) instead of failing. TCP keepalive probes turn that into a prompt reset,
 * which the pool's `error` handler below already absorbs — the pool drops the dead client and the
 * next query opens a fresh one.
 *
 * TRAP: with `min: 1` an idle client holds a REF'D socket, so a process that queries and then just
 * falls off the end of main() will NOT exit on its own — it must call `closePool()`. The gateway
 * does (src/index.ts shutdown), `rotate` ends with `process.exit`, and the migrator opens its own
 * `pg.Client` rather than this pool, so every shipped entry point is covered. A new script that
 * imports this pool must close it.
 */
export const POOL_TUNING: pg.PoolConfig = {
  // The audit flusher holds at most one connection and reads are short, so a small cap is right for
  // a single-user box — unchanged, and deliberately so: the measured problem was cold connects, not
  // contention.
  max: 10,
  // Never reap the last connection — see above.
  min: 1,
  // Clients above `min` survive a quiet gap between bursts instead of being rebuilt every 10 s.
  idleTimeoutMillis: 5 * 60_000,
  // Bounded connect wait so awaitDbReady fails fast per attempt instead of hanging on a dead DB.
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 30_000,
};

/**
 * EVERY SESSION OF THE GATEWAY RUNS ON UTC (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 9).
 * The bundled database and the image's run on UTC; a person's own Postgres may not. In a session on another
 * zone the same SQL gives other values: the record of changes stores `to_jsonb(timestamptz)`, which is text in
 * the session's offset ("…T05:30:00+05:30"), and `+ interval '1 day'` across a change of daylight saving is 23
 * or 25 hours (the wake-up day budget, a grant's expiry, the first-load window).
 *
 * A `SET`, not the `options` startup parameter: a pooler such as PgBouncer refuses `options` (a person's own
 * setup would stop connecting) and keeps a `SET` of TimeZone with the client. It runs in pg-pool's `verify`
 * step, which a new client passes BEFORE the pool hands it to its first query: nothing runs before it, nothing
 * runs beside it (a query queued beside another is deprecated in pg 8), and a session that cannot be put on
 * UTC is not used: its query fails. src/db.zone.db.test.ts goes red when this breaks.
 */
export const SESSION_ON_UTC = "set time zone 'UTC'";

/** pg-pool's `verify` (pg-pool 3, index.js `_acquireClient`): put a new session on UTC before its first use. */
export function verifyOnUtc(client: pg.PoolClient, done: (err?: Error) => void): void {
  client.query(SESSION_ON_UTC).then(
    () => done(),
    (err: unknown) => done(err instanceof Error ? err : new Error(String(err))),
  );
}

// The one process-wide pool.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ...POOL_TUNING,
  verify: verifyOnUtc,
} as pg.PoolConfig);

// An idle client can emit 'error' asynchronously (DB restart, network blip, server-side disconnect).
// Without a listener Node treats a pool 'error' as an UNHANDLED error event and CRASHES the process.
// Swallow it (stderr only, never the message verbatim past errno/text — pg errors carry no secret) so
// a transient DB hiccup degrades gracefully instead of taking the gateway down.
pool.on("error", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[pci-gateway] db pool error (ignored, pool self-heals): ${msg}\n`);
});

let poolClosed = false;

/** Replace `//user:pass@` in any string with `//***:***@`. DATABASE_URL carries the password, and a
 *  boot diagnostic that echoes a driver error verbatim is how it ends up in a log aggregator. */
function scrubCredentials(s: string): string {
  return s.replace(/\/\/[^/@\s]*:[^/@\s]*@/g, "//***:***@");
}

/** The DB target as `host:port` for log lines — never the URL, which carries the password. */
function dbTargetLabel(): string {
  try {
    const u = new URL(config.databaseUrl);
    return `${u.hostname || "?"}:${u.port || "5432"}`;
  } catch {
    // An unparseable DATABASE_URL is itself a common cause of the wait (a password containing `/`
    // or `@` produces exactly this), so say so rather than printing the value.
    return "the configured database (DATABASE_URL does not parse as a URL)";
  }
}

/** Log the first failed attempt, then every 5th — enough to show progress, never a per-retry flood. */
const WAIT_LOG_EVERY = 5;

/**
 * Block until the DB accepts a `select 1`, retrying with capped exponential backoff. Lets the app
 * tolerate a DB that is still coming up (compose `depends_on` gates on the db healthcheck, but a
 * fresh volume + first-boot init can still race the app). Throws after `tries` exhausted so boot
 * fails closed rather than serving against a dead DB.
 *
 * It SAYS SO while it waits. At the defaults this loop can run for about two and a half minutes, and
 * it used to do that in complete silence: no output, no listening port, nothing to distinguish "the
 * database is 3 seconds from ready" from "the hostname is wrong and this will never work". The
 * container entrypoint used to fail loudly on the first connection error instead — worse behaviour
 * (it could not survive a race the server survives) but louder, so removing it must not also remove
 * the only signal. One line per five attempts, carrying the target and the driver's own reason,
 * credential-scrubbed.
 */
export async function awaitDbReady(opts?: { tries?: number; baseMs?: number }): Promise<void> {
  const tries = opts?.tries ?? 30;
  const baseMs = opts?.baseMs ?? 250;
  const capMs = 5_000;
  let lastErr: unknown;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      await pool.query("select 1");
      return;
    } catch (err) {
      lastErr = err;
      if (attempt === tries - 1) break;
      if (attempt === 0 || (attempt + 1) % WAIT_LOG_EVERY === 0) {
        const why = scrubCredentials(err instanceof Error ? err.message : String(err));
        process.stderr.write(
          `[pci-gateway] waiting for the database at ${dbTargetLabel()} ` +
            `(attempt ${attempt + 1}/${tries}): ${why}\n`,
        );
      }
      const delay = Math.min(baseMs * 2 ** attempt, capMs);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  const msg = scrubCredentials(lastErr instanceof Error ? lastErr.message : String(lastErr));
  throw new Error(`database not ready after ${tries} attempts: ${msg}`);
}

/** Close the pool (graceful shutdown). Idempotent — a second call is a no-op. */
export async function closePool(): Promise<void> {
  if (poolClosed) return;
  poolClosed = true;
  await pool.end();
}
