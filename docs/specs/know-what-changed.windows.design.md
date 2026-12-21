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

One connector writes both: `src/connectors/icloud-calendar.ts`, used by the Apple composite and, with the Google DAV profile, by the Google app-password composite (several calendars per account). Read from `main` at `76e5542`.

**What `updated_at` holds.** This connector: the `LAST-MODIFIED` of the component the occurrence takes its details from (the override for a moved or edited occurrence, the series otherwise), else its `DTSTAMP`, else null (`updatedAtOf`, `icloud-calendar.ts:304-313`, set at `:382`). It is never the sync time, but `DTSTAMP` is the time an invitation was sent, and whether Google's CalDAV sends a stored `LAST-MODIFIED` or a fresh `DTSTAMP` is not verified (the Google fixtures are invented). Microsoft: Graph's `lastModifiedDateTime` (`microsoft.ts:705`). Google by sign-in: the API's `updated` (`google.ts:389`). Every one is a source edit time, so a rule on it can only be wrong by trusting a client's clock or a field a client forgot to move.

**The choice: claims by the connector (a), not a rule in the record (b).** (b) cannot quiet the next date of a series made while watching (its `updated_at` is after watching began), so the connector needs evidence of its own anyway. And `updated_at` dates the event's content, not its arrival in this calendar: an invitation copied into a calendar today can carry the organizer's old `LAST-MODIFIED`, and (b) would hide it. Only the connector knows why a row appears: the change report says "new or changed while you watched", a re-read says "the window moved". (b) would also loosen Microsoft's reviewed rule and change the trigger that the mail branch also edits. So: no trigger change, no `STAMP` bump.

**The rule as built.** No claim without `watchingSince`. A record that the change report of a calendar Postern already reads lists, or that is owed a read, is never claimed. Otherwise an appearance is claimed only on one of three pieces of evidence:
1. *Next date of a known series.* A re-read (not reported, not owed) of an event this calendar already holds rows of, of an occurrence that is a plain date of the series' rule (not a moved or edited occurrence, not an `RDATE`), and the calendar's tag (`getctag`) did not move from before its change report to after its re-read. The tag is what the existing gate already trusts to skip a whole calendar, so it is no new trust. With it, the body the re-read opened is the body Postern last applied: every change since was listed by a report and applied, or is owed. To keep that true, a reported change whose body cannot be read is now owed (before, a later readable re-read wrote only new rows and left the changed rows stale).
2. *Loaded history.* The occurrence's own `updated_at` is more than a day before watching began, in a re-read under the same tag condition, or in the first read of a calendar this connection did not hold before (a calendar shared into the account).
3. *The repair.* A re-read of an event that a cursor from before ADR 0041 tracked (kept as a `repair` list in the cursor until the event is read), under the same tag condition. Its new rows are claimed `appeared` and its wrong rows `removed`. A removal is claimed only when every calendar that lost the id lost it in such a read.

**What replaces the 7-day rule.** Declaring `appeared` on `calendar_event` turns it off for this connector's writes (the existing stamp; `claim.ts`). A first load stays quiet by `change_log_load`. History after it comes in three ways, each covered: a newly shared calendar (rule 2), dates the window reaches (rules 1 and 2), the repair (rule 3). An entry read late is news, as before.

**What the agent sees.**

| what happened at the source | entries |
|---|---|
| new event, made while watching, any date (past included) | `appeared` per row |
| event made before watching that the window now reaches | nothing |
| next date of a known series, body unchanged | nothing |
| edited series | `changed` per row that differs; `appeared` for a date only the new body has, or that entered since the last read; `removed` for a date it lost |
| cancelled occurrence | `EXDATE`: `removed`; a cancelled override: `changed` (`status`) |
| deleted series | `removed` per tracked row; rows behind the window stay, as before |
| event made today for a past date | `appeared` (was hidden by the 7-day rule) |
| a moved occurrence or an `RDATE`, made while watching, beyond the window, when its date enters | `appeared` |
| a series made while watching that starts beyond the window, when its first date enters | `appeared` |
| a calendar newly shared into the account | nothing for events last changed before watching; `appeared` for the rest |
| the repair | nothing |
| the repair, and the event also changed at the source in that run | `removed` for its wrong rows, `appeared` for its right rows: told apart from the repair only by the report, so it is recorded |
| the calendar changed during the run (its tag moved) | that run's next dates are `appeared`: noise, once |
| the shown copy goes and another copy takes over | `changed` for the fields that differ, never `removed` and `appeared` |
| an owed entry read late | `appeared` (and `changed` for rows it held) |

**Decided, not guessed.** A series whose end was moved further out while beyond the window: its later dates come quietly, because they are plain dates of a known, unchanged series and the agent was never told an end. An `EXDATE` beyond the window removes a date that has no row: nothing is recorded, then or later. A client that edits without moving `LAST-MODIFIED` or `DTSTAMP` makes rule 2 trust an old time; that is the source's word, the rule the plan sets.

**Attack it.** Each through the real runner and the real trigger.
1. A series made while watching: `appeared` at its first read; a week later its next date: nothing; in that run another event's title changes: `changed`.
2. A weekly re-read and, in the same run, a deleted series (`removed` per row) and an `EXDATE` on another (`removed` for that date).
3. The series changes between the report and the multiget (the tag moves): its next date is `appeared`, and the next report gives `changed`.
4. An override made while watching for a date 500 days ahead: `appeared` when it enters; one made before watching: nothing.
5. A series made while watching that starts 500 days ahead: `appeared` when its first date enters; one made before watching: nothing.
6. A reported change whose body cannot be read, then a readable re-read: recorded, never claimed.
7. The repair, with another event changed, one deleted and one occurrence cancelled in the same run: those recorded, the repair quiet.
8. The repair of an event that also changed in that run: `removed` and `appeared`.
9. The repair's request fails; it is read on a later poll after the first load ended: still quiet. With the tag moving in that run: recorded.
10. Two calendars of one Google account hold one event; the shown copy is deleted in a run with a re-read: `changed` or nothing, never `removed` and `appeared`.
11. A calendar shared after the first load: old events quiet, an event made today for a past date `appeared`.
12. An event made today, dated 60 days back, on a connection made 30 days ago: `appeared`.

**As built** (`5a6103b`). `updatedAtOf` is now `icloud-calendar.ts:338`, set at `:416`; the declaration `:1282`; the evidence `basisOf` `:1571`; the tag check `:1785`. The Apple and Google composites declare their parts' claims (`composite-claims.ts`), because the runner checks the registered connector. Cost on the throwaway Postgres, three runs each (`icloud-calendar.cost.db.test.ts`): a first load of 5,000 events took 30 statements and 30 commits on `main` and takes 105 statements and 30 commits here (each of its 25 upserts is stamped: `begin`, `set_config` and `commit` around it), 6.6 to 6.8 s both; a weekly re-read of 200 series (400 rows) took 7 statements and 7 commits, 0.4 to 0.8 s, and left 400 entries on `main`, and takes 13 statements and 7 commits, 0.4 s, and leaves none, plus one tag request to the server. Every statement still carries up to 200 rows. Nineteen mutations, one per guard, each turn a test red.

**Not verified, stated as limits.** That Google's CalDAV keeps `LAST-MODIFIED` as the edit time (a fresh `DTSTAMP` only reports more) and moves its tag on every change (the gate already depends on that); that every iCloud client moves `LAST-MODIFIED` on an edit. The repair is quiet by the first load already in a normal upgrade (no `change_log_load` row yet), so its claims matter for a repair read after the first load ended, as when its request failed.
