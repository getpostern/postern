// The one word of a connection's health (ADR 0047; design note, section 2): the full table, pure, on a driven
// clock (no sleeps). Every rule of `healthWordOf` has a row here, each with its edge, and the order of the
// rules is pinned by rows where two rules apply at once.

import { describe, it, expect } from "vitest";
import { CALM_WORD, HEALTH_WORDS, STREAM_DWELL_MS, clockMayBegin, healthFactsOf, healthWordOf, healthWordOfRow, itemStanding, type HealthFacts } from "./health-word.js";
import { deriveFreshness, pollAlarmGraceMs, WEBHOOK_STALE_MS } from "./freshness.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const BOUND = 2 * HOUR;

/** A healthy connection: every fact calm. */
const facts = (over: Partial<HealthFacts> = {}): HealthFacts => ({
  removed: false,
  paused: false,
  tone: "calm",
  loud: null,
  failureBoundMs: BOUND,
  silent: false,
  finance: null,
  ...over,
});
const word = (over: Partial<HealthFacts> = {}, now = NOW) => healthWordOf(facts(over), now);

describe("the six words", () => {
  it("is a closed list of exactly six, with one calm word", () => {
    expect([...HEALTH_WORDS]).toEqual(["delivering", "quiet", "stopped", "needs_person", "paused", "removed"]);
    expect(CALM_WORD).toBe("delivering");
  });

  it("a connection with nothing wrong is delivering", () => {
    expect(word()).toBe("delivering");
  });
});

describe("the person's acts are states, told at once", () => {
  it("removed, whatever else is true", () => {
    expect(word({ removed: true })).toBe("removed");
    expect(word({ removed: true, paused: true, tone: "person", finance: "error", silent: true })).toBe("removed");
  });

  it("paused, whatever else is true but a removal", () => {
    expect(word({ paused: true })).toBe("paused");
    expect(word({ paused: true, tone: "person", finance: "action_required" })).toBe("paused");
    expect(word({ paused: true, tone: "loud", loud: { by: "clock", since: ago(9 * HOUR) } })).toBe("paused");
  });
});

describe("the person must act: needs_person, at once", () => {
  it("the tuple asks the person (a refused sign-in), with no dwell", () => {
    expect(word({ tone: "person" })).toBe("needs_person");
    expect(word({ tone: "person", loud: { by: "failure", since: ago(1) } })).toBe("needs_person");
  });

  it("a bank link that needs re-consent, while the connection still delivers", () => {
    expect(word({ finance: "action_required" })).toBe("needs_person");
  });

  it("a dead Item (a fresh link is needed)", () => {
    expect(word({ finance: "error" })).toBe("needs_person");
  });

  it("an Item that is fine, passing or not known says nothing of its own", () => {
    expect(word({ finance: "ok" })).toBe("delivering");
    expect(word({ finance: "unknown" })).toBe("delivering");
  });

  it("wins over a silence and over a loud fault", () => {
    expect(word({ tone: "person", silent: true })).toBe("needs_person");
    expect(word({ finance: "action_required", tone: "loud", loud: { by: "clock", since: ago(9 * HOUR) } })).toBe("needs_person");
  });
});

describe("a device that sends when it wants: quiet, never stopped", () => {
  it("silent past its threshold is quiet", () => {
    expect(word({ silent: true })).toBe("quiet");
  });

  it("is quiet even if the tuple were loud", () => {
    expect(word({ silent: true, tone: "loud", loud: { by: "clock", since: ago(49 * HOUR) } })).toBe("quiet");
  });
});

