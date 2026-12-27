<!-- SPDX-License-Identifier: Apache-2.0 -->

# Design note: the npm install behaves as the container did

This note checks the twelve items of `the-npm-install-behaves-as-the-container-did.md` against the code at `a0539f4`, and chooses a fix and a test for each, before the build. "Run" means a command on a development Mac (Node 23, libuv 1.51) confirmed it; "read" means the code says so. Every database run was a throwaway cluster of the pinned programs in a scratch folder, socket only, removed afterwards; one comparison used a throwaway `postgres:16` container with no ports. All values were invented.

## 0. Two findings that change the fixes

**Node's monotonic clock counts sleep on macOS.** On the Mac, `process.hrtime` reads 1535.73 h since boot, equal to `CLOCK_MONOTONIC` and to the wall clock, while `CLOCK_UPTIME_RAW` reads 344.59 h: the machine slept for most of that time (run). On Linux, `CLOCK_MONOTONIC` does not count a suspend (clock_gettime(2)). So "wall clock minus monotonic clock" finds a sleep on Linux and finds nothing on macOS. Node timers follow the same clock: after a sleep, a timer that was due fires at the moment of the wake on macOS, and late by the length of the sleep on Linux. Item 8 is designed on this (section 8).

**Deleting `process.env.TZ` puts Node back on the machine's zone at once** (run: a date made after the delete moved from 00:00Z to 07:00Z). The supervisor deletes every inherited key that its allow-list does not keep. A zone fix that is not in the allow-list would be undone by that loop.

## 1. Calendar times follow the machine's zone

**Confirmed (run).** `DTSTART;VALUE=DATE:20260310` gives `2026-03-09T18:30:00Z` under `Asia/Kolkata` and `2026-03-10T07:00:00Z` under `America/Los_Angeles`. A floating `20260310T090000` gives 03:30Z and 16:00Z. ical.js `toJSDate()` uses `new Date(y, m, d)` for a time with no zone. Its own `toUnixTime()` reads the same value as UTC in every zone, and it is what `toJSDate()` already uses for every time that has a zone.

**Fix: both, for the process and for the calendar code.** A one-line module sets `process.env.TZ = "UTC"`. It is the first import of `src/cli/main.ts` and of `src/index.ts`. ESM runs the body of the first import before any other module of the program, so it holds before any date is made. `src/cli/main.ts` is the one entry of every `postern` command: a start by hand, `run` (which the login entry and a foreground run start), `stop`, `status`, `backup` and `restore`. `src/index.ts` is the entry of the image and of a run from a checkout. The image is UTC already, so it does not change. `inheritedEnv` (`src/local/settings.ts`) then always gives `TZ=UTC`, and never the shell's zone. The environment rewrite of the supervisor keeps it, and the detached `run` that `start` makes gets it. The calendar code also changes `timeToIso` and `timeToMs` from `toJSDate()` to `toUnixTime()`. This is small and certain: it is the same function for every time with a zone. It also makes a test or a checkout run give the container's values in any zone. The test fixtures in `icloud-calendar.fixtures.ts`, which compute expected values with `toJSDate()`, change the same way.

A floating time is read as UTC, as the container read it. To read it in the person's own zone is a separate decision: the gateway does not know that zone.

**Order of text.** Acceptance 1 also asks for order and case that do not depend on the machine's language. The bundled server has the same collation on every machine (ICU `und`, created under `LC_ALL=C`). Two sorts in Node use the machine's language: `homeassistant.ts` (the service list) and `finance-routes.ts` (the institutions). With `LANG=sv_SE.UTF-8`, `Å` and `ä` sort after `z`; with no language, as in the container, Node uses `en-US` (run). Both calls get the locale `en-US`.

**Tests.** (a) The calendar connector, with `process.env.TZ` set to `Asia/Kolkata` and then to `America/Los_Angeles` inside the test, stores an all-day event at `2026-03-10T00:00:00.000Z` and a floating 09:00 at `09:00Z`. Mutation: back to `toJSDate()`; it must fail in both zones. (b) A child process with the login entry's environment (the plist's PATH and `POSTERN_SERVICE=1`, no LANG) and `TZ` east and west imports the command's entry, then makes a local date with plain JavaScript and with ical.js (code in a dependency). Both must be UTC midnight. Mutation: remove the import; it must fail. (c) `inheritedEnv` and `gatewayEnv` with `TZ=Asia/Kolkata` give `UTC`. Mutation: inherit TZ again. (d) The two sorts under `LANG=sv_SE.UTF-8` in a child give the `en-US` order. Mutation: remove the locale.

