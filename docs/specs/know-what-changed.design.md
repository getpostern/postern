# Know what changed — design note (phase 1)

Evidence: `file:line` on `1cde6b5`, or a probe on the throwaway Postgres 16.14 (probe files deleted).

## 1. Where the plan is wrong

1. **The read-contract rule counts non-changes.** Plaid writes the sync clock into `balance_at` (`src/connectors/plaid.ts:903`), and into holding `as_of` when the bank gives no date (`:930`). So every Plaid sync records a change per account. SimpleFIN's `balance-date` (`src/connectors/simplefin.ts:375,414`) likely moves on every bridge refresh (unverified). The engine also rewrites `dedup_status` (`src/core/schema.ts:137,176,209`), for example null to `unique` (`src/core/finance-dedup.ts:683,908,1199`), which gives every new finance row a second entry. **Should be:** engine markers are not compared. Fields that date an observation are declared in the REGISTRY: they join a real change, but never cause an entry alone.
2. **The finance rule fails if capture happens at write time.** Runner batches commit alone (`src/sync/runner.ts:433`). The reconcile runs later, in its own transaction (`runner.ts:729`, `finance-dedup.ts:423-441`). In between, the second provider's copy is served as new. No kind of the four says "now served as". Union transaction ids derive from member ids (`finance-dedup.ts:830`). Dropped unions are hard-deleted (`:606,843,1126`), so `get_record` returns null with no successor. **Should be:** the reconcile publishes finance changes, and a fifth kind, `replaced`, links the two ids.
3. **Hidden rows are readable.** `get_record` uses `select *` (`src/core/context.ts:347`), and `includeShadowed` serves shadows (`src/core/query.ts:46,481`). **Should be:** a hidden row is one the default query does not serve. A change is defined by a list of columns, never by "what an agent can read" (that would include `raw` and `ingested_at`).
4. **Unnamed write paths.**
   - Home Assistant's `upsertSnapshot` runs at every start and reconnect (`src/connectors/homeassistant.ts:627-664`).
   - The FK `shadowed_by_id … on delete set null` (`db/schema.sql:163,201,236`) rewrites other connections' rows. The probe shows that it fires their row trigger.
   - FK cascades: `:93`, `:150`.
   - Migrations `0008:12` and `0009:55-70` rewrite rows.
   - Revoke (`src/core/lifecycle.ts:556`) and confirm/unconfirm (`finance-dedup.ts:1473,1499`) both reconcile.
5. **A restore breaks positions.** Backup is `pg_dump` onto a fresh cluster (`docs/runbooks/backup-restore.md:58-61,123-128`). Transaction ids restart, and an older dump's sequence reissues numbers. **Should be:** after a restore, older positions get "too old", and no change id is reused.
6. **Repairs can change ids.** IMAP mail is keyed `folder:uid` (`src/connectors/gmail.ts:347`, `src/connectors/icloud-mail.ts:297`). A UIDVALIDITY reset (`gmail.ts:630`) gives N new ids, and its sweep tombstones N rows (`gmail.ts:755`, `icloud-mail.ts:607`). Only the connector can mark it.
7. **iCloud Calendar tombstones occurrences that leave its window** (`src/connectors/icloud-calendar.ts:17-18,490-497`). Keep the tombstone, and record nothing. The connector can tell a window exit from a removal by the recurrence id in the occurrence id (`:346`).
8. **Disconnect and erase are not transactions** (`lifecycle.ts:730-740`, `src/core/erase.ts:16-17`). Deleting entries must therefore be safe to repeat. Unions hold both providers' values, so erasing one provider also removes those union entries.
9. **To state.**
   - Gmail syncs INBOX and Sent only (`gmail.ts:74`), so an archived mail arrives as a removal. The text must say "no longer synced", not "deleted".
   - Stars and labels exist only in `raw` (`gmail.ts:344,789`), so they are not changes.
   - Apple Health keys a sample `metric:window_start` (`src/connectors/apple-health.ts:181`). Two devices at one instant collide, and the last writer wins (`runner.ts:391`). A reordered re-export would record a false change (unverified).

Checked and true: the sweep counts are dropped (`runner.ts:207-214`), the offset cap (`query.ts:107`), and grant edits end sessions (`src/rest/admin.ts:597`).

## 2. The record

