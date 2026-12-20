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

## 11. What the build of PR 1 changed

This section was added after PR 1 was built (commits `3d40b97`, `b3530ed`, `90f5b6e`). Where it disagrees with sections 1 to 10, this section is correct.

1. **Restore detection uses a canary first.** Row 2 of `change_log_meta` holds the system `xmin` of row 1. A logical restore inserts both rows again, so the two values no longer agree. The txid-ahead check from section 4 stays as the second guard, because alone it misses a restore onto a cluster that has already used more transaction ids than the dump. I did not use the database oid: a fresh cluster gives the same oid (16384). **Not covered:** a physical restore or point-in-time recovery. It keeps `xmin`, so the canary holds. A stale position is refused only while its txid or seq is still ahead of the cluster. The runbook documents `pg_dump` only.
2. **Finance staging applies no R1 or R2.** The publish step (PR 2) decides, with the members in hand. `change_log_stage.connection_id` has no foreign key. Without that, a cascade that deletes a merged row would insert a staging row naming the connector being deleted, and the delete would fail. The prune removes orphan rows.
3. **Erase sets a quiet row.** `change_log_quiet(connection_id, erased_at)`. R1 also holds while `last_synced_at <= erased_at`. The prune removes the row after a later sync completes.
4. **Entries stay small.** An appeared or removed entry carries identity only: sector, object, row id, source id, connection. `fields` is null. A returned entry carries the diff against the tombstoned version, or null when nothing changed. A value over 1 KB is replaced by `{omitted, bytes}`.
5. **R2 dates.** These are the `changes.historyTime` fields in the REGISTRY:

   | object | date |
   |---|---|
   | mail | `received_at` |
   | calendar | `starts_at` |
   | finance transaction | `posted_at` (staged, so PR 2 uses it) |
   | health sample | `window_start` |
   | workout, sleep | `started_at` |
   | contacts, home, accounts, holdings | none, so each appearance after the first load is news |

   Every number is in `src/changes/bounds.ts`: 30 days, 500,000 per sector, 7 days of grace, 1,024 bytes, prune batches of 5,000, a prune every 10 minutes. Section 5 lists what R2 wrongly hides. R2 applies to appearances only: a later change to an old record is news.
6. **R1, connector by connector.**
   - **Poll connectors.** These run through `syncConnection`: Gmail, iCloud, Google, Microsoft, SimpleFIN, Plaid and Whoop. The first load spans many batch transactions, and a failed run spans retries. `last_synced_at` is set only after every batch of a successful run (`runner.ts:722`), so R1 covers all of it. A test covers batches of one row and a failed run. Later backfill (Plaid history, a wider mail window) falls to R2.
   - **Push ingest (Apple Health).** `runner.ts:872` stamps `last_synced_at` after every push. Only the first push is quiet. A first export split over several pushes records the later ones, except samples dated more than 7 days before the connection.
   - **Home Assistant.** `markSynced` follows the snapshot, but a zero-state snapshot returns before it (`homeassistant.ts:525`). Live events also stamp `last_synced_at` on a throttle (`:753`). So R1 can end before a full snapshot loads, and the next reconnect then records every entity as appeared. After an erase, the same happens: the first event ends the quiet. This needs the connector's own mark (PR 3) or a change to `markSyncedThrottled`. PR 1 does neither.
