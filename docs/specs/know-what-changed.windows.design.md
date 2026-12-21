# Windows and repairs: design note (pull request 3)

Read from `feat/know-what-changed` at `fcaa188`; the iCloud calendar from `main` (ADR 0041 is not on the branch yet: **merge `main` first**).

## 1. Per connector

| connector | window and sweep | repair or re-read | written though the source did nothing | told apart at write time? |
|---|---|---|---|---|
| Gmail | INBOX + Sent; `received_at` = INTERNALDATE ≥ now − 180 d (`runner.ts:66`, `gmail.ts:810`); incremental skips older mail (`:686-695`); daily sweep only inside [ws + 1 d, now] (`:755-760`) | UIDVALIDITY reset (`:628-629`); a window change nulls the cursor (`lifecycle.ts:852`) | reset: all in-window mail appears under new ids `folder:uid` (`:343`), and old ids are swept within ~24 h. Widening: older mail appears | reset: **yes**. The run sees the stored UIDVALIDITY differ, and X-GM-MSGID (`:337`) survives resets. Widening: **no today**. Yes if per-folder HIGHESTMODSEQ survives the change (MODSEQ ≤ old highest = existed before) |
| iCloud mail | same; deletions by QRESYNC VANISHED (`icloud-mail.ts:529-534`) | UIDVALIDITY reset (`:524`) | all appear again. Old rows are swept only if **every** folder reset in that run (`:497-511,606`), so a one-folder reset leaves duplicates live | by Message-ID within the folder. Not for mail without one |
| Microsoft mail | `receivedDateTime ge ws` in the delta (`microsoft.ts:212-222`); ImmutableId (`:372`) | 410 → fresh delta (`:37-41`) | 410: nothing (same ids). Widening: older mail appears | by date before the old window start |
| Microsoft calendar | [now ± 365 d], frozen in the token (`:201-202`) | re-anchor when < 180 d is left ahead (`:197-200`) | instances past the old end appear | **yes**: the cursor holds the old bounds (`:554-575`) |
| iCloud calendar (`main`) | 90 d back, 414 d ahead (`icloud-calendar.ts:80-92`); behind = history, never deleted (`:55-60`) | weekly re-read of due events (`:1224-1227`); upgrade repair, once (`:1169-1173`) | every repeating event's next date appears, every week. Repair: wrong rows removed, right rows appear | re-read: **yes**, `apply(…, false)` (`:1341`) against the change report's `true` (`:1296`). Changed body: only if the cursor keeps each event's first date with no row (now derived from a clamped `rereadAt`, `:1232-1240`). Repair: yes (`rereadAt` null, not reported changed) |
| Google calendar, contacts | from now − 1 y (`google.ts:34,462`) | expired token → full read (`:477,535`) | nothing (stable ids, compare finds no change) | n/a |
| iCloud contacts | etag diff, id = UID (`icloud-contacts.ts:5-12`) | refused token → full read | nothing | n/a |
| SimpleFIN | 365 d first, then [cursor − 3 d, now) (`simplefin.ts:32-33,263-271`); holdings swept | none | staged, so PR 2 | bridge re-id: no |
| Plaid | 365/730 d requested (`plaid.ts:270-310`); holdings swept | history arrives over later syncs | old transactions after the first run; pending → posted = remove + add (`:795`) | staged, so PR 2. `pending_transaction_id` links the pair; not stored |
| Whoop | 30 d, 3-day overlap (`whoop.ts:37-38`) | none | nothing | n/a |
| Apple Health | the phone picks the span; key `metric:window_start` (`apple-health.ts:14,172-193`) | re-export, same keys | two devices at one instant share a key | no |

## 2. Cannot be told apart (reported, not guessed)

1. **iCloud mail reset, a mail without a Message-ID.** The agent sees it appear again.
2. **Mail window widened (today).** A backfilled old mail looks like an old mail moved into INBOX during the resync. The agent sees a burst of `appeared`. This becomes exact once `setSyncWindow` keeps per-folder UIDVALIDITY and HIGHESTMODSEQ. For Microsoft it stays ambiguous for old mail moved into Inbox.
3. **ADR 0041 repair of an event that also changed at the source in that run.** The agent sees all its rows removed and new ones appear.
4. **Apple Health, two devices at one instant.** The agent sees `changed` that alternates.
5. **Home Assistant, a non-registry entity during an integration reload** (`homeassistant.ts:596-599`). The agent sees `removed`, then `returned`.
6. **SimpleFIN bridge re-id.** The agent sees removals plus new transactions.

## 3. R2

