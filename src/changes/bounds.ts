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
   * Records one finance publish takes (src/changes/publish.ts), plus the records joined to them. A larger
   * stage is published in several transactions, each after its own dedup pass, so the per-user lock is
   * never held for the whole stage. Measured: about 0.3 s and 20 MB for this many on the throwaway database.
   */
  publishBatchRecords: 5_000,
  /**
   * How long a source's word that more of its history is still arriving is believed (Plaid, until it
   * reports HISTORICAL_UPDATE_COMPLETE). While it is, a transaction dated before the first load started
   * is history; after it, the grace rule above is the only one. Ends at the first run past this, whatever
   * the source says, so a source that never sends the word cannot keep anything quiet for ever.
   */
  historyLoadingDays: 7,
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