| column | meaning |
|---|---|
| `change_id uuid` | random public id, never reused |
| `txid xid8`, `seq bigint` | position |
| `user_id`, `connection_id`, `member_connections uuid[]` | scope (members: unions only) |
| `sector`, `object`, `row_id`, `source_object_id` | which record |
| `kind` | appeared, changed, removed, returned, replaced |
| `fields jsonb` | `{name: [before, after]}`, or `{from, to}` |
| `seen_at` | when Postern saw it |

Index: `(user_id, sector, txid, seq)`. Companions: finance staging, the generation, the horizon per (user, sector), and a per-connection quiet flag that erase sets.

**Values.** For `attributes`, only the changed top-level keys are kept. A value over 1 KB is stored as `{omitted: true, bytes: n}`; the limit is one constant in the generator.

**Bounds.** 30 days, and 500,000 entries per (user, sector), so a chatty sensor cannot evict mail. Pruning moves the horizon in the same transaction.

**Measured size.** About 286 B per entry with its index (row: 161 B for a mail read flag, 350 B for a calendar move). Twenty sensors at 5 s make about 100 MB a day, so the cap holds about 1.5 days of home.

## 3. Capture, path by path

Each domain table gets one `AFTER INSERT OR UPDATE OR DELETE … FOR EACH ROW` trigger, generated at boot from the REGISTRY. It compares the REGISTRY fields plus `attendees` and `attributes` with `IS DISTINCT FROM`, on the stored types. Probed as equal: `1.0` and `1` (numeric and jsonb), key order, and two instant forms in `timestamptz`. Still different: array order, and instant strings inside jsonb. Equal values record nothing. The entry commits with the change, on every path.

| path | records |
|---|---|
| runner upsert (`runner.ts:432`), ingest | appeared; changed; returned |
| runner tombstone (`:437`), sweep (`:222`) | removed |
| sweep bring-back (`:207`) | returned |
| all HA writers | the same; no HA change |
| finance rows, unions, markers, GC, FK action | staged; the reconcile publishes |
| real-row hard delete | nothing |
| erase, disconnect | delete the scope's entries, unions included |
| migrations | quiet |

"Quiet" is a transaction-local `set_config(…, true)`, probed as visible to the trigger and gone after commit. Only marked records, quiet sweeps, the post-erase reconcile and migrations use it. Plain writes stay one statement.

**Same record twice in a batch.** The batcher keeps the last one (`runner.ts:386-392`). That gives one entry, from the stored row to the last version.

## 4. Positions

Each entry stores `pg_current_xact_id()`. A read returns only `txid < pg_snapshot_xmin(pg_current_snapshot())`, ordered by `(txid, seq)`. Transactions below xmin are done, and new ones get higher ids, so a late commit delays readers but is never skipped. In the probe, a plain sequence lost A for good. The gate returned nothing first, then A and B.

The opaque position is `(generation, txid, seq)`. "Now" is `(xmin, 0)`: it misses nothing, but it may repeat a few just-earlier changes. "From time T" starts at the first `seen_at ≥ T`. **Restore.** A position whose `seq` is ahead of the sequence (an in-place restore of an older dump), or whose `txid` is ahead of the cluster, gets "too old". A record whose `txid`s are ahead of the cluster at boot (a fresh cluster) is emptied, and a new generation begins.

**Cost.** Visibility waits for the cluster's longest write transaction; entries held back set `has_more`.

**Test:** A holds a write open and B commits; a read returns nothing, with `has_more`; A commits; the next read returns A, then B. **Mutation:** remove the gate, or order by `seq` alone.

## 5. What is not news

- **R1, first load.** While `last_synced_at` is null (`runner.ts:721`, `homeassistant.ts:739`), or after an erase until a complete sync, nothing is recorded. **Wrongly hides:** real changes during that load.
- **R2, history.** An appearance dated more than 7 days before `connectors.created_at` (`schema.sql:100`) is history. **Wrongly hides:** an old mail moved to INBOX, a back-dated bank correction, a back-dated manual sample.
- **R3, connector marks.** A record can be marked as entered, left, or re-read. A marked insert or tombstone is quiet. A marked update is still compared.