describe("stopped: a loud fault that has lasted its dwell", () => {
  it("by the clock alone (an overdue schedule, a silent stream): at once", () => {
    expect(word({ tone: "loud", loud: { by: "clock", since: ago(1) } })).toBe("stopped");
    expect(word({ tone: "loud", loud: { by: "clock", since: null } })).toBe("stopped");
  });

  it("a stream down for a reason that is not its credential: after STREAM_DWELL_MS", () => {
    expect(STREAM_DWELL_MS).toBe(5 * MIN);
    expect(word({ tone: "loud", loud: { by: "stream", since: ago(STREAM_DWELL_MS - 1) } })).toBe("delivering");
    expect(word({ tone: "loud", loud: { by: "stream", since: ago(STREAM_DWELL_MS) } })).toBe("stopped");
  });

  it("a failed run: only once the run of failures has lasted the bound", () => {
    expect(word({ tone: "loud", loud: { by: "failure", since: ago(BOUND - 1) } })).toBe("delivering");
    expect(word({ tone: "loud", loud: { by: "failure", since: ago(BOUND) } })).toBe("stopped");
    // The bound is the caller's: a connection with a shorter cadence has a shorter one.
    expect(word({ tone: "loud", loud: { by: "failure", since: ago(20 * MIN) }, failureBoundMs: 15 * MIN })).toBe("stopped");
  });

  it("a since or a bound that is not known never hides a fault", () => {
    expect(word({ tone: "loud", loud: { by: "failure", since: null } })).toBe("stopped");
    expect(word({ tone: "loud", loud: { by: "failure", since: ago(1) }, failureBoundMs: null })).toBe("stopped");
    expect(word({ tone: "loud", loud: { by: "stream", since: null } })).toBe("stopped");
    expect(word({ tone: "loud", loud: null })).toBe("stopped"); // loud with no reason: as the clock
  });

  it("only the tone makes a connection loud: facts of a loud kind under a calm tone are calm", () => {
    expect(word({ tone: "calm", loud: { by: "clock", since: ago(9 * HOUR) } })).toBe("delivering");
  });

  it("is the same word as time goes on, until a write changes a fact (no threshold to flap across)", () => {
    const f = facts({ tone: "loud", loud: { by: "failure", since: ago(BOUND) } });
    for (const later of [0, MIN, HOUR, 30 * HOUR]) expect(healthWordOf(f, new Date(NOW.getTime() + later))).toBe("stopped");
  });
});

describe("the words a check holds back after its own start (design note 1.8)", () => {
  it("only the words that time alone can begin", () => {
    expect(HEALTH_WORDS.filter(clockMayBegin)).toEqual(["quiet", "stopped"]);
  });
});

describe("itemStanding: financeHealth over the Item alone", () => {
  it("Plaid: re-consent and a dead Item need the person; a passing or fine Item does not", () => {
    expect(itemStanding("plaid", "action_required")).toBe("action_required");
    expect(itemStanding("plaid", "dead")).toBe("error");
    expect(itemStanding("plaid", "ok")).toBe("ok");
    expect(itemStanding("plaid", "transient")).toBe("ok");
    expect(itemStanding("plaid", null)).toBe("unknown");
  });

  it("every other provider has no Item: never a word of its own, whatever its row says", () => {
    expect(itemStanding("gmail", null)).toBe("ok");
    expect(itemStanding("simplefin", "dead")).toBe("ok");
    expect(word({ finance: itemStanding("gmail", null) })).toBe("delivering");
  });
});

// ── The adapter, over the real freshness derivation (part 1's tuple) ─────────────────────────────────────────

type Row = Parameters<typeof healthWordOfRow>[0];
type Tuple = Parameters<typeof deriveFreshness>[0];
const CADENCE = 600; // a 10-minute poll: its far threshold is 2 h 10 min
const FAR = pollAlarmGraceMs(CADENCE);
const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const poll = { mode: "poll" as const, pushKind: null, intervalSec: CADENCE };
type Kind = Partial<Row> & { tuple?: Partial<Tuple> };
/** One connection: its tuple from the one derivation, and its word from that tuple, both on NOW. */
const both = (r: Kind = {}) => {
  const row: Row = { provider: "gmail", status: "active", ...poll, itemStatus: null, ...r };
  const t: Tuple = {
    status: row.status,
    mode: row.mode,
    pushKind: row.pushKind,
    lastSyncedAt: iso(ago(5 * MIN)),
    nextSyncAt: null,
    intervalSec: row.intervalSec,
    cachedCount: 0,
    streamState: null,
    streamError: null,
    streamChangedAt: null,
    lastError: null,
    lastErrorAt: null,
    failingSince: null,
    refusedAt: null,
    needsPerson: null,
    activatedAt: null,
    ...r.tuple,
  };
  const tuple = deriveFreshness(t, NOW);
  return { row, tuple, word: healthWordOfRow(row, tuple, NOW) };
};
const of = (r: Kind = {}) => both(r).word;
const stream = { mode: "push" as const, pushKind: "stream" as const, intervalSec: null };
const webhook = { mode: "push" as const, pushKind: "webhook" as const, intervalSec: null };
const bank = { provider: "plaid", intervalSec: 21_600 };

