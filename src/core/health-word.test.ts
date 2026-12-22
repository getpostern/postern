// The one word of a connection's health (ADR 0047; design note, section 2): the full table, pure, on a driven
// clock (no sleeps). Every rule of `healthWordOf` has a row here, each with its edge, and the order of the
// rules is pinned by rows where two rules apply at once.

import { describe, it, expect } from "vitest";
import { CALM_WORD, HEALTH_WORDS, STREAM_DWELL_MS, clockMayBegin, healthWordOf, itemStanding, type HealthFacts } from "./health-word.js";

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
  personActedAt: null,
  lastRunEndedAt: ago(5 * MIN),
  calmAfterActMs: BOUND,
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
    expect(word({ lastRunEndedAt: null })).toBe("delivering"); // never synced: a first load is calm
  });
});

describe("the person's acts are states, told at once", () => {
  it("removed, whatever else is true", () => {
    expect(word({ removed: true })).toBe("removed");
    expect(word({ removed: true, paused: true, tone: "person", finance: "error", silent: true })).toBe("removed");
    expect(word({ removed: true, personActedAt: ago(MIN), lastRunEndedAt: null })).toBe("removed");
  });

  it("paused, whatever else is true but a removal", () => {
    expect(word({ paused: true })).toBe("paused");
    expect(word({ paused: true, tone: "person", finance: "action_required" })).toBe("paused");
    expect(word({ paused: true, tone: "loud", loud: { by: "clock", since: ago(9 * HOUR) } })).toBe("paused");
    expect(word({ paused: true, personActedAt: ago(MIN), lastRunEndedAt: null })).toBe("paused");
  });
});

describe("after a resume or a reconnect: calm until the first run after the act ends, within a bound", () => {
  const overdue: Partial<HealthFacts> = { tone: "loud", loud: { by: "clock", since: ago(30 * HOUR) }, lastRunEndedAt: ago(30 * HOUR) };

  it("a connection paused for a day and resumed a minute ago is delivering, not overdue", () => {
    expect(word({ ...overdue })).toBe("stopped"); // without the act: overdue
    expect(word({ ...overdue, personActedAt: ago(MIN) })).toBe("delivering");
  });

  it("the calm wins over every fault the tuple still shows from before the act", () => {
    const acted = { personActedAt: ago(MIN), lastRunEndedAt: ago(3 * HOUR) };
    expect(word({ ...acted, tone: "person" })).toBe("delivering"); // reconnected a refused credential
    expect(word({ ...acted, finance: "action_required" })).toBe("delivering"); // relinked the bank
    expect(word({ ...acted, silent: true })).toBe("delivering");
    expect(word({ ...acted, tone: "loud", loud: { by: "failure", since: ago(9 * HOUR) } })).toBe("delivering");
    expect(word({ ...acted, tone: "loud", loud: { by: "stream", since: ago(HOUR) } })).toBe("delivering");
  });

  it("ends when a run ends after the act, or at the same moment: then the tuple decides", () => {
    const acted = ago(10 * MIN);
    expect(word({ tone: "person", personActedAt: acted, lastRunEndedAt: ago(11 * MIN) })).toBe("delivering");
    expect(word({ tone: "person", personActedAt: acted, lastRunEndedAt: acted })).toBe("needs_person");
    expect(word({ tone: "person", personActedAt: acted, lastRunEndedAt: ago(9 * MIN) })).toBe("needs_person");
  });

  it("ends at its bound when no run ends", () => {
    expect(word({ ...overdue, personActedAt: ago(BOUND - 1) })).toBe("delivering");
    expect(word({ ...overdue, personActedAt: ago(BOUND) })).toBe("stopped");
  });

  it("a connection that never ran a run is calm from the act", () => {
    expect(word({ tone: "person", personActedAt: ago(MIN), lastRunEndedAt: null })).toBe("delivering");
  });

  it("an act stamped ahead of the clock still counts as an act now", () => {
    expect(word({ ...overdue, personActedAt: new Date(NOW.getTime() + MIN) })).toBe("delivering");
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
