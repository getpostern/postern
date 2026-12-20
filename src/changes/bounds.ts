// The bounds of the record of changes (ADR 0042, plan `know-what-changed`) — every number the record
// lives by, in ONE place. Nothing else in the codebase may restate one of these numbers: the trigger
// generator bakes `historyGraceDays` and `maxValueBytes` into the SQL it generates (so changing one here
// regenerates the triggers at the next start), and the prune reads the rest.
//
// These are also the STATED bounds: the read (a later pull request) publishes `statedChangeBounds()` to
// the agent, so what an agent is told and what the code does are the same object.

export const CHANGE_BOUNDS = {
  /** An entry older than this is pruned. */
  maxAgeDays: 30,
  /**
   * At most this many entries per (user, sector). A sensor that reports every few seconds fills its own
   * sector's budget; it can never push another sector's entries out. Measured cost is about 290 bytes per
   * entry with its index, so the whole cap for one sector is about 145 MB.
   */
  maxEntriesPerSector: 500_000,
  /**
   * An appearance whose `historyTime` is more than this many days BEFORE its connection was created is
   * loaded history, not news. Inside this window a late arrival (a charge the bank posted days later) is
   * still news. See `ChangeRules.historyTime` in src/core/schema.ts.
   */
  historyGraceDays: 7,
  /** A value (one side of a before/after pair) larger than this, as JSON text, is named, never copied. */
  maxValueBytes: 1024,
  /** Rows one prune statement deletes, so a prune never holds a long transaction (it would hold every reader's gate). */
  pruneBatchRows: 5_000,
  /** How often one process tries to prune. Several processes may share a database; one prune runs at a time. */
  pruneEveryMs: 10 * 60_000,
  /**
   * THE READ'S COST BOUND, chosen from a time budget. One call of the read examines at most this many
   * entries past its start, over all its sectors together, whatever its filters: a `kinds` filter that
   * matches little returns a short page with a cursor that moved past what it examined, never a scan of the
   * record. The caller is an agent that pays a model turn per call, so the bound is as large as the budget
   * allows: about 25 ms for the worst call (a filter that matches nothing), against about 4 ms for a page.
   * Measured (design note, section 15): about 0.25-0.3 us per examined entry on top of that 4 ms. A walk
   * over the full record (6 sectors at the cap, 3,000,000 entries) then ends in about 43 calls. A page or a
   * `since` start stops at its last row, so neither pays for the bound. It is above the largest page (500).
   */
  readScanEntries: 70_000,
  /**
   * A hold on the read gate older than this is not a sync: the answer tells the agent that a database
   * session is holding changes back and that the person must look. Postern's own write transactions
   * last milliseconds to seconds; nothing in Postern holds one open for minutes.
   */
  heldWarnAfterMs: 5 * 60_000,
} as const;

/** The bounds an agent is told (the read publishes this object; the internals above it are not part of it). */
export function statedChangeBounds(): {
  maxAgeDays: number;
  maxEntriesPerSector: number;
  historyGraceDays: number;
  maxValueBytes: number;
} {
  return {
    maxAgeDays: CHANGE_BOUNDS.maxAgeDays,
    maxEntriesPerSector: CHANGE_BOUNDS.maxEntriesPerSector,
    historyGraceDays: CHANGE_BOUNDS.historyGraceDays,
    maxValueBytes: CHANGE_BOUNDS.maxValueBytes,
  };
}
