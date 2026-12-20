# Claims: design (pull request 3b, first half)

Checked against the code at `721c75f`.

## The contract

- A record may carry one claim: `appeared` ("this appearance is not news") on a live record, `removed` ("this removal is not news") on a deletion record. An upsert never removes and a tombstone never appears, so a mismatched claim fails the run.
- The connector declares each claim in its policy, per object, with the reason. An undeclared claim, an empty reason, or a claim on a staged (finance) object fails the run, before the record enters a batch. No declaration: every write is recorded.
- A writer with its own SQL uses one helper. It checks the same declaration, then runs the writer in its own claimed transaction.

## Where the stamp lives

A claimed batch is one statement in its own transaction. That transaction stamps its own id into one transaction-local setting per kind. The trigger honours a kind only while `pg_current_xact_id()` equals the stamp, the proven quiet-switch rule. A value left on a pooled connection silences nothing.

## Mixed batches

A change of claim flushes the pending batch, like a change of table, so order holds. The trigger decides per row: a claimed record that updates a stored row gives `changed` or `returned`, and no claim silences those.

## Cost when nothing is claimed

The runner adds no statement and no round trip, only one property test per record. The trigger reads the claim setting only for a row it is about to write to `change_log`.

## Wrong in the note

1. Microsoft "told apart: yes, the cursor holds the old bounds". Not enough: an event made today, dated past the old end, is past it too. Evidence: start past the old end AND `lastModifiedDateTime` before the last successful sync, less one day for source lag and clock skew. Anything else is recorded.
2. The old bounds live only until the new chain's first checkpoint. A re-anchor run that fails mid-chain resumes with the new bounds. The cursor must carry the old end until the chain is complete.
3. One declaration per connector is too wide: Microsoft serves mail, calendar and contacts. Declare per object.
4. Finance triggers stage and do not read claims. A claim there would do nothing in silence, so it is refused.
5. A re-id is two records with one claim each.