### Acceptance 2: rows that are already wrong

**Which rows.** Only iCloud calendar rows that an npm 0.3.0 install wrote in a zone other than UTC, for an all-day or floating event. An unchanged event is not written again, so the rows that are wrong are those of events that were new or changed under 0.3.0, or of a first load under 0.3.0. On the one real install that was checked, there were none.

**How they are put right: one forced read of every tracked event, from the source.** A cursor written by this build carries a new mark. When a calendar cursor has no mark, every event that the cursor tracks is due for one read. That read uses the existing re-read path (a multiget, 500 per request), with one difference: it writes every row that it holds, as a changed body does. Its claims stay those of a re-read, so new rows are not made into news. A row whose value is already right is written with the same values: the trigger records no entry. A wrong row is updated to its right value. The mark is saved with the cursor, so it happens once. A failed run keeps the old cursor and tries again.

**Not a SQL migration.** In SQL, a wrong all-day row is easy to see (its start is not a UTC midnight), but its right date is not certain. For a zone of +12 h or more (New Zealand in summer, Tonga, Kiribati), the nearest UTC midnight is the wrong day. A floating time cannot be seen in SQL at all. The source has the true value.

**What the record of changes says.** One `changed` entry for each wrong row, with its `starts_at` (and `ends_at` and `original_start` where they changed) before and after. No claim can silence `changed` (ADR 0042, `src/changes/claim.ts`), and here the entry is true: an agent may have read the wrong date. On the install that was checked: zero entries, and one multiget per 500 events. On a first load made under 0.3.0 east of UTC: one entry for each tracked all-day row, for example a few hundred for a birthdays calendar. It is said once, because the next read finds equal values.

**Known limit.** A series occurrence that moved behind the 90-day window and left tracking after 0.3.0 wrote it cannot be read again by its address. That is only an occurrence dated about 90 days back, in the days since the release. It stays as it is.

**Test.** A connector run over a cursor with no mark, with a fake CalDAV server, re-reads every tracked event once. On the throwaway database: a row stored at local midnight gets one `changed` entry, a right row gets none, and a second run reads nothing and records nothing. Mutations: no forced read (the wrong row stays); a forced read on every run (the second run reads again).

## 2. The lock is judged by the text of `ps`

**Confirmed (run).** For an argument with `ö`, `ps -o args=` prints `hM-CM-6m…` with no language and `hömé` with `LC_CTYPE=UTF-8`. Read: with no `ps`, `commandLine` gives null, the lock records `""`, and every reader takes the lock as stale. It is also worse than the plan says. Under launchd, `clearLeftOver` reads a left-over server's command line in the escaped form. Its path then names no folder, so `stopVerified` decides that the pid is "no longer the same process" and reports the server as stopped without a signal. The start then fails on a running server, and the login entry starts it again.

**Fix.** One reading of a command line that does not depend on the caller's environment. On Linux: `/proc/<pid>/cmdline`, joined with spaces, so no `ps` is needed. On macOS: `/bin/ps` with a fixed environment (`LC_CTYPE=UTF-8`, no `LC_ALL` or `LANG`, a fixed PATH), which prints the bytes as they are. The parent pid on Linux comes from `/proc/<pid>/stat`. A lock written by 0.3.0 has no mark of its form. For it, the escaped form (the same `ps` with no language) counts as a match too, so that `stop` after an upgrade does not take over a live 0.3.0 supervisor. When a live pid's command line cannot be read, the answer is "unknown", never "stale": `start`, `stop` and `status` say that Postern cannot tell, change nothing and exit 2.

**Not** comparing a part of the line, or `ps` under `LC_ALL=C` on both sides. A part of the line can take another home's supervisor for this one's. The C form cannot name a non-ASCII folder for the left-over check.

**Tests.** Child processes, with the home at a path with `é` in the scratch folder: a writer with the login entry's environment takes the lock, and a reader with `LANG=en_US.UTF-8` finds it held (and the other way round). Mutation: no fixed environment for `ps`; it must fail. With an injected process reader that cannot read a live pid, `start`, `stop` and `status` exit 2 and the lock file does not change. Mutation: take "unknown" as stale.

## 3. Closing the terminal of a foreground run leaves the database running

