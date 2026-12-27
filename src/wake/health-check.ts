// THE CHECK: it records the present word of every connection's health (ADR 0047 decision 5; design note
// docs/specs/when-a-source-goes-quiet.design.md, section 3), so that a state that begins by the clock alone is told
// without anyone reading, and a removal is told to an agent that was away.
//
// WHERE. A loop in every process, always on, whether or not any agent asked: a poll leaves nothing on the server,
// so a check that ran only for saved requests would never record a state for an agent that only polls.
//
// ONE AT A TIME. Each check is one transaction that first takes a try-lock living in that transaction
// (`pg_try_advisory_xact_lock`): taken, it goes on; not taken, another process is checking and this one skips. The
// lock ends with the transaction, so a process that dies mid-check holds nothing, and the next check in any process
// runs. Because one writer gives out places and commits before the next writer can start, a reader that sees a
// place has seen every place before it, and each change of word is written once, with one place.
//
// WHAT IT DOES. One statement reads every connector with its credential's Item standing, joined (full) with the
// stored rows, so a deleted connector's row is seen, and the database's own clock. Each connection's word is decided
// by `derive` (the one function, src/core/health-word.ts, over the facts of its row), on that clock. Only the words
// that changed are written, in one statement: a changed word gets a new place in the order and the database's time
// as its `since`. A connection first seen `delivering` or `removed` gets no place: it is never told. A deleted
// connector is `removed`; its row stays, and is deleted once it is older than the record's age bound and its
// connector row is gone, and the horizon of that row's own user and sector moves past its place.
//
// THE START HOLD. In the first minutes after its process starts, a check does not record a word that time alone can
// begin (`clockMayBegin`: stopped, quiet) unless that word is already recorded. After a long downtime every
// short-cadence connection is overdue at once, and that is Postern's own downtime, not a source's fault. Words that
// a write began (needs_person, paused, removed) and a return to `delivering` are recorded at once.
//
// AFTER A WAKE, A HOLD PER CONNECTION (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 8; review
// B1). A machine that slept is a process that did not run, and its network may take a moment to come back. A
// connection gets no word that time alone can begin until it has been heard since the wake: a success, or a failed
// attempt made at least WAKE_SETTLE_MS after the latest wake before it (src/sync/resume.ts; the scheduler makes that
// attempt). It is held at most WAKE_HOLD_MAX_MS after the FIRST wake it was not heard since (WakeMemory), so a
// machine that keeps waking cannot hide an outage. How a wake is seen, on macOS and on Linux, is src/sync/resume.ts;
// each round looks before it decides. A source that went down during the sleep is recorded at the first round after
// its fair attempt failed, about WAKE_SETTLE_MS plus the jitter plus one round after the wake.
//
// Started at boot in every process (src/index.ts), stopped at shutdown before the pool closes.
//
// BOUNDED ON THE SERVER. The transaction sets `idle_in_transaction_session_timeout` and `statement_timeout` for
// itself (CHECK_TRANSACTION_BOUND_MS), so a process that freezes while it holds the lock loses its session, and the
// lock with it, within that bound.
//
// COST. Idle: five statements (begin, the bound, the lock, the read, commit), about a millisecond for a hundred
// connections (the design note's probe). Nothing here calls out, and no transaction is held across anything slow.

import { pool } from "../db.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";
import { clockMayBegin, type HealthWord } from "../core/health-word.js";
import { connectionWordOf } from "../core/connection-word.js";
import { WAKE_HOLD_MAX_MS, WAKE_SETTLE_MS, resumeWatch, type ResumeWatch } from "../sync/resume.js";

/** How often a process checks. */
export const HEALTH_CHECK_MS = 30_000;
/** How long after its process starts a check holds back the words that time alone can begin. */
export const START_HOLD_MS = 2 * 60_000;
/** How often a process deletes the rows of removed connections past their bound. */
export const PRUNE_EVERY_MS = 10 * 60_000;
/** How long a removed connection's row stays: the record's age bound (ADR 0042). */
export const REMOVED_KEPT_DAYS = CHANGE_BOUNDS.maxAgeDays;

const LOCK = "health check";

/** A connector as the check reads it: the row, its credential's Item standing, and the database's clock. */
export interface HealthRow {
  id: string;
  user_id: string;
  sector: string;
  provider: string;
  status: string;
  last_synced_at: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
  failing_since: Date | null;
  sync_interval_sec: number | null;
  stream_state: string | null;
  stream_error: string | null;
  stream_changed_at: Date | null;
  unreadable_count: number | null;
  refused_at: Date | null;
  needs_person: boolean | null;
  activated_at: Date | null;
  item_status: string | null;
}

