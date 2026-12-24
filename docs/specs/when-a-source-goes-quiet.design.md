<!-- SPDX-License-Identifier: Apache-2.0 -->

# Design note: when a source goes quiet, part 2 (an agent is told)

This note checks part 2 of the plan (`docs/specs/when-a-source-goes-quiet.md`) against the code on `main` in December 2026, and settles what the plan leaves open, before any build. Part 1 is being built at the same time. Where this design rests on a detail of Part 1 that the plan does not fix, the note names it **P1-a** to **P1-h** (listed at the end of section 2).

Words used here. A **state** is the one word a wake-up says about a connection (section 2). The **check** is the periodic look that records each connection's state (section 3). The **order** is the sequence in which recorded states changed; a **mark** is a place in it. The **baseline** is what a request is told when it has been told nothing yet. A **dwell** is how long a state that is not calm must hold before it is recorded.

One throwaway probe ran against the throwaway test database (`npm run test:db:file`, not committed) on a development machine with a load average of 7 to 12. Its numbers are in section 3.

## 1. Where the plan is wrong

Each item says what the plan says, what the code shows, and the corrected requirement.

**1.1 "Learns on its return" needs stored state, and the poll way decides its shape.** The plan says no history is kept "unless the design note shows that 'learns on its return' cannot be met without one". It cannot be met without stored state, for two reasons. First, the poll way keeps nothing, so the caller's cursor must carry what it was told. A cursor is bounded at 512 characters (`src/core/changes.ts:264`), which leaves about 355 bytes of sealed fields: room for about 20 connection ids with a word each. Postern has no cap on connections. Second, a removal deletes the connector row (`src/core/lifecycle.ts:802`). After that, nothing in the database says the connection existed, so no way can tell "removed" to a caller that was away. **Correction:** one control-plane row per connection, holding its last recorded state, the time it began and its place in the order. A removed connection keeps its row as a tombstone for 30 days, the record's own age bound (`src/changes/bounds.ts:11`). Every way holds a mark into the order: the caller's cursor (poll), the stream's memory (push), the saved request's position (webhook). This is not a history: there is one row per connection, never one per step. Section 4.

**1.2 "The health word" cannot be a word of the freshness tuple.** The tuple's words do not map onto news. `stale` is both calm (the near threshold) and loud (the far threshold): the word is the same and only `error` differs (`src/core/freshness.ts:292-303`). After Part 1, `syncing` will be both calm and loud, and `error` will be both "the person must act" and "Postern tries again". A wake-up that carried the tuple's word would tell a late tick, or hide the one difference the plan cares about. **Correction:** a closed vocabulary of its own, decided once beside `src/core/freshness.ts`: `delivering`, `quiet`, `stopped`, `needs_person`, `paused`, `removed` (section 2).

**1.3 "Decided once, from the words of Part 1" misses a bank link that needs the person.** A broken Plaid Item can sync with empty answers while `last_synced_at` moves on (`src/core/context.ts:277-279`), so the tuple says `ok`. The fact lives in `provider_credentials.item_status`, which `describe_context` serves as `health` and `financeHealth` derives (`src/core/freshness.ts:177-194`). An Item whose consent expires within 7 days is also `action_required` (`src/plaid/health.ts:64`, `:82-83`). **Correction:** the state is decided from the tuple and from `financeHealth`, both in `src/core/freshness.ts`. A Plaid Item that is `action_required` or `dead` is `needs_person`.

**1.4 "The same truth" and "the person's own act is told as what it is" conflict after a resume or a reconnect.** A resume sets `status = 'active'` and leaves `last_synced_at` as it was (`src/core/lifecycle.ts:501-502`). After a pause longer than the far threshold (at least 2 h for every cadence, `src/core/freshness.ts:88`), `deriveFreshness` returns `stale` with "scheduled sync overdue by several cadences" (`:292-297`) until the scheduler's re-scan (60 s, `src/sync/scheduler.ts:15`) and its catch-up jitter (up to 30 s, `:79`) have run a sync. A reconnect does the same: the upserts set `status = 'active'` and keep the old `last_synced_at` (`src/rest/admin.ts:296`, `:372`; `src/connectors/plaid.ts:606`). A telling that agrees with `describe_context` would say "stopped" right after the person's own act. A telling of "delivering" would contradict `describe_context`. The Console shows the same false red band today. Neither Part 1 requirement covers this. **Correction:** the one derivation stays calm for a connection that the person resumed or reconnected, until its first run after that act ends, for at most the same bound that Part 1 gives a retry. This needs one more input to `deriveFreshness`: when the person last made the row active. Section 8 puts it in the first pull request of part 2 (question 2).

**1.5 Evidence 4: "the row knows the difference (`connectors.refused_at`)" is only half true.** `refused_at` means "stop sending this credential". It is set only when `explainSyncError` positively recognizes a refusal (`src/sync/runner.ts:1093-1095`). Terminal states that need the person but are not such a refusal leave it null: a Home Assistant token that died (`src/bootstrap.ts:253`, `src/connectors/homeassistant.ts:904`, both `markError` without `refused`), Home Assistant with no address or no credential (`src/bootstrap.ts:353`, `:372`), a vault that will not open and an app that is not configured (`src/sync/retryability.ts:375`, `:377`, terminal, not refused). If Part 1 keys "asks the person" on `refused_at` alone, a dead Home Assistant token reads "Postern tries again", and Postern never retries an unchanged dead token (the no-hammer rule, `src/bootstrap.ts:316-333`). **Correction (P1-b, forward to Part 1):** "asks the person" covers every terminal state that Postern will not heal by trying again, not only `refused_at`.

**1.6 A check that rides the matcher's tick does not run for an agent that only polls.** "Every process runs the matcher tick under a try-lock" is true, but the tick takes its lock only when a live saved request exists (`src/wake/matcher.ts:85-86`). A poll leaves no row. So a state that begins by the clock alone would never be recorded for a caller that only polls. The tick's lock is also a session lock on a pooled connection (`:87-95`), held apart from the work's own transactions. **Correction:** the check has its own loop in every process, always on, every 30 s. Its lock is taken inside the transaction that writes the states (`pg_try_advisory_xact_lock`), so the lock and the order it guards end together, and a process that dies holds nothing. Measured cost in section 3.

