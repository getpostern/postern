# An agent can ask what changed

Postern's direction is one sentence: nothing important slips past your agent. This plan is the first step. It covers one thing: Postern must know what changed in the data it holds, and an agent must be able to ask for it. Saved requests from an agent, wake-ups and retries come later and have their own plans. They are built on this one.

## The problem

An agent that reads Postern gets the current state. It cannot learn what is different since it last looked.

- To notice a new mail, a moved meeting or a new charge, the agent must read everything again and compare with a copy it kept. Most agents keep no copy.
- The agent cannot see a removal at all. `query` serves only live rows. A cancelled meeting or a removed transaction stops appearing, and nothing says so. `get_record` shows a removed row only to an agent that already holds its id.
- Postern cannot help, because Postern does not know either. It knows that it wrote a row. It does not know whether the row is different from before.

## Proof that it is real

All of this is in the code on `main`.

- The sync write overwrites every column of an existing row and stamps `ingested_at` again, on every sighting. Nothing compares old and new, and the result of the statement is thrown away (`buildBatchUpsert` and its caller in `src/sync/runner.ts`). The `upserted` counter counts records received, so a record seen twice counts twice.
- One full re-sync of a real mailbox counted about 2,600 writes. Not one row was different. A signal built on writes would be almost all noise.
- Removals are counted in one place and lost in another. The tombstone statement reports how many rows it marked. The snapshot sweep (`reconcileObjectSnapshot`) also returns a count, and every caller drops it.
- The runner is not the only writer. Home Assistant writes rows with its own statements (`upsertEntity`, `tombstoneEntity`, `reconcileSnapshot` in `src/connectors/homeassistant.ts`), also for a live read and for the re-sync after an action. The finance dedup creates, rewrites and hard-deletes its `union:` rows and marks the rows they stand for (`src/core/finance-dedup.ts`). Disconnecting a source and erasing data hard-delete rows.
- An agent has no position to ask from. `ingested_at` is not in the read contract, and it moves on every sighting anyway. Paging is by offset, and stops at 5,000 rows.
- The MCP server never sends anything by itself, and its sessions live in memory and end at a restart. So whatever an agent needs to learn, it must also be able to get by asking.

## What must be true at the end

### Postern records real changes