describe("the word of a connector row, through its freshness tuple", () => {
  it("a healthy connection, a late tick and a first load are delivering", () => {
    expect(of()).toBe("delivering");
    expect(of({ tuple: { lastSyncedAt: iso(ago(30 * MIN)) } })).toBe("delivering"); // past the near threshold: late, not broken
    expect(of({ tuple: { lastSyncedAt: null } })).toBe("delivering"); // never synced (part 1 gives it no clock)
  });

  it("an overdue schedule is stopped at once", () => {
    expect(of({ tuple: { lastSyncedAt: iso(ago(FAR + MIN)) } })).toBe("stopped");
  });

  it("a run that failed in passing is delivering inside the bound and stopped past it", () => {
    const failing = (since: number) =>
      of({ status: "syncing", tuple: { lastSyncedAt: iso(ago(since + 5 * MIN)), lastErrorAt: iso(ago(MIN)), lastError: "invented 503", failingSince: iso(ago(since)) } });
    expect(failing(10 * MIN)).toBe("delivering");
    expect(failing(FAR + MIN)).toBe("stopped");
  });

  // A failure Postern cannot classify is loud in the tuple at once (ADR 0034 D3); it is told only once it lasts.
  it("an unknown failure is told only once it has lasted the bound", () => {
    const unknown = (since: number) =>
      of({ status: "error", tuple: { lastSyncedAt: iso(ago(since + 5 * MIN)), lastErrorAt: iso(ago(MIN)), lastError: "invented failure", failingSince: iso(ago(since)) } });
    expect(unknown(10 * MIN)).toBe("delivering");
    expect(unknown(FAR + MIN)).toBe("stopped");
  });

  it("a refused credential, a stream that cannot restart, an unregistered provider and a stored 'a human must act' need the person, at once", () => {
    expect(of({ status: "error", tuple: { lastErrorAt: iso(ago(MIN)), lastError: "invented refusal", failingSince: iso(ago(MIN)), refusedAt: iso(ago(MIN)) } })).toBe("needs_person");
    expect(of({ status: "error", ...stream, tuple: { lastError: "auth failed: invalid token", streamState: "down" } })).toBe("needs_person");
    expect(of({ status: "error", mode: null, intervalSec: null, tuple: { lastError: "no connector registered" } })).toBe("needs_person");
    // Both facts at once: Postern polls it again (retrying) and a human must act (an API not enabled): the person.
    const r = both({ status: "error", tuple: { lastErrorAt: iso(ago(MIN)), lastError: "invented: API not enabled", failingSince: iso(ago(MIN)), needsPerson: true } });
    expect([r.tuple.error?.retrying, r.tuple.error?.needs_person, r.word]).toEqual([true, true, "needs_person"]);
  });

  it("a run that could not finish is delivering while runs end, and stopped once nothing has run it past the far threshold", () => {
    expect(of({ status: "syncing", tuple: { lastSyncedAt: iso(ago(MIN)), lastErrorAt: iso(ago(MIN)), lastError: "invented: more to read" } })).toBe("delivering");
    expect(of({ status: "syncing", tuple: { lastSyncedAt: iso(ago(FAR + MIN)), lastErrorAt: iso(ago(FAR + MIN)), lastError: "invented: more to read" } })).toBe("stopped");
  });

  // Mutation: the adapter reads an overdue connection whose next run failed as a failure, with its dwell.
  it("a connection that was overdue and then fails a run stays stopped (no stopped, delivering, stopped)", () => {
    const overdue = { lastSyncedAt: iso(ago(30 * HOUR)) };
    expect(of({ tuple: overdue })).toBe("stopped");
    expect(of({ status: "syncing", tuple: { ...overdue, lastErrorAt: iso(ago(MIN)), lastError: "invented 503", failingSince: iso(ago(MIN)) } })).toBe("stopped");
  });

  it("a stream: down for a reason that is not its credential is stopped after its dwell; a silent one at once", () => {
    const down = (since: number) => of({ ...stream, tuple: { streamState: "retrying", streamError: "invented drop", streamChangedAt: iso(ago(since)) } });
    expect(of({ ...stream, tuple: { streamState: "connected" } })).toBe("delivering");
    expect(down(STREAM_DWELL_MS - MIN)).toBe("delivering");
    expect(down(STREAM_DWELL_MS)).toBe("stopped");
    expect(of({ ...stream, tuple: { lastSyncedAt: iso(ago(20 * MIN)) } })).toBe("stopped"); // no stream_state, silent past 15 min (#40)
  });

  it("a source that sends when it wants is quiet after two days, never stopped", () => {
    expect(of({ ...webhook, tuple: { lastSyncedAt: iso(ago(WEBHOOK_STALE_MS - HOUR)) } })).toBe("delivering");
    expect(of({ ...webhook, tuple: { lastSyncedAt: iso(ago(WEBHOOK_STALE_MS + HOUR)) } })).toBe("quiet");
  });

  it("the person's states: paused, removed", () => {
    expect(of({ status: "paused", tuple: { lastSyncedAt: iso(ago(30 * HOUR)) } })).toBe("paused");
    expect(of({ status: "revoked" })).toBe("removed");
  });

  it("a bank link that needs re-consent or a fresh link needs the person while it still syncs; a passing outage does not", () => {
    expect(of({ ...bank, itemStatus: "action_required" })).toBe("needs_person");
    expect(of({ ...bank, itemStatus: "dead" })).toBe("needs_person");
    expect(of({ ...bank, itemStatus: "transient" })).toBe("delivering");
    expect(of({ ...bank, itemStatus: "ok" })).toBe("delivering");
  });

  // The window lives in the tuple (src/core/freshness.window.test.ts has its table); the word follows it.
  it("after a resume or a reconnect, the word follows the calm tuple, and the tuple decides again after the first run", () => {
    const resumed = { lastSyncedAt: iso(ago(30 * HOUR)), activatedAt: iso(ago(MIN)) };
    const r = both({ tuple: resumed });
    expect([r.tuple.alarm, r.word]).toEqual([false, "delivering"]);
    expect(of({ status: "error", tuple: { ...resumed, lastErrorAt: iso(ago(10_000)), lastError: "invented refusal", failingSince: iso(ago(10_000)), refusedAt: iso(ago(10_000)) } })).toBe("needs_person");
  });
});