/** Decide one connection's word from its row, on the database's clock. Throws: that row is left as it is. */
export type DeriveWord = (row: HealthRow, now: Date) => HealthWord;

/** The production derive: the one word, by the same module that describe_context serves it with. */
export const deriveHealthWord: DeriveWord = (row, now) => connectionWordOf(row, now);

export interface CheckResult {
  /** This process held the lock and checked. */
  ran: boolean;
  /** Rows written: words that changed, and connections first seen. */
  written: number;
  /** Rows of removed connections deleted past their bound. */
  pruned: number;
}

/**
 * What the check knows of wakes, kept by the loop across rounds: when each wake was (the process's wall clock), and,
 * per connection, the first wake it has not been heard since (the database's clock). See AFTER A WAKE above.
 */
export class WakeMemory {
  /** Wall-clock ms of the wakes that can still hold something, oldest first. */
  readonly wakes: number[] = [];
  /** Connection id → the first wake (database clock) it has not been heard since. Kept until it is heard. */
  readonly anchors = new Map<string, number>();
  /** Wall-clock ms of the newest wake forgotten: a failure soon after it is still not a hearing. */
  private forgotten: number | null = null;

  noteWake(wallMs: number): void {
    this.wakes.push(wallMs);
  }

  /**
   * Is this connection's word for the worse held because of a wake? Called for every connection at every round:
   * it also keeps the connection's anchor. `dbNowMs` is the check's clock; the wakes are moved onto it by the
   * difference between the two clocks now.
   */
  holds(id: string, r: Pick<HealthRow, "last_synced_at" | "last_error_at">, dbNowMs: number, wallNowMs: number): boolean {
    const shift = dbNowMs - wallNowMs;
    // A wake older than the longest hold plus the settling time can decide nothing more.
    while (this.wakes.length > 0 && this.wakes[0] + shift < dbNowMs - WAKE_HOLD_MAX_MS - WAKE_SETTLE_MS) {
      this.forgotten = this.wakes.shift() as number;
    }
    const wakes = this.wakes.map((w) => w + shift);
    const forgotten = this.forgotten === null ? undefined : this.forgotten + shift;
    const at = (d: Date | string | null): number => (d == null ? -Infinity : new Date(d).getTime());
    const ok = at(r.last_synced_at);
    const fail = at(r.last_error_at);
    // A failure is a hearing only when its attempt came WAKE_SETTLE_MS after the latest wake before it.
    const before = wakes.filter((w) => w <= fail).at(-1) ?? (forgotten !== undefined && forgotten <= fail ? forgotten : undefined);
    const heard = Math.max(ok, before === undefined || fail >= before + WAKE_SETTLE_MS ? fail : -Infinity);
    let anchor = this.anchors.get(id);
    if (anchor !== undefined && heard >= anchor) {
      this.anchors.delete(id);
      anchor = undefined;
    }
    if (anchor === undefined) {
      anchor = wakes.find((w) => w > heard);
      if (anchor !== undefined) this.anchors.set(id, anchor);
    }
    return anchor !== undefined && dbNowMs < anchor + WAKE_HOLD_MAX_MS;
  }

  /** Forget the anchors of connections that are gone. */
  keepOnly(ids: Set<string>): void {
    for (const id of this.anchors.keys()) if (!ids.has(id)) this.anchors.delete(id);
  }
}

/**
 * The word to record for a connection, or null: nothing changed, or a word that time alone begins while it is held
 * (the start hold, or a wake). The one rule; checkHealth applies it, and a test that runs the loop applies it too.
 */
export function wordToRecord(recorded: HealthWord | null, word: HealthWord, held: boolean): HealthWord | null {
  if (word === recorded) return null;
  if (held && clockMayBegin(word)) return null;
  return word;
}

/** How long a check's transaction may last on the server, in all and idle, before the server ends it. */
export const CHECK_TRANSACTION_BOUND_MS = 10_000;
let transactionBoundMs = CHECK_TRANSACTION_BOUND_MS;
/** Test seam: a shorter bound (null: CHECK_TRANSACTION_BOUND_MS). */
export function __setCheckBoundForTests(ms: number | null): void {
  transactionBoundMs = ms ?? CHECK_TRANSACTION_BOUND_MS;
}

