<!-- SPDX-License-Identifier: Apache-2.0 -->

# Outside its container, Postern behaves differently in ways nobody asked about

## The problem

Until release 0.3.0 the gateway ran only inside a Linux container: time zone UTC, the C locale, its own network, a second container for Postgres, and a compose file that restarted it. Since 0.3.0 the same code runs as a process on a person's own machine. The release proved that it installs, starts, stops and keeps its data. It did not ask which behaviour the container had given for free. One such gap broke a core function on the day after the release (wake-ups to an agent on the same machine; see `an-agent-on-the-same-machine-is-told.md`, a separate fix). An audit of the code then found the gaps listed here.

None of them shows in a first start. Each shows later, on some machines: another time zone, a laptop that sleeps, a home folder with an accent in its name, a power cut, a log that grows for a year.

## Evidence

From a read-only audit of the code at `0dd50ca` on 27 December 2026. "Run" means a snippet or a system command confirmed it; the rest was read. Confirm each in the code before you change anything.

1. **Calendar times follow the machine's zone.** `src/connectors/icloud-calendar.ts` (about 324 to 338) turns an all-day or zone-less event into a time through the calendar library's `toJSDate`, which uses the process's local zone. In the container that was UTC. On a machine in another zone an all-day event is stored at local midnight: 08:00Z in Los Angeles, the evening of the day before in Kolkata. Google and Microsoft events still land at UTC midnight. East of UTC, an iCloud all-day event reads one day early. The first change of each such event rewrites its row. (Run.) On one real install, checked the day after it moved: no row was wrong yet, because unchanged events are not written again; every new or changed all-day event would be.
2. **The lock is judged by the text of `ps`.** `src/local/lock.ts` and `src/local/proc.ts` compare command lines. macOS `ps` escapes non-ASCII bytes when no language is set, and the login system sets none. A supervisor started at login then records another text than a terminal sees, so `status` says not running, `start` says the port is taken, and `stop` takes over the live lock. The trigger is a non-ASCII byte in the home, the Node or the package path. A Linux machine without `ps` has the same chain: every lock looks stale. (The `ps` behaviour: run.)
3. **Closing the terminal of a foreground run leaves the database running.** Node dies of SIGHUP without running its exit handlers (run). The supervisor handles SIGTERM and SIGINT only. Postgres is in its own process group and gets no signal. The gateway ends without its drain.
4. **After `postern start` alone, nothing restarts Postern.** The compose file restarted both containers after any exit and when Docker started. Natively only the login entry does. `start` does not say so.
5. **The two log files are never rotated** and survive upgrades (`src/cli/commands.ts`, `src/local/autostart.ts`, `src/local/cluster.ts`). Container logs went away when the container was made again.
6. **The lock that says "one gateway per database" is lost without notice** when the database ends every session but stays up (one backend crashed), or when a person's own Postgres restarts (`src/local/supervisor.ts`, about 73 to 81: the lock client's error is swallowed).
7. **A stop by systemd signals Postgres at the same moment as the gateway** (`src/local/autostart.ts`: the unit sets no `KillMode`), so the database refuses new connections while the gateway still drains.
8. **After a laptop wakes, every overdue poll connection is recorded `stopped`** and the health subscribers are woken; it reads `delivering` again only after the next poll (`src/wake/health-check.ts` about 242 to 270, `src/sync/scheduler.ts` about 225). The hold that covers a process start does not cover a wake from sleep.
9. **With a person's own Postgres in another zone, date-only values and day-long windows shift** (`src/db.ts`: the pool sets no session zone; the bundled server is UTC).
10. **On macOS the bundled database flushes its write-ahead log in a way that a power cut can undo** (`wal_sync_method` is `open_datasync` there; seen by run). Commits that were acknowledged can be lost.
11. **Two messages tell a person to edit the container's files**: the refusal in `src/rest/exposure-routes.ts` (about 259) names "the box's own .env", and the Console's note on private callback origins says "In a container, that includes the container's own addresses" (`apps/web/src/pages/records/settings.ts`).
12. **`contains` in a query lower-cases text by the database's rules, and the bundled database uses ICU where the image's used glibc.** Rare letters differ (a dotted capital I, a final sigma). (Run.)

Checked and found the same in both worlds, so not part of this plan: the bind addresses, the Host allow-list and what a tunnel can reach, the database's safety defaults, every other use of dates and times, the environment allow-list, paths, file modes, the file descriptor limit.

## Who has this problem

Everyone on the npm install, each for the items that match their machine. Item 1 concerns everyone outside UTC who has an iCloud calendar. Item 8 concerns every laptop.

## Acceptance