7. **The quiet switch has three callers:** the migrator (each migration's transaction), erase (each wipe and the reconcile after it) and disconnect (the same). Its value is the transaction's own id, and the trigger honours it only while `pg_current_xact_id()` equals that value. So a session-level `set_config(…, false)` or a plain `SET` silences nothing. Mutation: making the switch session-level stays green, as designed.
8. **"Held back" is its own signal** (`heldBack`), separate from `more`, as decided.
9. **The prune deletes a prefix.** It deletes the entries before the first one that is young enough, never from the middle, so the horizon stays one position. It also checks the real count, not the planner's estimate: that is a sample, and in a test it showed a sector just over its cap as under it.
10. **No timeout bounds a write that hangs.** Neither the shipped `postgres:16` (compose passes no `-c`) nor the pool (`src/db.ts`) sets `statement_timeout` or `idle_in_transaction_session_timeout`; the probe showed 0 for both. While one write transaction stays open, a read returns no entries from after its id, with `heldBack: true` and `next` unchanged. That lasts until the transaction ends or its connection closes. Nothing in the codebase bounds it.
11. **`get_schema` now shows the change rules.** The REGISTRY carries `changes`, and `getSchema` returns REGISTRY entries as they are (`schema.test.ts:178` pins that). So agents see `datesOnly`, `engineMarkers` and `historyTime` from PR 1 on. PR 4 decides whether that stays.
12. **Erasing one finance provider forgets every merged-row entry for that user.** The surviving provider's row then becomes served under its own id, and nothing records that. PR 2 must decide whether that is a `replaced` entry (it names no erased data) or stays silent.
13. **Cost, measured.** Median of 15 runs per pass, two passes, on the throwaway Postgres 16.14. The 500-row cases are one batched upsert statement.

    | path | trigger off | trigger on | without the connector lookup |
    |---|---|---|---|
    | 500 new mail rows, loaded connection (500 entries) | 11.3–14.3 ms | 21.3–25.5 ms | 20.1–21.9 ms |
    | 500 new rows, first load (R1 keeps them quiet) | 11.3–13.5 ms | 14.9–16.7 ms | — |
    | 500 unchanged rows | 12.1–12.5 ms | 13.1–15.1 ms | 14.0–17.3 ms (noise) |
    | one HA state change (one entry) | 0.41–0.47 ms | 0.61–0.65 ms | 0.55–0.57 ms |
    | one HA upsert, only `state_timestamp` moved | 0.41–0.44 ms | 0.42 ms | 0.39–0.42 ms |

    The connector lookup costs about 1 ms per 500 rows, or 0.04–0.1 ms per single upsert. A recorded change costs about 20 µs, because the entry is a second row written in the same transaction. That is the price of an entry that commits with its change. A write with nothing to record costs 2–7 µs per row. The prototype in section 7 measured less, because it compared without writing entries.

    **Size of 100,000 entries, with the index:** 25.0 MB for mail read flags (250 B each), 41.0 MB for HA state changes that carry `state_timestamp` (410 B each). At 20 sensors every 5 s, the 500,000 cap holds about 1.4 days of home (about 205 MB).
14. **Value compare.** Postgres's stored types already treat key order (jsonb) and two forms of one instant (timestamptz) as the same, even when cast to text. So no mutation of the compare can make those two cases differ, and their tests only guard against a change of column type. `1.0` against `1` is the case that catches a compare done as text: jsonb and numeric keep the scale.

## 12. What the review round changed

This section was added after the review of PR 1 (commits `b1ad656`, `fcaa188`, `2dc2f64`, `19cac5b`). Where it disagrees with sections 1 to 11, this section is correct.

1. **Positions are compared as numbers.** The prune read its keep-position back as text, and its `ORDER BY txid, seq` bound to the text aliases. So "100" sorted before "95", and the prune removed entries that the bounds keep. Every order on a position now names the table's typed columns (`l.txid`, `l.seq`). The tests plant entries at explicit positions, with `overriding system value`, that cross a power of ten in both numbers, for the age pass and the size pass. They do not depend on the database's counters. Checked for the same mistake and found correct: the page read, the gate and `checkPosition` (`position.ts`), the restore check (`capture.ts`), `forget.ts` (no order), the horizon upsert and the batch delete (`prune.ts`, typed, now also qualified). Two test queries had the mistake and are fixed. No TypeScript code compares a position.
2. **The first load is a fact.** This replaces the R1 line of section 5, item 3 and item 6 of section 11. The table `change_log_quiet` is gone. `change_log_load (connection_id, epoch, loaded, history_before)` holds the fact (`src/changes/first-load.ts`). No row means epoch 0, not loaded. A reader takes the epoch before it reads the source. When the read is complete, it sets `loaded` only if the epoch is still the same. Each delete of an erase moves the epoch in the same transaction as that delete. So a read that started before the last delete committed cannot end the quiet. Nothing reads `last_synced_at` for this, and its meaning and its writes are unchanged.

   | source | the first load is over when |
   |---|---|
   | poll (`syncConnection`) | a successful run finishes, also an empty one |
   | Home Assistant | a snapshot that is not empty has landed; a live event never ends it |
   | push (`ingestRecords`) | the first push that wrote a live record has landed |

   - **Poll, empty run.** The runner cannot tell an empty source from an empty answer. A source that is really empty (a new card, a new calendar) must not silence its first record, so an empty run counts. The plan's "an empty first list is not a finished first load" is applied to the sources that can tell: Home Assistant (a zero-state snapshot is a known fault) and push (an empty push carries no list).
   - **Push.** The first push also sets `history_before` to the time it started. After that, an appearance dated before it is history. So one export split over several pushes records nothing. **Wrongly hides:** a sample measured before the first push that reaches Postern only later (a device that synced late, a metric added to the export afterwards). This needs no knowledge of the connector.
   - **Home Assistant after an erase** stays quiet until its next snapshot, at the next reconnect or start. The erase does not ask for one.
   - **Upgrade.** A connection made before this migration has no row, so its first full read after the upgrade is its first load. There is no backfill from `last_synced_at`.
   - **Cost.** One indexed read per run, push or snapshot, and one write when a first load ends. A routine poll writes nothing. The trigger of an object with no history date reads only the load row, not `connectors`.
3. **For PR 2.** Finance staging still applies no first-load rule. The runner ends the first load after the finance dedup, so a publish step inside that reconcile sees the first run's rows as first load. A staged row that a failed reconcile keeps is published later, when the fact says loaded. If PR 2 needs the state at write time, the stage trigger can stamp it on the row.
4. **Found, not changed: erase keeps the cursor** (`src/core/erase.ts`). The first run after an erase of a cursor-based poll connector is incremental. It ends the first load without a reload. A later full re-read (a wider window, a cursor reset) is then recorded, except what R2 hides.
5. **Found, not changed: the read gate is cluster-wide.** `pg_snapshot_xmin` counts open transactions in every database of the cluster. Probe on the throwaway Postgres 16: a transaction held open in one database (xid 149309), then a commit in a second database (149310), gave the second database the snapshot `149309:149311:149309`. So an open transaction in any database holds every reader back. On the shared throwaway Postgres, another suite's open transaction can make the position tests flake.

## 13. Finance: the publish (PR 2)

Written before the build, from `721c75f`; it overrides sections 1 to 12.

1. **Where.** Last step of `reconcileFinance`, in its transaction and lock. A failed reconcile rolls back; its staged rows stay. A quiet reconcile publishes nothing.
2. **Which rows.** Ingest batches commit alone (`runner.ts:433`). A batch the passes did not see must wait, or its copy of a charge is `appeared` before the join. So one `delete … returning` takes rows finished at the reconcile's first snapshot (`pg_visible_in_snapshot`), plus every visible row of a record it wrote or of a member of a merged row it wrote: a prefix of each record's history, ordered by `seq` in SQL.
3. **What a staged row lacks.** The first-load fact at write time: the stage trigger now applies rules 4 and 5 to provider rows, so a staged provider row is news. Merged rows are always staged, judged by their members. And which merged row hid it (new columns); the state after is read in the same statement.
4. **The decision**, per served id, old to new: gone with a successor, `replaced` per successor, `fields: {id: [old, new]}` only (a merged source id holds member ids); gone without, `removed`; new without a predecessor, `appeared` or `returned`; served on both sides with a real difference, `changed`. A merged row's entry needs a member in the same publish (not: both members in first load; an upgrade's recompute).
5. **Plaid.** The drain keeps the last page's `transactions_update_status`. Before `HISTORICAL_UPDATE_COMPLETE` it tells the runner (a new optional `SyncContext` call) and the first load stays open. Absent or unknown ends it. Wrongly hides: changes until then; all of an Item that never says so.
6. **SimpleFIN** gives no signal. Its first run reads all 365 days, later ones 3 days back. Rule: first successful run, plus R2. Wrongly hides: changes in that run; a correction dated over 7 days before the connection.
7. **Pending to posted.** New REGISTRY field `pending_source_id` (Plaid `pending_transaction_id`, migration 0020, filled from `raw`). A removed row named by a live row of its connection is `replaced` by that row's served id. Unlinked: `removed`, `appeared`. Posted a run earlier: `appeared`, then `replaced`.
8. **Erase or disconnect of one provider: silent.** Erased rows vanish with no entry by rule, so the agent must re-read anyway; telling only merged rows leaves its copy half right. PR 1's quiet erase stays as built.
9. **Bridge re-id.** Plaid: `removed`, `appeared` (`replaced` if merged). SimpleFIN sends no removals: `appeared` per new id; old rows stay served. Not told apart; the read's text says so.
10. **Stage bounds.** `maxEntriesPerSector` rows per user, 30 days. Dropping an unpublished row moves the finance horizon: readers get "too old".
11. **How "one change, one entry" is read.** One charge seen by two providers in different syncs gives `appeared`, then the join's `replaced`; never two `appeared`. Holding the first back waits on a provider that may never see it. An unjoin gives a `replaced` per successor.