let beforeWrite: (() => Promise<void>) | null = null;
/** Test seam: run inside the check's transaction, after its read and before its write. */
export function __beforeHealthWriteForTests(f: typeof beforeWrite): void {
  beforeWrite = f;
}
let beforeCommit: (() => Promise<void>) | null = null;
/** Test seam: run inside the check's transaction, after its write and before its commit. */
export function __beforeHealthCommitForTests(f: typeof beforeCommit): void {
  beforeCommit = f;
}

interface Read extends HealthRow {
  db_now: Date;
  h_id: string | null;
  h_user: string | null;
  h_sector: string | null;
  h_word: HealthWord | null;
}

/**
 * One check, if this process gets the lock. `hold`: the process is in its start hold. `prune`: delete the rows
 * of removed connections past their bound in this check.
 */
export async function checkHealth(opts: {
  derive: DeriveWord;
  hold?: boolean;
  prune?: boolean;
  /** The loop's memory of wakes, and the process's wall clock now (AFTER A WAKE). */
  wake?: WakeMemory;
  wallNow?: number;
}): Promise<CheckResult> {
  const c = await pool.connect();
  // The server may end this session (the bound below): its error is answered at the next statement, never thrown
  // out of the process by an event that nobody listens to.
  const quiet = (): void => {};
  c.on("error", quiet);
  let failed: Error | undefined;
  try {
    await c.query("begin");
    // The transaction ends by itself on the server within a bound: a process that is frozen while it holds the
    // lock (a stdio process on a laptop that sleeps) cannot hold it longer, and the next check in any process runs.
    const bound = `${Math.max(1, Math.floor(transactionBoundMs))}ms`;
    await c.query(`select set_config('idle_in_transaction_session_timeout', $1, true), set_config('statement_timeout', $1, true)`, [bound]);
    const got = (await c.query<{ ok: boolean }>(`select pg_try_advisory_xact_lock(hashtext('postern'), hashtext($1)) as ok`, [LOCK])).rows[0].ok;
    if (!got) {
      await c.query("rollback");
      return { ran: false, written: 0, pruned: 0 };
    }
    const rows = (
      await c.query<Read>(
        `select now() as db_now,
                k.id, k.user_id, k.sector, k.provider, k.status, k.last_synced_at, k.last_error, k.last_error_at, k.failing_since,
                k.sync_interval_sec, k.stream_state, k.stream_error, k.stream_changed_at, k.unreadable_count,
                k.refused_at, k.needs_person, k.activated_at, k.item_status,
                h.connection_id as h_id, h.user_id as h_user, h.sector as h_sector, h.word as h_word
           from (select c.*, pc.item_status
                   from connectors c join provider_credentials pc on pc.id = c.credential_id) k
           full join connection_health h on h.connection_id = k.id`,
      )
    ).rows;
    const now = rows[0]?.db_now ?? (await c.query<{ now: Date }>(`select now()`)).rows[0].now;
    const wallNow = opts.wallNow ?? Date.now();
    opts.wake?.keepOnly(new Set(rows.filter((r) => r.id !== null).map((r) => r.id)));
    const ids: string[] = [];
    const users: string[] = [];
    const sectors: string[] = [];
    const words: string[] = [];
    const told: boolean[] = [];
    let faults = 0;
    for (const r of rows) {
      let word: HealthWord;
      let user: string;
      let sector: string;
      if (r.id === null) {
        // The connector row is gone: its connection was removed. Its row stays, as `removed`.
        if (r.h_word === "removed") continue;
        word = "removed";
        user = r.h_user as string;
        sector = r.h_sector as string;
      } else {
        try {
          word = opts.derive(r, now);
        } catch {
          faults++;
          continue; // this row is left as it is; the next check looks again
        }
        user = r.user_id;
        sector = r.sector;
      }
      const id = (r.id ?? r.h_id) as string;
      // The start hold (Postern's own downtime is not a source's fault), and the hold of a connection not yet heard
      // since a wake. The wake's memory is kept for every connection, whatever its word.
      const wakeHeld = r.id !== null && opts.wake !== undefined && opts.wake.holds(id, r, now.getTime(), wallNow);
      if (wordToRecord(r.h_word, word, opts.hold === true || wakeHeld) === null) continue;
      ids.push(id);
      users.push(user);
      sectors.push(sector);
      words.push(word);
      // A connection first seen calm, or first seen removed, is never told: it gets no place in the order.
      told.push(r.h_word !== null || (word !== "delivering" && word !== "removed"));
    }
    if (faults > 0) process.stderr.write(`[pci-gateway] health check: ${faults} connection(s) could not be judged this time; they are looked at again at the next check\n`);
    await beforeWrite?.();
    if (ids.length > 0) {
      await c.query(
        `insert into connection_health (connection_id, user_id, sector, word, since, place)
         select v.id, v.user_id, v.sector, v.word, $6::timestamptz, case when v.told then nextval('connection_health_place') end
           from unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::boolean[]) with ordinality as v(id, user_id, sector, word, told, n)
          order by v.n
         on conflict (connection_id) do update set word = excluded.word, since = excluded.since, place = excluded.place`,
        [ids, users, sectors, words, told, now],
      );
    }
    let pruned = 0;
    if (opts.prune) {
      // The horizon moves for that row's own user and sector only, so nothing that one user or sector removes can
      // make a position of another user, or of another sector, too old.
      const p = await c.query<{ n: number }>(
        `with gone as (
           delete from connection_health h
            where h.word = 'removed' and h.since < $1::timestamptz - make_interval(days => $2::int)
              and not exists (select 1 from connectors c where c.id = h.connection_id)
           returning h.user_id, h.sector, h.place)
         , moved as (
           insert into connection_health_horizons (user_id, sector, place)
           select user_id, sector, max(place) from gone where place is not null group by user_id, sector
           on conflict (user_id, sector) do update set place = greatest(connection_health_horizons.place, excluded.place)
           returning 1)
         select (select count(*) from gone)::int as n, (select count(*) from moved) as m`,
        [now, REMOVED_KEPT_DAYS],
      );
      pruned = p.rows[0].n;
    }
    await beforeCommit?.();
    await c.query("commit");
    return { ran: true, written: ids.length, pruned };
  } catch (e) {
    failed = e instanceof Error ? e : new Error(String(e));
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.off("error", quiet);
    c.release(failed); // a session the server ended is not given back to the pool
  }
}