1. **A time never depends on the machine's zone or language.** The gateway, started by hand, at login, from any shell and on any machine, turns the same source data into the same stored values as the container did. An all-day event of any provider is stored at UTC midnight of its date. A test must fail if the process's zone can change a stored value, and it must run with a zone east and a zone west of UTC. The same holds for the order and the case of text where the server computes it.
2. **A row that is already wrong is put right** without an act by the person, and without telling agents about changes that did not happen more than once.
3. **Status, start and stop agree about a running Postern,** whatever bytes the paths hold and whatever language the calling shell has. Where the system cannot tell (no `ps`), the command says so and changes nothing; it never treats a live lock as stale.
4. **A foreground run that loses its terminal ends as a stop does:** the gateway drains and the database stops.
5. **`start` says what will bring Postern back** after a crash or a reboot, and what will not, and names the command that does.
6. **The logs are bounded.** A person who never looks at them does not lose disk to them, and an upgrade does not keep last year's lines for ever. Nothing that was not in the logs before is added to them.
7. **One gateway per database stays true** after the database dropped its sessions: the gateway holds the lock again, or it stops loudly.
8. **A stop by the service manager is as orderly as `postern stop`:** the gateway drains first, then the database stops.
9. **A wake from sleep is not news.** A machine that slept does not record its sources as stopped, and does not wake health subscribers, only because the clock moved while it slept. A source that is really down is still recorded, within the same bound as today counted from the wake. A test must fail if a real outage is hidden by this.
10. **A person's own Postgres in any zone gives the same stored values and windows** as the bundled one.
11. **A commit that was acknowledged survives a power cut on macOS,** as far as the system allows it, and the cost is measured: say what a full sync of a large mailbox takes before and after.
12. **No message of the product names a container file or a container as the place to act,** on the npm install.
13. **The difference in `contains` is said in the docs,** with an example.

## Constraints that bind

- **ADR 0048** and the plan `install-with-one-command.md`. Postgres stays the bundled real one, pinned.
- **Migrations are frozen by checksum.** A correction of stored rows (acceptance 2) is a new forward-only migration or a sync-side correction, never an edit of a merged file. Read the `new-connector` skill before you write a migration.
- **No derived data in the store.** A corrected time is the same normalization as at ingest, not a new fact.
- **The record of changes tells the truth** (ADR 0042): a correction of a row is a change of that row. Say how many entries a correction makes on a real install and why that is acceptable, or how it is kept quiet with the existing "not news" means.
- **The freshness and health derivations stay in one place** (`src/core/freshness.ts` and the health word beside it). Acceptance 9 is met there or in the health check's own clock, not in an adapter.
- **The image a person builds from the Dockerfile must behave as before.**
- **Nothing widens a bind, and the vault key is never printed or logged.**
- **Tests run only against a throwaway database.** Never ports 8787 or 8788. Never the default home. Never a real login entry on the build machine.
- **Every new test is shown to fail** when the guarded code is broken.

## What this plan does not do

- The wake-up fault for an agent on the same machine: its own plan.
- Rotation of the vault key, Windows, a proxy for provider calls.
- Excluding the home folder from system backups: the docs say what is in it.

## Traps already paid for

- **The cheapest way to make every zone question go away is to give the gateway process the zone the container had.** If you choose that, the fix for item 1 is one line, and the test is what matters: it must fail when that line is removed, on a machine in another zone, including for code in a dependency. Fix the calendar code as well only if it is small and certain; say what you chose.
- **A check that passes from a terminal can fail under the login entry**, because the login system gives another environment (no language, no zone, a short PATH) and, on macOS, another permission for the local network. Test the login entry's environment, not the shell's.
- **macOS allows 32 shared memory segments for the whole machine.** A test that kills a database hard and deletes its folder leaves one behind; use the existing helper (`src/local/segments.fixtures.ts`).
- **A health word that is recorded is told to subscribers.** A fix for item 9 that records a wrong word and corrects it later still wakes them.
- **`fsync_writethrough` on macOS makes every commit wait for the disk.** Measure before you decide; a bulk sync commits in batches.

## How the work is done

One builder. A short design note first (`the-npm-install-behaves-as-the-container-did.design.md`): for each of the twelve items, confirmed or not from the code, the chosen fix in two or three sentences, and the test. Stop there and report; the build starts after the note is read. Then one correctness review, and a security look at the lock, the signals and the logs.

## Changed during the build

**Acceptance 9 (a wake from sleep is not news) is not met, and its build was taken out.** Two builds of it were blocked in review for the same class of fault: a word recorded and then taken back for a wake alone. The first held every word for two minutes after a wake; a poll that failed while the network came back was recorded `stopped` at about 2.5 minutes and `delivering` at 10. The second held each connection until it was heard, with a bound of 10 minutes counted from the first wake not heard since; a short wake followed by a long sleep used the bound up while the machine slept, so the next wake had no hold at all (`stopped` at 30 seconds, `delivering` at 1 to 3 minutes, in 8 of 8 runs).

A second blocker of one class is a verdict on the requirement, not on the code. As written, the acceptance asks for two things that collide on a machine that sleeps: "not news" needs a hold until a connection had a fair hearing, and "a real outage within the same bound as today" needs a bound in time. A wake can bring no fair hearing at all (no poll due, a push connection that nothing can hear, a second process with no memory of the wake), and time asleep counts against any bound that a wall clock measures. The next plan for this must first decide what the health word of a connection means while the machine cannot hear it, and where that is kept: the review found that a hold in the memory of one process disagrees with a second process, and with `describe_context`, which derives the word live.

Evidence item 8 stands: on a Mac that sleeps, the npm install records `stopped` for poll connections at a wake and takes it back after the next poll. The release notes say so. Everything else in this plan was built and reviewed.

