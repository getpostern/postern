// THE ONE WORD of a connection's health that an agent is told (ADR 0047; plan docs/specs/when-a-source-goes-quiet.md;
// design note docs/specs/when-a-source-goes-quiet.design.md, section 2). Decided here and nowhere else: the check
// that records each connection's word, every wake-up and `describe_context` read this function.
//
// The freshness tuple (src/core/freshness.ts) says how a connection is doing, for a person who looks. Its words
// do not map onto news: `stale` is both a late tick (calm) and an overdue schedule (loud), `syncing` and `error`
// each mean two things. So an agent is told one of six words of its own, decided from a narrow set of facts
// (`HealthFacts`): what the tuple says (calm, loud, or the person must act) and since when, the bound a loud
// failure must last, the stream's facts, a finance connection's standing (`financeHealth`), and the person's last
// act. The adapter from a connector row and its tuple to these facts is the one other piece; it lives beside this.
//
// Calm is the default. A fault is told only once it has lasted its dwell. The person's acts are states, never
// faults: a pause and a removal are told at once, and after a resume or a reconnect the word stays calm until the
// connection's first run after that act ends, within a bound.
//
// Pure and DB-free: `now` is the caller's (the database's clock, in every reader).

import { financeHealth, pollAlarmGraceMs, STREAM_DWELL_MS, type FinanceHealth, type Freshness } from "./freshness.js";

export { STREAM_DWELL_MS };

/**
 * A finance connection's standing for the word: `financeHealth` over its Item alone. The row's own status is
 * left out on purpose (passed as 'active', calm, and not needing the person), because a failed run is the tuple's
 * to judge (loud, or the person must act), never the Item's. So:
 * `action_required` (a login or consent to renew, a consent that ends within days) and `error` (a dead Item: a
 * fresh link; or an Item that Postern removed at Plaid) for Plaid; `ok` or `unknown` otherwise.
 */
export function itemStanding(provider: string, itemStatus: string | null): FinanceHealth {
  return financeHealth({ provider, status: "active", itemStatus, alarm: false, needsPerson: false });
}

/** The six words, in one closed list (ADR 0047 decision 1). Order is not meaning. */
export const HEALTH_WORDS = ["delivering", "quiet", "stopped", "needs_person", "paused", "removed"] as const;
export type HealthWord = (typeof HEALTH_WORDS)[number];

/** The only calm word: every other word is news when a connection enters it. */
export const CALM_WORD: HealthWord = "delivering";

/** Why a connection is loud: a run that failed, the clock alone (an overdue poll, a silent stream), or its socket. */
export type LoudBy = "failure" | "clock" | "stream";

/** The facts the word is decided from. Each one is read from the row or the tuple by the adapter, never guessed. */
export interface HealthFacts {
  /** The connection is gone: its connector row was deleted, or its credential revoked (`status = 'revoked'`). */
  removed: boolean;
  /** The person paused it (`status = 'paused'`). */
  paused: boolean;
  /** What the freshness tuple says: calm; loud (it carries a complaint, and Postern tries again); or the person must act. */
  tone: "calm" | "loud" | "person";
  /** Why the tuple is loud, and since when: the start of the present run of failures, the start of the stream's state. */
  loud: { by: LoudBy; since: Date | null } | null;
  /** How long a loud failure must last before it is told: the bound after which the tuple itself stops being calm. */
  failureBoundMs: number | null;
  /** A connection whose device sends when it wants, silent past its threshold: `quiet`, never `stopped`. */
  silent: boolean;
  /** A finance connection's standing, from `financeHealth` over its Item alone (the row's own status left out). */
  finance: FinanceHealth | null;
}

/** A loud condition has lasted its dwell. A since that is not known is told: a fault is never hidden for it. */
function lasted(since: Date | null, dwellMs: number | null, now: Date): boolean {
  if (since === null || dwellMs === null) return true;
  return now.getTime() - since.getTime() >= dwellMs;
}

/**
 * The one word. The first rule that applies wins:
 *  1. gone → `removed`; 2. paused → `paused` (the person's acts, at once);
 *  3. the person must act, or the bank link needs re-consent or a fresh link → `needs_person` (at once);
 *  4. a device that sends when it wants, silent past its threshold → `quiet` (it promised nothing);
 *  5. loud past its dwell → `stopped`: a failure after its bound, a stream after STREAM_DWELL_MS, the clock at once;
 *  6. anything else → `delivering`.
 * The calm after the person's own act (a resume, a reconnect) is not a rule here: it lives in the one freshness
 * derivation (src/core/freshness.ts), whose tuple is calm then, so the word follows from the tuple.
 */