/**
 * What one round of the loop does, at `nowMs` on a clock that never steps back: hold back the words that time
 * alone can begin while the process is in its start hold, and prune when the last prune is PRUNE_EVERY_MS old.
 */
export function roundOf(nowMs: number, startedMs: number, lastPruneMs: number, holdMs = START_HOLD_MS): { hold: boolean; prune: boolean } {
  return { hold: nowMs - startedMs < holdMs, prune: nowMs - lastPruneMs >= PRUNE_EVERY_MS };
}

/**
 * Start the loop: a check every HEALTH_CHECK_MS, the first one at once, held back for START_HOLD_MS after this
 * start, each connection held after a wake as above, and the prune at most every PRUNE_EVERY_MS. Best-effort like
 * the scheduler: a fault is logged in a category and the loop goes on. The returned stop waits for the check in hand
 * to finish.
 */
export function startHealthCheck(
  opts: { derive?: DeriveWord; everyMs?: number; holdMs?: number; resume?: ResumeWatch; check?: typeof checkHealth } = {},
): () => Promise<void> {
  const derive = opts.derive ?? deriveHealthWord;
  const everyMs = opts.everyMs ?? HEALTH_CHECK_MS;
  const holdMs = opts.holdMs ?? START_HOLD_MS;
  const resume = opts.resume ?? resumeWatch();
  const check = opts.check ?? checkHealth;
  /** The start hold counts from the start; a wake holds per connection (WakeMemory). */
  const holdFrom = performance.now();
  const wake = new WakeMemory();
  const offResume = resume.onResume(() => wake.noteWake(Date.now()));
  let lastPrune = -Infinity;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  const once = () => {
    timer = undefined;
    if (stopped) return;
    resume.check(); // before the round decides: the first round after a wake knows of it
    const t = performance.now();
    const { hold, prune } = roundOf(t, holdFrom, lastPrune, holdMs);
    running = check({ derive, hold, prune, wake, wallNow: Date.now() })
      .then((r) => {
        if (r.ran && prune) lastPrune = t;
      })
      .catch(() => process.stderr.write("[pci-gateway] health check: the check failed this time; it runs again\n"))
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(once, everyMs);
        timer.unref?.();
      });
  };
  timer = setTimeout(once, 0);
  timer.unref?.();
  return async () => {
    stopped = true;
    offResume();
    if (timer) clearTimeout(timer);
    await running;
  };
}
