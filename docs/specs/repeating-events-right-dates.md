# Repeating calendar events get wrong dates

## The problem

The iCloud calendar connector opens a repeating event out into one row per occurrence. For any repeating event whose first date is before the start of the sync window, the rows are wrong. The window is 90 days back and 400 days forward (`src/connectors/icloud-calendar.ts:48`), so this is every repeating event that started more than 90 days before the sync. Birthdays, anniversaries and long-running weekly meetings are the normal case, not an edge.

An agent that reads these rows tells the person the wrong day and the wrong time, with no sign that anything is off.

## Proof that it is real

Call `expandCalendarObject` with a window of today minus 90 days to today plus 400 days, and these invented events. The run below was on 19 December 2026.

| Invented event | Rows today | Rows that are correct |
|---|---|---|
| All-day, yearly, first on 5 March 2015 | one row, on 20 September 2027 | 5 March 2027 |
| All-day, yearly, first on 25 December 2015 | one row, on 20 September 2027 | 25 December 2026 and 25 December 2027 |
| Weekly, first on Wednesday 1 January 2020 at 17:00 UTC, rule `FREQ=WEEKLY` | Sundays at 21:31 UTC | Wednesdays at 17:00 UTC |
| The same with `BYDAY=WE` | Wednesdays at 21:31 UTC | Wednesdays at 17:00 UTC |
| Monthly, first on 31 January 2019 at 09:00 UTC | the 20th of every month at 21:31 or 22:31 | only months that have a 31st, at 09:00 |
| Daily, three times, first on 1 January 2018 (`COUNT=3`) | two rows in September 2026 | no rows |

The wrong day and the wrong time of day are the day and the clock time at which the sync ran, minus 90 days.

The cause is at `src/connectors/icloud-calendar.ts:318-326`. To save work on an old series, the code hands the window start to `ICAL.Event.iterator()`. In ical.js 2.2 that argument is not a place to start reading from. It replaces the event's own first date, so every part of the rule that comes from the first date (weekday, day of month, month, clock time, the count, the phase of an every-second-week rule) is taken from the window start. Without that argument the same six cases give the correct rows.

No test sees it. Every repeating fixture either starts inside the window or belongs to a time-zone block (`icloud-calendar.fixtures.ts`).

Three things follow from the same code and belong to this problem:

1. **Changed single dates are lost.** A moved or renamed single occurrence is matched to its series by its original date (`:286-294`). With wrong dates nothing matches, so the moved occurrence of an old series does not show its change.
2. **Stored rows are already wrong, and nothing will correct them.** A sync re-reads only the events the server reports as changed (`:466-478` skips an unchanged calendar; the change report lists only changed events). A birthday from 2015 never changes. So a corrected build leaves the wrong rows in place for every existing install.
3. **An unchanged repeating event stops getting rows.** For the same reason, a weekly meeting that nobody edits has rows up to 400 days after its first sync and none after that. Nothing tells the person or the agent.

## Who has this

Everybody who connects an iCloud calendar. The same expansion code is the planned base for a Google calendar connection by app password, so it has to be right before that is built.

## What must be true at the end

- For a repeating event, the rows in the window are the occurrences the rule defines, at the right instant, however long ago the series started. The six cases above give the rows in the right-hand column.
- A changed single occurrence of an old series shows its change, and the occurrence it replaced does not also appear. Excluded dates stay excluded. A series that has ended gives no rows after its end.
- A weekly event at a fixed local time keeps that local time across a daylight-saving change.
- An existing install repairs itself. After the upgrade, with no action by the person, the wrong rows are marked deleted and the correct rows are present. A row that was already correct keeps its `source_object_id`.
- As time passes, an unchanged repeating event keeps having rows for the whole forward window.
- No row is marked deleted only because it got old. A deleted mark means the source no longer has that occurrence.
- An occurrence that has left the back of the window is history. Its row stays as it was when it left. It is not tracked, not rewritten and not deleted afterwards, so the sync state does not grow with the age of the install.
- An event that cannot be opened in full, for any reason, never costs the rows it already has. "We could not read it" is not "the source has none": nothing it held is marked deleted and nothing replaces it.
- One bad value in a property that does not decide the dates (a broken `LAST-MODIFIED`, for example), or one occurrence that cannot be read, costs that property or that occurrence, not the series.
- A calendar that has not changed still costs about one cheap request on a normal poll. Whatever re-reads unchanged events must be rare and bounded, must write only rows that are new or gone, and must not repeat on every poll when it fails or when the run fails for another reason.
- A re-read that fails, or that gets fewer events back than it asked for, is not recorded as done for the events it did not get.
- The work per event is bounded by counts (steps and rows), on every path, so that the same event gives the same result on a fast machine and a slow one. The bound must be far above any ordinary event: a daily event that has run for a hundred years is ordinary.
- The two bounds do different things. The bound on steps answers "can this rule be read at all": past it the event is unreadable, and the rule above applies. The bound on rows answers "how much of it do we store": an event with more occurrences in the window than the bound is still read, and it gets its nearest rows, from the back of the window forward, up to the bound. Every row it gets is a real occurrence at the right instant, and the rows beyond come as time passes. A dense but valid event, such as an hourly reminder, is never refused for being dense.
- A row the event holds is kept only when it is shown to be a real occurrence, or when the count bounds make that impossible to check. Being dated far in the future is not a reason to keep it.

