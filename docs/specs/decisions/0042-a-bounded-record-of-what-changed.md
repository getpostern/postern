<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0042 — Postern keeps a bounded record of what changed

**Status:** Accepted · **Date:** 2026-12-20 · **Replaces:** the rule "no `source_events`" (working notes, header of `db/schema.sql`, and the note on it in ADR 0021). **Narrows:** "never write derived data into the store".

## Context

Version one kept current state only. The store was a faithful cache: one row for each source object, overwritten on each sync, with a tombstone when the source removed it (ADR 0004). A table of events was ruled out, together with entity resolution and derived facts. That kept the first version small, and it kept the store free of anything Postern had concluded by itself.

In December 2026 the project took a direction: nothing important slips past your agent. Reading current state is not enough for that. An agent must learn what is different since it last looked, and today it cannot. It has no position to ask from. It cannot see removals. And Postern itself does not know whether a write changed anything: a full re-sync of one real mailbox counted about 2,600 writes and no change (plan `know-what-changed`, with the proof).

An agent cannot be relied on to hold a copy and compare. And an agent is not always connected, so what Postern learns must be kept until the agent asks for it or is told.

## Decision

1. **Postern records changes.** When a sync, a live update or a removal makes a domain record different, Postern keeps an entry. The entry says which record, what kind of change (appeared, changed, removed, came back, or now served under another id) and when Postern saw it. For a changed record it names the fields that changed, with the value before and the value after.
2. **A change is a difference in the fields of the read contract** (the REGISTRY). Four things never make an entry by themselves: a difference only in `raw`, the time of the sighting, a field that only dates the observation, and a marker that Postern's own engine writes. The row itself is still written in full, as before.
3. **This is observation, not derivation.** An entry says what Postern saw the source do, in the source's own values. ADR 0004 made the same call for removals: a tombstone is state that the provider signalled, not derived data. The rule "never write derived data into the store" stands. It now reads: Postern stores what it observed, and nothing that it concluded.
4. **The record is bounded.** It has a limit in age and a limit in size. It is not an archive, and it is not a history feature. An agent whose position is older than the record is told so, and reads current state again.
5. **The record belongs to the data it describes.** It has the same user scope and the same sector permission. Erase and disconnect remove it. It holds fields of the read contract only, never `raw`.
6. **Recording does not depend on any agent.** Changes are recorded whether or not an agent is granted the sector or has ever asked. Each agent keeps its own position.
7. **One record for every writer.** Every path that writes domain rows feeds the same record. A new sector needs a REGISTRY entry and nothing else.
8. **The read is a new primitive in the core.** The core now has eight. MCP and the REST mirror expose it one to one, as they do the others.

## What stays forbidden

- **Judging.** Postern does not decide that a change matters, does not rank changes and does not summarise them. No model runs inside Postern.
- **Joining across sectors.** An entry is about one record in one sector. Nothing links a mail to a calendar event or to a charge.
- **Entity resolution and derived facts.** Unchanged.
- **A history without bounds.** See decision 4.

## Rejected

- **Give agents `ingested_at` and let them filter on it.** It moves on every sighting, so everything looks changed after every sync. It also cannot show a removal.
- **Record every write.** Simple, and almost all noise: the 2,600 writes above.
- **Record that a record changed, without the values.** Less is stored. But then the agent cannot say what changed ("moved from 15:00 to 16:00") unless it kept its own copy, and keeping a copy is the thing agents fail at. A later request such as "tell me when the door goes from locked to unlocked" also needs the value before.
- **Let each agent hold a copy and compare.** Every agent would build the same thing again, and each would miss removals.
- **Keep everything for ever.** That is a different product, with a different privacy cost.
- **A queue or log service next to Postgres.** Postgres is the store.

## Consequences

- The store now holds a short history of personal data: the old values of changed fields, for the retention period. It stays on the person's own machine. It follows the same permission as the data, and erase removes it. The retention period is stated where the person and the agent can read it.
- The write path does more work, because it must compare before it writes. The plan asks for the cost, measured.
- The record is not part of `export`. It is a short buffer about data that the export already holds, and the export says that it is left out.
- A restore from a backup ends every position that was handed out before it. The agent is told that its position is too old, and reads current state again.
- For finance, an entry is published when the dedup has decided which row is served, not when a provider's row is written. A join of two providers' rows is one entry that links the old id to the new one.
- Texts that say "seven primitives" or "no `source_events`" become false and are corrected with this change: the working notes, the schema header, the README and the setup guide.
- This record is the base for what comes next. Each of these is decided separately: entries about a connection (a source went quiet, a source came back), saved requests from an agent, and delivery to an agent that is not connected.
- A position that an agent holds is sealed and tells nothing (added after a security review found that positions carried the server's counters in the clear, and that made-up positions were answered in a way that revealed them). One limit is accepted: because the record's order is the order of the whole Postgres server, a caller whose own change is waiting can see that some batch write is open, and for how long; no count, sector, user or content. An order per user and sector would close it and is a later decision.