- **Mail:** covers reset and widening backfill dated before the connection. It never covers removals. It wrongly hides an old mail moved into INBOX, because INTERNALDATE survives a move. With the mail claims it is unnecessary, so drop it for mail: what it hides is real.
- **Calendar:** covers past dates only, so none of the weekly flood, which is future. It wrongly hides an event created today for a date before the connection. A claim makes it unnecessary.
- **Health:** push already uses `history_before` (fix round).
- **Finance:** not applied, because rows are staged. PR 2 must apply it, or read the source's signal (section 6).

## 4. The contract

- **Claims:** per record, "this appearance is not news" (silences only `appeared`) or "this removal is not news" (silences only `removed`). A re-id uses both; a window entry uses the first. **No claim can silence `changed` or `returned`.**
- **Where:**
  - The claim rides on the `RawRecord`, or a helper for writers that write themselves (Home Assistant).
  - The runner flushes claimed records as their own batch, since the claim joins the batch key.
  - Each claimed batch gets its own transaction, stamped like the quiet switch: the transaction's own id plus the one kind it silences.
  - The trigger honours it only while `pg_current_xact_id()` equals the stamp. It cannot leak through the pool (the `quiet.ts` proof).
- **Declared:** a connector lists the claims it may make, with the reason, in its policy. An undeclared claim fails the run.
- **Default:** a connector that does nothing gets every write as news, plus the first-load fact and R2. It over-reports and never silences.
- **Tests, each with its mutation:**
  1. Under the appearance claim, a moved field still records `changed`, and a tombstone records `removed`.
  2. Under the removal claim, an insert records `appeared`.
  3. A claim set for the session, or left by an ended transaction, silences nothing on the next write over the same pooled connection.
  4. An undeclared claim is refused.
  5. Per connector: a real change in the same run as a re-read or repair is still recorded.
- **A new connector author:** names every window and repair, then proves each writes nothing (stable ids) or claims it with write-time evidence, and adds test 5.

## 5. Home Assistant

- **The 40-of-40 reconnect over-report** is fixed by the fix round (`first-load.ts`): only a non-empty snapshot ends the first load.
- **Snapshot against live: a race, confirmed.** On re-auth, subscriptions are re-sent before the re-snapshot (`homeassistant-ws.ts:173-175`, `homeassistant.ts:564-571`). Both writers upsert without condition (live `:694-705`; snapshot via `runner.ts:301`). A live event written before the snapshot's batch is overwritten by the older value. The record gets a false `changed`, and the cache stays stale until the entity changes again.
- **Several processes: confirmed.** Every process starts the push streams, the stdio edge too (`index.ts:206-221`). The only guard is an in-process map (`bootstrap.ts:192-193`). A lagging stream writes old over new: false back-and-forth pairs.
- **Exact fix, no claim:** a newer-wins guard on HA's own `last_updated` in both upserts. (`state_timestamp` uses `last_changed`, `:287`.) One stream owner per connection is optional.
- **Unavailable and back** is real, so it is recorded. An HA boot placeholder (`unavailable` with `restored: true`, HA core behaviour, not checked live) should not overwrite an existing row.
- **Unload is not removal:** `new_state: null` for an entity still in the registry is an unload. Only the registry's `remove` is a removal. Exact through the capability cache.

## 6. Mail, and where the plan is wrong

- **Leaving the window** writes nothing (window-scoped sweep): no false removal, and a later deletion is not seen.
- **Moves** give a new UID. INBOX → archive: `removed`, which matches "no longer in the folders Postern syncs". Archive → INBOX: `appeared` with the old date, which R2 wrongly hides.
- **Flags:** `\Seen` → `is_read` is compared (`gmail.ts:811`). A star is not a column. Flips on mail older than the window are not fetched.
- **Labels:** stored (`schema.sql:372`), served by `get_record`, outside the REGISTRY (`schema.ts:354`). To record them, the generator needs a column that is compared but not published, compared as a sorted set; Gmail must raise MODSEQ on a label change (not checked). Cost: one `changed` per mail row per label edit. A filter over 5,000 mails = 5,000 entries, ~1.25 MB at 250 B each, 1% of the cap. Gmail's `\Important` classifier adds noise unless system labels are left out. **The operator decides.**
- **Wrong in the plan:**
  - The poll rule "a successful run ends the first load" ends Plaid's too early. Its history arrives later; Plaid's `transactions_update_status` (not read by `plaid.ts`) says when it is complete.
  - Home Assistant's over-report is a writer race, not a window.
  - "A repair is not news" hides a correction: ADR 0041 removes rows with *wrong* dates. Silence it, or record it once? A product call.

## 7. Pull requests, by value

1. **Home Assistant:** newer-wins guard, unload, placeholders. Small; also fixes a stale cache; noisiest sector.
2. **The claim contract,** with the iCloud calendar re-read, the ADR 0041 repair and the Microsoft re-anchor. After `main` is merged.
3. **Mail:** resets by X-GM-MSGID and Message-ID, folder state kept across a window change, and the iCloud duplicates.
4. **Labels**, after the decision.

