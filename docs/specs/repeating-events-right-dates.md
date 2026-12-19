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
- A calendar that has not changed still costs about one cheap request on a normal poll. Whatever re-reads unchanged events must be rare and bounded.
- An event body is untrusted input, because an invitation from a stranger lands in the calendar. A rule that would take unbounded work (every second since 1990, for example) must cost bounded time and memory, must not stop the rest of the calendar from syncing, and must not produce wrong rows. If rows for an event are left out for that reason, the outcome must not look like an event with no occurrences.

An example that must still fail: put the shortcut back and at least one test goes red. Run that mutation and say so in the pull request.

## Limits that bind

- No new dependency is expected. If one is needed, it must not be GPL, AGPL or SSPL.
- Rows go through the normal write path only. Deletions are deletion records (ADR 0004), never a direct SQL delete, and never derived data in the store.
- Other installs have cursors in the current shape. A cursor from the current build must keep working, and a damaged one must fall back to a full sync, as today.
- Tests must not depend on the time zone or the clock of the machine. CI runs in UTC and a laptop does not.
- This repository is public. Fixtures use invented people and places.

## What this change will not do

- It does not add Google calendar by app password. That is the next change.
- It does not change how an all-day event or an event without a time zone is turned into an instant. Today both use the time zone of the process, which is UTC in the published image. Write down what you find if it is wrong, and leave it.
- It does not change the Google or Microsoft connectors. Those ask the provider for expanded occurrences.

## Traps

- `MAX_OCCURRENCES_PER_EVENT` (`:53`) counts every step of the loop, not rows kept. A daily event since 2015 takes over 4,000 steps to reach today, so a naive read from the true first date stops before the window and returns nothing.
- The fallback id at `:346` uses the loop counter. An id must not depend on where the reading started.
- A full re-read that starts from an empty cursor cannot delete the old wrong rows, because the map from event to its rows (`hrefSoids`) is the only record of them.
- The live path against a real iCloud account is not in CI. Say in the pull request what was and was not run against a real account.