**Confirmed.** Node dies of SIGHUP with exit 129 and does not run its `exit` handler (run). The supervisor handles SIGTERM and SIGINT only, and the server is in its own process group (read).

**Fix.** The supervisor handles SIGHUP as it handles SIGTERM: before the gateway's boot ends it is kept, after it the supervisor sends itself SIGTERM, so the one shutdown path runs. After a hangup, a write to the lost terminal fails (EIO or EPIPE). Without a listener, that error would end the drain half way. So the supervisor puts a no-op error listener on stdout and stderr at every start of `run`, before any hangup can come. The image is not changed: `src/index.ts` keeps its handlers.

**Test.** A real `postern run` with stdio pipes: the test closes the pipes' read ends, then sends SIGHUP. The process exits 0, the log shows the database stopped after the gateway, no server of the data folder is alive, and the lock is gone. Mutations: no SIGHUP handler; no error listener.

## 4. After `postern start` alone, nothing restarts Postern

**Confirmed (read).** `start` makes a detached `run` and prints nothing about a crash or a reboot. With autostart on, a run started by hand is not the login entry's process either: launchd and systemd restart only their own job.

**Fix.** `start` ends with one line that depends on the login entry. Off: nothing brings Postern back after a crash or a restart of this computer, and `postern autostart on` makes it start at login and after a crash. On, but this start was by hand: it starts again at the next login, and until then nothing restarts it after a crash. Broken: `postern autostart on` makes the entry again. The hint carries `--home` where it is needed.

**Not** turning autostart on, and not a start through `launchctl kickstart` or `systemctl --user start`. The first changes the machine without the person's word. The second cannot be proven on this machine.

**Test.** The lines for each state name `postern autostart on` with the home hint, and the lifecycle test finds the line in a real start's output. Mutation: drop the line.

## 5. The logs are never rotated

**Confirmed (read).** `postern.log` (by `start`, launchd's `StandardOutPath`, systemd's `append:`) and `postgres.log` (by the supervisor) are opened for append and never made smaller. A typical source of lines is one JSON line of about 150 bytes for each read and action of an agent. An agent with 10,000 reads a day writes about 1.5 MB a day.