Finance (Plaid status, pending → posted) belongs to PR 2.

## 8. What the Home Assistant build changed (pull request 3a)

Section 5, checked against the code and against Home Assistant's documentation and core source:

- **Right:** the 40-of-40 fix; the race on reconnect (subscriptions re-sent before the list, both writers unconditional); every process runs its own stream (`index.ts` always starts stdio and the push streams; the only guard is the per-process map in `bootstrap.ts`); "unavailable" and back is real; the `restored: true` placeholder. The placeholder is now grounded: Home Assistant's state-object documentation says `restored` is `true` "if the integration of the entity has not set it up", the state is then `unavailable`, and the other attributes come from the registry.
- **Incomplete:** "a newer-wins guard in both upserts". There are four writers (live event, list, post-action re-sync, `fetch_live`) and three removals (null event, registry `remove`, `fetch_live` absent). A removal is a version too. And a pure newer-wins rule freezes an entity when Home Assistant's clock moves back.
- **Wrong:** "`new_state: null` for an entity still in the registry is an unload". Home Assistant core (`Entity.async_remove`) writes the placeholder when a registered, enabled entity unloads. A null comes for a registry removal, a rename (the old id), a disable ("removes it right away", Home Assistant's registry documentation), and an entity with no registry entry. "Exact through the capability cache" is also not exact: the cache is rebuilt one debounce window after the registry event, so it can be stale when the null arrives.
- **Missed:** a list read while Home Assistant starts lacks the entities not loaded yet, and the sweep removed those with no registry entry (removed, then returned, at every restart). And the first `start()` read the list before it subscribed, so a change in between was lost until the entity changed again.

What was built:

1. **Order.** Two infra columns (migration 0019, not in the REGISTRY). `source_updated_at` holds Home Assistant's time of the stored version: `last_updated`, or a removal's `time_fired`. `written_seq` holds a draw from one database sequence, taken by each write when it begins. A live write (an event, the re-sync after an action) that is older than the stored version is refused, and so is the same version of a removed row. The compare runs in the conflict arm, on the latest committed row, so two connections cannot both pass it.
2. **The list is the authority.** A list of states from a RUNNING Home Assistant (the full read, the re-sync, `fetch_live`) draws from the sequence before it asks for the states. It replaces every row written before that draw, whatever the times say. A row written after the draw was written during the list, so Home Assistant's times decide. An event newer than the list can only be written after the draw: it fires after Home Assistant assembled the list. The reconcile and `fetch_live`'s removal use the same draw as their fence. No time is carried through a JS `Date` and compared again in SQL: `ingested_at` is stamped by the database in the statement.
3. **Clocks.** A live write is refused only against a version written less than 120 s ago on the database clock. A stored `ingested_at` ahead of the database clock (it stepped back) protects nothing. A `time_fired` below the stream's highest (Home Assistant's clock went back) asks for a list at once. Every refused live write or removal asks for a list after 125 s. So a value reaches the row and the record within 125 s plus one list, whichever clock moved. A row from an older build has no time and no draw: it never refuses, and every list replaces it.
4. **Placeholder.** While Home Assistant is not RUNNING, the `restored: true` placeholder never replaces a stored row (it is inserted when there is none). Once it is RUNNING, a placeholder is the truth (the integration did not load) and is written and recorded like a real `unavailable`. The run state comes from `get_config`, once per socket session, and from `core_config_updated` (fired when the run state moves), which also lists Home Assistant at once when it reaches RUNNING.
5. **Unload.** A list taken while Home Assistant is not RUNNING removes nothing, ends no first load, and is read again by one reader: after 30 s, doubling, at most every 5 min. A disabled registry entry no longer protects its row from the sweep. An entity with no registry entry that reloads still reads as removed, then returned: the two cannot be told apart.
6. **After an erase.** Each started connection checks the first-load fact every 30 s and reads the full list when it is owed and no read is pending. This works from any process, and needs no live event.
7. `start()` subscribes before its first list. All full reads are single-flight, and a whole list drops a pending read that it already answers.

Limits: a stream more than 120 s behind another lets its older value through until the next newer version or list; an older-build process during a rolling upgrade writes no draw and no database-clock stamp; an integration reload while Home Assistant runs gives two entries per entity (the placeholder, then the real value).

## 9. One writer per connection (pull request 3a, third build)

The plan's section "After two reviews of the Home Assistant build" replaces the order rules of section 8. This is the design for it.

**Who starts a stream.** Every process that runs `main()` starts every active Home Assistant connection: `src/index.ts:219` calls `startPushConnectors()`, which calls the connector's `start()` at `src/bootstrap.ts:213`. That is the gateway (`Dockerfile:132`) and each agent's stdio process (the same `main()`, `package.json` `start`). The poll scheduler never starts it (`src/sync/scheduler.ts:134`), and nothing else calls `start()`. So N processes hold N sockets to one Home Assistant, and until now each of them wrote.