**1.7 "At the moment of a telling, `describe_context` shows that state or a later one" holds only on one clock.** `describe_context` judges with the clock of the process that serves it (`src/core/context.ts:64` passes no `now`; `src/core/freshness.ts:215`). The times it judges are stamped by the database (`now()` in `src/sync/runner.ts:848`, `:858`). Processes need not share a clock: a server in a container inside a virtual machine and a stdio process on the host are two clocks. A check that moves between processes with different clocks can record a state, its end and the state again at a threshold. **Correction:** the check judges on the database's clock, read in the same statement as the rows. `describe_context` does the same (one more column in its select), so every reader agrees.

**1.8 A restart after a long downtime starts every clock state at once.** A gateway that was down for more than 2 h boots with every short-cadence poll connection past its far threshold, and Part 1's retry bound may be crossed by the downtime alone. The scheduler catches up within its re-scan and jitter. Telling those states would be up to two false tellings per connection per restart, caused by Postern and not by the sources. **Correction:** a check does not record a state that began by the clock until its own process has been up for 2 minutes (the 60 s re-scan, the 30 s jitter and a margin). States that a write began are recorded at once. The plan's decision stands: Postern does not report its own death.

**1.9 A connection that is retrying cannot be paused.** `pauseConnection` flips only `active` and `error` (`src/core/lifecycle.ts:445-446`). A row in `syncing`, which is where Part 1's "retrying" lives, answers 409 "cannot pause a syncing connection". So the person cannot pause the failing source they most want to silence, and the transition "stopped → paused" is not reachable for it. A run in progress never writes `syncing` (only a failed or unfinished run does, `src/sync/runner.ts:844-853`, `:1140-1153`), and every runner write refuses to overwrite `paused`, so allowing it is safe. **Correction:** pause accepts `syncing`.

**1.10 "Requests that exist are unchanged" needs the event name at every reader.** The tick selects every live saved request without its name (`src/wake/matcher.ts:123-133`), reads its arguments as those of `changes.matched` (`:167`) and walks the record of changes for it (`:203-209`). The queue reads them the same way (`src/wake/queue.ts:250`). A health request saved in the same table would be walked as a request for changes. **Correction:** every reader of `wake_requests` branches on the name, and a test shows that the wake-ups of a `changes.matched` request are byte for byte the same with health requests beside it. Erase drops every queued `event` delivery that names an erased sector (`src/changes/forget.ts:59-70`). For a health wake-up this is harmless: the request is re-armed and the same states are told again from its unchanged position, and they say nothing of the erased data.

**1.11 "A request about health is listed in the Console" needs the name in the view.** The Console's view of a saved request (`src/wake/console.ts:28-46`) and of a stream (`src/mcp/events.ts:296-306`) carry no event name. The column "Asks to be told about" reads only sectors, kinds, interval and a condition (`apps/web/src/pages/agents/wakeUpModel.ts:11`). A health request would read "every sector it is granted, all kinds", which is false. **Correction:** both views carry the name, and the row says what the request asks for (section 7).

**1.12 "Silence from a source is only trustworthy when the agent also asked about health" is too strong.** Even with health asked, a source that stops is told only after a bound: its own cadence or stream dwell, Part 1's retry bound, the check (30 s) and the request's interval. A webhook source's silence is never told before 48 h. Postern's own death is never told. **Correction:** the texts say that silence means "nothing changed" only up to that bound, name the bound, and say that Postern cannot tell its own stop.

**1.13 ADR 0046 decision 10 does not fit health.** It says the agent keeps its own position and reads with `get_changes` from it. There is no read of health with a position: `describe_context` has no cursor. **Correction:** for this event, the position is the event's own cursor, one format for all three ways, kept by the client for poll and push and by Postern for a saved request. ADR 0047 records this as a refinement of ADR 0046 decisions 2 and 10 for this event.

**1.14 "Removed" is not an end.** A revoked credential leaves its connector rows with `status = 'revoked'` (`src/core/lifecycle.ts:571`), and a reconnect of the same provider sets the same row back to `active` with the same id (`src/rest/admin.ts:296`). **Correction:** `removed` is a state like the others; a tombstone can come back to a live state and that is told.

**1.15 Evidence 2 is narrower than it reads, and misses one case.** The stream example (`src/core/freshness.ts:272-279`) is reachable only before a stream's first start: every start attempt stamps `stream_state` within the 60 s push re-scan (`src/bootstrap.ts:233`, `:262`). The stream's real health comes from writes. And a connection that never synced has no clock state at all: the far threshold counts from `last_heard_at`, and a null one returns the calm first-load words for ever (`src/core/freshness.ts:248-249`, `:284`). A connection created while no scheduler runs, or one whose provider is not registered, reads "never synced" for ever. **Correction (P1-h, forward to Part 1):** the far threshold counts from the connection's creation when it never synced.

**1.16 Residual: a stream's health is written by every process's socket.** Every process starts the push connectors (`src/index.ts:219`), opens its own socket to Home Assistant, and writes `stream_state` on its own transitions (`src/bootstrap.ts:233`, `:262`; `src/connectors/homeassistant.ts:891-908`). With two processes, the row says what the last transition of either said: one process's dropped socket reads "unreachable" while the other's is fine. A telling built on the row inherits this. It is older than this plan, and the stream dwell (section 2) keeps a short drop of either socket quiet. Recorded, not fixed here (question 5).

**What holds.** Evidence 1, 3 and 5 hold as written. Evidence 2's poll and webhook cases hold. "Ten connections stop at once" gives one wake-up per request per interval, as for changes: the ten have ten jittered timers (`src/sync/scheduler.ts:219-224`), so their states are recorded over several checks and reach a request in one or two wake-ups. "A connection held and tried once a day is not announced every day" holds if states are compared by word only: the daily attempt re-stamps `last_error_at` and `refused_at` (evidence 5), so a design that compared times would announce it daily. "A sector taken away ends the telling at once" holds in the sense it has for changes: before the next byte about it (a stream at its next check, a queued wake-up at the sender's last look, `src/wake/queue.ts:250-257`, a poll at once). The three ways hold for a caller with a key; over stdio the operator has poll and push, as for changes.

## 2. Which health transitions are news

**The states.** Decided once, beside `src/core/freshness.ts`, from the tuple (Part 1), `financeHealth` and the row. The first rule that applies wins.

