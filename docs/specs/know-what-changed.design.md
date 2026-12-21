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
   - Gmail labels are stored in the `labels` column (`gmail.ts:344`, `db/schema.sql:372`) and `get_record` serves them, but they are not in the REGISTRY (`src/core/schema.ts:354`), so they are not compared: a label change, starring included, is not recorded. The tool text must not promise it. Whether to record it is a gap to decide.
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

## 13. What the build of the read (PR 4) decided and found

1. **One snapshot.** The position check, the page and the current values run in one read-only REPEATABLE READ transaction. Read separately, a prune that commits between the check and the page deletes entries the check said were still held, and the answer is short but says `ok`. A test runs a real prune between the two steps.
2. **`too_old` delivers what is still held.** One cursor spans several sectors. A reset when one sector is pruned past the cursor would silently skip the other sectors' changes. So `too_old` names the sectors, the entries that remain still come, and the cursor continues.
3. **An empty poll moves the cursor.** A page that is not full continues from the gate (or from the cursor, if that is later). So a poll with nothing new does not read the same entries again.
4. **`since` is exact.** The start is just before the first entry, in position order, seen at or after `since`, over the asked sectors, and never after the gate. To tell what a time is too old for, the record must know two times it did not keep: when its generation began, and the newest `seen_at` a prune removed in each sector. Migration 0021 adds both. Neither default rewrites a row: on a table shaped like 0018, the migration kept row 1's `xmin` and the file node, so the restore canary does not fire.
5. **"Ahead of the cluster" is `> xmax`, not `>=`.** A fresh cursor IS the gate, and on an idle cluster xmin equals xmax. With `>=`, every fresh cursor used before the next write was a reset.
6. **The held-back check had two lower bounds** (after the cursor, and at or above the gate). For that `exists`, the planner chose a sequential scan of the whole `change_log`: 1,725 buffers, while the page itself read 6. It is now one row-comparison start, ordered like the index, `limit 1`. A test bounds the buffers of a page of 100 out of 30,000 entries (under 60; 450 with either old form).
7. **`get_schema` serves the REGISTRY without `changes`.** The read already applies those rules, and an agent cannot act on them. Serving them would make every `get_schema` answer bigger for nothing.
8. **`includeCurrent` uses `query`'s own SELECT builder,** so it has the same rules by construction: user scope, live rows only, served finance rows only, default fields only. It shares one exposure with `query`: with no statistics (after a bulk load, before autovacuum analyzes the table), the built statement walks the user's primary-time index. That was 26 ms for 100 ids among 100,000 contacts, against 0.55 ms with statistics.
9. **Cost** (local Docker, 100,000 contact entries made by real writes, statistics current, p50 / p95):

    | read | ms |
    |---|---|
    | page of 100, one sector | 3.7 / 5.0 |
    | page of 100, every granted sector | 4.8 / 6.1 |
    | page of 100, with current values | 5.7 / 8.1 |
    | page of 500, with current values | 12.7 / 22.9 |
    | start from now | 1.5 / 2.3 |
    | `since` the middle of the record | 11.9 / 14.1 |
    | `since` the last 1,000 entries | 16.1 / 26.6 |

    A page with current values is about twice the bytes (55 KB against 29 KB for 100 contacts). A `since` start reads the sector from its oldest entry, filtered on `seen_at`, so its cost grows with the sector, up to the 500,000 cap. It is a start, not the poll.
10. **The gate is the cluster's, not the database's.** Transaction ids and `pg_current_snapshot()` span every database in the Postgres cluster. A probe opened a write transaction in the maintenance database: a read in the Postern database answered `count: 0, held_back: true` until it rolled back. In the shipped compose, the cluster is Postern's own. On a shared cluster, another application's long transaction holds every read back (signalled, never skipped), and one left idle in a transaction holds it back until it ends. The same applies to "start from now": the cursor is the gate, so it can sit behind writes already committed, and those come again. The full suite failed seven tests this way while another suite ran on the shared test cluster. The tests now do what the tool text tells an agent: ask again while `held_back` is true.
11. **Gap to decide:** Gmail labels and stars are not recorded (section 1, item 9).

## 14. What the fix round of the read changed

This section supersedes 13.4 (`since` is exact) and the `since` rows of 13.9.