**The design.**

1. Each process opens, per connection, one Postgres session of its own (outside the pool, which keeps its 10) and asks `pg_try_advisory_lock` with a key made from the connection id. The process that gets the lock is the connection's writer. The others keep their sockets for actions, `fetch_live` and the capability cache, drop the state events, and ask again every 5 s.
2. The writer applies every write of the connection on that session and nowhere else. A statement cannot run on a session that has ended, and a living session keeps its lock, so only the lock holder can apply a write. A process that wrongly believes it still owns cannot write: its statement fails on the dead session.
3. In the writer, one queue per connection applies one write at a time. The queue is filled in the order of the frames on the socket: an event when its frame is read, and the answer to `get_states` at the frame that carries it. The socket client calls a hook in frame order for that; a JavaScript `await` would resume only after the later frames of the same TCP read. Home Assistant sends results and events on one socket in the order it handles them, so a list's answer sits among the events where Home Assistant took it: the events before it are in it, the events after it are newer.
4. The record orders entries by transaction id. One session that commits each write before the next begins gives each later write a higher id, and a new writer's first write begins after the old writer's session ended. So for one entity the record is in the order of application, and replaying it ends on the row, by construction.
5. A list is three commands sent together: `get_config`, `get_states`, `get_config`. It counts as taken while Home Assistant runs only when both answers say `RUNNING` (its run state only moves forward inside one Home Assistant process, and a restart closes the socket). Only such a list removes rows, ends a first load, or writes a placeholder over a stored row. `fetch_live` follows the same rule for its removal.
6. A placeholder from the stream is held off a stored row unless the last `get_config` answer before its frame said `RUNNING`. A failed `get_config` counts as not running: it removes nothing, and the one reader with backoff reads again.

**Takeover and its bound.** When the writer's process dies, its socket closes, and Postgres ends the session and frees the lock at once. Another process gets the lock at its next try, at most 5 s later, and asks for the list at once. Events that reach it before the list's answer are older than the list and are applied before it. A writer whose session drops while the process lives stops writing at that moment (its queued writes are dropped), opens a new session, and becomes a reader or the writer again, with a list first. A host that disappears without closing its socket is noticed by the server's keepalive, which the writer's session sets to about 25 s. So a home is without a writer for at most 5 s plus one list after its writer dies, and about 30 s plus one list after its host vanishes. A process that hangs with its socket open keeps the lock: that home has no writer until the process resumes or dies, and nothing is written wrong meanwhile. Found in the build: a writer killed while its statement waits on a row lock keeps the lock until that statement has run (its backend notices the dead client only then), so its last write commits before the next writer's list, never after. Measured on the throwaway Postgres (Docker on this Mac, the stdio topology): the lock is free 4 to 8 ms after a SIGKILL; with the 5 s retry the next writer had its list in after 0.5 s, killed at a random point of the cycle.

**Cost.** One more Postgres session per Home Assistant connection per process. Idle, it holds no transaction id and no snapshot (probed: `backend_xid` and `backend_xmin` are null while it holds the lock), so it never holds back the readers of the record (`src/changes/position.ts`). Writes for one connection are serial: one state change takes 0.66 to 0.69 ms (main: 0.61 to 0.66), an unchanged 2,000-entity list 79 ms in 12 statements (main: 90 ms), and a burst of 300 events about 200 ms for one entity or for 300 (main, in parallel and out of order: 73 to 110 ms and 33 to 39 ms).

**Each writing path.**

| path | in the writer | in another process |
|---|---|---|
| stream: a state, or a null state | queued at its frame | dropped |
| registry `remove` | no row write. Home Assistant removes the entity's state after it (the platform's own removal, or `cleanup_restored_states` for a placeholder), and that null state removes the row | the same |
| full list: start, reconnect, takeover, the first-load check, the starting backoff, RUNNING reached | queued at its answer's frame; the sweep runs in the same job, with no fence | not read |
| `fetch_live` | answers at once; the found state, or a removal when the list was taken while running and the entity is not registered, is queued at its answer's frame | the same read from its own socket; the write does not run (no session holds the lock) |
| re-sync after an action | queued like `fetch_live`, never a removal | nothing: the writer's stream carries the change |
| erase, disconnect | not a write of this connector: a hard delete that records nothing and resets the first load; the writer's check reads the list within 30 s | the same |

**Removed from the earlier builds**, because one writer in socket order makes them unnecessary: the columns `source_updated_at` and `written_seq` and their sequence (migration 0019 is deleted, and the number 0019 is left unused; 0020 and 0021 stay with their branches); the conditions NEWER_WINS and listWins, the 120 s window, the list asked 125 s after a refused write, the stream clock check and `haInstant`; the draw before a list and the sweep's fence; the ask counters and the session counter; the runner's stamps, bound condition values and written counter (its `updateWhere` stays, for the held placeholder); `time_fired` in the socket client; the tombstone on a registry `remove`, which gave removed, returned, removed.

