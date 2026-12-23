<!-- SPDX-License-Identifier: Apache-2.0 -->

# When a source goes quiet

## The problem

An agent that waits for wake-ups hears about changes. When a source stops delivering (a sign-in that the source refused, a provider that is down, a socket that died, a phone that stopped exporting), there are no changes. The agent hears nothing, and it reads silence as "nothing happened". This is the one fault that makes every other wake-up worthless, and it is the one fault the agent is never told about.

Postern already knows. `src/core/freshness.ts` derives one health tuple per connection, and `describe_context` and the Console serve it. But it is served only to someone who asks. An agent would have to call `describe_context` on a timer to notice, and that is the polling that wake-ups were built to end.

Two faults in the health words themselves make it worse. If Postern told an agent what those words say today, it would raise false alarms and stay silent about a real outage. So this plan has two parts: first the words are made right, then an agent can ask to be told when they change.

## Evidence

Read from the code on `main` in December 2026. Confirm each with a test or a probe before you change anything, and say so if one does not hold.

1. **Only changes to records wake an agent.** The one event is `changes.matched` (`src/wake/event.ts:10`), and its count is pinned to a `get_changes` read. The record is filled by triggers on the tables of the REGISTRY (ADR 0042). A connection is not a REGISTRY object. `docs/specs/tell-the-agent.md` says under "What this change will not do" that events about a connection's health are the next plan.
2. **Some health states begin with no write at all.** `stale` is computed from the clock when someone reads: a poll that is overdue (`src/core/freshness.ts:286-303`), a webhook source that has been silent for two days (`:254-258`), a stream that never reported and has been silent for a quarter of an hour (`:272-279`). Nothing happens in the database at the moment a source becomes stale.
3. **Fault A: a connection that keeps failing reads as calm, for ever.** A run that ends on a passing failure sets `status = 'syncing'` and records the reason (`markSyncing` in `src/sync/runner.ts`; the write for an unfinished run does the same). `deriveFreshness` returns the word of a status that is not `active` at once (`src/core/freshness.ts:239-245`), with `error: null` and without a look at the age. So a connection whose every run fails with a passing fault reads `syncing`, with no failure shown, for as long as the fault lasts. A provider that has been down for a week looks the same as the first minute of a first load. This is the silent-outage class that the far threshold (`:288-297`) exists to close, and that threshold is never reached for this status.
4. **Fault B: a fault that Postern cannot classify asks for the person.** An unknown failure is terminal by design (ADR 0034, decision 3), so the row goes to `status = 'error'`. For the providers whose messages cannot tell a dead credential from a blip (`src/sync/retryability.ts:46-49` names them), a passing fault reaches `error` and reads exactly like a refused sign-in. The scheduler keeps polling such a row (only a refusal holds it: `pollable` in `src/sync/scheduler.ts`), and the next good run clears it. The row knows the difference (`connectors.refused_at`). The health tuple does not carry it: `deriveFreshness` takes no such input.
5. **"Since" moves.** `markSyncing` and `markError` set `last_error_at = now()` on every failed run. For a connection that has failed ten runs in a row, the time served as "since" is the tenth failure, not the first.

## Who has this problem

Everyone who runs an agent on wake-ups, and everyone who reads the Console. Sources stop for ordinary reasons: a person changes a password and every app password dies; a bank asks for consent again; a provider has a bad afternoon; a phone stops exporting when its app is closed; a home hub restarts. None of these is rare, and each one today is silence.

## What must be true at the end

### Part 1: the health words are right

This is its own pull request, and it comes first.