## 14. What the build of PR 2 changed

Added after the build (commits `a195b53` to `a1b777a`). Where it disagrees with section 13, this section is correct.

1. **The publish is generic over the REGISTRY.** `src/changes/publish.ts` reads every `serveDeduped` object and its compare rules. `changes.replaces` is a new REGISTRY rule: a text field that names, by source id within its connection, the record it replaced. Only `finance.transaction` sets it (`pending_source_id`). The link is followed in both directions when the publish picks its records, so a pending row and its posted row are judged in one publish.
2. **No step of the publish joins two intermediate results.** Section 13 item 2 said "one `delete … returning`". Built that way, it was correct and slow: the stage fills and empties all day, and a new user's tables have no statistics, so the planner believed one row and re-ran subqueries once per row (1.4 s for 1,100 staged rows; 178 ms in the link lookup on a first sync). Now the records are chosen by set logic over one linear read of the staged ids, each link is an index lookup per record, and one delete takes the chosen records' rows and reads their state.
3. **The horizon after a dropped stage row.** Section 13 item 10 said "moves the finance horizon". `(xmin, 0)` is not enough: a reader can hold exactly that position, and it is not behind it. The prune uses its own transaction id with sequence 1. Readers that start while an older transaction is open can be told "too old" too, which is the safe side. Orphan rows (connection gone) are dropped without moving it.
4. **Erase forgets one more kind of entry.** After an unjoin, the `replaced` entry that names the merged row is filed under a provider's id, so PR 1's rule (forget entries under a merged id) missed it. `forgetMerged` now also deletes a finance `replaced` whose old id is no longer a provider's row. This over-deletes, as PR 1's rule does.
5. **Merged holdings.** Plaid dates a position by its price and gets a few days of credit for it (`freshestMember`). So a SimpleFIN value change can leave the merged values as they were, and then nothing is told. That is correct. A merged holding whose values switch provider because only a date moved is not told.
6. **Migration 0020 follows PR 4's 0019.** The migrator applies files in number order and tolerates a gap, so either PR can merge first.
7. **Tests and mutations.** Each mutation below made its test red; without it the test is green. The harness edits exact, once-only strings, restores each file byte for byte and checks `git status` before and after. The publish mutations were run again on the final code. The migration's backfill was mutated in memory, because the migrator refuses an edited applied file.

   | # | Mutation | Red test (`publish.db` unless named) |
   |---|---|---|
   | M01 | the reconcile never publishes | one provider; re-id at SimpleFIN |
   | M02 | a hidden provider row counts as served | the second provider |
   | M03 / M04 | a new merged row never told / told with no member in the publish | both in one publish / two first loads |
   | M05 | one `replaced` per merged successor only | a join |
   | M06 / M07 | an ended merged row: told `removed` with successors / never told | an unjoin / both remove |
   | M08 | an ended provider row never told `removed` | re-id at Plaid |
   | M09 | a quiet reconcile publishes | quiet reconcile |
   | M10 / M11 | `replaces` ignored / the successor's merged id not followed | linked / linked and joined |
   | M12 | the link followed across connections | not linked |
   | M13 | a successor outside the stage cannot be named | posted a run earlier |
   | M14 | the runner ends the first load whatever the source says | Plaid |
   | M15 to M18 | Plaid: no status, no link, every status loading, first page's status | Plaid; `plaid.test` |
   | M19 | the stage trigger skips rule 4 | SimpleFIN; second load; two first loads; Plaid |
   | M20 / M35 | `as_of` / `balance_at` no longer dates-only | holding / `capture.db` balance |
   | M21 | a merged row never told `changed` | merged holding |
   | M22 / M23 | erase: reconcile not quiet / wipe not quiet | erase whose last step fails / erase; `capture.db` anchor |
   | M24 | `forgetMerged` keeps `replaced` from merged rows | unjoin then erase |
   | M25 / M26 | disconnect: reconcile not quiet / skips forget | disconnect; `capture.db` other / `capture.db` anchor |
   | M27 | erase skips forget | erase; `capture.db` anchor and other |
   | M28 / M29 | no snapshot test / no members clause | snapshot / members |
   | M37 / M38 | the seed drops the record that names / is named by a seeded one | posted after the snapshot / removal after it |
   | M30 / M31 | the horizon never moves / moves to `(xmin, 0)` | age |
   | M32 | orphans moved the horizon | orphan |
   | M33 / M34 | the keep position ordered as text / size pass skipped | size |
   | M36 | a merged row's delete not staged | `capture.db` merged account |
   | MIG1 to MIG4 | backfill without the provider, merged-row, empty-string or string-type test | migration 0020 (in memory) |