| case | today | rule |
|---|---|---|
| first sync | all inserted (`runner.ts:551`) | R1 |
| wider mail window | cursor reset (`lifecycle.ts:840`), old mail inserted (`gmail.ts:653`) | R2 |
| re-read, stable ids | rewritten | compare finds nothing |
| UIDVALIDITY reset | new ids, mass sweep | R3. Hides real mail that run. |
| Plaid later history | inserted later (`plaid.ts:749`) | R2. A charge within 7 days stays news. |
| occurrence enters window | Microsoft re-anchor (`microsoft.ts:197-203`), iCloud re-expansion | R3: start past the old horizon and created before the last sync. Hides series extensions. |
| occurrence leaves window | iCloud tombstones | R3 |
| mail leaves window | no write (`gmail.ts:694,755-760`) | none |
| Google Calendar | no sliding window (`google.ts:464`) | a 410 resync marks inserts created before the last sync |
| first health push | inserted | R1; backfills R2 |

Phase 2 confirms the provider "created" fields on fixtures.

**Finance publish.** This runs at the end of `reconcileFinance`, in its transaction. For each row it compares served-ness from the first before to the last after:

| row | entry |
|---|---|
| served before and after, values differ | changed |
| newly served | appeared or returned |
| now hidden by a union, or a union now replaced | replaced |
| hidden before and after | nothing |
| dropped union with no successor | removed |

One bank change gives one entry. A failed reconcile keeps its staging for the next run.

## 6. The read

`changes(ctx, {from, sectors?, kinds?, limit?, includeCurrent?})`. `from` is a position, `"now"`, or an ISO time.

- **Normal answer:** the entries in order, `next`, `has_more`, and `bounds`.
- **Too old:** `status: "too_old"` and no entries. It names the sectors and says "read their current state, then continue from `next`".

`assertSector` runs first, for each requested sector (none named: all granted). Each per-sector SQL branch carries `user_id = $1`, so a revoked sector disappears at once. `includeCurrent` joins the live row. The audit is not awaited.

**Measured:** 100 entries out of 100k take 1.5 ms (six sectors) or 1.1 ms (mail only). Execution is 0.1 ms.

## 7. Cost on the hot paths

| path | today | with a prototype row trigger |
|---|---|---|
| 500 new mail rows | 36.3 ms | 37.8 ms |
| 500 unchanged | 33.5 ms | 31.8 ms (noise) |
| 500 with 10 read flips | 34.0 ms | 35.3 ms |
| HA single upsert | 0.466 ms | 0.482 ms |

A statement-level trigger cost 20-30% more, so I rejected it. Phase 2 measures the connector lookup, finance staging and publish, pruning, and the plan's four numbers.

## 8. Tests and mutations

| property | test | mutation |
|---|---|---|
| no difference, no entry | identical re-sync; HA restart snapshot | compare always "differs" |
| every path records | each path in section 3 | drop that trigger |
| saved together | a failed statement leaves nothing | write on another connection |
| value compare | key order, `1.0`/`1`, instant forms | compare `::text` |
| observation dates | Plaid moves only `balance_at` | remove the rule |
| late commit | section 4 | remove the gate |
| too old | after a prune; foreign generation; position ahead | skip the horizon check |
| permission | denied before SQL; revoked hidden; another user's position | remove `assertSector` or `user_id` |
| erase, disconnect | no removals; entries gone | skip the delete |
| R1–R3 | each case; a 3-day late charge is news | drop or widen a rule |
| finance | join gives one `replaced`; a read before the reconcile gets nothing | publish at write time |

## 9. Open choices

1. **Trigger, or code in each writer.** The trigger also catches FK actions and future paths, for 3-4%. Trigger.
2. **Generate at boot, or a migration plus a drift test.** Boot keeps "only a REGISTRY entry" true, but puts DDL outside the migrator. Boot.
3. **Transaction-id gate, or a lock that orders commits.** The gate adds no contention, but lags long transactions. Gate.
4. **Finance staging, or one transaction around sync and reconcile.** The second deadlocks unless the sweep shares the client (`runner.ts:207,222` use the pool). Staging.
5. **`replaced`, or silence plus `get_record`.** Silence leaves the agent a union id that leads nowhere. `replaced`.
6. **Export with or without the record.** A promise to the person, so overrule me freely. I leave it out: it is a short buffer, and export builds JSON in memory (`src/core/export.ts:76-86`). The manifest says so.

## 10. Size

Four pull requests, not two:

1. **Record:** table, generator, compare rules, R1, R2, quiet mode, erase and disconnect, bounds, restore checks. Finance only stages.
2. **Finance:** publish and `replaced`.
3. **Marks (R3):** Gmail, iCloud Mail and Calendar, Microsoft, and Google 410.
4. **Read:** core, MCP, REST mirror, texts.

Order: 1, then 2 and 3 in parallel, then 4. Nothing reads the record before PR 4.
