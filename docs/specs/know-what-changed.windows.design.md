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