- Postern records each real change once. There are five kinds: a record appeared, a record changed, a record was removed at the source, a removed record came back, and a record is now served under another id (the finance join, below).
- A change is a difference in the fields of the read contract, the named structured fields included (attendees, attributes). Four things never make an entry by themselves: a difference only in `raw`; the time of the sighting; a field that only dates the observation (Plaid's `balance_at` is the sync clock, and it moves on every sync); and a marker that Postern's own engine writes (`dedup_status`). Which fields only date an observation is declared in the REGISTRY, per field. Such a field still shows in an entry when something real changed with it. The row itself is still written as it is today, so the cache stays faithful.
- A sync that finds nothing different records nothing. This holds for a normal poll, a full re-sync, a restart of Postern, and the first sync after an upgrade to the build that has this change.
- Every path that writes or removes a domain row records its changes, or is named in the pull request with the reason it does not. A test fails when a path writes rows and records nothing. A new sector needs its REGISTRY entry and nothing more.
- The change and its record are saved together. A crash cannot leave a changed row with no record, or a record with no changed row.
- For a changed record, the entry names each field that changed, with the value before and the value after. A value that is too large to copy is named and not copied. Say where that line is.
- Each entry carries the time Postern saw the change.
- Loading history is not news. Three cases write many rows that are old at the source: the first sync of a new source, a wider sync window, and a repair that reads a source again. An agent must not get these as thousands of new things. (That a source was connected is an entry about a connection. That belongs to the next plan. Today the agent sees it in `describe_context`.)
- The first load is over only when a full read that started after the source was connected, or after its data was last erased, has finished. Until then nothing is news. A time stamp that says "synced" is not that proof: a read that started before an erase can finish after it, and a connector that streams (Home Assistant) stamps the time on a single live event, before its first full list has loaded. A connector that streams says itself when its first full list is in. A first list that is empty is not a finished first load.
- A row that enters or leaves Postern's own window is not a change at the source. A weekly meeting whose next date comes inside the calendar window is not a new meeting. A mail that gets older than the mail window was not deleted. A repair that gives old records new ids is the same case: a mail folder whose ids were reset is not a folder of new mail. For each connector that has a window or such a repair, say how the cases are told apart. If one cannot be told apart, stop and report it. Do not guess.
- When the finance dedup joins two providers' rows into one served row, the agent is not told that a new transaction happened. One real change at the bank gives one entry. Finance entries are published only when the dedup has decided what is served, so the second provider's copy of a transaction is never reported as new in the time between the sync and the dedup. A join gives one entry, and it links the id that was served to the id that is served now.
- Disconnecting a source, or erasing data, does not record one removal per row. The entries about that data go with it: nothing about erased data stays in the record of changes, also when the erase stops half way and is run again. The record is not part of `export`, and the export says so.
- The record has bounds. It does not keep changes for ever, and its size cannot grow without limit when a source changes a row every second.

### An agent can ask

- An agent can ask "what changed since this position". It gets the changes in a fixed order, and a position to continue from. The agent keeps the position. Postern does not need to remember where each agent is.
- An agent that follows positions gets every recorded change once: none skipped and none twice. This holds while syncs are writing, across a restart of Postern, in a new session, and after its key was rotated.
- An agent with no position can start from "now". It can also start from a time in the past that the record still covers.
- While a write is still open, the read may hold back the newest entries so that none is skipped. When it does, it says so in a way that an agent cannot take for "ask again at once".
- After the store is restored from a backup, a position from before the restore is answered as too old, and no change id is ever used twice.
- Removals are in the answer. For mail, a removal means that the mail is no longer in the folders Postern syncs. An archived mail and a deleted mail look the same. The description says so.
- Each change has an id that never changes and is never used again. A later delivery of the same change, in any form, can then be recognised as the same change.
- The agent can narrow the question at least by sector and by kind of change. Richer filters belong to the plan for saved requests.
- The bounds of the record are stated where an agent can read them. When an agent's position is older than what the record still holds, the answer says so in plain words, so that the agent reads the current state again. It never gets a short answer that looks complete.
- The permission rules are the ones that exist. `AuthContext` is the first argument. The sector check runs before any SQL. Every read is scoped to the user. An agent gets changes only for sectors it is granted now, so taking a sector away hides that sector's changes at once, old ones too.
- A position gives no access. The same position used by another agent or another user returns only what that caller may read.
- The read is one function in `src/core/`. Each adapter that serves reads serves it (MCP and the bearer REST mirror), and no adapter decides anything. Its description tells an agent, in a few lines, what a change is, what the position is, and what to do when the position is too old.
- The read is in the audit log like the other reads, and the audit write is not awaited.

#### After the reviews of the read

Two reviews added these. Each was a gap in the list above.

- **No input makes the read fail.** A position that is damaged, forged or out of range is answered as "start again". A time that is not a real time is refused with a message that says what is accepted. Neither is a server error.
- **The cost of one call has a stated bound, whatever the filter.** A filter that matches little must not make the read examine the whole record. One call examines at most one stated budget of entries. It can then answer with few or no changes, say that there is more, and give a position that has moved. An agent that follows it reaches the end in a small number of calls.
- **A position belongs to the question it was made with.** Under a position, a call may leave the filter out or ask for less; asking for more is refused, because it would skip changes.
- **Taking a sector away never strands a position.** The agent goes on with the sectors it still has and misses nothing in them, and the answer says which sector is gone.
- **When the read is not sure that it already said "too old", it says it again.** A repeat is harmless. Silence is not.
- **A hold says how long the caller's own change has waited.** Past a few minutes it says that a database session holds the changes back, so that the person can look. (It first reported when the holding write began, which could be another user's sync; see "A position tells nothing" below.)

#### A position tells nothing about what the caller may not read

A security review of a later change found this in the read as merged. It is a defect against the line above ("A position gives no access"), which did not go far enough.