1. **No input reaches a database error.** The cursor is `c1.<generation>.<txid>.<seq>.<told>.<sectors>.<kinds>`. A number past its Postgres type (xid8: 2^64-1, bigint: 2^63-1), any other shape, or more than 512 characters is answered as `reset`. `since` must be ISO-8601 with a zone. A date that does not exist (`2026-02-30T00:00:00Z`) is refused, not rolled over to March. The range is 1970-01-01 to the server's time plus 5 minutes (a client clock a little ahead still works). A time further ahead is refused with the server's time in the message. A fraction past milliseconds is cut, so the start can only move earlier. One test sends 38 hostile inputs (cursor, `since`, `sectors`, `kinds`, `limit`, `includeCurrent`) through core, REST and MCP: REST answers exactly 200, 400 or 403 as core does, never 500, and MCP never gives Postgres text.
2. **One call costs about a page.** `seen_at` is the writer's transaction start, and the position is the transaction id, which a transaction takes at its first write. The two are not ordered alike, so the first entry seen at or after a time could only be found by reading the sector from its oldest entry. Now:
   - **The clock** (`change_log_clock`, `src/changes/clock.ts`). About once a minute, while anything takes transaction ids, the scheduler writes one row: the database time, and the snapshot's xmax read before that time. Every transaction that starts later takes an id at or above it. So the newest row at or before `since` is a lower bound for every entry seen at or after `since`.
   - **The window.** Each call examines at most `CHANGE_BOUNDS.readScanEntries` (2,000) entries, merged over the sectors, from that bound (for `since`) or from the cursor (for `kinds`). A `kinds` page that matches little is short or empty, with `has_more: true` and a cursor that moved past everything examined. A rare kind over a long record takes about (entries / 2,000) calls of about 5 ms each.
   - **The `since` start is exact** when its first match is inside the window. It is not exact only when more than 2,000 entries were written between the clock row and `since`. Then some changes seen just before `since` can come.
   - **The invariant this needs:** every writer of the record stamps `seen_at` no later than its transaction takes its id (the column default `now()` does), and the database clock does not step backward. PR 2's finance publish must keep this.
   - **No index on `change_log`, by choice.** The added write cost per entry is 0 and the added size per entry is 0 B. The review's estimate for an added index was about 20 µs and 250–410 B per entry; that was not measured here, because no index was added. Also, the migrator runs each file in a transaction, so `CREATE INDEX CONCURRENTLY` cannot run there. A plain build on 3,000,000 entries locks out every capture write while it runs, and it waits behind any session that is idle in a transaction.
   - **The added cost:** one row of about 100 B (with its index) per minute, which is at most about 4 MB at the 30-day age bound (the prune removes older rows and rows of another generation), plus one `moved_by` column on the small horizon table. Migration 0021 changes only the two small control tables and creates an empty table. It does not touch `change_log` and takes no lock on it.
   - **Proof:** a test counts the shared buffers (`EXPLAIN (ANALYZE, BUFFERS)`) at 60,000 entries. The page reads about 12, the `since` start about 9 and a `kinds` window about 90. The old forms of the `since` start and the `kinds` page read the whole sector (more than 1,500 buffers), and the test goes red with either one restored.
3. **A hold says since when.** `held_since` is the start of the transaction that holds the gate. It comes from `pg_stat_activity.backend_xid`, or from `pg_prepared_xacts` for a prepared transaction. If Postgres hides that from this role, the time of the oldest waiting entry is used. Past `CHANGE_BOUNDS.heldWarnAfterMs` (5 minutes), a message tells the person to look in `pg_stat_activity` for a session idle in a transaction. Nothing ends a session and nothing skips the gate. `held_back` is now given only on a page with `has_more: false`, so "call again now" and "wait" are never said together.
4. **A cursor follows one question.** The cursor carries its sectors and kinds. A call that asks for others under it is refused (400), because the cursor moved past entries the new question never looked at. Asking for all five kinds is the same question as asking for none. With no `sectors`, the cursor follows every sector granted at the time of each call.
5. **`too_old` is said once per cursor walk.** A prune deletes only below the gate, so after one call a cursor is above the horizon of every sector it read. It stays below another sector's horizon while its pages are still in older entries of other sectors, and before this change every such page said `too_old` again. A horizon carries `moved_by`, the id of the prune transaction that last moved it. Prune batches commit one after another, so a later move has a higher id. The cursor carries `told`, the newest move it was told about, and a sector is reported only for a move after that. A `since` start weighs every horizon, so its cursor starts told. Edge: with no `sectors`, a sector granted later whose horizon moved before `told` is not reported.
6. **An exactly full last page says `has_more: false`.** The read takes one entry more than the page.
7. **The tool text** now says that a cursor follows its sectors and kinds, that Gmail label and star changes are not recorded, and that a start from now under a hold can repeat changes.
8. **Cost**, 3 sectors of 500,000 entries each, median of 7 calls on local Docker:

    | read | before (ms) | after (ms) |
    |---|---|---|
    | page of 100 from the record's start | 5.1 | 4.8 |
    | `since` before every entry | 6.0 | 7.3 |
    | `since` after every entry | 262.9 | 4.2 |
    | `kinds: [replaced]` from the record's start (no match) | 344.0 | 5.5 |
    | 10 parallel `since` calls (wall) | 580 (review) | 28 |

9. **Not covered.** `describe_context` does not yet carry the hold. The recommendation is one server-level fact past the threshold, "changes held back since X", so an agent that does not poll still sees it. The migration was renumbered from 0019 to 0021, because Home Assistant takes 0019 and finance takes 0020.

## 15. The bound comes from a time budget (second fix round)

This section supersedes the bound of 2,000 in 14.2.