| State | When | Calm? |
|---|---|---|
| `removed` | No connector row any more, or `status = 'revoked'` | no |
| `paused` | `status = 'paused'` | no |
| `needs_person` | The tuple asks the person to act (P1-a, P1-b), or a Plaid Item is `action_required` or `dead` | no |
| `stopped` | The tuple is loud and does not ask the person, and the state has held its dwell (below) | no |
| `quiet` | A connection whose device sends when it wants (push webhook) has sent nothing for 48 h (`WEBHOOK_STALE_MS`) | no |
| `delivering` | Everything else: healthy; a late tick (near threshold); a run in progress; a first load; never synced; an unfinished run; retrying inside Part 1's bound; a stream drop shorter than its dwell; a connection resumed or reconnected before its first run (1.4) | yes |

**The dwells.** A state that is not calm is recorded only when it has held for its dwell, measured on the database clock from the time the tuple gives. A failed poll run: Part 1's retry bound, from the start of the present run of failures (P1-c, P1-d). The same bound applies to a failure that Postern cannot classify, so a passing fault on an ambiguous provider is told only if it persists, even where the Console shows it at once. A stream that is `retrying` or `down` for a reason that is not the credential: 5 minutes from `stream_changed_at`, which is five reconnect attempts at the client's 60 s cap and covers a hub restart. The far poll threshold, the silent stream and the quiet webhook source: none beyond their own thresholds. `needs_person`, `paused` and `removed`: none; they are told at once, as "a refused app password shows Reconnect at once" requires.

**Two more rules.** A connection seen for the first time in `delivering` gets no place in the order, so a new connection that loads and is healthy is never told. A state is compared by its word only, never by its time.

