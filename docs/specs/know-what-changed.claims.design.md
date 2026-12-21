# Claims: design (pull request 3b, first half)

Checked against the code at `721c75f`. Corrected after the review of the first build (plan: "After the review of the first claims build").

## The contract

- A record may carry one claim: `appeared` ("this appearance is not news") on a live record, `removed` ("this removal is not news") on a deletion record. An upsert never removes and a tombstone never appears, so a mismatched claim fails the run.
- A claim is true only for loaded history: the source's own "last changed" time is before Postern began to watch the connection. The runner gives the connector that time (`watchingSince`). In doubt, no claim.
- The connector declares each claim in its policy, per object, with the reason. An undeclared claim, an empty reason, a claim from Home Assistant, or a claim on a staged (finance) object fails the run, before the record enters a batch. No declaration: every write is recorded.
- Claims go through the runner only. There is no helper for a writer with its own SQL: none needs one yet.

## When watching began

`change_log_load.watching_since`: the start of the full read that ended the first load. An erase clears it with `loaded`, so watching starts again. A loaded row without it reads as the connection's creation, which is earlier.

## Where the stamp lives

A batch that claims rows is one statement in its own transaction. The stamp names the transaction's id, the table, the connection and a hash of each claimed id. The trigger silences an entry only when all four match its row. Any other row of the same transaction is recorded. The statement goes through the extended protocol, so it cannot hold a second command.

## Mixed batches

A claim does not split a batch, so a page costs what an unclaimed page costs. A record is claimed in a batch only if every write of it there claimed. The trigger decides per row: `changed` and `returned` are never silenced.

## The 7-day history rule

The rule is on the REGISTRY object, which several connectors can share. A writer that declares `appeared` on an object that has the rule stamps every upsert batch of it, and the stamp turns the rule off for its rows. Its claims then decide alone. Microsoft's claim covers a window that moved at either end. The calendar object no longer has the rule: every writer of it decides loaded history itself (windows design note, section 10), so only a batch that carries a claimed row is stamped.

## Wrong in the note

1. Microsoft "told apart: yes, the cursor holds the old bounds". Not enough: an event made today, dated past the old end, is past it too. The first build's evidence, "modified before the last sync", was wrong as well: the last sync read another range of dates. Evidence: start outside the last window read completely AND `lastModifiedDateTime` before watching began, less one day (toward recording). Anything else is recorded.
2. The old bounds live only until the new chain's first checkpoint. A re-anchor run that fails mid-chain resumes with the new bounds. The cursor must carry the old window until the chain is complete.
3. One declaration per connector is too wide: Microsoft serves mail, calendar and contacts. Declare per object.
4. Finance triggers stage and do not read claims. A claim there would do nothing in silence, so it is refused.
5. A re-id is two records with one claim each.

## What the next users will need

`reconcileObjectSnapshot` takes no claim. The mail UIDVALIDITY sweep and the ADR 0041 repair remove rows through it.
- It must accept a set of claimed ids for its tombstone statement and stamp them like a batch.
- The claimed set must come from the writer's evidence, never from "every id the sweep removes".
- It must take the writer for the same declaration check, `removed` on that object.
- Ids the sweep removes that are not in the set stay recorded.