**Fix.** A bound of 10 MB for each file and one older copy: about 40 MB in all, plus what is written between two checks, and more than a week of lines for an agent that is very busy. It is applied at each start of `run`, before the first line, and every 10 minutes while the process runs (one `fstat`). A file over the bound has its last 10 MB, from a line start, copied to `<name>.1`. The copy is written under a new exclusive name with mode 0600 and renamed into place, and it never follows a link. Then the file is truncated to zero. Every writer has the file open for append (the supervisor, `start`, systemd's `append:`, launchd), so its next line starts at the new end. A log that is already large is cut at the first start of the new version: its last 10 MB is kept in `.1` and the rest is gone. The rotation writes no line of its own. (Changed by the review: when the older copy cannot be kept, a full disk for one, the log is truncated all the same and the copy leaves nothing behind; a log with a second name, a hard link, is left alone like a symbolic one.)

**Not** a rename with a reopen. Node cannot replace its own fd 1 and 2, and launchd keeps its own fd, so a renamed file would keep its writers. Not Postgres's own log collector: it is a second way for one of the two files.

**Test.** A child process writes to a file opened for append, as `start` opens it. Over the bound, the file is 0 bytes and then gets the next line at its start. `.1` holds the tail, starts at a line, has mode 0600, and a link put at `.1` is not followed. Mutations: no truncate; no mode; follow the link.

## 6. The lock "one gateway per database" is lost without notice

**Confirmed (read).** The instance lock's client ignores its errors (`supervisor.ts`, `takeInstanceLock`). The lock is taken again only after the bundled server itself has restarted. A backend crash makes the postmaster end every session and stay up, so that path does not run. With a person's own Postgres, nothing takes the lock again.

**Fix.** The lock connection is watched. Its `error` and `end` mark it as lost, and the existing 5-second watch also runs `select 1` on it. When it is lost and no server restart runs, the supervisor connects again every 5 seconds. Lock taken: it logs that the lock is held again. Lock held by another session: it stops loudly (exit 1; under a service manager the next start then refuses and records why, so it does not loop). Database still away: it tries again and does not stop, because the database may simply be restarting. Meanwhile `/healthz` answers 503, as it does today.

**Tests (bundled programs).** The test kills one backend with SIGKILL (the postmaster resets every session): within a bound, `pg_locks` shows the advisory lock held again by the supervisor. In a second test, it ends the lock's backend and takes the lock itself at once: the supervisor exits 1 with the loud line. Mutations: no retake; no stop. The `segments.fixtures.ts` guard is in both.

## 7. A stop by systemd signals Postgres at the same moment

**Confirmed (read).** The unit sets no `KillMode`, so systemd's default (`control-group`) sends SIGTERM to every process in the unit: the postmaster (a smart shutdown that refuses new connections) and each backend (which ends its session). The drain loses its connections. I could not run systemd here.

**Fix.** The unit gets `KillMode=mixed` (SIGTERM to the supervisor only, SIGKILL to whatever is left after it exits) and `TimeoutStopSec=60`, more than the supervisor's own worst case (10 s gateway bound, then 20 s and 5 s for the server). The plan missed a smaller macOS case: launchd waits about 20 s by default (`ExitTimeOut`) before SIGKILL, also less than that worst case, so the plist gets `ExitTimeOut` 60. A unit written by 0.3.0 lacks the lines. `run` under systemd (`POSTERN_SERVICE=1`) adds them to its own unit when they are missing, keeps every other line, and runs `systemctl --user daemon-reload`. A service `run` rewrites a plist file too, but never loads it: launchd reads it at the next login, and to load it now launchd would have to stop the job. Only `autostart on` loads a plist.

**Not** `KillMode=process`: it leaves processes behind when the supervisor dies.

**Test.** With an injected runner and a fake systemd folder: a new unit has both lines, and the stop budget derived from the supervisor's constants is below `TimeoutStopSec`. A 0.3.0 unit is brought up to date by a service `run`, with its ExecStart unchanged and one daemon-reload. Mutations: no KillMode; no update. A real systemd stop in CI (a user manager with linger on the Ubuntu runner) is left for later (section 13).

## 8. After a laptop wakes, every overdue connection is recorded `stopped`

**Confirmed (read).** The health check's start hold counts from the process start (`performance.now()`), and nothing tells it about a wake. The far overdue bound is at least the cadence plus two hours, so a night's sleep makes every polled connection `stopped`, and its next poll makes it `delivering` again: two wake-ups for nothing. On Linux the scheduler's timers also fire late by the length of the sleep (section 0), so a 6-hour connection could wait hours after the wake for its poll.

**How the check tells a sleep from a source that is down.** It does not use a monotonic clock, because those differ between the systems (section 0). It uses the lateness of its own timer on the wall clock: a round that runs more than one check interval (30 s) after it was due on the wall clock is a round of a process that did not run. That is true on both systems: on macOS the timer fires at the wake with hours of lateness, and on Linux it fires up to 30 s after the wake with the same lateness. A busy event loop is late by seconds, not by the interval. A step of the wall clock forward also counts, and that is harmless. A step back is ignored. A small process-wide detector does this, with a 5-second sampler, and the health round and the scheduler's re-scan also ask it before they act, so the first round after a wake is always held.

**What follows a detected wake.** (Changed by the review, B1; section 14.) Each connection is held on its own: it gets no word that time alone can begin (`stopped`, `quiet`) until it has been heard since the wake. A hearing is a success at any time, or a failed attempt made at least WAKE_SETTLE_MS (2 minutes) after the latest wake before it: a failure in the first two minutes is the network coming back, and says nothing of the source. The hold ends at the latest WAKE_HOLD_MAX_MS (10 minutes) after the FIRST wake the connection was not heard since; later wakes do not move that point. The scheduler re-installs its timers as at a start (aligned, with the start's jitter, so a poll may run at once), and makes the fair attempt: WAKE_SETTLE_MS plus the jitter after the wake, each connection that was due since the wake and was not heard is polled once more, whatever its cadence. A network that is still down two minutes after a wake counts as down. `freshness.ts` and the health word do not change.

**What a subscriber sees.** A sleep with every source well, and a network that is back within two minutes: nothing. A source that went down while the machine slept: `stopped`, once, at the first round after its fair attempt failed, so within WAKE_SETTLE_MS + 30 s of jitter + two rounds (about three and a half minutes) of the wake. A machine that keeps waking and sleeping before any fair attempt: `stopped` at the latest WAKE_HOLD_MAX_MS after the first wake, plus one round. A source that was down before the sleep: no change, because its word is recorded already. No word is recorded and then taken back for a wake alone.

**Tests.** `src/wake/wake-fair.test.ts` runs the real scheduler, the real health loop with the real health word and the one recording rule, and a runner whose network comes back N seconds after the wake, with the jitter at 0 and at its maximum: a network back after 12 s records nothing; a source really down records `stopped` once within the bound; a machine that naps before every fair attempt still records it within WAKE_HOLD_MAX_MS. A database case shows `checkHealth` applies the hold. Mutations: the hold of the code before the review (two minutes for all, no fair attempt), no fair attempt, a failure in the settling time counted as a hearing, a later wake moving the anchor, no bound, and forgetting the newest wake that aged out; each goes red. The detector's own tests give the two forms of a wake (macOS: wall clock and timers jump together; Linux: the wall clock jumps and the timers do not).

I cannot sleep the build machine. The fake clock forms are taken from the measurement in section 0.

## 9. A person's own Postgres in another zone

**Confirmed (run).** In a session on `Asia/Kolkata`, `to_jsonb(timestamptz)` gives `"2026-03-10T05:30:00+05:30"` where UTC gives `+00:00`. The record of changes stores its before and after values this way, from triggers that run in the gateway's session. On `America/Los_Angeles`, `+ interval '1 day'` across the change of daylight saving is 23 hours. That is the wake-up day budget, the grant expiry and the first-load window. The query layer refuses a time without a zone, so a date-only value cannot come from an agent.

**Fix.** Every session that the gateway opens sets `TimeZone` to UTC: a `connect` handler on the pool (`SET TIME ZONE 'UTC'`, queued before the first query of that client, with its error caught), and the migrator's two clients. A backup sets it already.

**Not** the `options` startup parameter: PgBouncer refuses it, and a person's pooler would stop connecting. PgBouncer keeps a `SET` of `TimeZone` with the client.

**Test (throwaway database).** The pool is made with sessions that start on `Asia/Kolkata` and on `America/Los_Angeles` (`PGOPTIONS`, set in the test file and restored). `show timezone` is UTC, an update of a calendar row records a before value that ends in `+00:00`, and a day added across the change is 24 hours. Mutation: remove the handler.

## 10. On macOS, a power cut can undo an acknowledged commit

**Confirmed (run).** `wal_sync_method` is `open_datasync` on the Mac. On macOS that does not empty the drive's cache, and only `F_FULLFSYNC` (`fsync_writethrough`) does. Postgres also uses that setting for the data files at a checkpoint, so one setting covers both.

**Measured.** Bundled server, rows about 2 KB wide with a jsonb value, 200 rows per statement, each statement its own commit, as the sync runner flushes. Two runs each:

- default: 50,000 rows in 603 ms and 604 ms (2.4 ms a batch); one row per commit 0.047 ms.
- `fsync_writethrough`: 50,000 rows in 2,353 ms and 2,190 ms (9.4 and 8.8 ms a batch); one row per commit 4.4 ms and 4.3 ms.

So a first sync of 50,000 mail messages pays about 1.7 s more, against minutes or hours of fetching from the provider. The one writer that commits one row at a time is Home Assistant's event stream: its new limit is about 225 events a second on one connection, far above a normal home. The time of 0.05 ms shows that the default never waits for the disk.

**Decision.** On macOS the bundled server starts with `-c wal_sync_method=fsync_writethrough`. It applies from the next start; nothing is migrated. Linux does not change: `fdatasync` empties the cache there. `test:db:bundled` does not change: a test database needs no durability.

**Test.** The server's arguments on darwin hold the setting, and on Linux they do not, and a programs test reads `show wal_sync_method` from a running bundled server on macOS. Mutation: remove it.

## 11. Two messages name the container's files

**Confirmed (read).** The refusal in `clearExposureRoute` names "the box's own .env". A sweep of the rest: the vault key messages, the backup words and the Console's key row already choose their words by `installKind()`.

**Fix.** The exposure refusal chooses by `installKind()`. On npm: remove MCP_PUBLIC_URL from `settings.env` in the Postern home folder (`postern status` shows where), then `postern restart`. On the image: as now. From a checkout: the gateway's environment, with no file named. The Console sentence about private callback origins (`PRIVATE_ORIGINS_OWN_WHY`) belongs to the builder of the wake-up sender. I do not touch it.

**Test.** With `POSTERN_INSTALL=npm`, the 409 text names `settings.env` and `postern restart`, and has no `.env` or container. With `image`, it names `.env`. Mutation: the old text.

## 12. `contains` folds case by other rules

**Confirmed (run).** On the bundled server (ICU), `'İstanbul' ilike '%istanbul%'` is false and `'ΟΔΟΣ' ilike '%σ'` is false. On `postgres:16` (glibc, `en_US.utf8`), both are true.

**Fix: documentation only, as acceptance 13 asks.** The section "Moving from the Docker install" in `docs/SETUP.md` gets these two examples, and says that this comes from the database's rules for case and is the same on every machine. The collation is not changed: ICU is the one setting that is the same on macOS and Linux (install design note, section 2).

**Test.** None in code. The link check and the scrub check run on the page.

## 13. Order, size, and what is left out

**Order.** First the zone and text items (1 with acceptance 2, 9, 10, 11, 12), then the local runtime (2, 3, 6, 7, 4, 5), then 8. Each is a separate commit with its tests and mutations.

**Size.** About ten to twelve hours of work, with half of it in three parts: the forced read in the calendar connector (acceptance 2), the instance lock watch (6) and the wake detector with the scheduler (8). Then the gates: typecheck, lint, prettier, `npm test`, `npm run test:db`, `npm run test:db:bundled`, and the scrub, link and private-details checks.

**Left out.** None of the twelve. Two parts are left for a later release, and the lead accepted both: (a) the history rows that left tracking (section 1), because the source cannot be asked for them by address and SQL cannot know their date; (b) a CI proof of a real systemd stop, because it needs a user manager with linger on the runner and cannot be tried on this machine. The unit test holds the unit's text until then.

## 14. Changed during the build

The sections above are the note as the lead read it. Where this section and an earlier one differ, this section is what the code does.

- **Item 9 runs in pg-pool's `verify` step, not in a `connect` handler.** A `SET` queued beside the first query made pg 8 print a deprecation warning at every boot. `verify` runs before the pool hands a new client to anyone, and a session that cannot be put on UTC is not used. The Home Assistant writer opens a session of its own with the pool's options; the audit missed it, and its settings now set the zone too.
- **Item 1 also covers `src/mcp/events.ts`**, a third sort with no locale. One module, `src/core/text-order.ts`, names `en-US`, and a test fails on any sort in `src/` that has no locale.
- **Item 2: a lock of 0.3.0 written with no command line** (a Linux without `ps`) is read by its live line (from `/proc` there): held when that process is a Postern `run` of this home, or a `run` that does not say its home. A process of another user is never a holder nor this home's database server: a signal 0 to it fails with EPERM, on macOS and Linux; for root its owner is read, and an owner that cannot be read is "cannot tell". The reader can be pointed at no `ps` and no `/proc`, so its real "cannot tell" path is tested; the commands also take the process reader from their context, so a test injects a system that cannot read a pid.
- **Item 7 rewrites only the lines that are missing**, where `autostart on` writes them now, and keeps every other line of the entry. It runs once the install serves, after every refusal, so a refusal's "Nothing was changed" stays true. A test installs a 0.3.0 entry in a fake user home folder and runs `postern run` as the login entry starts it. With `KillMode=mixed`, when the supervisor itself crashes, systemd kills what remains at once, so in that one case the database gets no orderly shutdown and the next start runs crash recovery; commits that were acknowledged are safe.
- **Acceptance 2: an earlier build's cursor gets its zone mark in the two repair tests**, so that they still test the repair alone. A real cursor of that build has no mark, and then the rewrite also writes its right rows again with the same values. The database case restarts the connector before the upgrade's first sync: in one process, a just-written event is held back for a day.
- **Item 8 (review B1):** a fixed two-minute hold after a wake did not hold: the first poll after the wake can run at once (a jitter of 0), fail on a network still coming back, and the next one came only at the connection's cadence, so `stopped` was recorded and then taken back. The hold is now per connection, until it is heard fairly, with a bound (section 8); the start hold is unchanged. Wakes that age out of the memory leave the newest one behind, so a failure soon after it is still not a hearing (a test found that). The health check and the scheduler take their watch and their check as options, for the tests.
- **Item 10:** no test or bound of the Home Assistant writer or of the sync batcher assumes a faster commit. The timed write tests run on the test database (Linux), and `test:db:bundled` starts its server with its own flags.