- A connection that is retrying after a failed run says so: the last attempt failed, what the recorded sentence was, since when, and that Postern will try again. A first load, or a run in progress that has not failed, stays calm as today.
- Retrying is not calm for ever. After a bound, a connection that has not completed a run is as loud as an overdue one. The bound scales as the existing thresholds do, for the reason written beside them. State the bound and why.
- The health tuple tells "the source refused the sign-in, and the person must act" apart from "the last run failed, Postern does not know why, and it tries again at its next interval". Only the first asks the person to reconnect, in the Console and in the words an agent reads. A failure of the second kind that persists stays visible as a failure: the reason for ADR 0034's decision 3 stands (a real connector bug must never become a silent "Syncing…").
- "Since" is the start of the present run of failures, not the last failure in it.
- One derivation, in `src/core/freshness.ts`. The Console and the agent read it. No consumer derives its own.
- A reader that exists does not break. The state words that exist keep their meaning, or the pull request gives a closed list of each visible difference, as `docs/specs/serve-the-new-mcp-revision.md` did.
- These must still hold: a refused app password shows "Reconnect" at once, with no retry; a single `503` that heals inside the run's own retries changes nothing that anyone sees.

### Part 2: an agent is told

- An agent can ask to be told when the health of a connection that it may read changes in a way that matters: the connection stopped delivering; it needs the person; it delivers again; the person paused, resumed or removed it. By all three ways that wake-ups have (ask again, hold a stream, name an address).
- What "matters" is decided once, by one function beside `src/core/freshness.ts`, from the words of Part 1 and from a finance connection's standing (`financeHealth`). ADR 0047 names the six words that an agent is told. Calm states are not news: a run in progress, a first load, a tick that is a little late (the near threshold), a blip that heals inside a run. A new connection that goes from never read to loading to healthy is not news.
- A state that begins by the clock alone (evidence 2) is told without anyone reading. State the bound between the moment `describe_context` would first show the state and the telling.
- **The same truth.** At the moment of a telling, `describe_context` shows that state or a later one. An agent that is told "stopped" and reads at once never finds a connection that Postern calls healthy, unless it has healed since, and then "delivers again" follows.
- **A wake-up is a hint (ADR 0046).** It carries which connection (its id), its sector, the health word and a time. It carries no label, no account name, no error text and nothing of the person's data. The detail is read through `describe_context`, under the grant.
- **Grants.** Only connections in sectors that the key is granted now, and never another user's. A sector that is taken away ends the telling for it at once, as it does for changes. One credential opens several connections, one per sector: an agent with one of those sectors hears about that one connection, and nothing in a count or a time lets it learn about the others.
- **Nothing is lost quietly.** An agent that was away (a closed stream, a missed poll, a receiver that was down, a restart of Postern) learns on its return of every connection whose health now differs from what it was last told. It need not get each step in between.
- **Nothing floods.** A source that flaps gives a bounded number of tellings; state the rule. A provider that is down stops ten connections at once: that is one wake-up per request per interval, as for changes. A connection that is held and tried once a day (`HELD_RETRY_MS`) is not announced every day.
- **The person's own act is told as what it is,** never as a fault.
- **Requests that exist are unchanged.** An agent that asked for `changes.matched` gets exactly what it gets today. Health is asked for by name. The texts that an agent reads (event and tool descriptions, `docs/`) say that silence means "nothing changed" only up to a bound, name the bound, and say that Postern cannot tell its own stop.
- **The person sees it.** A request about health is listed in the Console's Wake-ups section, and can be paused, removed or ended there like any other. The text says what is true.
- **An idle install stays cheap.** Measure what one check costs for 50 connections and 100 requests when nothing has changed, and put the number in the pull request.

## Decisions made here

The design note may challenge each, with a reason.

- Health is told about, and never stored as the person's data. It enters no domain table and is not a sector.
- `get_changes` stays about records. The truth about health is `describe_context`, which serves the same word that a wake-up tells. A telling needs stored state: one row per connection with its present word (ADR 0047). It is bounded, it survives a restart, and it holds no content.
- Postern cannot report its own death. An agent that must know watches its poll or its stream fail. The texts say so. No watchdog is built.
- A webhook source makes no promise about when it sends. Its silence is told as quiet, never as broken.

## Limits that bind