1. **Why.** The caller is an LLM agent, and it pays a whole model turn per call. With 2,000 entries per call, `kinds: ["replaced"]` from an old cursor over 3 sectors of 500,000 entries took 751 calls, each one empty with `has_more: true`. No agent will make that many calls.
2. **The budget.** The worst call (a filter that matches nothing) may cost about 25 ms. A page and a `since my last poll` start stay at about 4 ms.
3. **What makes the budget reachable:**
   - **Every walk is a pipeline.** Nothing is materialized. A page stops at its last row and a `since` start at its first match, so neither pays for the bound.
   - **The walk numbers its rows**, so the last row of a full window comes back from the same walk. A second walk to find the window's end costs about 0.15 µs more per entry.
   - **The gate and the clock row are read first and passed as values.** When they were subqueries, the planner could not see them. At a window of 100,000 it changed plans, and the poll-style `since` went from 3.4 ms to 28.8 ms.
   - **A filtered walk carries only position, sector and kind.** The page's own entries are then fetched by key. Full rows through the merge cost about a third more per entry.
4. **The cost.** One examined entry costs about 0.25–0.3 µs. The merge over sectors alone is about 0.15–0.2 µs of that, and a single-sector walk is about 0.11 µs. So `CHANGE_BOUNDS.readScanEntries` is **70,000**.
5. **Measured** on local Docker, 3 sectors of 500,000 interleaved entries, median of 9 calls:

    | read | ms |
    |---|---|
    | page of 100 | 4.7 |
    | `since` now (after every entry) | 4.2 |
    | `since` before every entry | 4.7 |
    | worst call: `kinds: [replaced]`, nothing matches | 24.1 (p90 26.8) |
    | 10 parallel worst calls on the pool of 10 (wall) | 74 |
    | the whole walk of that filter | 22 calls, 658 ms in all |

    Over 6 sectors, the worst call was 25.1 ms (measured at 60,000 entries per sector). The walk over the full record, 6 sectors at the cap (3,000,000 entries), takes 43 calls (computed). The shared test server holds its data on a 3.9 GB tmpfs and cannot hold that record: one attempt filled it.
6. **The plan is pinned.** In the full test suite (a record shared by many users), the planner rated the ordered walk of 70,000 rows as costly. It chose a parallel scan of the whole table with a sort on disk: 11,357 buffers for a `since` start that reads under 60. Another user's interleaved entries reproduce this in one test. So the read's transaction runs its walks with `enable_seqscan` and `enable_bitmapscan` off (`SET LOCAL`, sent with its `begin`), and the ordered index walk is the only way in. `jit` goes off too: a statement that costs 10^10 on paper is compiled first, which took 56 ms for a 0.03 ms statement. The defaults come back before the current values are read, because that statement is `query`'s and keeps its own plan. Turning sorts off made that JIT case happen, so sorts stay on.
7. **No index.** The scan bound meets the budget, so the write path and the size per entry are unchanged.
8. **The test** sizes its sector from the real bound (two windows and more), with another user's entries interleaved. It compares the buffers of one filtered call with the same call where the bound is raised past the sector. The bounded call read 1,788 buffers and the unbounded one 3,829, a share of 0.47. Each statement is explained under the `begin` and `set local` statements the read itself sent. It is red when the walk, the `kinds` window or the `since` window is unbounded, and when the plan is not pinned. The tests of how a walk crosses windows use a bound of 2,000 at run time.
9. **The tool text** now says that under a filter, an empty page with `has_more: true` is normal, and that the agent calls again with the new cursor.


## 16. One budget per call, and a cursor that narrows (third fix round)

This section supersedes 14.4 (a cursor follows one question), the edge in 14.5, and the cursor format in 14.1.

