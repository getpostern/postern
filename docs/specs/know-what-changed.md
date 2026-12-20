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
- **A hold says how long it has lasted.** Past a few minutes it says that a database session holds the changes back, so that the person can look.

### It stays fast

- A poll that changes nothing adds no write to the record.
- Give these numbers before and after, on the throwaway database: one sync page of 500 new rows, one page of 500 unchanged rows, one Home Assistant state change on the live path, and the new read for one page of changes out of 100,000. The read must be in the range of the other cached reads, a few milliseconds. If a write path gets slower by more than a small part, say so, and say why it must.

## Order of work

Four pull requests. Each is reviewed and merged by itself. The first goes alone. The other three can then be built at the same time, because nothing reads the record until the last one is merged, and no release is cut before all four are in.

1. The record: the store, the compare rules, the bounds, first loads and history, erase and disconnect, restore. Finance changes are held back, not published. Tests read the record directly.
2. Finance: entries are published when the dedup has decided, with the join.
3. Windows and repairs: each connector says which of its rows are not news.
4. The read: the core function, the MCP tool, the REST mirror and the texts.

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