**Kept:** the run state from `get_config` and `core_config_updated`; the placeholder rule; one reader with backoff while Home Assistant starts; the first-load check every 30 s; the quiet first load; the erase behaviour.

**Attack it.** Each is a test against real Postgres; where the property is about processes, with separate sessions or a real child process.

1. B1: two processes each get E1 then E2 for one entity while a third session holds the row (and the old sequence, where it exists, is set to log on the next draw): only the writer writes; the record is `0->1`, `1->2`; the row is `2`.
2. B2: Home Assistant restarts, the socket comes back while it is NOT_RUNNING, and `fetch_live` asks for an entity not loaded yet, in the writer and in a reader: nothing is removed, and when it runs nothing is recorded.
3. B3: one process gets 300 pairs of events for one entity back to back: 600 entries in Home Assistant's order, and the row holds the last value.
4. Two processes start at once: exactly one writes, and the first list is written once.
5. The writer is a real child process, killed while its write waits on a row lock: the lock is free when its session ends; the next writer reads the list; the row is Home Assistant's value and the record replays to it.
6. The server ends the writer's session while its process lives: none of its later writes is applied; another process takes over with a list.
7. Split view: the writer's session is ended and the writer gets an event before it notices: the statement fails; the row and the record show only the new writer.
8. A list answer in the middle of 300 events, in one TCP read, over a real socket: for every entity the record replays to the row, and no entry repeats a value.
9. `fetch_live` from a reader during a burst: it returns the live value and writes nothing.
10. An erase and an immediate reconnect in a reader while another process writes: quiet; the writer's check reads the list; the next change is one entry.
11. Home Assistant goes NOT_RUNNING and back while the socket stays up: the lists in between remove nothing and hold placeholders; the list at RUNNING sweeps and writes a placeholder that stays.
12. Registry `remove`, a list before Home Assistant drops the state, then the null state: one removal.
13. The writer's session cannot be opened (the database is down): nothing is written, nothing crashes, and the process becomes the writer when the database answers.

**Not verified, stated as limits:** that Home Assistant sends results and events on the socket in the order it handles them (its websocket code has one send queue; not checked live); that a registry removal is always followed by the entity's null state (if not, the next list taken while running removes the row); a process of an older build writes without the lock until it is restarted.

## 10. iCloud and Google calendars (pull request 3b, second half)

One connector writes both: `src/connectors/icloud-calendar.ts`, used by the Apple composite and, with the Google DAV profile, by the Google app-password composite (several calendars per account). Read from `main` at `76e5542`; rebuilt after the review of `412bdac`.

**What `updated_at` holds.** This connector: the `LAST-MODIFIED` of the component the occurrence takes its details from (the override for a moved or edited occurrence, the series otherwise), else its `DTSTAMP`, else null (`updatedAtOf`, `icloud-calendar.ts:354`, set at `:432`). Microsoft: Graph's `lastModifiedDateTime` (`microsoft.ts:705`). Google by sign-in: the API's `updated` (`google.ts:389`). None is the sync time. Each is written by whoever wrote the event: a client, a server, or the organizer of an invitation, whose stamps the invitation keeps. So a stamp says when the event's content changed, never that the event was there before Postern watched.

**The choice: claims by the connector (a), not a rule in the record (b).** (b) cannot quiet the next date of a series made while watching, and it would trust the stamp of every arrival. Only the connector knows how an event first reached Postern, and that is the proof. No change to the claim contract.

**How an event came, kept per event.** The cursor keeps, per collection, the events Postern first met in a FIRST READ of that collection (the first load, or the first read of a calendar new to the account) and that no change report has listed since: a bitmap over the sorted keys, about 850 bytes for 5,000 events (`encodeKeySet`, `:1139`). Whether a collection is new is read from the stored cursor only (`:1464`), so a run gives the same result with or without a restart before it. A cursor from an earlier build counts every event it tracks as met in a first read; a bitmap that does not fit its keys counts none (in doubt, news). A read from the start of a known calendar keeps what each tracked event had.

**The rule as built** (`basisOf`, `:1630`). No claim without `watchingSince`, none on a record that the change report of a known calendar lists, none on a takeover read. An appearance is claimed on one of three pieces of evidence:
1. *Next date of a known series.* A re-read of an event this copy already tracks rows of, of a plain date of its rule (not a moved or edited occurrence, not an `RDATE`), and the calendar's tag did not move from before its change report to after its re-read (`:1858`; no tag, no claim). Whichever way the event came: the agent was told of the series when it arrived, or the series is history.
2. *Loaded history.* An event met in a first read, whose occurrence's `updated_at` is more than a day before watching began: in that first read, in such a re-read, or when an entry that first read listed and could not open is read later. An event a report brought is never judged by its stamps.
3. *The repair.* A re-read of an event a cursor from before ADR 0041 tracked (a `repair` list in the cursor until it is read), under the same tag condition: its new rows `appeared`, and its wrong rows `removed` when every calendar that lost the id lost it so.