1. **A cursor narrows, never widens.** Under a cursor, `sectors` and `kinds` may be left out (the cursor's own, less any sector that is no longer granted) or name fewer of them, and the next cursor follows what the call asked. A call that names a sector or kind the cursor does not follow is refused (400). The cursor continues from where it last looked, so a wider question would skip what the cursor never looked at. A narrower question is safe for the same reason: the cursor looked at everything it asks for. The price is that narrowing is one way: a cursor narrowed from "every granted sector" no longer picks up a sector granted later.
   - **A sector taken away never strands a cursor.** Before, a cursor made with `[contacts, calendar]` got 403 with both sectors, 400 with `[contacts]` and 400 with none, after calendar was taken away. The refusal's only advice was a new cursor from now, which lost a contact committed after the last read. Now a call that names the sector gets 403 with one sentence on how to go on: "A cursor goes on without calendar: call again naming only sectors you are granted, or leave sectors out to follow the cursor's sectors that are still granted". REST shows the sentence too. `AccessDenied` takes an optional `hint`, and `errorToStatus` adds it to the body (that is the only change to the shared auth and REST code). With `[contacts]`, or with no sectors, the change is delivered. With no sectors, the answer's `message` says "calendar is no longer granted: this cursor now follows contacts". The next cursor drops calendar for good, because it did not look at calendar while calendar was away. If none of the cursor's sectors is still granted, the answer is 403 with the advice to start a new cursor.
   - A cursor that names a sector this build does not know is a `reset`.
2. **One budget per call.** Before, a call's walks each had a full window: the `since` start, the page, and the held-back check. The held-back check ran on every call, also when `has_more` threw its answer away. Now one budget (`readScanEntries`) covers every walk of a call. The `since` start says how many entries it examined: the walk marks its last row with `lead`, which looks one row ahead and keeps the walk a pipeline. The page gets what is left, and the held-back check runs only when there is nothing more to read now, with what the page left. Measured on local Docker at the real bound (140,000 entries below the gate and 70,000 above it, median of 9, both columns in the same run):

    | shape | before (ms) | after (ms) |
    |---|---|---|
    | page of 500, no filter | 6.2 | 5.9 |
    | `kinds` matching nothing, a full window below the gate | 38.7 | 27.2 |
    | `kinds`, half a budget below the gate and the rest above it | 31.9 | 27.4 |
    | `since`, no match in a full window | 25.2 | 27.0 |
    | `since` + `kinds` | 57.0 | 24.9 |
    | `since` + `kinds`, entries above the gate | 31.7 | 27.9 |

    The test counts entries examined (the rows of every scan of `change_log`, by `EXPLAIN ANALYZE`), not buffers, because a count does not depend on how rows lie on disk. At a bound of 3,000, five shapes each examine at most the budget plus the page plus 10. It is red when the held-back check runs with its own full window, on every call or only at the gate, and when the page gets its own full window after a `since` start.
3. **A `kinds` window that ends exactly at the last entry says `has_more: false`.** The walk looks one entry past its window. If nothing is there, the window reached the gate.
4. **`told` speaks for named sectors.** The cursor is now `c1.<generation>.<txid>.<seq>.<told>.<toldFor>.<sectors>.<kinds>`. `toldFor` is a bit mask in hex (one or two characters) of the sectors `told` speaks for. The bits are `CURSOR_SECTOR_BITS`, which is append only, and a unit test fails if a bit moves or a sector has none. A sector outside the mask is weighed as told nothing, so a sector granted after the cursor was told of a later prune is still told of its own older one. When `told` moves, the mask becomes the sectors asked in that call. When nothing is said, the asked sectors join the mask. The mask must shrink when `told` moves: a value set while calendar was away does not speak for calendar's prunes in that time. A sector with no bit is never in a mask, so at worst a prune is said twice, never not at all. The read is not released, so no cursor of the old seven-part form is in an agent's hands; one would be a `reset`.
5. **A hold is measured by the database's clock.** `held_since` comes from the database, so its age is now computed there too (`clock_timestamp()`), not with this process's clock.
6. **With no clock row at or before `since`** (the first minute of a record, or a scheduler that never ran), the lower bound is 0, and the window starts at the oldest entry still held. That is correct: it can only bring changes seen before `since` first.
7. **The tests the review asked for**, each red on its mutation: a window over sectors of very different density, with each sector's walk given a share of the window; `told` moving on every call, which loses a prune made while a sector was away; a `since` window with no match that jumps to the gate; the defaults not restored before the current values; `SET` for the session in place of `SET LOCAL` (the next user of the pooled connection then runs without table scans); and `>` for `>=` on the `since` match. The last one cannot show with a `since` that has a fraction past milliseconds, because that fraction is cut and `seen_at` keeps microseconds. The test plants an entry on a whole millisecond.
8. **The REST edge.** `POST /api/changes` is registered like the read mirror's routes under the cross-site guard (ADR 0044): the bearer is the gate, and the body is read as JSON whatever type it declares.

## 17. Finance: the publish (PR 2)

Written before the build, from `721c75f`; it overrides sections 1 to 12. (Written as section 13; renumbered after the read merged its own sections 13 to 16.)

1. **Where.** Last step of `reconcileFinance`, in its transaction and lock. A failed reconcile rolls back; its staged rows stay. A quiet reconcile publishes nothing.
2. **Which rows.** Ingest batches commit alone (`runner.ts:433`). A batch the passes did not see must wait, or its copy of a charge is `appeared` before the join. So one `delete … returning` takes rows finished at the reconcile's first snapshot (`pg_visible_in_snapshot`), plus every visible row of a record it wrote or of a member of a merged row it wrote: a prefix of each record's history, ordered by `seq` in SQL.
3. **What a staged row lacks.** The first-load fact at write time: the stage trigger now applies rules 4 and 5 to provider rows, so a staged provider row is news. Merged rows are always staged, judged by their members. And which merged row hid it (new columns); the state after is read in the same statement.
4. **The decision**, per served id, old to new: gone with a successor, `replaced` per successor, `fields: {id: [old, new]}` only (a merged source id holds member ids); gone without, `removed`; new without a predecessor, `appeared` or `returned`; served on both sides with a real difference, `changed`. A merged row's entry needs a member in the same publish (not: both members in first load; an upgrade's recompute).
5. **Plaid.** The drain keeps the last page's `transactions_update_status`. Before `HISTORICAL_UPDATE_COMPLETE` it tells the runner (a new optional `SyncContext` call) and the first load stays open. Absent or unknown ends it. Wrongly hides: changes until then; all of an Item that never says so.
6. **SimpleFIN** gives no signal. Its first run reads all 365 days, later ones 3 days back. Rule: first successful run, plus R2. Wrongly hides: changes in that run; a correction dated over 7 days before the connection.
7. **Pending to posted.** New REGISTRY field `pending_source_id` (Plaid `pending_transaction_id`, migration 0022, filled from `raw`). A removed row named by a live row of its connection is `replaced` by that row's served id. Unlinked: `removed`, `appeared`. Posted a run earlier: `appeared`, then `replaced`.
8. **Erase or disconnect of one provider: silent.** Erased rows vanish with no entry by rule, so the agent must re-read anyway; telling only merged rows leaves its copy half right. PR 1's quiet erase stays as built.
9. **Bridge re-id.** Plaid: `removed`, `appeared` (`replaced` if merged). SimpleFIN sends no removals: `appeared` per new id; old rows stay served. Not told apart; the read's text says so.
10. **Stage bounds.** `maxEntriesPerSector` rows per user, 30 days. Dropping an unpublished row moves the finance horizon: readers get "too old".
11. **How "one change, one entry" is read.** One charge seen by two providers in different syncs gives `appeared`, then the join's `replaced`; never two `appeared`. Holding the first back waits on a provider that may never see it. An unjoin gives a `replaced` per successor.