export function healthWordOf(f: HealthFacts, now: Date): HealthWord {
  if (f.removed) return "removed";
  if (f.paused) return "paused";
  if (f.tone === "person" || f.finance === "action_required" || f.finance === "error") return "needs_person";
  if (f.silent) return "quiet";
  if (f.tone === "loud") {
    const by = f.loud?.by ?? "clock";
    const since = f.loud?.since ?? null;
    if (by === "clock") return "stopped";
    if (by === "stream") return lasted(since, STREAM_DWELL_MS, now) ? "stopped" : "delivering";
    return lasted(since, f.failureBoundMs, now) ? "stopped" : "delivering";
  }
  return "delivering";
}

/**
 * A word that a check records only once its own process has been up for a while: a word that time alone can
 * begin (an overdue schedule, a dwell that passed, a silent device). After a long downtime every short-cadence
 * connection is overdue at once, and that is Postern's own downtime, not a source's fault (design note 1.8).
 */
export function clockMayBegin(word: HealthWord): boolean {
  return word === "stopped" || word === "quiet";
}

// ── The adapter: a connector row and its freshness tuple → the facts ─────────────────────────────────────
//
// Every fact is read from the tuple (src/core/freshness.ts, the one derivation) or from the row, never guessed:
//   * `tone`: the tuple asks the person (`error.needs_person`) → "person"; it is loud (`alarm`) → "loud"; else calm.
//   * why it is loud: a stream's socket (`unreachable`), a failed run that Postern tries again (`error.retrying`,
//     since the start of the present run of failures), or else the clock (an overdue schedule, a silent stream).
//   * why a loud tuple is loud, one rule more: a poll connection past the far threshold of its cadence since Postern
//     last heard from it is loud by the clock (no dwell), whatever run of failures began after. A connection that
//     was already overdue and then fails a run starts a new run of failures, whose own bound is still far away; read
//     as a failure it would wait that bound again. It applies only when the tuple is loud: the tuple decides loud
//     or calm (the calm after the person's act included), and this only picks the dwell.
//   * `silent`: a source that sends when it wants (push webhook), past WEBHOOK_STALE_MS: the tuple says `stale`.
//   * the bound a failure must last: the far threshold of the cadence, the same bound after which the tuple itself
//     stops being calm for a retrying connection (`retryAlarmAtMs`).
// So the word is a function of the tuple, the row's status, its kind and cadence and the bank's standing, all of which
// describe_context serves: it tells nothing that the tuple beside it does not.

/** The row facts the adapter reads beside the tuple. */
export interface WordRow {
  provider: string;
  status: string;
  mode: "poll" | "push" | "on_demand" | null;
  pushKind: "stream" | "webhook" | null;
  intervalSec: number | null;
  itemStatus: string | null;
}

const dateOf = (v: Date | string | null | undefined): Date | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
};

/** The facts of one connection, from its row and its tuple, on `now` (the database's clock). */
export function healthFactsOf(row: WordRow, tuple: Freshness, now: Date): HealthFacts {
  const lastHeard = dateOf(tuple.last_heard_at);
  const farMs = pollAlarmGraceMs(row.intervalSec ?? 0);
  const overdue = row.mode === "poll" && row.intervalSec != null && lastHeard !== null && now.getTime() - lastHeard.getTime() > farMs;
  let tone: HealthFacts["tone"] = "calm";
  let loud: HealthFacts["loud"] = null;
  if (tuple.error?.needs_person) {
    tone = "person";
  } else if (tuple.alarm && overdue) {
    tone = "loud";
    loud = { by: "clock", since: lastHeard };
  } else if (tuple.alarm) {
    tone = "loud";
    const since = dateOf(tuple.error?.since);
    if (tuple.state === "unreachable") loud = { by: "stream", since };
    else if (tuple.error?.retrying) loud = { by: "failure", since };
    else loud = { by: "clock", since };
  }
  return {
    removed: row.status === "revoked",
    // A paused bank whose link is gone is told as the tuple tells it (the person must act), not as paused:
    // resuming it cannot bring it back.
    paused: row.status === "paused" && tuple.error?.link_gone !== true,
    tone,
    loud,
    failureBoundMs: farMs,
    silent: row.pushKind === "webhook" && tuple.state === "stale",
    finance: itemStanding(row.provider, row.itemStatus),
  };
}

/** The one word of a connection, from its row and its tuple: what describe_context serves and the check records. */
export function healthWordOfRow(row: WordRow, tuple: Freshness, now: Date): HealthWord {
  return healthWordOf(healthFactsOf(row, tuple, now), now);
}