- **The defect.** A position is text that the agent holds, and it carried the database's own counters in the clear: the transaction counter of the whole Postgres server and the entry counter of the whole record. A key that is granted one sector could read those numbers from each fresh position, and could also send positions that it made up and learn from the answer ("start again" or not) exactly how many entries had been recorded. Both numbers move with every user's and every sector's activity. A key granted only contacts could watch how busy the home, the mail or the bank feed was, and when. Shown on `main` with about 40 requests: exact counts of another sector's and another user's changes.
- **What must hold.** Nothing that a caller can observe tells it anything about entries that it may not read: not the text of a position, not the answer to a position that it changed or made up, not which of two refusals it gets, not a count, a flag or a time. This holds for another user's data and for a sector that the key is not granted.
- **A position that Postern did not give to this user is answered as "start again"**, in one way, whatever is wrong with it. The keys of one user can share a position; each still reads only what it is granted, and an answer never names a sector that the presenting key is not granted.
- **The honest cases keep working**: a position from before a restore is still answered as too old or start again; a position narrows and never widens; a prune is said once; nothing is skipped and nothing comes twice; the cost bound of one call holds.
- **Positions already handed out** by the unreleased build may all become "start again". No released version served the read.
- **As built.** A position is sealed: encrypted and authenticated with a key that is derived from the vault's key and never leaves the server, and bound to the user. It is 100 characters of text that tells nothing. Rotating the vault's key turns every position into "start again". Two more leaks of the same kind were found and closed on the way: the time of a hold came from whatever write held the gate, and a read with a `kinds` filter could touch every entry of the user in every sector.
- **One limit remains, and it is accepted for now.** The order of the record is the order of the whole Postgres server, so a read is held back by any older write that is still open, whoever makes it. A caller whose own change is waiting can therefore see that some batch write is running, and for how long. Measured: a home that writes one short change at a time cannot be told from an empty one (a hold was seen in 6.7% of tries against 8.0%); another user's mail sync that writes page after page can (63.7% against 8.0%). It shows no count, no sector, no user and no content, and syncs run on a schedule anyway. "Not a flag or a time", above, does not hold for this one case. Closing it needs an order per user and sector in the record's own write path. That is its own plan.
- **The vault's key is made once.** Two processes that first needed the key at the same moment could each write their own. The key file is now created so that exactly one writer wins and no reader sees a partial file, and the boot makes it before any edge serves, after the check that refuses to start when stored secrets have no key.

### It stays fast

- A poll that changes nothing adds no write to the record.
- Give these numbers before and after, on the throwaway database: one sync page of 500 new rows, one page of 500 unchanged rows, one Home Assistant state change on the live path, and the new read for one page of changes out of 100,000. The read must be in the range of the other cached reads, a few milliseconds. If a write path gets slower by more than a small part, say so, and say why it must.

## Order of work

Four pull requests. Each is reviewed and merged by itself. The first goes alone. The other three can then be built at the same time, because nothing reads the record until the last one is merged, and no release is cut before all four are in.

1. The record: the store, the compare rules, the bounds, first loads and history, erase and disconnect, restore. Finance changes are held back, not published. Tests read the record directly. **Merged.**
2. Finance: entries are published when the dedup has decided, with the join.
3. Windows and repairs: each connector says which of its rows are not news. After the design check this is three pull requests, in this order: Home Assistant; the claim that a connector makes, with the calendars; mail.
4. The read: the core function, the MCP tool, the REST mirror and the texts.

## Pull requests 2 and 3, after the design check

The design check for windows and repairs is in `know-what-changed.windows.design.md`. It read every connector and found that three things in this plan were wrong or not decided. This section decides them.

### Finance (pull request 2)

- One real change at the bank gives one entry, published when the dedup has decided what is served. The requirements above stand.
- The first load of a finance source is not over after its first successful run when the source says that more history is still coming. Plaid says so itself. Until the source says the history is complete, old transactions that arrive are history and not news. Where a source gives no such signal, say what rule is used and what it wrongly hides.
- A pending transaction that becomes posted is one change to one transaction for the agent, not a removal and an appearance. If the provider links the pair, use the link. If it does not, say what the agent sees.
- When one provider is erased or disconnected and the other provider's row becomes the served row, decide whether the agent is told that the id changed. The entry must hold nothing from the erased data.
- A bridge that gives old transactions new ids cannot be told apart from removals and new transactions. Do not guess. Say it in the pull request and in the read's text.