An example that must still fail: put the shortcut back and at least one test goes red. Run that mutation and say so in the pull request.

## Limits that bind

- No new dependency is expected. If one is needed, it must not be GPL, AGPL or SSPL.
- Rows go through the normal write path only. Deletions are deletion records (ADR 0004), never a direct SQL delete, and never derived data in the store.
- Other installs have cursors in the current shape. A cursor from the current build must keep working, and a damaged one must fall back to a full sync, as today.
- Tests must not depend on the time zone or the clock of the machine. CI runs in UTC and a laptop does not.
- This repository is public. Fixtures use invented people and places.

## Changed after review

The first build added a time limit per event (a `node:vm` timeout) and stored one "marker" row for an event that hit a limit. Two reviews, one for correctness and one for security, rejected both, with reproductions:

- A time limit is not a property of the event. An ordinary daily series that has run for decades passed on an idle machine and failed on a busy one. Each failure deleted the rows the event had.
- Stopping the calendar library in the middle of a call leaves its process-wide caches half-built, and they grow on every hostile read until the process runs out of memory. The limit traded a hang for a crash.
- A marker row is one row for a whole series, dated at its first date. It contradicts what the schema tells agents about this table ("occurrences, not rules"), a date-range query never finds it, and its id can collide with a real event.

The second build then refused any event with more rows in the window than the row bound, as "unreadable". Review showed two ordinary hourly events refused that way: on a new install they got no rows, where the code before this change gave them rows, and on an upgrade they kept the wrong rows of the old build for good. That was the same mistake a second time, a limit that refuses an ordinary event, so the requirement was wrong again: a row bound must shorten what is stored, not refuse the event. The lines above now say so.

So the requirement in the first version of this plan, bounded time and memory for any rule inside the gateway process, was wrong for this change: it cannot be met by a limit placed around a library call. It needs the parsing to run outside the gateway process, with real limits. That is its own change (see below). This plan now asks only for bounds by count, and for the rule that an unreadable event never costs rows.

The decisions that came out of the three builds, the options that were rejected and the limits that are known and not fixed are in ADR 0041.

## What this change will not do

- It does not protect the gateway from a hostile invitation. On the code before this change, a rule that the library cannot finish (daily, only on 30 February) or a time-zone block with a runaway rule stalls or crashes the process, and a very large body is slow to parse. This change must not make any of that worse, and it does not fix it. The fix is to parse and open calendar bodies in a separate worker with a time and a memory limit; that change comes next and has its own plan. With it come: a way to tell the person and the agent that an event could not be read, a cap on what one invitation can store, and one bad record no longer failing the whole connection.

- It does not add Google calendar by app password. That is the next change.
- It does not change how an all-day event or an event without a time zone is turned into an instant. Today both use the time zone of the process, which is UTC in the published image. Write down what you find if it is wrong, and leave it.
- It does not change the Google or Microsoft connectors. Those ask the provider for expanded occurrences.

## Traps

- `MAX_OCCURRENCES_PER_EVENT` (`:53`) counts every step of the loop, not rows kept. A daily event since 2015 takes over 4,000 steps to reach today, so a naive read from the true first date stops before the window and returns nothing.
- The fallback id at `:346` uses the loop counter. An id must not depend on where the reading started.
- A full re-read that starts from an empty cursor cannot delete the old wrong rows, because the map from event to its rows (`hrefSoids`) is the only record of them.
- The live path against a real iCloud account is not in CI. Say in the pull request what was and was not run against a real account.
- A run that yields no records does not save its cursor (the runner's contract). Anything the connector records only in the cursor, such as "the re-read is done", is lost on such a run, and on any run that fails. Review showed a re-read that then repeated on every poll.
- Every row stores the whole event text in `raw`. Rewriting rows that did not change rewrites that text: for a calendar of 800 events the first build wrote about 5,000 rows every week with nothing changed.
- The re-read compares the address of each event it gets back with the address it asked for. No captured real response proves that a server returns the address in the same form. If the forms differ, the re-read skips every event and looks done.
- Known limits of the calendar library, found in review and not part of this change: a yearly event on 29 February also appears on 1 March in other years; a repeated excluded date cancels the next real exclusion; times inside a daylight-saving gap or overlap can be an hour off. Record them; do not work around them here.