A reported change whose body cannot be read is owed, so the read that opens it writes every row.

**The 7-day rule left the object.** `historyTime` is gone from `calendar_event` (`schema.ts:452`), and the capture stamp is `v5` (`v6` since the mail piece merged: both objects lost the rule). No writer needs it: this connector and Microsoft claim, and Google by sign-in reads the same year back on its first load (quiet) and on every token expiry, so after its first load an old-dated appearance is a real arrival (a wider back window in a later release would need its own answer). Only a batch that carries a claimed row is stamped. History after the first load comes in four ways, each covered: a calendar new to the account (2), dates the window reaches (1, 2), the repair (3), and entries the first read could not open (2).

**Refines ADR 0043** ("an entry that is read late is recorded as new"): an entry read late is recorded as new, unless Postern first met it in a first read of its calendar; then it is history like the rest of that read, and its source's time decides.

**What the agent sees** (rows marked * changed in this round).

| what happened at the source | entries |
|---|---|
| new event made while watching, any date (past included) | `appeared` per row |
| * invitation arriving with the organizer's old stamps | `appeared` per row, and later for each date or moved occurrence it brings into the window, but its series' plain next dates |
| event met in a first read, last changed before watching, that the window reaches | nothing |
| next date of a known series, body unchanged | nothing |
| edited series | `changed` per row that differs; `appeared` for a date only the new body has, or that entered since the last read; `removed` for a date it lost |
| * an edited event's part beyond the window (an override, an `RDATE`, its first dates), when it enters | `appeared`, also for a part with old stamps |
| cancelled occurrence | `EXDATE`: `removed`; a cancelled override: `changed` |
| deleted series | `removed` per tracked row |
| event made today for a past date | `appeared` |
| a calendar new to the account | nothing for events last changed a day or more before watching; `appeared` for the rest |
| * the first read of such a calendar, interrupted and read again | the same as one read, with or without a restart |
| the repair | nothing |
| the repair, and the event also changed at the source in that run | `removed` for its wrong rows, `appeared` for its right rows |
| the calendar changed during the run, or gives no tag | that run's next dates are `appeared`: noise |
| the shown copy goes and another copy takes over | `changed`, never `removed` and `appeared` |
| * an entry read late that the first load listed | nothing when last changed before watching, else `appeared` |
| an entry read late that a report listed | `appeared` |

**Decided, not guessed.** A series whose end was moved further out while beyond the window: its later dates come quietly (plain dates of a known series). An `EXDATE` beyond the window removes a date that has no row: nothing is recorded. A calendar new to the account whose first read writes nothing stays new until a run writes (the runner saves a cursor only from a record), so an event added to it before that is judged by its stamps.

**Attack it.** Each is a test in `icloud-calendar.changes.db.test.ts` or `icloud-calendar.google-changes.db.test.ts`: a next date quiet while a change, a deletion and an excluded date in that run are recorded; a change between the report and the re-read; old and new overrides beyond the window, of an event that changed and of one that did not; a series beyond the window, old and new; a reported change that cannot be read; a calendar new to the account; stamps two days before, hours before and after watching began, and none; an invitation with old stamps; a first load cut short; an interrupted first read, with and without a restart; a cursor a clock ahead wrote; a server with no tag; a cursor from an earlier build; the repair with changes in its run, after a failed request and a restart, with the tag moving, and an event changed after its repair; two Google calendars and a takeover.

**As built** (`c9dca21`). Cost on the throwaway Postgres against `main`, three runs each (`icloud-calendar.cost.db.test.ts`): a first load of 5,000 events, 30 statements and 30 commits both, 6.5 to 7.6 s; a weekly re-read of 200 series (400 rows), 7 statements and 7 commits and 400 entries on `main`, 13 statements and 7 commits and none here (its two batches carry claims), plus one tag request per calendar; a report of 100 new series (7,300 rows), 42 statements and 42 commits both, 6,600 entries on `main` (the 7-day rule hid 700) and 7,300 here.

**Not verified, stated as limits.** That Google's CalDAV keeps `LAST-MODIFIED` as the edit time and moves its tag on every change (the gate already depends on that); that every iCloud client moves `LAST-MODIFIED` on an edit.

## 11. Mail (pull request 3c)

Checked against `main` at `76e5542`. Mail is written only by the three mail connectors, so every rule below is the whole story for `mail_messages`.

**What id survives what.**