8. **Cost.** One sync of 500 transactions with 200 joins, on the shared throwaway database, statistics taken on an empty stage, 10 runs each, interleaved: the reconcile's median is 805 ms without the publish and 838 ms with it. The publish's own statements take 15 to 30 ms; the rest is noise, and the dedup's own update of the transactions table takes most of the time either way. The single-statement version took 1.2 to 1.7 s more under the same statistics.

## 15. What the review of PR 2 changed

Added after the review of the first finance build (commits `c8f0979`, `a0c03f9`; plan, "After the review of the first finance build"). Where it disagrees with sections 13 and 14, this section is correct.

1. **The upgrade is quiet.** Migration 0021 deletes every staged row. A build with staging and no publish staged first loads too, so they are history, not news. No horizon moves: no reader ever got a finance entry from such a build.
2. **A change to what is served is a change.** A merged row that is served before and after a publish is told `changed` when a compared field differs, whichever member moved it. Section 14 item 5 is withdrawn. A consequence: a change to the dedup's own rules, at an upgrade, is told as `changed` for each merged record whose values it moves.
3. **A `replaced` entry carries what differs.** Its fields are `id` and every compared field whose value differs between the old record, as the agent last knew it (the first before-value staged for it), and the new record. Date-only fields travel only with a real one. Two kinds of field are left out: the `changes.replaces` field itself, and the fields of a new REGISTRY rule, `changes.sourceRefs` (a field that names a record by its source id within its own connection: a transaction's or a position's account). Between two connections those differ by construction, as the ids do. So a join or an unjoin whose values do not change is `{id}` only. For the read's tool text (PR 4): "A `replaced` entry whose fields hold only `id` is a change of id only (for example, two banks' copies of one charge were joined), not news from the bank; any other field in it is a served value that differs between the old record and the new one."
4. **Pending to posted, in every order.** One `replaced` from the pending id, with the fields that differ, in the first publish that holds the posted one:

   | Order | The agent sees |
   |---|---|
   | posted and the pending one's removal in one run | `replaced posted from pending` |
   | posted first, pending still served | `replaced posted from pending`; at the pending one's removal, nothing |
   | pending removed first | `removed pending`; then `replaced posted from pending` |
   | pending arrives after the posted one | nothing; at its removal, `replaced posted from pending` |
   | both in a first load, pending removed later | `replaced posted from pending` |

   The record of changes is the memory for the second and fourth rows: the publish looks for an earlier `replaced` from the pending id (an index, 0022). In the second row the pending row is still served after the `replaced`, until the bank removes it.