| From | To | Told as | Why |
|---|---|---|---|
| (new connection) | `delivering` | nothing | The plan: never read, loading, healthy is not news |
| (new connection) | `paused` (a Google connection held because the other path reads its sector, `src/rest/admin.ts:288-292`) | `paused` | It is true, and it is the person's state |
| (new connection), first load | `needs_person` (refused at its first run) | `needs_person` | The person must act |
| (new connection), first load | `stopped` (its runs fail past Part 1's bound) | `stopped` | It persists |
| `delivering` | `delivering`: first load, unfinished run, run in progress, retry inside the bound, a 503 healed in the run | nothing | Calm |
| `delivering` | `delivering`: a late tick past the near threshold | nothing | #116: late is not broken |
| `delivering` | `stopped`: past the far threshold | `stopped` | The scheduler is the suspect (#25, #40) |
| `delivering` | `stopped`: failures past Part 1's bound | `stopped` | A fault that persists |
| `stopped` | `delivering`: a run completes | `delivering` | Delivers again |
| `delivering` or `stopped` | `needs_person`: the source refused the sign-in | `needs_person` | At once |
| `needs_person` | `needs_person`: the daily attempt is refused again | nothing | Same word; the re-stamp is the same refusal |
| `needs_person` | `delivering`: the daily attempt or a "Sync now" succeeds | `delivering` | Delivers again |
| `needs_person` | `delivering`: the person reconnects | `delivering` | Calm until its first run (1.4); never a fault |
| any | `paused` | `paused` | The person's act |
| `paused` | `delivering`: resume | `delivering` | Calm until its first run (1.4) |
| `delivering` after a resume | `stopped` or `needs_person` | that word | The first run after the resume failed |
| any | `removed`: disconnect (row deleted) or revoke | `removed` | The person's act; the tombstone stays 30 days |
| `removed` | `delivering`: the same id reconnected | `delivering` | 1.14 |
| any | (unchanged): erase of the data only | nothing | Erase changes no input of the tuple; the next run is a full read, which is calm |
| `delivering` | `needs_person`: erase of Plaid data (the Item is removed upstream and marked `dead`, `src/core/erase.ts:57-73`) | `needs_person` | True: a fresh link is needed |
| (old id), (new id) | erase, disconnect, connect again | `removed` for the old id; nothing for the new one | A new connection is a new id |
| `delivering` | `delivering`: a stream drops and returns inside 5 minutes | nothing | Shorter than its dwell |
| `delivering` | `stopped`: a stream stays down 5 minutes | `stopped` | |
| `stopped` | `delivering`: the stream returns | `delivering` | |
| any | `needs_person`: a stream's token is refused | `needs_person` | At once (P1-b) |
| `delivering` | `quiet`: a webhook source silent 48 h | `quiet` | Never `stopped`: it promised nothing |
| `quiet` | `delivering`: it sends again | `delivering` | |
| `delivering` | `needs_person`: a Plaid consent within 7 days of its end | `needs_person` | `describe_context` and the Console say "reconnect" (question 4) |
| (Postern down) | nothing | nothing | Postern cannot report its own death |
| (Postern back) | clock states | held for 2 minutes after the start (1.8) | Its own downtime is not a source's fault |

**Flapping, the rule.** A connection's recorded state changes only at a check (every 30 s), and a state that is not calm enters only after its dwell. So a blip shorter than its dwell is never told, and a connection that flaps slower than its dwell gives two entries per flap. A request gets at most one wake-up per interval (ADR 0046 decision 3), and that wake-up names each connection once, with its state at that moment. So however a source flaps, one request gets at most one wake-up per interval, each naming that connection at most once.

**What this design takes from Part 1.** If Part 1 does not give one of these, the matching line above is wrong and the build stops to ask.

- **P1-a.** The tuple says, as data and not as prose, whether it is calm, loud, or asks the person.
- **P1-b.** "Asks the person" covers every terminal state that no retry heals (1.5).
- **P1-c.** The tuple gives the start of the present run of failures, stable across the daily retry.
- **P1-d.** Part 1's retry bound is a function of that start and the cadence, exported from `src/core/freshness.ts`, and it never un-crosses without a write.
- **P1-e.** An unfinished run (it stored data and said it could not finish, `src/sync/runner.ts:844-853`) stays calm and is told apart from a failed run. Today both write `status = 'syncing'` and `last_error`, and only whether `last_synced_at` moved tells them apart.
- **P1-f.** The tuple stays computable from the connector row, its credential and `now`, with no new statement per row. The check derives every connection in one statement; the never-heard count (`src/core/context.ts:54-63`) is not needed by it, because both of its answers are calm.
- **P1-g.** `deriveFreshness` keeps taking `now` from its caller.
- **P1-h.** A connection that never synced gets a far threshold too (1.15). Without it, such a connection is never `stopped`.

## 3. Where the check runs and what it costs

**Where.** A loop in `src/wake/`, started at boot in every process beside the matcher and the sender, and stopped at shutdown. Every 30 s it opens one transaction:

1. `pg_try_advisory_xact_lock` on its own key, after setting a bound on the transaction itself (`idle_in_transaction_session_timeout` and `statement_timeout`, 10 s), so the server ends it, and the lock with it, if the process freezes. Taken: go on. Not taken: another process is checking; skip.
2. One statement: every connector joined with its credential's Item health, a full join with the stored state rows (so a deleted connector's row is seen), and the database's `now()`.
3. In memory: derive each connection's state with the one function of section 2, on that `now`.
4. One statement: write the rows whose word changed, each with a new place in the order and the database time as its start. A connection first seen in `delivering` or in `removed` is written with no place: it is never told.
5. At most every 10 minutes, in the same transaction: delete the rows of removed connections older than 30 days whose connector row is gone, and move the horizon of each such row's own user and sector (section 4).
6. Commit. The lock ends with the transaction.

**Why every 30 s.** The clock states have floors of 10 minutes (near, not news), 15 minutes (a silent stream), 2 hours (far) and 48 hours (a quiet webhook source); Part 1's bound scales with the cadence. 30 s is far below each. States that a sync writes wait at most 30 s. The probe shows that a shorter period would be cheap too; 30 s keeps an idle install at a few statements a minute.

**Two processes.** Only one process checks at a time, because the lock lives in the writing transaction. A process that dies mid-check rolls back and holds nothing, and the next check in any process runs 30 s later. Because one writer orders the states and commits before the next writer can start, a reader that sees a place in the order has seen every place before it. Each change of state is written once, with one place. Each way tells from its own mark, so one request is never told one change twice, and no change is skipped. The only silence is when no Postern process runs, which the plan's decision accepts.

**How the three ways read it.** A poll reads once per answer. A stream asks one indexed question per check (every 5 s, as its changes counterpart does): is there a place past my mark in my sectors? It reads only when the answer is yes. The wake tick asks the same question once per user with a live health request, and builds the wake-up of a due request from that request's position.

**Measured** (the probe; medians of 300 runs; statements counted at the driver):

| What | Cost |
|---|---|
| An idle check over 100 connections of two users (50 each), nothing changed: begin, lock, the read, commit | 1.03 ms (p95 1.48), 4 statements |
| The same check writing 10 changed rows | 1.23 ms (p95 1.70), 5 statements |
| The idle question, once per request, for 100 requests of one user | 18.3 ms in all, 100 statements |
| The idle question, once per user | 0.18 ms, 1 statement; an index scan reading 2 buffers |

So the tick asks once per user, never once per request. An idle install with nothing saved adds 8 statements a minute (today it makes about 16). With 100 saved health requests of one user, an idle tick adds one statement.

**The bound the plan asks for.** From the moment `describe_context` would first show a state that is not calm, plus its dwell where one applies: the check records it within 30 s (within 2 minutes of a process start, for a clock state). Then a stream sees it at its next check (5 s) and a saved request at the next tick (5 s). The burst rule tells the first change after a quiet time at the second look (about 10 s), and never sooner than the interval after the last wake-up. A webhook call then takes at most 5 s, and more behind the retries of a failing receiver. In all, about 45 s plus the interval rule. A poll learns it at its next answer. Nothing here is real time.

## 4. What is stored

**One row per connection** (a new migration, control plane, user-scoped; only the check writes it): the connection id as key, with no foreign key to `connectors`, so a tombstone survives the connector's deletion; `user_id`, cascading from `users`; `sector`; `word`, checked against the six words; `since`, the database time at which the check recorded the word; `place`, a place in one sequence, or null for a connection first seen in `delivering` or `removed`. An index on `(user_id, place)` serves the question of section 3, and one on `place` the newest place. A second table holds the horizons, one row per user and sector: the highest place of that user's and sector's rows that the prune deleted.

**Positions.** A position is sealed exactly as a `get_changes` cursor is (AES-GCM under a key derived for its own purpose, the user as associated data, a fixed length, `src/core/changes.ts:225-246`). Its fields: a version; the record's generation (`change_log_meta`, so that a restore from a backup resets every position, as ADR 0042 requires for the record); the mark; the sectors it was last answered for. That is 28 bytes of fields, sealed in 76 characters, below the 512 bound. The sectors a look follows are the call's own (named, or the key's granted sectors), never stored in the position. A poll's cursor, a stream's frames and a saved request's `position` and `examined_to` all carry this one format. A saved health request uses the existing `wake_requests` row; its `arguments` hold `sectors` and `intervalSeconds` only.

**What each way keeps.** Poll: nothing on the server; the caller holds the position. Push: the stream's position, in the memory of the process that holds it, sent in every frame. Webhook: the saved request's row, which moves its position only when the receiver accepts a wake-up, as for changes.

**The baseline.** A position that has told nothing (a start with no cursor, a reset, or a sector that it did not follow before and follows now) owes the baseline: every connection of those sectors whose recorded state is not `delivering`. It is told as the next wake-up, never in the answer that starts from no cursor. A client that drops the events of a "start from now" answer then loses nothing. Every look (a read, and the cheap question of a stream or a tick) gives back a position narrowed to the sectors it follows. So a sector given back after a look without it gets the baseline. A position held across the time a sector was away, with no look in between, still names that sector and reads its words from its mark, as a `get_changes` position reads the gap (ADR 0047 decision 8, corrected after the reviews; section 6).

**Why it is bounded.** Rows: the user's connections, plus the connections removed in the last 30 days, and a revoked connection's row for as long as its connector row exists. A position: fixed length. An answer: one entry per connection at most, so no pages; the same bound as describe_context.

**Why it holds no content.** A row holds an id, a sector, one of six words, a time and a place. No label, no account name, no error text, nothing of the person's data. It is a fact about Postern's own work, like `connectors.status` and `stream_state`. It is not a fact about the person's data, so the rule "never write derived data into the store" is not touched. ADR 0047 states this.

**A restart** changes nothing: the rows are in Postgres. The first check after a start writes only states that differ, and holds clock states for 2 minutes (1.8). A stream ends with its process, and its client opens it again with the position of its last frame.

**An erase** leaves the rows: they say nothing about the data, and erase keeps the connection. A queued health wake-up that an erase drops is told again (1.10). **A removed connection** keeps its row as `removed` for 30 days; then the row goes, once its connector row is gone too, and the horizon of its own user and sector moves. A position whose mark is below the horizon of its own user and one of the sectors it was answered for is answered as too old: `reset`, then the baseline. Nothing that another user or another sector does moves it. **A removed user** takes the rows with it (the cascade).

**Weighed and rejected.** *What each request was last told*, kept per request: it serves streams and saved requests, but not poll (1.1), and it costs one derivation per connection per request at every tick. *Columns on `connectors`*: a removal deletes the row, so `removed` could not be told. *An order of times instead of places*: a clock that steps back would reorder states; the place sequence needs no clock.

## 5. The wire

**A new event type, `connections.health`.** It is not an argument of `changes.matched`, for four reasons. The payload of `changes.matched` is closed and published (`count` at least 1, `from` required, `additionalProperties: false`, `src/mcp/events.ts:144-158`), and clients that check it would refuse health entries. Its event cursor is a `get_changes` cursor by rule ("one position format"), and a health position is another kind. Its interval and burst rule would mix two kinds of news. And "Requests that exist are unchanged" is simplest when nothing in them can carry the new meaning. The name does not use the word "health" alone, which is also the name of a sector.

**Arguments**, all optional: `sectors` (default: every sector the key is granted, at each look) and `intervalSeconds` (10 to 86,400, default 60, as for changes). Any other key is refused, in the words of the existing parser. A named sector that is unknown or not granted is refused with the read's own words.

**Ways.** `events/list` lists both event types, `changes.matched` first, so a client that reads only the first entry is unchanged. `connections.health` is offered by poll and push to every caller, and by webhook to a caller with a key, as for changes. The caps are shared: 16 saved requests and 4 streams per key count both event types.

**One wake-up carries** (`data`, exactly; nothing else is ever added):

```json
{"connections":[{"connection_id":"YOUR-CONNECTION-ID","sector":"mail","word":"needs_person","at":"2026-12-21T09:14:03.120Z"}],"baseline":[]}
```

`word` is one of the six words. `at` is when Postern recorded that word. `baseline` names the sectors this wake-up is the baseline for: for those, it lists every connection that is not `delivering`, so any connection of them it does not list is `delivering`. `connections` holds one entry per connection at most, in the order the words were recorded, and never none (a read with nothing to list gives no wake-up). There are no pages. The event's `timestamp` is the earliest `at` it lists. Its `cursor` is the position after it. Its `eventId` is `hl_` and a digest of the name, the arguments' sectors, the baseline and its entries (`connection_id`, `word`, `at`): a replay of the same entries has the same id, and the id never carries a place of the order (section 6). A position that cannot be continued (another user's, another generation, ahead of every place handed out, below the horizon) is answered like a reset of the read: a poll answers `truncated: true` with a fresh position and no event, a stream sends `active` with `truncated: true`, and the next wake-up is the baseline.

**Hold to the plan's limit.** The payload has a closed schema with no free text. A connection id, a sector, a word from a closed list and two times. No label, no account name, no provider, no error text.

**The texts an agent reads.** The description of `connections.health`, pinned in `src/mcp/published-tools.json`, says: "A health wake-up says that the health of connections you can read changed. Each entry names a connection (`connection_id`, as describe_context names it), its sector, one `word` and when Postern recorded it (`at`). Words: delivering (Postern gets its data; this includes a first load, a run in progress and a fault that passes); quiet (a device that sends when it wants has sent nothing for two days; that is not a fault); stopped (no new data arrives and Postern keeps trying); needs_person (the person must act, for example sign in again); paused (the person paused it); removed (the person removed it; describe_context no longer lists it). It carries no names, accounts or errors: read describe_context for them. The first wake-up after you start, with its sectors in `baseline`, lists every connection that is not delivering; after that, only changes. Keep the cursor of the last poll answer or stream frame, and give it back; a saved request keeps its own. A wake-up without data: call describe_context. Silence means nothing changed only up to a bound: Postern tells that a source stopped after its own cadence and retries, about a minute more, and your interval; a device that sends when it wants is told quiet only after two days. Postern cannot tell you when Postern itself stops: watch your poll or stream fail." The description of `changes.matched` and the tool description of `get_changes` each gain one sentence: "No change can mean that a source stopped delivering: ask for connections.health, or read describe_context, before you trust silence." These change the pinned file on purpose, and the pull request says so. `docs/` (the setup guide's wake-up part) says the same.

**Client departures** (`tell-the-agent.design.md` section 7), checked against this shape:

| Departure | Holds? |
|---|---|
| Capability key | Unchanged: both keys on `server/discover`, none on `initialize` |
| Delivery id | The same `deliveryId`: random per message, kept on retry, never equal to `eventId` |
| Control bodies | Never `gap`; `terminated` once, as for changes |
| Event without a cursor | Every event carries a string `cursor` |
| `initialize`-era servers | Not offered there, as the plan says |
| Error codes | The same codes and categories |
| Payload dropped | The wake-up works without `data`: "call describe_context", which lists every connection's state |
| Requested lifetimes | The same grants |
| Public https receivers | The same sender and rules |
| A client that reads only the first listed event (new) | `changes.matched` stays first |
| A receiver that dedupes on `eventId` | Two different tellings never share an id; a replay does |

## 6. Grants and what a caller can learn

| What a caller might learn | Through | What closes it | Test |
|---|---|---|---|
| That another sector's connection exists or changed | the entries | Every read filters by the sectors granted now and named, in SQL, before it lists anything | Two connectors of one credential, in mail and in calendar; a mail-only key polls, streams and subscribes; every state change of calendar adds no entry and no event, and leaves the poll's answer the same apart from its sealed cursor |
| The same | the time of its own wake-up | The burst rule's looks ask only about the request's own sectors | Calendar flapping does not move the mail request's wake-up (driven clock) |
| The same, or another user's removal | "too old" (a reset) | The horizon is kept per user and sector, and too old is decided only from the caller's own user and the sectors its position was answered for | Another sector's and another user's removed rows pruned: every answer, reset and cheap question of a mail-only key is unchanged, for a stash of older positions too |
| The order of the whole store (every user's changes) | the event id | The id is a digest of the caller's own entries' id, word and time, never of the place. A digest of a known id, a known word and a small counter could be searched | Two users and other sectors write between two replays: the id is the same; mutation: put the place in the digest, a test that searches 10,000 places goes red |
| The same | the position | Sealed, fixed length, its own purpose key, the user as associated data | Two positions for one mark share nothing; length constant; another user's position is a reset |
| Another user's connections | anything | Every statement is scoped to the caller's user; positions open only for their user | User B's states never appear for A; B's position given by A's key: `truncated`, then A's baseline |
| What happened in a sector while the key was not granted it | a sector given back | After a look without the sector, it gets the baseline only: no removal and no step of the gap, because every look narrows its position. A position held across the gap with no look in between reads that sector's words from its mark, as a `get_changes` position reads the gap: nothing records when a key lost a sector (ADR 0047 decision 8, corrected after the reviews). What it reads is the words of connections in a sector the person has given back | Both halves: after a read or a cheap question without calendar, the given-back calendar is a baseline with no removal; a position held across the gap reads the removal and the stop |
| A sector taken away | later tellings | Not read from the next look; a queued webhook wake-up that names it is dropped at the sender's last look (`src/wake/queue.ts:250-257`); a stream that followed only it ends with `forbidden`; a poll that names it is refused | Take mail away with a wake-up queued: nothing is posted; the stream ends |
| Labels, account names, error text | the payload, logs, audit | A closed schema with no free text; the audit keeps the name and the arguments | A planted label and error text on the connector row appear in no body, log or audit row of a full test run; every body validates against the published schema |
| Whether a connection id exists | the input | No method takes a connection id | (none needed) |
| Refusals | a named sector | The read's own refusals, word for word | Compared whole with `get_changes` |
| A lever on calling out | more saved requests | The caps and budgets per key are shared with `changes.matched`; a flapping source gives at most one wake-up per interval per request | The 17th saved request of a key is refused, whatever its event |
| That the person paused or removed a connection | the states `paused`, `removed` | Told on purpose, within the grant; `describe_context` already shows a pause, and stops listing a removal | (by design) |

Over stdio the operator has every sector and no key: poll and push, as for changes.

## 7. The Console

- The views of a saved request and of a stream gain `name`, the event type (`src/wake/console.ts`, `src/mcp/events.ts` `listStreams`).
- "Asks to be told about": for `connections.health`, "the health of its connections", then the sectors (or "every sector it is granted") and the interval. No kinds and no condition.
- The section's gloss "counts and kinds · never the content" becomes "never the content".
- The help gains one paragraph: "An agent can also ask to be told when one of your sources stops delivering, needs you, or delivers again. That wake-up names the connection and one word for its state. It never carries the source's name, the account or the error."
- The empty list: "No agent has asked to be told about a change or about a source's health." The same for one agent.
- Resume of a health request: "Resumed. {agent} is told the health that changed while it was paused." Pause, remove and end keep their words.
- Nothing else changes in the Gatehouse. Its health display reads the derivation; after pull request A, a resumed or reconnected connection reads calm until its first run instead of red.

## 8. The pull requests

ADR 0047 comes first, with no code: the six states and where they are decided; the stored row, its order, its tombstone and why it is not derived data; the health position as a refinement of ADR 0046 decisions 2 and 10; the baseline; the check (every process, the lock in the transaction, the database clock, always on); the dwells; what a wake-up carries.

- **A. What is news, and the derivation's gaps.** The state function beside `src/core/freshness.ts`, pure, with the dwells and a driven clock. The input "when the person last made this connection active" (one column in a migration numbered after Part 1's, written by resume and by every reconnect path) and the calm window of 1.4. `describe_context` judged on the database clock (1.7). Pause accepts `syncing` (1.9). It waits for Part 1 to merge. Correctness review.
- **B. The record of states and the check.** The migration of the state rows, the check loop and its lock, the boot hold, the tombstone prune and horizon, and one core function that reads health from a position for an `AuthContext` (sealed position, baseline, too old, page). A test pins that a wake-up lists exactly what that function returns from the same position for the same key at that moment. The cost measured on the test database. Security review: a new authorized read and a new sealed position. Correctness review.
- **C. Poll and push.** `connections.health` in `events/list`, `events/poll` and `events/stream` on both transports, the stream registry's name, the texts and `src/mcp/published-tools.json`, the sentence in `changes.matched` and `get_changes`, and `docs/`. The working notes' line "its Events methods onto `countChanges`" becomes false here and changes at merge. Security review: held streams on the public edge.
- **D. Webhook and the Console.** Saved health requests in the wake tick (every reader branches on the name, 1.10), the queue, the Console's views and texts, and the same mutations as the earlier steps. Security review: it calls out. Correctness review.

## 9. Open questions for the lead

1. **Forward 1.5 and 1.15 to Part 1's builder now?** Recommended: yes, now. "Asks the person" (P1-b) and a far threshold for a connection that never synced (P1-h) are Part 1's own words. Fixed there, they cost a line each. Fixed after, they change Part 1's closed list of visible differences a second time.
2. **Where does the calm window after a resume or reconnect (1.4) go?** Recommended: pull request A of part 2, after Part 1 merges. Part 1 is in flight with a fixed scope, and the window needs a new column that only part 2 needs to keep its "same truth". If Part 1's builder can take it without widening its review, that is also fine.
3. **The baseline: is a starting agent told the sources that are already not delivering?** Recommended: yes, as its first wake-up. The plan's "learns of every connection whose health now differs from what it was last told" reads "never told" as "delivering". Without the baseline, an agent that starts while a source is down hears nothing, which is the fault this plan exists to close. It is a small departure from `changes.matched`, where a start with no cursor tells nothing.
4. **A Plaid consent that ends within 7 days: `needs_person` while it still delivers?** Recommended: yes. `describe_context` and the Console already say "reconnect" for it, so the same truth asks for it, and it is the one fault that Postern can see before it happens.
5. **Two processes write a stream's health (1.16): fix now or record?** Recommended: record it in ADR 0047 and fix it in a small later unit, where only the process that holds the writer lock writes `stream_state`. The 5-minute dwell keeps the common case quiet, and the fix touches the Home Assistant connector, which this plan does not own.

## As built

What the build holds that the sections above did not, and why. Where a line here and one above disagree, this one is what the code does.

1. **One word from narrow facts, in two parts.** `healthWordOf` (`src/core/health-word.ts`) decides the word from facts; `healthFactsOf` reads them from the tuple and the row. `src/core/connection-word.ts` derives the tuple and the word from a connector row for every reader, so describe_context and the check cannot differ.
2. **The calm after the person's act lives in the one derivation** (`deriveFreshness`, input `activatedAt`): a tuple that would be loud reads calm (`syncing`) until a run ends at or after the act, within a bound by kind (a poll's far threshold, a stream's 5 minutes, a webhook source's 48 hours). A tuple that is calm anyway stays as it is, so a first load still reads `never_synced`. The word follows the tuple. Moved there after the reviews: the word alone had it, so the tuple beside it was loud.
3. **The window is only for an act after which a run will follow** (`runsAfterAct`): a poll connection that is active, retrying, or in `error` with no refusal holding it; a push connection that is active. Never a held refusal, a push connection in `error`, or a connection nothing polls. A run's end is the later of `last_synced_at` and `last_error_at`.
4. **Every writer of the stamp, and why a run follows each:** a resume (`paused` to `active`); a credential pasted again, unheld (`active`); a credential pasted again while the other Google path reads the sector (the status is kept: an `error` row stays refused and unpolled, so no window); Apple, Gmail, an OAuth consent and a Plaid link (`active`, or kept `paused`); a Plaid re-approval and an OAuth app set again (`error` with the refusal cleared: polled). The stamp is `clock_timestamp()`, the moment of the write.
5. **The adapter's overdue rule** (a poll past its far threshold since Postern last heard from it is loud by the clock, with no dwell) applies only when the tuple is loud. With Part 1 as merged, a `syncing` row is loud when either bound is crossed, so it agrees with `alarm` on every row; a test walks every kind of row and asserts that the tuple and the word never contradict each other. The word is calmer than the tuple only inside a fault's dwell (ADR 0047 decision 2): a stream's drop, and a failure Postern retries.
6. **The word reads nothing that describe_context does not serve:** the tuple, the status, the kind and cadence, and the bank's standing. Two rows with equal tuples get equal words.
7. **`describe_context` serves `health_word`** beside the tuple, null on a degraded row. Its description does not name the event yet; that comes with the wire.
8. **All freshness readers judge on the database's clock**: describe_context, fetch_live, the Console's list and detail, and the banks view.
9. **No pages, so no `more`.** One row per connection bounds every answer by the user's connection count.
10. **`baseline` is a list of sectors.** A mixed answer is complete only for the sectors it names.
11. **The mark a read hands out** is the newest committed place of the whole order (an index read), never below the horizon of the caller's own followed sectors. Not the sequence's last value, which can include places of a check that has not committed.
12. **A connection first seen `removed` gets no place**, and the prune deletes a removed row only once its connector row is gone, so a revoked connector is not told again every 30 days.
13. **The start hold holds back only `stopped` and `quiet`**, for a word not already recorded.
14. **The position:** 57 bytes, 76 characters, its own purpose key; the event id is `hl_` and a digest that never carries a place. A start with no cursor answers nothing and owes the baseline. Every look narrows the position it gives back, the cheap question (`healthChangedAfter`, which now answers `{changed, cursor}`) included.

**Migrations.** 0027 (`activated_at`) and 0028 (the rows, the sequence, the index on `place`, and the horizons per user and sector). During the build the horizons and that index were two later files; they were folded into 0028 before the pull request. A trap paid for there: an index asked for under the sequence's name was never created, and `create index if not exists` said nothing.

**Known limits.**

- The start hold assumes that the catch-up run after a restart ends within about 90 s (the 60 s re-scan and the 30 s jitter, inside the 2-minute hold). A slower catch-up run is told `stopped`, then `delivering`.
- A row that always fails to derive logs one line at every check (a count, never the row's text).
- A connection first seen `removed` and then connected again with the same id is told `delivering`: its first told word.
- Setting an OAuth provider's app again stamps the act for every user's connections of that provider whose hold it ends.
- Migration 0027's comment names `src/core/health-word.ts` as where the window lives; it is now `src/core/freshness.ts`. The comment is fixed when the migrations are folded.

## As built: poll and push (C)

What C holds that the sections above did not, and why.

1. **Webhook is not offered yet.** `events/list` offers `connections.health` by poll and push to every caller. A saved request of it (`events/subscribe`, `events/unsubscribe`) is refused as a delivery not offered (`-32026`), audited, until D.
2. **The arguments are parsed and bounded before anything else runs**, the caller's resolution included. A refused call resolves its caller afterwards, for its audit line only, so the line still names the key.
3. **A health stream keeps one position**, where its next wake-up starts. Every check is a look (`healthChangedAfter`), and the stream keeps the position it hands back, also when there is nothing to tell. Its heartbeat carries that position, so a client that keeps the last frame's cursor keeps the narrowed one. Only when there is something to tell does it read, and a wake-up is exactly that read.
4. **The burst rule, on what the read lists**: a wake-up goes out when spaced by the interval from the last one, and once a look finds the same list as the look before (the read's event id did not change), or the first of it has waited the interval. So a change after a quiet time is told at the second look, about 10 s, as section 3 says.
5. **What a stream's open owes is told at once.** A start, or a position that cannot be continued, owes the baseline: the stream reads it at its open, so it is the first frame after `active`. A backlog since the cursor given is told at once too. Both wait for the interval only when the same key and arguments got a wake-up within it (a client reconnecting in a loop), as for changes; that memory is kept per event type.
6. **One registry for both types.** The placement under the caps (4 streams per key, 64 per process, counted over both types; a key's fifth stream replaces its least live one, of either type) and the grant re-read moved out of the changes stream unchanged, and both streams use them. Each stream carries its event's name, and the Console's list (`GET /api/wake-ups`) says it, with a health stream's arguments as `{sectors, intervalSeconds}`. Until D, the Console's page draws a health stream like a changes stream.
7. **A poll answer** is one read: `events` holds at most one wake-up, `truncated` is the read's reset, `hasMore` is always false (no pages), `nextPollMs` is the interval.
8. **The texts.** The description of `connections.health` follows describe_context's one rule for asking the person instead of stating that the person must act, and says that `needs_person` does not say whether data still arrives. It names the bound on silence and says that a sector given back after a look gets the baseline, and that a start whose sectors all deliver gets no wake-up. The sentence on silence is one constant, carried by `changes.matched` and get_changes. It sends a client to describe_context first, and to connections.health where its client can ask for it: a client of an older revision cannot. describe_context's description names the event beside `health_word`.
9. **Costs at a stream's open**: a start reads twice (the start, then its baseline); a cursor asks the cheap question, and reads once only when there is something to tell.
10. **A position that moved is written at once.** A check that leaves the stream's position elsewhere than the cursor of its last frame writes a heartbeat with it at once, not at the next heartbeat (up to 15 s later): a stream that ended in that window left its client with the older cursor, and a reopen read the steps of the time the key did not hold a sector, against ADR 0047 decision 8. The text changes only when a look narrows the position or a read moves it, so a look that leaves it as it is writes nothing. A start whose baseline lists nothing moves the position before `active`, so the first frame carries it.
11. **The one rule for asking the person is stated on `health_word`** (describe_context, by the lead's decision after the review): ask only when it is `needs_person`. On a connection the person has not paused, that is so whenever `error.needs_person` is true or `health.status` is `action_required` or `dead`; when `health_word` is null, `error.needs_person` decides. The rule before it named only `error.needs_person` and `action_required`, so a dead bank link was told `needs_person` while the rule said not to ask.

**Known limits.**

- A refused open at a key's cap still ends one of that key's own streams, as for `changes.matched`: the place is taken before the first read, and that read refuses.
- Both event types share the one memory of who was recently woken (1,024 entries, the oldest dropped first), so many streams of one type can push out the other type's entries.
- A failed Events call says "Internal error", not the fixed sentence of `src/core/errors.ts`. That is older than this change.

## As built: webhook and the Console (D)

What D holds that the sections above did not, and why.

1. **Two positions per saved health request**, in the columns a changes request already has: `position`, what it has not been told, and `examined_to`, where the tick last looked. `position` moves when a receiver accepts a wake-up, and when a look narrows it, starts it again (it could not be continued) or finds a baseline with nothing to tell; every write is a compare-and-set against the value its writer read (12). A look from `position` says whether anything is owed; a look from `examined_to` says whether a word is new since the last tick. The burst rule is the changes rule on those two: due when owed, spaced by the interval, and either nothing new at this tick or the first owed word has waited the interval. So a change, or the baseline after a start, is told at the tick after it is first seen.
2. **One statement per user.** The tick reads, once per user with a live health request, the newest place of each sector's words, the horizons, the generation and the places handed out, and answers every request of that user from them in memory. `healthChangedAfter` (a stream's look) uses the same statement and the same rule, so there is one cheap question.
3. **Each look narrows every stored position of the request.** The tick writes the narrowed `position` even with nothing to send, and it narrows the `position_to` of a wake-up still queued for the request when that wake-up follows a sector the look did not. A look that narrows nothing, sees nothing new and changes no wait writes nothing.
4. **A health wake-up's delivery names every sector its request follows**, not only those it lists. The sender's last look drops it when any of them is no longer granted, and an erase of any of them drops it. Either way the request stays armed, and the next tick reads the same words again from the unchanged position, without what is gone.
5. **The resume rule.** Paused and suspended health requests are not looked at. Resumed, a request tells from where it stopped what it has not been told: each connection whose word changed meanwhile (once, with its word now), what was not accepted before the pause, a baseline for a sector it gained meanwhile, and a full baseline if its position can no longer be continued (a prune past it). The Console says: "Resumed. {agent} is told, from where it stopped, the health it has not been told yet."
6. **A request this build cannot read ends, told; a fault of Postern ends nothing.** Its stored arguments are parsed again at every tick by this build's parser, and a refusal ends it as `invalid`. For either event, stored arguments that are not an object (JSON `null`) or whose `sectors` is not a list of names end as `invalid` too, instead of failing at every tick; only a sector that is not granted ends as `sector`. Stored `sectors: []` ends as `invalid`. Any other failure of a look or a read, a database error included (two builds on one database during an upgrade), is a fault of Postern: the request stays, the tick goes on to the next one, and the fault is logged, without row text, at most once every 10 minutes. A named sector that a position cannot name is now a refusal of the arguments in the read itself, so it ends the request instead of failing at every tick. A failure that may pass (the database away) is retried at the next tick, as for changes.
7. **Where a saved request starts:** a cursor given, narrowed by a look; without one, or when it cannot be continued, a fresh position that owes the baseline (`truncated` is said in the subscribe answer). A position that cannot be continued at a due read starts again and owes the baseline at a later tick.
8. **Saved arguments:** `{sectors, intervalSeconds}`, in the row and in the request's id. A `changes.matched` request is saved and named exactly as before.
9. **The Console** reads the event's name on both views. A health request or stream reads "the health of its connections", then its sectors or "every sector it is granted", then its interval. The texts of section 7 are as written there, except the resume sentence (5).
10. **The "Sync now" note** on a connection's page was false wherever it showed: those controls are drawn only for a source Postern pulls, so a late run can always be asked for. Sync now is now held only for a revoked connection and for the same-account question. A late poll row says: "Its scheduled syncs are late. Postern runs it again on its own schedule; Sync now tries once, right away."

11. **The Console asks the person on the one rule.** Its connector reads serve `health_word`, derived by describe_context's rule on the same tuple and the bank's standing. The Console asks the person to act when that word is `needs_person`, and only when no word is served does `error.needs_person` decide. A dead bank link therefore asks for re-approval on its page even when its tuple is calm.

12. **One writer of a saved request's positions** (`src/wake/position.ts`, after the security review of D). Every write of `wake_requests.position` and `wake_deliveries.position_to`, after the creating inserts, goes through it, and `src/wake/position.test.ts` reads the source and fails if another statement writes either. Every write is a compare-and-set against the value its writer read. A look writes only while the row still holds the position it looked from, so it never writes an older position over an accepted one. An acceptance writes the delivery's `position_to` as it stands when the delivery is deleted, against the row's position read under its lock. The review's first wording, "keep only the sectors that the delivery and the row both answer for", was falsified by the baseline: before its first wake-up a request's position answers for no sector, so the accepted baseline would answer for none and be told again at every tick. Narrowing every stored position at each look (3) gives the same guarantee.

**Known limit.** An acceptance that commits while a tick looks without a sector can still leave the accepted position answering for that sector, because the look found the delivery already gone and the row already moved. The next tick's look narrows it (5 s). If the sector is given back within that tick, the request reads that sector's words of the gap, as a position held across a gap with no look does.

13. **The Console's "Last" column** says a health request matched only when a wake-up was queued for it; a baseline that listed nothing is no match.

**Also known, not fixed in D.** A body has no size limit (about 131 bytes a connection), and a 413 answer is final: the position moves and those words are not told again. A queued health wake-up that an erase or a lost sector drops goes out again one interval after the last one sent, as for `changes.matched`. One key's two call slots are shared by both event types, so a stalled receiver of one delays the other.

**Older, for both events, recorded here and not fixed in D.** The sender's last look before a call checks the key and the delivery's sectors against the grant in its own statement, and the SQL look just before the call does not check the sectors again. The tick handles users one after another, so one slow user delays the others within a tick.