// ── The tuple and the word beside it never contradict each other ─────────────────────────────────────────────
//
// For every kind of row: the word is `paused` exactly when the tuple is; `needs_person` exactly when the tuple
// asks the person or the bank's standing does; `stopped` only on a loud tuple; `quiet` only on a calm `stale` of a
// webhook source; `delivering` only on a calm tuple, or on a loud one whose fault has not yet lasted its dwell (a
// stream's drop, a failure Postern retries: ADR 0047 decision 2). And the adapter's own overdue rule is never true
// on a calm tuple. Mutation targets: any rule of the word or of the adapter that reads past the tuple.

const KINDS: Record<string, Kind> = {
  healthy: {},
  "never synced": { tuple: { lastSyncedAt: null } },
  "a late tick": { tuple: { lastSyncedAt: iso(ago(30 * MIN)) } },
  overdue: { tuple: { lastSyncedAt: iso(ago(30 * HOUR)) } },
  "failed in passing": { status: "syncing", tuple: { lastSyncedAt: iso(ago(20 * MIN)), lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(10 * MIN)) } },
  "failing past the bound": { status: "syncing", tuple: { lastSyncedAt: iso(ago(FAR + HOUR)), lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(FAR + MIN)) } },
  "overdue, then a failure": { status: "syncing", tuple: { lastSyncedAt: iso(ago(30 * HOUR)), lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(MIN)) } },
  "could not finish": { status: "syncing", tuple: { lastSyncedAt: iso(ago(MIN)), lastErrorAt: iso(ago(MIN)), lastError: "x" } },
  "could not finish, nothing ran it since": { status: "syncing", tuple: { lastSyncedAt: iso(ago(FAR + MIN)), lastErrorAt: iso(ago(FAR + MIN)), lastError: "x" } },
  "an unknown failure, young": { status: "error", tuple: { lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(10 * MIN)) } },
  "an unknown failure, old": { status: "error", tuple: { lastSyncedAt: iso(ago(FAR + HOUR)), lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(FAR + MIN)) } },
  refused: { status: "error", tuple: { lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(MIN)), refusedAt: iso(ago(MIN)) } },
  "a human must act, still polled": { status: "error", tuple: { lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(MIN)), needsPerson: true } },
  "unregistered, failed": { status: "error", mode: null, intervalSec: null, tuple: { lastError: "x" } },
  paused: { status: "paused", tuple: { lastSyncedAt: iso(ago(30 * HOUR)) } },
  "resumed after a long pause": { tuple: { lastSyncedAt: iso(ago(30 * HOUR)), activatedAt: iso(ago(MIN)) } },
  "resumed, then the first run failed": { status: "syncing", tuple: { lastSyncedAt: iso(ago(30 * HOUR)), lastErrorAt: iso(ago(10_000)), lastError: "x", failingSince: iso(ago(10_000)), activatedAt: iso(ago(MIN)) } },
  "a held reconnect (refused, unpolled)": { status: "error", tuple: { lastSyncedAt: iso(ago(HOUR)), lastErrorAt: iso(ago(10 * MIN)), lastError: "x", failingSince: iso(ago(10 * MIN)), refusedAt: iso(ago(10 * MIN)), needsPerson: true, activatedAt: iso(ago(MIN)) } },
  "a hold ended by the person (re-approval)": { status: "error", tuple: { lastSyncedAt: iso(ago(30 * HOUR)), lastErrorAt: iso(ago(5 * HOUR)), lastError: "x", failingSince: iso(ago(30 * HOUR)), needsPerson: true, activatedAt: iso(ago(MIN)) } },
  "stream connected": { ...stream, tuple: { streamState: "connected" } },
  "stream dropped, young": { ...stream, tuple: { streamState: "retrying", streamChangedAt: iso(ago(MIN)) } },
  "stream down, old": { ...stream, tuple: { streamState: "down", streamChangedAt: iso(ago(HOUR)) } },
  "stream silent, never stamped": { ...stream, tuple: { lastSyncedAt: iso(ago(20 * MIN)) } },
  "stream token refused": { status: "error", ...stream, tuple: { lastError: "x", streamState: "down" } },
  "stream resumed": { ...stream, tuple: { lastSyncedAt: iso(ago(30 * HOUR)), streamState: "down", streamChangedAt: iso(ago(30 * HOUR)), activatedAt: iso(ago(MIN)) } },
  "webhook sent": { ...webhook, tuple: { lastSyncedAt: iso(ago(HOUR)) } },
  "webhook silent": { ...webhook, tuple: { lastSyncedAt: iso(ago(WEBHOOK_STALE_MS + HOUR)) } },
  "webhook resumed": { ...webhook, tuple: { lastSyncedAt: iso(ago(WEBHOOK_STALE_MS + HOUR)), activatedAt: iso(ago(MIN)) } },
  "bank fine": { ...bank, itemStatus: "ok" },
  "bank re-consent": { ...bank, itemStatus: "action_required" },
  "bank dead": { ...bank, itemStatus: "dead" },
  "bank, a passing outage": { ...bank, itemStatus: "transient", status: "syncing", tuple: { lastErrorAt: iso(ago(MIN)), lastError: "x", failingSince: iso(ago(MIN)) } },
};