5. **Erase by members.** An entry that names a merged row lists, in `change_log.members` (0021), every connection whose data it may hold: the merged row's members now, the members its staged rows named, and its anchor. Forgetting a connection deletes its own entries and every entry that lists it, and never another bank's. When one of the deleted entries had members, the sector's horizon moves in the same statement, so a reader from before is told "too old". The first build's two rules (every merged entry; every `replaced` from a row that is no longer a provider's) are gone.
6. **The quiet reconcile drops what is staged.** Erase and disconnect run it. It deletes the user's staged rows and, if there were any, moves the finance horizon. Before, the rows waited and the next reconcile published a survivor's change as `appeared` for a purchase the agent knew under the merged id (the review's probe I). Normally nothing is staged then: every reconcile publishes what it staged.
7. **Plaid's loading state has a date rule and an end.** The first successful run ends the first load whatever Plaid says. While Plaid says history is still arriving, `change_log_load.history_before` is the start of the UTC day before the first load started, and `history_loading_until` is the first load's start plus `historyLoadingDays` (7). The trigger treats an appearance dated before `history_before` as history only until `history_loading_until`. The first run after that instant, or after Plaid says the history is complete, clears both. `describe_context` says `history_loading` per connection.
   - Not the plan's exact words: the line is the first load, not the connection's creation. They are the same for a new connection. After an erase (the reload) and for a connection made before the upgrade, the first load is the right line.
   - The day before: a bank dates a purchase by its own calendar day (Plaid sends a date, read as 00:00 UTC), and "today" in a time zone west of UTC is yesterday in UTC. So up to two days of purchases from before the connection are told as news.
   - What it wrongly hides: a charge dated two or more days before the first load that the bank sends late, while the history is still arriving.
   - Not changed: the first successful run is the first load, quiet as for every source. A purchase made today that arrives in that run is not told.
8. **A failing publish keeps the dedup.** That `reconcileFinanceBestEffort` swallows a reconcile's error is older than PR 2. The first PR 2 build added a new failure: the publish ran inside the dedup's transaction, so its failure rolled the dedup back, and both providers' copies stayed served for as long as it failed. Now the publish runs in a savepoint. Its failure is logged, its rows wait, and the dedup commits. If it keeps failing, the stage's age and size bounds hold, with the horizon.
9. **One publish is bounded.** It takes the oldest eligible staged rows, at most `publishBatchRecords` (5,000), and their records, then the records joined to them (at most six rounds). Migration 0022 indexes the stage by (user, seq), by record, and by the merged row a staged row names, so each step reads what the batch needs, not the whole stage. When eligible rows are left, the reconcile runs again in a new transaction, with its own dedup pass, until the stage is published. The lock is held for one batch at a time. A round re-runs the whole dedup pass; at the stage's size bound that is 100 rounds, once.
10. **Tests and mutations.** Each mutation below made its test red; without it the test is green. The harness edits exact, once-only strings, restores each file byte for byte and checks `git status` before and after. The migrations were mutated in memory, because the migrator refuses an edited applied file.

   | # | Mutation | Red test (`publish.db` unless named) |
   |---|---|---|
   | M01 | the reconcile never publishes | one provider; re-id at SimpleFIN |
   | M02b | a hidden provider row served under its own id (M02, on `servedNow`, is now equivalent: it only sees merged ids, whose pointer is always null) | the second provider |
   | M03 / M04 | a new merged row never told / told with no member in the publish | both in one publish / two first loads |
   | M05 | one `replaced` per merged successor only | a join |
   | M06 / M07 / M08 | an ended merged row told `removed` with successors / merged never told / provider never told | an unjoin / both remove / re-id at Plaid |
   | M09 | a quiet reconcile publishes | quiet reconcile |
   | M10 / M11 / M12 | `replaces` ignored / the successor's merged id not followed / the link followed across connections | linked, posted earlier, pending removed first / linked and joined / not linked |
   | M13 | a successor outside this publish never linked | posted earlier; first-load link; late pending |
   | M14 / M14b | the runner says Plaid's history is complete / the first build's rule | Plaid / Plaid; deadline |
   | M15 to M18, X7 | Plaid: no status, no link, every status loading, first page's status; INITIAL counts as complete | Plaid; `plaid.test` |
   | M19 / X5 | the stage trigger skips rule 4 / applies it to inserts only | SimpleFIN, second load, two first loads, Plaid / second load, two first loads |
   | M20 / M35 | `as_of` / `balance_at` no longer dates-only | holding / `capture.db` balance |
   | M21 / X6 | a merged row never told `changed` / only when a member changed a value | merged holding and both switch tests / both switch tests |
   | M22 / M23 | erase: reconcile not quiet / wipe not quiet | erase whose last step fails / erase that no entry names |
   | M24 / N02 / N03 | the forget ignores members / no members written / the forget takes every merged entry | unjoin then erase / unjoin then erase / another bank |
   | N04 / N05 | every erase moves the horizon / the forget never does | another bank / erase; unjoin then erase |
   | M25 / M26 / M27 | disconnect not quiet / disconnect skips the forget / erase skips it | disconnect, `capture.db` other / disconnect after an unjoin / erase, `capture.db` anchor and other |
   | M28 / M29 / X1 | no snapshot test / no members clause / own rows not eligible | snapshot / members / both in one publish |
   | M37 / M38 | the batch drops the record that names / is named by a taken one | posted after the snapshot / removal after it |
   | M30 / M31 / M32 / M33 / M34 | the prune: no horizon, `(xmin, 0)`, orphans move it, text order, size pass skipped | age / age / orphan / size / size |
   | M36 | a merged row's delete not staged | `capture.db` merged account |
   | X2 / X3 / X4 | a removed row as successor / no live-connection check / a hidden row comes back `returned` | named by a removed and a live one / connection deleted outside erase / three-way account |
   | X8 / X9 | the fold keeps the last before-value / served-before from the last row | two changes before one publish / removed and back |
   | N06 / N07 / N08 | the date line is the instant / its own day / ignored by the trigger | Plaid |
   | N09 / N10 / N11 / N12 | the trigger, the finish, `describe_context` ignore the deadline / never says loading | deadline / deadline / deadline / Plaid |
   | N13 / N14 | a `replaced` carries no fields / `sourceRefs` ignored | linked, posted earlier, Plaid / the second provider |
   | N15 / N16 / N17 | no predecessor edge / only in the same publish / no suppression | posted earlier, pending removed first / same / late pending |
   | N18 / N19 | the record check always links / never links | posted earlier, named by a removed and a live one / first-load link, late pending |
   | N20 / N21 / N22 | the quiet reconcile keeps the stage / moves no horizon / moves it with nothing staged | quiet / quiet / quiet with nothing staged |
   | N23 | no savepoint | a publish that fails |
   | N24 / N25 / N26 | no batch bound / one batch only / no group expansion | the bound / the bound / never splits |
   | N01, MIG1 to MIG4 | 0021 without its delete; 0020's backfill without each of its four tests | migrations 0021 and 0020 (in memory) |

11. **Cost.** On the shared throwaway database, statistics taken on an empty stage.
    - One sync of 500 transactions with 200 joins, 10 runs each, interleaved: the reconcile's median is 644 ms with the publish and 551 ms without it. The publish alone takes 71 ms (median, every statement and the decision).
    - One publish of a full batch (5,000 records) takes 232 ms with 10,000 records staged and 267 ms (median of 21) with 100,000. The process heap grows by at most 9 MB during one. Draining 100,000 takes 21 transactions and 6.2 s, each with its dedup pass.
    - The one step that grows with the stage is the pick of the oldest rows when the planner does not take the (user, seq) index: a top-N sort under 1 MB, 3.7 ms at 10,000 and 19.9 ms at 100,000. With the index it is 0.9 to 2.7 ms at both sizes.