#### After the review of the first finance build

A review blocked the first build on six defects. Four of them were gaps in this plan. These lines close them.

- **A change to what is served is a change.** When the two providers hold one account, holding or transaction, the served values come from one of them, and the dedup can switch to the other (ADR 0040 does this on purpose when one provider's price is newer). If a value that `query` serves is different after a reconcile, there is an entry, whichever provider row moved. A review showed a holding served at 1000 and then at 1500 with no entry.
- **Plaid's history is judged by date, and it has an end.** While Plaid says that history is still arriving, a transaction dated before the connection was made is history. Everything else is news: a purchase made today, a balance, a holding, a removal. The first build silenced every row until Plaid's signal came, so an Item that never sends it would stay silent for ever. The open state ends after a stated number of days whatever Plaid says, and the connection says that its history is still loading.
- **Pending to posted is one entry that also says what changed.** When the posted transaction names its pending one, the agent gets one `replaced` entry that links the two ids and carries the fields that differ (a tip changes the amount). When the two arrive in different runs, say exactly what the agent sees, and never two `appeared` for one purchase.
- **An erase never leaves a gap that looks complete.** Erase and disconnect remove the entries that hold the removed connection's data. If entries about data that stays must go with them, the agent is told, in the same way as when the record is pruned ("too old" for that sector). A review showed one bank's erase removing another bank's three entries with no sign. An erase also must not make a later reconcile report a purchase that the agent already knows as new.
- **The upgrade is quiet.** A database that ran the build with staging only holds staged rows that were never judged, first loads included. They are dropped at the upgrade, not published. A review showed 301 entries at the first reconcile, 291 of them history.
- **A second provider that joins a loaded one changes ids, and the agent is told.** Each joined record gives one `replaced` entry. For a year of transactions that is about a thousand entries, once. This is kept on purpose: without them the agent holds ids that are no longer served and nothing tells it. The entries are not bank news, and the read's text says so: a `replaced` entry with no changed fields is a change of id only. One entry for the whole event belongs to the next plan (entries about a connection).

- **As built.** Plaid's history line is the first load, not the moment the connection was made (it is also right after an erase), and it is the UTC day before that load, because Plaid dates are days. The open state lasts at most 7 days, and `describe_context` shows it as `history_loading`. When the posted transaction arrives before its pending one is removed, the `replaced` entry comes at once, while the pending row is still served. A pending transaction that arrives after its posted one gets no entry until its removal. A change of the dedup rules in a later version gives one `changed` entry for each merged record that it moves.

### Home Assistant (pull request 3a)

The over-report in Home Assistant is not a window. It is a race between writers, and it also leaves stale values in the cache today.

- Two writers write one entity: the list read after a reconnect, and the live event. Every Postern process runs its own stream. An older value must never replace a newer one, in the row and in the record. Home Assistant gives each state its own time. Prove it with two writers in the wrong order.
- An entity that is unloaded for a moment (an integration reloads) was not removed at the source. Only a removal from Home Assistant's own registry is a removal. Where the two cannot be told apart, say so.
- A placeholder that Home Assistant writes while it starts must not replace a real value.
- "Unavailable" and back is a real change, and it is recorded.
- After an erase, Home Assistant must not stay silent until the next reconnect, which can be weeks away. Its first full list after an erase is read soon, and it is the first load.

#### After two reviews of the Home Assistant build

Two builds tried to make any order of several writers come out right, first with Home Assistant's times and then with a database counter. Each review found a new way for the order to be wrong: a placeholder refused for ever, two clocks that step back together, a counter that gives the record's order away before the row is locked, two events in one process applied in the wrong order. A second blocker of one kind means that the requirement is wrong. The line above, "an older value must never replace a newer one" with every process writing, asked for the wrong thing. This replaces it.

- **For one Home Assistant connection, writes are applied one at a time, in the order Home Assistant sent them, however many Postern processes run.** The property to reach is that a wrong order cannot happen, not that a wrong order is detected and repaired. Every process may hold a stream; at any moment one writer applies changes for a connection. Every path that writes the connection's rows goes through it or waits for it: the stream, the list, `fetch_live`, a removal, the sweep.
- **The record agrees with the row.** For one entity, the entries in the record of changes are in the order in which the writes were applied, and replaying them ends on the value in the row. A review showed `1->2` recorded before `0->1` while the row held `2`.
- **When the writer goes away, another takes over and reads the list first.** State how long a home can be without a writer. A list after a takeover is a repair of the cache: it records what really differs and nothing else.
- **A read taken while Home Assistant is not running removes nothing, on every path.** A review showed `fetch_live` marking an entity removed during a restart, then `returned`.
- **A placeholder is held off a real value only while Home Assistant is starting.** Once it runs, `unavailable` is the truth and is written and recorded. An integration that reloads gives two entries for each of its entities. That is kept: it happened.
- **No ordering by clocks, and no counter that every user shares in a served column.** If a column exists only for ordering and the order now comes from the single writer, the column goes.
- **Not verified, stated as limits:** whether Home Assistant sends `unavailable` for every entity while it stops, before it closes the socket; a stream that lags by minutes.

### The claim, and the calendars (pull request 3b)

- A connector can say two things about a record that it writes, and nothing else: "this appearance is not news" and "this removal is not news". Neither can silence a change to a record or a record that came back.
- The claim is bound to its own transaction, like the "do not record" switch. It cannot outlive the transaction on a pooled connection. Prove it.
- A connector declares which claims it can make, and why. A claim that is not declared fails the run. A connector that declares nothing gets every write recorded: it can report too much, and it can never silence.
- For each connector, a test shows that a real change in the same run as a re-read or a repair is still recorded.
- The calendar window: the next date of a repeating event that comes inside the window is not news. An event that was changed at the source is. The same holds for a calendar that moves its window forward (Microsoft).
- The one-time repair of wrong dates (ADR 0041) is not news. It corrects Postern's own mistake, and no agent holds a position from before this record existed. If the same event also changed at the source in that run, the agent sees removals and appearances. Say so; do not guess.
- With claims in place, the 7-day history rule is no longer needed for a connector that claims. Remove it there, because what it hides is real (an event made today for a past date).

#### After the review of the first claims build

A review blocked the first build on two points. Both were gaps in this plan and in the design note.

- **What "not news" means, exactly.** An appearance is not news only when the source itself says that the record has not changed since before Postern began to watch that connection. That is loaded history, the same thing that a first load is. Everything that was made or changed at the source while Postern watched is news, also when Postern sees it late because its window of dates only now reached it. The first build compared with the time of the last sync. A review showed a meeting made 3 days ago for a date 250 days ahead that was stored with no entry, ever: the last sync read another range of dates, so it proves nothing about this one. No agent was told, and "nothing important slips past" was broken by the very rule that was meant to stop noise.
- **When in doubt, record.** The evidence comes from the source (its own "last changed" time), never from Postern's bookkeeping about another range. If the source gives no such time, or the time is within the clock margin of the start of watching, the appearance is recorded. A claim may report too little noise reduction; it may never hide a change.
- **The contract gives the connector the time that watching began.** A connector cannot derive it from `since`.
- **A claim covers one write of one record, on every path.** There is no way to claim for a whole transaction, and no exported way to claim without the declaration check. A review showed a repair helper that silenced another user's new event in another table. A path with no user yet is removed, not left for the next author to find.
- **Repeating events from Microsoft are not verified.** Whether an occurrence carries the series' "last changed" time is not known. Either answer only reports more; neither hides a change. It stays a stated limit until someone checks it on a real account.

- **As built, and what it changes for the next parts.** The 7-day history rule sits on a REGISTRY object that several connectors share, so it is switched off per writer that claims, not per object. Mail needs the same switch. Calendar rows already hold the source's own "last changed" time, so the rule "unchanged since before watching began" could be applied to every calendar by the record itself, with no claim from the connector. That is the first thing to weigh when the iCloud and Google calendars are done.

#### After the review of the calendar build (iCloud, and Google by app password)

- **The source's edit time is not proof of age.** The client that made the event writes it. An invitation that arrives today can carry the organizer's edit time from months ago, and a rule that trusted that time hid the invitation. What proves that an event was there before Postern watched is how it first reached Postern.
- **The connector remembers how each event came.** An event that a change report brought, in a calendar that Postern had already read, arrived while Postern watched. Every part of it is news whenever its rows come into the window. The one exception is the next plain date of a series of which Postern already holds rows, read again while the calendar did not change.
- **Only an event that Postern first met in a first read can be history** (the first load, or the first read of a calendar that is new to the account). There the source's edit time decides: last changed before watching began is quiet; later, or with no usable time, is recorded.
- **What Postern knows about a calendar comes from what it stored.** The result of a run is the same with and without a restart before it.
- **The 7-day history rule is gone for calendar events.** Every writer of calendar events is now covered another way, so an event made today for a past date is recorded.

### Mail (pull request 3c)

- A folder whose ids were reset is not a folder of new mail. Use the id that survives the reset where the source gives one. Where a mail has none, say what the agent sees.
- A wider mail window loads old mail. That is history. It must be told apart from an old mail that was moved into the inbox, which is news. If the connector cannot tell today, keep what it needs to tell, or report it.
- iCloud mail: a reset of one folder must not leave the old rows and the new rows both live.
- The 7-day history rule hides an old mail that is moved back into the inbox. Remove the rule for mail when the claims cover its cases.

#### After the review of the mail build

- **A reset never leaves a connection that cannot sync.** The first build moved rows onto their new ids in one step and stored the folder's new state in another. A run that failed between the two collided with its own parked rows on every later run. The move is now safe to repeat from any point, and a run that yields no record still stores what it learned.
- **A mail is matched to its old row only when its id is unique on both sides.** Two mails can share a Message-ID (a direct mail and its copy from a list). Anything else is not matched: the old row is removed and the mail appears, both recorded. When in doubt, record.
- **An erase clears the sync position, for every connector.** An erase kept the position, so the next run read only what changed after it, and the erased rows did not come back until they changed at the source. This was in the cache before the record of changes existed, for mail, calendars and contacts. The erase now clears the position in the same transaction as it removes the rows, and the next run is a full read, quiet.
- **As built.** Gmail matches by `X-GM-MSGID`, iCloud by Message-ID, Microsoft keeps its ids. A wider window is quiet for Gmail and iCloud mail that the first load's state shows was there; Microsoft cannot tell, so it records every mail that a wider window brings in. An iCloud mail without a Message-ID in a reset shows as removed and appeared. The 7-day rule is gone for mail.

### Not now

- Gmail labels are stored but are not in the REGISTRY, so an agent cannot query them and a label change is not recorded. Recording a change to a field that agents cannot read helps nobody. Labels come back as their own plan: first in the REGISTRY, then in the record.
- Two Apple Health devices that write the same instant share one key. This is a defect of the key, not of the record. It is filed, not fixed here.

The builder's design is in `know-what-changed.design.md`. It is the builder's own note, and it may change during the build. Where it differs from this plan, this plan decides.

## Limits that bind

- This plan changes a standing rule. Until now the rule was "no `source_events`": current state only. ADR 0042 replaces that rule and says what stays forbidden. Read it first. It is part of this plan.
- Nothing is judged. Postern records that a field went from one value to another. It does not decide that a change is important, does not group changes into a story, and does not compare one sector with another. No model runs inside Postern.
- Only REGISTRY table and column names reach SQL, and every value is a parameter. The record of changes holds fields of the read contract only, never `raw`.
- Postgres is the only store. No queue service and no second cache.
- Migrations: the next free number, DDL that can run twice, and never an edit to a file that was already applied (the migrator checks checksums). Number 0015 is reserved.
- CI and the compose file run Postgres 16. Do not use a feature of a later version.
- Fixtures and tests use invented data. This repository is public.
- Some shared texts become false with this change: the working notes ("seven primitives", "No `source_events`"), the header of `db/schema.sql`, the README and the setup guide. Correct the schema header with the migration. List the others in the pull request. They are corrected at merge.

## What this change will not do

- No saved requests and no rules on the server. The agent asks and filters.
- No wake-up. Postern still sends nothing by itself: no webhook, no notification. This read must be able to feed a delivery later. That is why each change has a fixed id and the position is opaque.
- No entries about a connection. A source that fails, goes quiet or comes back is not a row change. That is the next plan, and it will use the same record and the same read. Leave room for an entry that is about a connection and not about a row.
- No Console page.
- It does not make Postern see more than it sees. Postern learns of a change when it syncs, and the time on an entry is the time Postern saw it. A change that came and went between two syncs is never seen. A source that gives no removal signal gives no removals (SimpleFIN, ADR 0004).
- It does not join a pending charge to its posted one. When a bank replaces a pending charge with a posted one under a new id, that is a removal and a new record, as the source reports it.

## Traps

- `ingested_at` is more than a timestamp. The snapshot sweep removes the rows that are not in the snapshot and whose `ingested_at` is older than the run. If you stop writing unchanged rows to save work, the sweep deletes live data.
- A position taken from a sequence is not safe by itself. A sequence gives its number at insert, not at commit. Two syncs write at the same time, the one with the lower numbers commits last, and a reader that already passed those numbers never sees them. This is the classic way a change slips past. Prove your design against it with a test that holds one transaction open.
- The signature defect of this repository is a test that cannot fail. For each property above, run the mutation and show the test go red: the compare skipped, a write path that does not record, the record saved outside the transaction, the sector check removed.
- One batch can carry the same record twice. Decide what that records.
- A removed record that comes back is cleared by every live write path, each with its own statement (ADR 0004, decision 3). The Home Assistant path is written by hand and is easy to miss. The sweep also has a pass that brings rows back, and its count is dropped too.
- The finance dedup already compares before it writes (`rowMatches`). It is the only place that does. Its `union:` rows change when a member changes, and `query` hides the members (`shadowed_by_id`). A change to a hidden row is not something the agent can read.
- Home Assistant changes rows all day: a power sensor can report every few seconds. This is the path that decides the cost per change and the size bound. Measure there.
- Health data arrives by push in large batches, thousands of samples at once, and the first push is history.
- Plaid sends its older history some time after the first sync. Those rows are old at the bank and new to Postern.
- A rule that decides "this is history" can also hide a real change. Keep it narrow, and say exactly what it treats as history.
- Mail has a recency window and a sweep (ADR 0017). Check what happens to a mail that gets older than the window.
- Values compared as text give false differences: key order in a structured field, `1.0` against `1`, two forms of the same instant. A false difference is a false alarm for the person.
- Reads and unreads of mail are real changes, and there are many. Do not drop them here. Filtering is the agent's job now and the job of saved requests later.
- An erase or a disconnect that leaves entries behind keeps personal data that the person asked to remove.
- Any switch that tells Postern "do not record this" is a way to lose real changes. If the switch is a setting on a database connection, and connections are shared from a pool, a setting that outlives its transaction silences every later write on that connection. Prove that this cannot happen.
- More than one Postern process can start against one database: the server, and one process for each agent that connects over stdio. Anything that changes the database at start must do nothing when nothing is different, and must be safe when two processes start together.
- The first load of a source can take more than one sync run. A rule that looks only at "never synced before" stops too early.
- The first build read "first load is over" from the time of the last sync. A review showed two ways that is wrong: Home Assistant recorded all 40 of 40 entities as new after one live event and a reconnect, and a poll connector recorded 30 of 30 rows as new when an erase ran while a sync was in flight. The requirement above replaces it.
- A position is two numbers. Sorted as text, "100" comes before "95". The first build's prune sorted them as text and removed entries that the bounds say must stay. Any place that orders, compares or picks a position must do it on the numbers, and a test must cross a power of ten.