## 18. What the build of PR 2 changed

Added after the build (commits `a195b53` to `a1b777a`). Where it disagrees with section 17, this section is correct.

1. **The publish is generic over the REGISTRY.** `src/changes/publish.ts` reads every `serveDeduped` object and its compare rules. `changes.replaces` is a new REGISTRY rule: a text field that names, by source id within its connection, the record it replaced. Only `finance.transaction` sets it (`pending_source_id`). The link is followed in both directions when the publish picks its records, so a pending row and its posted row are judged in one publish.
2. **No step of the publish joins two intermediate results.** Section 17 item 2 said "one `delete … returning`". Built that way, it was correct and slow: the stage fills and empties all day, and a new user's tables have no statistics, so the planner believed one row and re-ran subqueries once per row (1.4 s for 1,100 staged rows; 178 ms in the link lookup on a first sync). Now the records are chosen by set logic over one linear read of the staged ids, each link is an index lookup per record, and one delete takes the chosen records' rows and reads their state.
3. **The horizon after a dropped stage row.** Section 17 item 10 said "moves the finance horizon". `(xmin, 0)` is not enough: a reader can hold exactly that position, and it is not behind it. The prune uses its own transaction id with sequence 1. Readers that start while an older transaction is open can be told "too old" too, which is the safe side. Orphan rows (connection gone) are dropped without moving it.
4. **Erase forgets one more kind of entry.** After an unjoin, the `replaced` entry that names the merged row is filed under a provider's id, so PR 1's rule (forget entries under a merged id) missed it. `forgetMerged` now also deletes a finance `replaced` whose old id is no longer a provider's row. This over-deletes, as PR 1's rule does.
5. **Merged holdings.** Plaid dates a position by its price and gets a few days of credit for it (`freshestMember`). So a SimpleFIN value change can leave the merged values as they were, and then nothing is told. That is correct. A merged holding whose values switch provider because only a date moved is not told.
6. **One migration.** Written as 0020 to 0022; folded into one migration, 0022, when the read merged its 0021 (section 19 item 11).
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
   | MIG1 to MIG4 | backfill without the provider, merged-row, empty-string or string-type test | the migration's backfill (in memory) |

8. **Cost.** One sync of 500 transactions with 200 joins, on the shared throwaway database, statistics taken on an empty stage, 10 runs each, interleaved: the reconcile's median is 805 ms without the publish and 838 ms with it. The publish's own statements take 15 to 30 ms; the rest is noise, and the dedup's own update of the transactions table takes most of the time either way. The single-statement version took 1.2 to 1.7 s more under the same statistics.

## 19. What the review of PR 2 changed

Added after the review of the first finance build (commits `c8f0979`, `a0c03f9`; plan, "After the review of the first finance build"). Where it disagrees with sections 17 and 18, this section is correct.