- **Gmail by app password.** The key is `folder:uid`. A UID is valid only inside one UIDVALIDITY of one folder. X-GM-MSGID (stored in `raw.emailId` since the first build) names one message for its whole life: it survives a UIDVALIDITY reset and a label move. Every fetch also carries the message's MODSEQ (CONDSTORE).
- **iCloud mail.** The key is `folder:uid`, with the same limit. There is no Gmail id. The Message-ID header (`message_id_header`) survives a reset, but a mail can have none, and two mails in one folder can share one. Every fetch carries MODSEQ.
- **Microsoft mail.** The key is the ImmutableId. It survives a move and a `410`, so a fresh delta finds the same rows and records nothing. Graph gives `receivedDateTime` and `lastModifiedDateTime`. It does not say when a mail came into a folder, and whether a move sets `lastModifiedDateTime` is neither documented nor checked.

**A folder whose ids were reset (IMAP).** Before the run writes the folder's new generation, one transaction re-keys the rows Postern holds for that folder (`src/sync/rekey.ts`). First every row of the folder leaves its old key: it is parked as `folder:uid@<old UIDVALIDITY>.<transaction id>`. No new UID can equal it, and no parked key can equal another, so a re-key that runs again (the run failed after it, or stored no cursor) or a UIDVALIDITY that comes back to an earlier value never collides. Then a parked row takes the new key of its mail only when the identity is unique on both sides: one live parked row has it (or one row, when none is live: a removed mail that came back), and one mail of the new generation has it (Gmail: X-GM-MSGID; iCloud: Message-ID). Anything else is not paired (in doubt, record): two held rows with one Message-ID may be two mails. The connector reads the identities with a light fetch over every date Postern holds for the folder, or the window if that is longer. Then the new generation is written over the same rows, and the compare records only what really differs: a mail read during the reset is `changed`, a mail that arrived is `appeared`. A parked row that found no mail is marked removed (recorded) when it is dated inside the span the run reads again (the mail is gone, or it comes back as a new row), or when its identity is nowhere in the folder (the mail is provably gone, however old). What stays live and parked is a row older than the span whose mail may still be there (no identity, or one that mails share): `query` serves it, because the source still has that mail, and `fetch_live` answers "cannot be read by this id", not "gone", because Postern no longer knows its UID. The row's uuid never moves, so an id an agent holds keeps naming its mail. This also ends a defect of `main`: a new UID equal to an old key wrote another mail over that row, as `changed`. Nothing here is a claim: the false write does not happen. A run that yields no record still stores its cursor (`SyncContext.keepCursor`), so a quiet reset run is not a reset again at the next poll. Cost, measured alone on the throwaway Postgres: a reset of 2,000 mails takes 230 to 250 ms against about 140 ms on `main`, in 22 statements; the park and the pairing are linear passes of about 50 ms each. The pairing is done in TypeScript, because a SQL join's plan followed the table's statistics into a 650 ms nested loop.

**One folder reset, mail served once.** The re-key removes the old generation of that folder itself, in the same transaction, whatever the other folder did. On `main`, iCloud left both generations live until every folder reset in one run (never, for most mailboxes), and Gmail did so until its next complete census (up to 24 h).

**A wider window (IMAP).** The cursor keeps, per folder, the UIDVALIDITY and HIGHESTMODSEQ that the first load read (the watch line), and the window it was read with. A window change no longer clears an IMAP cursor of this shape (`setSyncWindow` asks the connector; a cursor of the old shape is cleared as before). When the window grows, each folder is read again over the new window. A mail that this inserts is claimed `appeared` only when its MODSEQ is at or below the folder's watch line and the UIDVALIDITY is the same: the source says the mail was in this folder, unchanged, when the first load read it. RFC 7162 gives a mail that is moved, copied or delivered into a folder a MODSEQ above every earlier one, and any flag change raises it too, so a mail moved in or changed while Postern watched is above the line and recorded. The first load is quiet up to the moment it read each folder, so "in the folder when the first load read it" is the same standard of history as the first load itself. No watch line means no claim: an install whose first load was before this build, a folder reset since its first load, a folder that appeared later, a server without MODSEQ.

**A wider window (Microsoft).** It cannot be told. A mail received before the old window start may have been in the Inbox all along or moved in yesterday, and Graph's windowed delta never reported it. So Microsoft claims nothing: every mail a wider window brings in is recorded. This limit, and the iCloud mail without a Message-ID, are stated in this note and in the pull request, not in the `get_changes` text; a check on a real account (move an old mail into the Inbox, read `lastModifiedDateTime`) could allow a claim later.