- The invariants in `CLAUDE.md`: no model on Postern's side; `AuthContext` first; permission at the level of a sector; audit is async; Postgres is the cache and the queue, with no second store; secrets are never in rows.
- ADR 0023 (one derivation of freshness). ADR 0034 (two classes of sync error, unknown is terminal, and why). ADR 0042 (the record holds observations of served records). ADR 0045 (the stateless edge keeps nothing for a client). ADR 0046 (a wake-up is a hint; Postern owns the engine and uses none of the server package's Events part; the agent keeps its own position; at most one wake-up per interval). ADR 0035 (every limiter is a lever for locking the owner out).
- `SECURITY.md`: the rules for calling an address that an agent named apply unchanged. Budgets are per key. Nothing about the home network is ever revealed.
- This repository is public. Tests and examples use invented values, and public text says "agent clients", not product names.

## What this change will not do

- It does not judge what is important, and it does not act. Postern tells; the agent decides.
- It does not keep a history of health for an agent to query, unless the design note shows that "learns on its return" cannot be met without one.
- It does not change how a sync error is classified. ADR 0034's table stays. Where a connector can truthfully say more, it may; nothing here requires it.
- It does not tell clients of an older MCP revision. They read `describe_context`, as today.
- It does not harden the gateway against a hostile calendar invitation, change the key of an Apple Health reading, or add an order per user and sector to the record of changes.

## Traps

- **A test that cannot fail** is this repository's signature defect. Run the mutation for each test you add.
- **Thresholds flap.** The states that come from the clock have a near and a far threshold. A check that runs close to one, with jitter, can report a state, its end and the state again.
- **A late write after the person acted.** A slow sync can land after a pause or a removal (the status guards in `src/sync/runner.ts` exist for this). It must not announce "delivers again" for a connection that the person paused.
- **Every process runs the matcher tick** under a try-lock, and a stdio process is one too. A health change must not be told twice by two processes, or by none.
- **A daily retry re-stamps.** A held connection's one attempt a day writes `refused_at` again. That is the same refusal, not a new one.
- **First loads and erases.** A connection that is loading its history, and one that was erased and connected again, pass through states that look like faults.
- **The published tool list is pinned** (`src/mcp/published-tools.json`). A changed description changes that file on purpose, and the pull request says so.
- **The Console's text** (`apps/web/src/api/freshness.ts`) already reads `error.since`. A changed meaning of "since" changes sentences there.
- **The shared test database is slow under load.** Drive the clock; do not sleep. Keep a probe under 400,000 rows.

## Changed after the design note

The design note (`when-a-source-goes-quiet.design.md`, section 1) checked this plan against the code and found it wrong in these places. The lines above are corrected; this is the record of why. ADR 0047 holds the decisions.

- **"Learns on its return" needs stored state.** A poll keeps nothing on the server and its cursor has no room for a list of connections, and a removed connection leaves no row. So Postern keeps one row per connection with its present word, and a removed connection's row stays for the record's age bound. It is not a history.
- **The health word cannot be a word of the freshness tuple.** One tuple word means both calm and loud. An agent is told one of six words of their own, decided in one place, and `describe_context` serves the same word.
- **Evidence 4 was half true.** `refused_at` means "stop sending this credential". Other states need the person and leave it empty (a stream's token that died, a source with no address). Part 1 says "the person must act" for every state that nothing changes until the person acts.
- **Evidence 2 was narrower than it read, and missed a case.** A stream's health comes from writes, except before its first start. And a connection that never synced has no clock at all: it reads "never synced" for ever.
- **A bank link can need the person while it still syncs.** The word is decided from the tuple and from the finance connection's standing, and a consent that ends within days is `needs_person`.
- **"The same truth" and "the person's act is not a fault" were in conflict after a resume or a reconnect.** A connection that was paused for hours reads overdue the moment it is resumed, until its first run. The one derivation now stays calm from the person's act until that run ends, within a bound.
- **The check cannot ride the wake tick,** which runs only when a saved request exists. It has its own timer in every process, and it judges on the database's clock, because two processes need not share a clock.
- **A restart is not a source's fault.** After a long downtime every short-cadence connection is overdue at once. A clock-born state is not recorded in the first minutes after a process starts.
- **A retrying connection could not be paused.** Pause now accepts it.
- **An agent that starts is told the present:** every connection that is not delivering, as its first wake-up. Without it, an agent that starts while a source is down hears nothing.
- **Recorded, not fixed here:** every process writes a stream's state from its own socket, so with two processes the row says what the last of them said.

## Order of work

1. Part 1, one pull request. Confirm the evidence with tests first.
2. A design note for Part 2 (`when-a-source-goes-quiet.design.md`), with no code. It checks this plan against the code and says where the plan is wrong. Then ADR 0047. Then the build, in the four pull requests of the note's section 8: what is news; the record of states and the check; poll and push; the webhook way and the Console.
3. One review for Part 1. For Part 2: a correctness review for each pull request, and a security review for each that adds an authorized read, a held stream or a call to an outside address.

## Part 1 as built

### What the tuple says now

- The health tuple's `error` is `{message, since, retrying, needs_person}`, and the tuple has a new field `alarm`. `retrying` is true when an attempt failed and Postern tries again by itself. `needs_person` is true when Postern knows that nothing changes until the person acts. `alarm` is true for `error`, `unreachable`, and `stale` with a complaint; every other state is calm. No state word was added, and the severity order is unchanged.
- A run that failed in passing leaves the row `syncing`. It is served `syncing` with its failure (calm), and `stale` with the same failure (loud) once **either** bound is crossed (below).
- A run that stored what it read and said it could not finish is not a failed run. It is served `syncing` with its reason and `retrying: false`, and never says that an attempt failed. It is calm while runs keep ending; it becomes loud only past the far overdue threshold, when nothing has run it.
- `since` for a failed run is the first failure of the present run of failures, stored in `connectors.failing_since` (migration **0026**). A later failure does not move it, nor does the daily attempt of a held refusal. A good run and an unfinished run clear it. A failure from `active` (after a good run, a resume or a reconnect) starts a new run.
- "The person must act" is a declared fact of the one classification walk (`src/sync/retryability.ts`, `needsPerson` beside `refused`), stored by the runner in `connectors.needs_person` (also migration 0026) and served as `error.needs_person`.
- One derivation, in `src/core/freshness.ts`. It reads `failing_since`, `refused_at` and `needs_person` from the connector row, which both callers already load: no new statement per connection. The banks view's standing (`financeHealth`) reads the connection's own tuple.

### The bounds

- **The retry bound.** A connection that keeps failing becomes loud when the far threshold of its cadence has passed since its first failure: `max(4 × cadence, cadence + 2 h)`, exported as `retryAlarmAtMs(failingSince, intervalSec)` (the 2 h floor when there is no cadence). The reason is the one written beside the far threshold. A passing fault (an outage, a rate-limit window) lasts roughly the same absolute time whatever the cadence, which is why there is a floor. For a slow source, four missed cadences is where its absence passes its own rhythm, which is why there is a factor. From the first failure: Microsoft (5 min) after 2 h 5 min, a 10-minute mail connection after 2 h 10 min, Plaid (6 h) after 24 h.
- **The overdue bound still binds a `syncing` row.** It is loud when the far overdue threshold has passed since `last_heard_at`, whatever its status says. So one failed run never makes a loud connection calm: a row unheard for three days stays loud when its next run fails.
- A row that was never heard has only the retry bound. Neither bound moves backwards, so once crossed, a row stays loud until a write changes it.

### Who must act, for each terminal state

- **The person** (`needs_person: true`):
  - every refusal: an IMAP or DAV sign-in refused, Plaid `ITEM_LOGIN_REQUIRED` or `INVALID_ACCESS_TOKEN`, an OAuth `invalid_grant` checked against the stored token, `invalid_client`, `unauthorized_client`;
  - a vault that will not open, and an app that is not set up: here "the person" is whoever runs Postern;
  - the token-endpoint codes `invalid_scope`, `access_denied` and `no_access_token`;
  - every provider pattern declared terminal: a Google API that is not enabled; Gmail calendar and contacts access denied (403), a redirect off Google's hosts, an answer that could not be read, a list of changes too long;
  - the universal terminal words: unauthorized, forbidden, revoked, credential not found;
  - every Home Assistant `markError`: a token refused at start or revoked mid-run, no address, no credential. Nothing restarts the stream until the credential or the address changes;
  - a connection whose provider has no registered connector.

  The scheduler still polls the poll connections among them that are not refusals, so those are also `retrying: true`. A refusal and a stopped push stream are not retried.
- **Postern does not know** (`needs_person: false`): the unknown default (for example `gmail: sync failed`, the iCloud DAV strings, `simplefin: account fetch failed`, a Plaid `failed: 400 <code>` other than the two refusal codes), an unchecked `invalid_grant`, a token-endpoint status with no code, and iCloud's "list of changes too long" (Apple declares no pattern). These read: the last sync failed, Postern does not know why, and it tries again. Once loud, they also say since when and that a changed password or a withdrawn consent at the source is a possible cause. Connecting again is offered as an option, never as a demand.

### The rule for asking the person

One rule, stated once in the `describe_context` description and followed by every other text: ask the person to act only when `error.needs_person` is true or a Plaid connection's `health.status` is `action_required`. When `needs_person` is false, Postern does not claim that the person must act, and does not claim that there is nothing to do. If `alarm` is true, it says that the source has not synced since that time and that a new sign-in may be needed.

### The closed list of visible differences

A difference that is not on this list is a defect.

**An agent** (`describe_context`, `fetch_live`'s `connections[]`, the bearer read mirror):

1. Every `freshness.error` has two more keys, `retrying` and `needs_person`. `message` and `since` keep their names.
2. Every tuple has a new key, `alarm`.
3. A connection whose last run failed in passing read `syncing` with `error: null`. It now reads `syncing` with its error (`retrying: true`, `needs_person: false`).
4. Once either bound is crossed, it reads `stale` with that error and `alarm: true`. Its `next_expected_at` is then the poll's computed next sync, as for an overdue connection.
5. A connection whose last run could not finish read `syncing` with `error: null`. It now reads `syncing` with its reason (`retrying: false`), and reads `stale` with it only past the far overdue threshold.
6. A `syncing` row with no recorded reason reads `stale` with the overdue complaint past the far overdue threshold. No writer leaves such a row today.
7. `error.since` on a failed run is the first failure of the run, not the latest.
8. On an `error` row, `needs_person` is true for the person's failures above, and `retrying` is true when the scheduler polls the row again. Both can be true.
9. Two pinned descriptions changed on purpose (`src/mcp/published-tools.json`).
   - `describe_context` names `alarm` and `needs_person`, and states the rule for asking the person once.
   - `fetch_live` no longer says "reconnect the source" for a stream; it says that `fetch_live` cannot fix a stream, and refers to that rule.

**A REST caller:**

10. `GET /api/connectors` and `GET /api/connectors/:id` serve the same tuple changes (1 to 8). `last_error_at` keeps its meaning (the latest failure). No raw field was added.
11. "Sync now" (`POST /api/connectors/:id/sync`) on a push stream that is not connected answers the note "push stream not connected — Postern keeps trying; the connection's health says whether you must act". It said "push stream down — reconnect the source".
12. `GET /api/finance/banks`: `health` has a new word, `failing`: the connection is loud and is not known to need the person. A bank whose connection is loud read `error` (connection in `error`) or `ok` (retrying past its bound, or a Plaid Item that said `ok`). It now reads `error` when the person must act, and `failing` otherwise. The Item words `action_required` and `dead`, and every calm connection, read as before.

**A person in the Console:**

13. A connection whose run failed in passing, inside its bounds, shows the pill **Retrying** (calm) with "{sentence} · {time} — trying again". It showed **Syncing…** and "syncing now".
14. A connection whose last run could not finish shows **Syncing…** with "{reason} · {time}". It showed "syncing now".
15. An `error` that Postern tries again, and that is not the person's, has " — trying again" at the end of its caption.
16. An unreachable stream's caption drops ", retrying" when the served `error.retrying` is false.
17. A connection past either bound shows **Stale** (amber) in the Gatehouse's Needs attention band, and the Gatehouse headline ("but one needs your attention.") counts it. Before, it was a quiet "Syncing…".
18. The sector tiles take their rolled-up word from the worst connection, and between two of the same word a loud one beats a calm one. A loud retrying connection now raises its tile.
19. On the connection page, a loud connection that is not known to need the person has a different banner. This covers an `error` that is not the person's, a row past either bound, an overdue connection and an unreachable stream.
    - Cause: "{Provider} · {Sector} is not syncing." It was "… needs your attention.", or "This bank needs re-approving." for Plaid.
    - Note, when an attempt failed: "The last sync failed, and Postern does not know why. It tries again on its own. It has not synced since {time}. A password changed or a consent withdrawn at the source can cause this; if so, connect {Provider} again from Add a source." "Add a source" is a link.
    - Note, when no attempt failed: "Postern does not know why. It has not synced since {time}. A password changed or …", with the same ending.
    - For Plaid the ending is "… if so, re-approve the bank with Reconnect at Plaid below."
    - The banner offers no action. Before, it showed the "Re-add …" note, or the "Reconnect at Plaid" action.
20. For a failure that needs the person, the banner note reads "Postern can’t clear this by trying again. Do what the message above says, or re-add {Provider} from Add a source if its sign-in changed: Postern can’t tell which sign-in this source used, so it can’t reconnect it for you." It read "Re-add {Provider} from Add a source. Postern can’t tell …".
21. On a Plaid connection page, the Consent section's own "Reconnect at Plaid" stays drawn when the banner does not offer it. It is still hidden for a removed bank.
22. The sentence under the state controls changed. An `error` that is not the person's: "Postern tries again at the next sync, on its own. Sync now tries once, right away." A failure that is the person's and still polled: "Postern tries again at the next sync, but this does not clear until it is fixed as the message above says. Then Sync now tries once, right away." A refusal keeps its old sentence. A row loud past its bound keeps **Sync now** enabled, where it was disabled with "Syncing is held until the connection is restored". An overdue connection is unchanged.
23. The Next poll cell reads "retrying" for a connection that Postern retries.
24. In the Sources list, the cadence cell of a connection that Postern retries keeps "every {t} · poll". It read "held".
25. In the Sources masthead, "needs you" is said only of a connection that needs the person. Any other loud connection is "{Provider} is not syncing" (and "— N sectors at once" when a whole credential is down). The tally reads "One needs you, two are not syncing: …". A Plaid bank is "due for re-approval" only when it needs the person, and otherwise "not syncing". The count chip shows "N need you" and "N not syncing" apart.
26. A Sources group's "Reconnect" is emphasized only when one of its connections needs the person. A wholly down group with no caption reads "not syncing" instead of "needs you". A partly down group reads "N flowing, M held, K not syncing", with "held" only for the person's failures.
27. The sector lens verdict says "{name} needs you ({word})." only for a connection that needs the person. Any other loud connection is "{name} is not syncing ({word}).", and several are "N need you: …" and "N are not syncing: …" apart.
28. In the Plaid bank rows, "consent lapsed" and "Reconnect →" appear only for `action_required` and `error`. A `failing` bank shows "not syncing" in the alarm colour, with "Manage →".

### Known limits

- **Providers that cannot tell a dead password from a blip.** For iCloud DAV and iCloud mail, SimpleFIN and Gmail mail, a revoked password and a passing fault throw the same text. Such a failure reads `needs_person: false`, and it gets the words above (Postern does not know why; a new sign-in may be needed). Teaching those connectors to recognize their own refusals is its own unit.
- **Large Microsoft change sets.** A change set on the Microsoft connector that needs more than about 25 runs reads as retrying, and then loud. Its page and re-read budgets throw a passing failure, not an unfinished run.
- **A connection that never synced has no clock.** The row cannot tell a first run in progress from one that never ran: nothing is written when a run starts, and a first run streams the whole source in one attempt.
- **Concurrent runs.** A failed run that lands after a good concurrent run reads as retrying over fresh data, until the next run.
- **Two smaller cases on the person's side.** An unchecked `invalid_grant` that a connector flattens into a plain `Error` matches the universal word "revoked" or `invalid_grant` and reads `needs_person: true`; its next failure records the truth. A row that was in `error` when migration 0026 applied reads `needs_person: false` until its next failure, unless its refusal was recorded.
- **The Gatehouse.** It still says "needs your attention" for every loud connection: that is the attention band's word, not "needs you".