1. **The upgrade is quiet.** Migration 0022 deletes every staged row. A build with staging and no publish staged first loads too, so they are history, not news. It also staged some real news, and the read is merged, so an agent may hold a cursor from before: the migration moves each such user's finance horizon, and that cursor is told "too old" for finance.
2. **A change to what is served is a change.** A merged row that is served before and after a publish is told `changed` when a compared field differs, whichever member moved it. Section 18 item 5 is withdrawn. A consequence: a change to the dedup's own rules, at an upgrade, is told as `changed` for each merged record whose values it moves.
3. **A `replaced` entry carries what differs.** Its fields are `id` and every compared field whose value differs between the old record, as the agent last knew it (the first before-value staged for it), and the new record. Date-only fields travel only with a real one. Two kinds of field are left out: the `changes.replaces` field itself, and the fields of a new REGISTRY rule, `changes.sourceRefs` (a field that names a record by its source id within its own connection: a transaction's or a position's account). Between two connections those differ by construction, as the ids do. So a join or an unjoin whose values do not change is `{id}` only. For the read's tool text (PR 4): "A `replaced` entry whose fields hold only `id` is a change of id only (for example, two banks' copies of one charge were joined), not news from the bank; any other field in it is a served value that differs between the old record and the new one."
4. **Pending to posted, in every order.** One `replaced` from the pending id, with the fields that differ, in the first publish that holds the posted one:

   | Order | The agent sees |
   |---|---|
   | posted and the pending one's removal in one run | `replaced posted from pending` |
   | posted first, pending still served | `replaced posted from pending`; at the pending one's removal, nothing |
   | pending removed first | `removed pending`; then `replaced posted from pending` |
   | pending arrives after the posted one | nothing; at its removal, `replaced posted from pending` |
   | both in a first load, pending removed later | `replaced posted from pending` |

   The record of changes is the memory for the second and fourth rows: the publish looks for an earlier `replaced` from the pending id (an index, migration 0022). In the second row the pending row is still served after the `replaced`, until the bank removes it.