**The 7-day rule.** Removed for mail (the REGISTRY mail entry loses `historyTime`). It hid an old mail moved back into the inbox, on every provider. What replaces it: a first load is quiet by `change_log_load`; after it, a reset writes nothing, a wider window is claimed by MODSEQ evidence, and nothing else is history. Removing it on the object, not per writer, is right here because only mail connectors write `mail_messages`, and it saves the stamped transaction per batch that a per-writer switch costs.

**After an erase.** On `main` an erase kept the connection's cursor, so the next run read only changes and ended the first load without a full read: Gmail got 0 of 2 mails back, the DAV calendar and contacts 0 of 1, and a Microsoft nextLink from before the erase brought back 1 of 2, the other returning later as news. Now the erase clears the cursor in the same transaction that removes the rows and resets the first load (`resetFirstLoad`, the one path every erase scope takes; a disconnect removes the connector row itself), for every connector. The next run is a full read and is quiet, and IMAP sets its watch line again. A run that began before the erase cannot write its cursor back: the runner writes a cursor only while the erase epoch it started in is current. Push sources hold no poll cursor: Home Assistant never writes one and reads its full list after an erase by its own first-load check; Apple Health is sent again only by the phone.

**What the agent sees.**

| case | Gmail | iCloud | Microsoft |
|---|---|---|---|
| new mail | `appeared` | `appeared` | `appeared` |
| mail read | `changed` is_read | `changed` is_read | `changed` is_read |
| mail archived | `removed`, at the next census (≤ 24 h) | `removed` (VANISHED) | `removed` (`@removed`) |
| mail deleted | the same as archived | the same | the same |
| old mail moved back into the inbox | `appeared` (in the window) | `appeared` (in the window) | `appeared`, or `returned` if Postern held it |
| folder reset, nothing else | nothing | nothing | not possible |
| reset plus a new mail and a deleted mail | `appeared` + `removed` | `appeared` + `removed` | not possible |
| one-folder reset | nothing; served once | nothing; served once | not possible |
| a mail without a Message-ID in a reset | (always has X-GM-MSGID) | `removed` + `appeared` | not possible |
| window made wider | quiet for mail unchanged since the first load; mail moved in or changed since: `appeared`; no watch line: `appeared` for each | the same | `appeared` for each mail it brings in |
| window made narrower | nothing | nothing | nothing |
| erase and reconnect | nothing; the window is read again quietly; then news as usual | the same | the same |

**Attack it.** Each is a test through the real runner against real Postgres.

1. Reset of INBOX with 2,000 mails, nothing else: zero entries, 2,000 live rows, every uuid names the same mail.
2. Reset plus, in the same run, a new mail, a mail read and a mail deleted: exactly `appeared`, `changed` (is_read), `removed`.
3. The new generation gives an old UID to another mail: the old uuid still names its own mail, and no `changed` turns one mail into another.
4. iCloud: INBOX reset while Sent is incremental: zero entries, served once, Sent untouched.
5. Gmail: one-folder reset while the Sent census is not due: served once in the same run.
6. iCloud reset with a mail without a Message-ID and two mails that share one: those give `removed` + `appeared`, the rest is quiet.
7. A run that fails after the re-key committed, then a good run: still zero entries.
8. Window 30 → 90 days: older mail below the watch line is quiet; in the same run, an old mail moved in after the first load (MODSEQ above the line) is `appeared`.
9. Window grown on a connection with no watch line: every mail it brings in is recorded.
10. Window shrunk, then grown back with no record in between: a flag change on an old mail made during the shrink is still `changed`.
11. A mail dated a year before the connection moved back into INBOX: `appeared` (the 7-day rule is gone).
12. Erase, then a run: the window comes back quietly; then a new mail is one `appeared`; a later widening is quiet for that history.
13. Upgrade: an old-shape cursor polls with nothing recorded; a window change clears it as before; `setSyncWindow` keeps a new-shape IMAP cursor and clears Microsoft's.
14. Microsoft: after an erase, the next run starts a fresh delta, not the stored deltaLink; a `410` then records nothing.

**Upgrade.** No key scheme changes, so no row of an existing installation is touched until its folder is reset; then it is re-keyed in place and keeps its uuid. Parked keys are new, and only `fetch_live` reads keys (it answers "cannot be read by this id" for them). The mail trigger body changes once at start (the capture version is v6 since the calendar piece merged: a database that ran `76e5542`, the calendar build or this build gets the new bodies once) and records nothing. An existing cursor has no watch line, so a wider window on that connection records what it brings in until the connection is erased (released versions never had the record of changes, so this touches only installs that ran unreleased `main`); a window change on an old-shape cursor clears it, exactly as on `main`.

**Not checked against a real server:** that Gmail and iCloud raise MODSEQ for a mail moved or labelled into a folder (RFC 7162 says so; the incremental sync already depends on it); that Gmail keeps X-GM-MSGID across a UIDVALIDITY reset; whether iCloud offers OBJECTID (then its EMAILID would be a better identity than Message-ID).
