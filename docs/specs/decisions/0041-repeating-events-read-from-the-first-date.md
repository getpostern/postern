<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0041 — Repeating calendar events are read from their first date, bounded by counts, and an event that cannot be read never costs rows

**Status:** Accepted · **Date:** 2026-12-20 · **Refines:** ADR 0030 (the iCloud calendar connector) and ADR 0004 (tombstones, for calendar occurrences).

## Context

The calendar connector stores one row for each occurrence of a repeating event, inside a window of 90 days back and about 400 days ahead. To skip old dates it gave the calendar library the start of the window as the place to begin. In ical.js that argument does not mean "begin here". It replaces the first date of the series. So every series that began before the window got the wrong weekday, day of the month, clock time and count, and a series that had ended came back. The rows already stored were wrong, and nothing read them again (plan `repeating-events-right-dates`, with the proof).

The fix took three builds. Two reviews rejected the first build and one review rejected the second, each with reproductions. What they proved is the reason for most of the decisions below.

## Decision

1. **A series is walked from its true first date.** The id of an occurrence is always the event's UID and the occurrence's own date.
2. **The work for one event is bounded by counts, never by time.** The limits are in `ExpansionLimits`: 1,000,000 candidate dates, 200,000 steps, 5,000 rows. The same event gives the same result on a fast machine and on a slow one. The connector counts what the library does while it walks, so `COUNT` and `UNTIL` are honoured and a rule that tries many dates for each one it keeps is measured, not estimated.
3. **The two kinds of bound mean different things.** A step or candidate bound reached inside the window means the event cannot be read. The row bound only shortens what is stored: a dense but valid event is read, and it gets its nearest 5,000 rows from the back of the window forward. It is read again a week later, and its rows move forward with time.
4. **An event that cannot be read in full never costs rows.** The reason does not matter: a bound, an error in the library, a body that does not parse, a body that was cut short. Nothing it held is marked deleted, nothing replaces it, its tracking stays, and it is read again a week later. An event with no rows yet gets none. There are no placeholder rows.
5. **Small damage stays small.** A bad value in a property that does not decide the dates costs that property. One occurrence that cannot be read costs that occurrence.
6. **A row that leaves the back of the window is history.** It stays live as it was. It is no longer tracked, and it is never rewritten or deleted afterwards. The sync state is then bounded by the window and does not grow with the age of the install. When a series is deleted at the source, its tracked rows are marked removed. Its history rows stay.
7. **A row the event holds is kept only when the walk shows that it is a real occurrence, or when the count bounds make that impossible to check.** Being dated far ahead is not a reason to keep it.
8. **A repeating event is read again when its next occurrence is about to enter the window.** Due events are fetched together once a week, in requests of 500. A re-read writes only the rows that are new and removes only the rows that are gone. It never rewrites an unchanged row. One-time events, ended series and invitations to single occurrences are never read again. A request that fails, or an event that is missing from the answer, stays due and is tried again a day later, not at every poll.
9. **An install that upgrades repairs itself once.** Every repeating event is due on the first sync after the upgrade. The wrong rows of the old build are marked removed and the right rows are written.
10. **The connector remembers in the process what a run decided when the runner cannot save it.** The runner saves a cursor only from a record, and only when the run succeeds. A run that yields nothing, or that fails later for another reason, would otherwise repeat the same work at every poll. After a restart, one read at most is repeated.
11. **The connector reaches into the library in two places, and fails closed.** It counts by wrapping three methods on each rule iterator, and it empties two memo tables that the library keeps for the whole process and never shrinks (walking 200,000 dates took 18 seconds with them and under 2 seconds without). If a version of the library does not have those methods, a repeating series is treated as unreadable, and the tests go red.

## Rejected

- **A time limit for one event.** It was built first (`node:vm` with a timeout). An ordinary daily series that had run for decades passed on an idle machine and failed on a busy one, and each failure deleted its rows. Stopping the library in the middle of a call also left its process-wide tables growing until the process ran out of memory. A time limit is not a property of the event.
- **One placeholder row for an event that could not be opened.** It replaced the event's real rows, a query by date never found it, and it broke what the schema says this table holds: occurrences, not rules.
- **Refusing an event with more rows than the row bound.** An hourly reminder got no rows on a new install, and kept the old build's wrong rows for ever on an upgrade.
- **Keeping a row because it is dated far ahead.** An invitation to one far date, later replaced by a series without that date, stayed live for ever.
- **Tracking every past occurrence.** The sync state grew with the age of the install, and a cap on it made rows fall out in silence.
- **Reading every repeating event again once a week and rewriting its rows.** A calendar of 800 events wrote about 5,000 unchanged rows a week, each with the whole event text.

## Known limits, recorded and not fixed here

- **A hostile invitation can still stall or crash the gateway.** A rule that the library cannot finish now stops at the count bound in a few seconds (it took about 50 seconds and several gigabytes before). A time-zone block with a runaway rule still crashes the process, as it did before, and a very large body is still slow to parse. The answer is to parse calendar bodies outside the gateway process with a real time limit and a real memory limit. That is its own plan.
- **An event that repeats more often than about every 26 minutes, for longer than the window,** gets its 5,000 rows behind today and none ahead.
- **Reading a long, dense series takes up to about half a second,** and the process does nothing else in that time. It happens when the event changes and at its re-read, not at every poll.
- **The library's own readings.** A yearly event on 29 February also appears on 1 March in other years. A repeated excluded date cancels the next real exclusion. A time inside a daylight-saving gap or overlap can be an hour off.
- **Ids can collide** when a UID contains `::`, or when two calendars hold the same UID.
- **The whole event text is stored on every occurrence row.**
- **The collection tag is read after the change report.** An event that changes between those two requests is missed until the calendar changes again. The code before this change had the same gap.
- **A smaller change to the runner would make decision 10 unnecessary:** let a successful run save a cursor when it yielded no record.