5. **Erase by members.** An entry that names a merged row lists, in `change_log.members` (migration 0022), every connection whose data it may hold: the merged row's members now, the members its staged rows named, and its anchor. Forgetting a connection deletes its own entries and every entry that lists it, and never another bank's. When one of the deleted entries had members, the sector's horizon moves in the same statement, so a reader from before is told "too old". The first build's two rules (every merged entry; every `replaced` from a row that is no longer a provider's) are gone.
6. **The quiet reconcile drops what is staged.** Erase and disconnect run it. It deletes the user's staged rows and, if there were any, moves the finance horizon. Before, the rows waited and the next reconcile published a survivor's change as `appeared` for a purchase the agent knew under the merged id (the review's probe I). Normally nothing is staged then: every reconcile publishes what it staged.
7. **Plaid's loading state has a date rule and an end.** The first successful run ends the first load whatever Plaid says. While Plaid says history is still arriving, `change_log_load.history_before` is the start of the UTC day before the first load started, and `history_loading_until` is the first load's start plus `historyLoadingDays` (7). The trigger treats an appearance dated before `history_before` as history only until `history_loading_until`. The first run after that instant, or after Plaid says the history is complete, clears both. `describe_context` says `history_loading` per connection.
   - Not the plan's exact words: the line is the first load, not the connection's creation. They are the same for a new connection. After an erase (the reload) and for a connection made before the upgrade, the first load is the right line.
   - The day before: a bank dates a purchase by its own calendar day (Plaid sends a date, read as 00:00 UTC), and "today" in a time zone west of UTC is yesterday in UTC. So up to two days of purchases from before the connection are told as news.
   - What it wrongly hides: a charge dated two or more days before the first load that the bank sends late, while the history is still arriving.
   - Not changed: the first successful run is the first load, quiet as for every source. A purchase made today that arrives in that run is not told.
8. **A failing publish keeps the dedup.** That `reconcileFinanceBestEffort` swallows a reconcile's error is older than PR 2. The first PR 2 build added a new failure: the publish ran inside the dedup's transaction, so its failure rolled the dedup back, and both providers' copies stayed served for as long as it failed. Now the publish runs in a savepoint. Its failure is logged, its rows wait, and the dedup commits. If it keeps failing, the stage's age and size bounds hold, with the horizon.
9. **One publish is bounded.** It takes the oldest eligible staged rows, at most `publishBatchRecords` (5,000), and their records, then the records joined to them (at most six rounds). The migration indexes the stage by (user, seq), by record, and by the merged row a staged row names, so each step reads what the batch needs, not the whole stage. When eligible rows are left, the reconcile runs again in a new transaction, with its own dedup pass, until the stage is published. The lock is held for one batch at a time. A round re-runs the whole dedup pass; at the stage's size bound that is 100 rounds, once.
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
   | N01, MIG1 to MIG4 | the upgrade without its delete; the backfill without each of its four tests | the migration (in memory) |
   | R01 / R02 / R03 | through the read: the forget moves no horizon / keeps the old `moved_by` / writes no `seen_at` | `publish-read.db`: an erase that takes entries about data that stays |
   | R04 / R05 | through the read: no members / the forget takes every merged entry | same / an erase of another bank |
   | R06 / R07 / R08 | through the read: a `replaced` carries no fields / `sourceRefs` ignored / no batch bound | `publish-read.db`: replaced / join / several batches |
   | R09 / R10 / R11 | the forget, the prune's first batch, the quiet reconcile without the horizon lock | `publish-read.db`: each waits for another move |
   | R12 / R13 | the upgrade moves no horizon / keeps the stage (in memory) | the migration |

11. **One migration.** The read merged first, with 0021. The three finance migrations, never merged, are folded into one, 0022. It is right for a fresh database (nothing staged, no horizon moves) and for one that ran main up to 0021 with staged finance rows (it drops them, and moves each such user's finance horizon: item 1). The migrator's quiet switch gives the file's transaction an id before the file's first statement, so the upgrade's move is serialized with other moves only from that statement on; nothing else moves a horizon during an upgrade.
12. **Every horizon move tells a cursor once.** The read tells a cursor about a move by its `moved_by`, and a `since` start by its `seen_at` (sections 14 to 16). The finance moves wrote neither, so a cursor already told about one move was never told about the next, and a `since` start was never told at all. They now write both, as the prune does: `moved_by` is the moving transaction's id; `seen_at` is the newest `seen_at` of the entries the forget took, or the present for dropped staged rows (what they would have become is seen no earlier). An id is assigned at a transaction's first write, not at its commit, so two unrelated moves could commit out of id order, and a cursor told about the higher one would never hear of the lower. So every transaction that moves a horizon (each prune batch, the forget, the quiet reconcile, the migration) takes one advisory lock before its first write; the ids of moves then rise in commit order. The quiet reconcile holds it through its dedup passes, about a second, once per erase or disconnect.
13. **The read's plans and bound.** Each statement `getChanges` sends was EXPLAINed under the read's walk settings, with the new `replaced` index and with it dropped: every walk stays an ordered walk on `change_log_position_idx`, because the walk filters by kind after the index scan, not in it. The read's cost test ("every shape of call examines one budget of entries") stays green. The stage's indexes are on another table.
14. **Cost.** On the shared throwaway database, statistics taken on an empty stage.
    - One sync of 500 transactions with 200 joins, 10 runs each, interleaved: the reconcile's median is 644 ms with the publish and 551 ms without it. The publish alone takes 71 ms (median, every statement and the decision).
    - One publish of a full batch (5,000 records) takes 232 ms with 10,000 records staged and 267 ms (median of 21) with 100,000. The process heap grows by at most 9 MB during one. Draining 100,000 takes 21 transactions and 6.2 s, each with its dedup pass.
    - The one step that grows with the stage is the pick of the oldest rows when the planner does not take the (user, seq) index: a top-N sort under 1 MB, 3.7 ms at 10,000 and 19.9 ms at 100,000. With the index it is 0.9 to 2.7 ms at both sizes.

## 20. A position tells nothing: the fix

This section answers the plan's part "A position tells nothing about what the caller may not read". It supersedes the cursor form of 14.1 and 16.4.

1. **The choice: a sealed position.** A position is now made and read only by Postern: its fields are encrypted and authenticated, and the agent holds 100 characters of base64url with no parts. Positions with counters scoped to what the caller may read (option b) cannot work. A position must be a point in the order of transaction ids of the whole Postgres server, because that order is what makes the late-commit trap safe (section 4), and `told` is the id of a prune transaction. Any number taken from that order moves with everyone's writes. Scoping it would need every writer to take a per-(user, sector) counter before it takes its transaction id: a lock on every write path, for a read-side defect.
2. **The construction.** AES-256-GCM from `node:crypto`, through the vault's own `aeadSeal` / `aeadOpen` (`src/secrets/aead.ts`): a fresh random 96-bit nonce per position, a 128-bit tag. The text is `base64url(version ‖ nonce ‖ ciphertext ‖ tag)`, 75 bytes, so every character carries six bits and one changed character changes the bytes. The plaintext has a fixed size, so the length says nothing either.
3. **The key.** Derived with HKDF-SHA256 from the vault's active master key, with the purpose as `info` (a new function beside `activeKey` in `src/secrets/key.ts`; nothing that exists changes, nothing new is stored). Every process that opens the vault (the server, and each stdio process in the same container) derives the same key, so a position works across restarts and processes. A process with another master key cannot open the vault either. The key is never logged and never in an error: a position that does not open is `null`, whatever the reason. **The key file under a race** (review): two processes that first used the vault key at the same instant could write different keys, and a reader could see a part-written file (a review saw 6 keys among 8 processes in one trial). The file is now written in full to a temporary file in the same directory and hard-linked into place: a link never replaces a file, so exactly one writer wins, every other process reads the winner's complete file, and no process keeps a key that is not the one on disk. Mode 0600 under 0700, as before. A test starts 8 real processes at one instant over 40 trials, and 3 trials of the whole path to the cursor key: one key every time. **The boot step:** the boot gate creates the key once the vault check has passed, before any edge serves, so no request path of a running gateway creates it (the server and every stdio process run the gate). A side effect: the "key is not backed up" banner now shows from the first boot, not from the first stored credential. **A key that cannot be read** reaches an agent as one fixed sentence; the cause, with the file's path, goes to the operator's log.
4. **Rotation, another installation, restore.** After a rotation of the master key, a position made before it does not open: start again. The same for a position from another installation. A restore keeps the master key, so its positions open, and the checks that were there still answer them: another generation, or ahead of the cluster or the sequence, is start again; past a prune is too old.
5. **What a position binds.** Inside: the generation, the transaction id, the entry number, `told`, the sectors `told` speaks for, and the sectors and kinds it follows. As associated data: the form's version and the user. Not the agent: the plan says that a position used by another key of the same user answers what that key may read, and a test reads one walk with three keys in turn.
6. **One answer.** Anything that does not open (wrong length or alphabet, one character changed, cut, made longer, parts swapped between two positions, another user's, another installation's, from before a rotation, the first build's `c1.` form) is answered as `reset`, with the same fields and the same message. The 403 for a named sector that is not granted now has the same words whether or not the cursor opened. The 400 for a wider question needs a cursor that opened, so a made-up one never reaches it. The tests change a genuine cursor's bytes (every bit, every cut, an inserted byte), most at the real length, so they reach the seal. A genuine cursor that a restore made stale (ahead of the sequence or the cluster, or of another generation) gets the same answer. It takes 0.4 to 1.1 ms longer than one that does not open, because it is checked against the record; only a genuine cursor of this user gets that far, so the time tells nothing about entries.
7. **Observables checked**, each for another user and for a sector the key is not granted:
   - The text: sealed, fixed length, a fresh nonce (a test compares two fresh positions around another sector's and another user's writes).
   - Which answer: only a position Postern made for this user opens, and the checks on its numbers only ever see such a position. An honest position is never ahead of the cluster or of the sequence, so those checks say something only after a restore.
   - `count`, `changes`, `has_more`: every walk is an index walk of `(user_id, sector, txid, seq)` bounded to the caller's user and one sector per branch. A test counts the entries every statement examined (EXPLAIN ANALYZE) for a quiet key while another sector and another user write. It found one statement that was not bounded: the page's entries were fetched by key with a join that the planner could run as a merge join over every entry of the user, in every sector (28 entries examined, then 1,528 after the user's mail took 1,500, with the statistics from before). Each key is now one probe of the index (`join lateral`). The test replays every statement with its joins forced each way and requires every scan of the record to be bounded to the user and one sector, so it does not depend on the plan the statistics pick.
   - `too_old`, `told`: the horizons are per user and sector; `told` is inside the seal.
   - `held_since`: it was the start of the transaction that holds the gate, read from `pg_stat_activity`: possibly another user's sync. It is now the time the first waiting change of the caller's own was seen, and the hold's length is measured from it, by the database's clock. The warning past five minutes stays. One statement fewer when held.
   - `truncated`, `bounds`, `message`: constants, or the caller's own facts.
   - Sector names (review): a cursor made by a wider key of the same user, presented by a narrower one, read only what the narrower key may read, but the answers named the wider key's sectors ("mail is no longer granted", a 403 listing them, a 400 quoting "follows sectors: mail"). An answer now names a sector only if the caller is granted it now or named it in this call; any other is "sectors this key is not granted", with no name and no count.
8. **The timing residual.** The gate is the oldest open write on the whole server, so the caller's own changes wait while any older write is open. `held_back`, and when it ends, tell the caller that some write older than its own committed change is still open. They tell neither whose, nor which sector, nor how many, and only when the caller's own sector has new changes. Measured by the review over MCP with a contacts-only key: a busy home of short writes cannot be told from an empty one (a hold seen on 6.7% of the key's own changes, against 8.0%), but another user's or sector's back-to-back batch statements can be seen as a hold (63.7% against 8.0%): about a quarter of a bit per own change, plus the hold's length. It says "a batch write is running", which syncs do on a schedule anyway, and gives no count, no sector and no content. This is a stated limit (plan and ADR). Removing it needs ordering per user and sector in the record's write path, its own unit with its own plan. Smaller residuals: one page of the caller's entries touches more table pages when other writes lie between them, and the planner's statistics are the whole table's. Measured: a page of 100 entries that lie on 2 table pages took 3.62 ms, and one whose 100 entries lie on 100 pages (200 entries of another user between each two) took 3.64 ms (median of 600 calls each, interleaved). That is under the noise of one call. Every walk's plan is fixed by the read's settings and by the probe per key, so the statistics choose no walk that reads other entries.
9. **Cost.** Three reads, interleaved in one process on the same data (30,000 entries over three sectors, median of 450 calls each, throwaway database): the read before the fix / a test copy of the fix whose cipher does nothing (to separate its cost) / the fix. Start from now 1.45 / 1.49 / 1.55 ms; a page of 100 in one sector 3.04 / 3.05 / 3.12 ms, in three sectors 3.23 / 3.24 / 3.33 ms; a `kinds` page of 100 in three sectors 8.02 / 8.08 / 8.12 ms; an empty poll in three sectors 3.47 / 3.55 / 3.65 ms, in one 2.94 / 2.98 / 3.12 ms; a reset 1.45 / 1.46 / 1.52 ms. So one call costs 0.06 to 0.17 ms more, most of it the seal and the opening (about 10 µs alone in a loop, more between database round trips), and the rest the hold's age column on the empty poll's held-back statement (18 µs, measured alone). The number of statements per call is unchanged (4 for a start or a reset, 5 for a page, 6 for an empty poll), and a held page now sends one fewer. A cursor is 100 characters (it was 57 to 59, growing with the numbers); the bound stated to the code that keeps cursors stays 512.
10. **Positions already handed out** by the unreleased build are in the `c1.` form and are all a `reset`.