describe("the tuple and the word beside it never contradict each other", () => {
  for (const [kind, r] of Object.entries(KINDS)) {
    it(kind, () => {
      const { row, tuple, word } = both(r);
      const bankNeeds = ["action_required", "error"].includes(itemStanding(row.provider, row.itemStatus));
      const needs = tuple.error?.needs_person === true || bankNeeds;
      const facts = healthFactsOf(row, tuple, NOW);
      expect({ kind, paused: word === "paused" }).toEqual({ kind, paused: tuple.state === "paused" });
      expect({ kind, needs: word === "needs_person" }).toEqual({ kind, needs: needs && tuple.state !== "paused" });
      if (word === "stopped") expect({ kind, alarm: tuple.alarm }).toEqual({ kind, alarm: true });
      if (word === "quiet") expect({ kind, quiet: [tuple.state, tuple.alarm, row.pushKind] }).toEqual({ kind, quiet: ["stale", false, "webhook"] });
      if (word === "delivering" && tuple.alarm) {
        // Calmer than the tuple only inside a fault's dwell, never past it.
        const since = new Date(tuple.error?.since ?? 0).getTime();
        const dwell = tuple.state === "unreachable" ? STREAM_DWELL_MS : tuple.error?.retrying ? FAR : 0;
        expect({ kind, insideDwell: NOW.getTime() - since < dwell }).toEqual({ kind, insideDwell: true });
      }
      // The adapter's overdue rule agrees with the tuple: it never makes a calm tuple loud.
      if (!tuple.alarm) expect({ kind, loud: facts.tone === "loud" }).toEqual({ kind, loud: false });
    });
  }

  // The word tells nothing that the tuple and the row's served facts do not (the security review's C10): it is
  // decided from them alone, so two rows with equal tuples and equal served facts get one word.
  it("two rows with equal tuples get equal words, whatever else differs on the rows", () => {
    const x = both({ tuple: { lastSyncedAt: iso(ago(30 * HOUR)) } });
    const y = both({ tuple: { lastSyncedAt: iso(ago(30 * HOUR)), activatedAt: iso(ago(FAR + MIN)), lastErrorAt: iso(ago(FAR + 2 * MIN)) } });
    expect(y.tuple).toEqual(x.tuple);
    expect(y.word).toBe(x.word);
  });
});
