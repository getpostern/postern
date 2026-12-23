<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0047 — The health of a connection is told as one of six words

**Status:** Accepted · **Date:** 2026-12-21 · **Builds on:** ADR 0023 (one derivation of freshness), ADR 0034 (two classes of sync error) and ADR 0046 (a wake-up is a hint). **Refines:** ADR 0046 decisions 2 and 10, for this event only.

## Context

An agent that waits for wake-ups hears about changes to records. When a source stops delivering there are no changes, so the agent hears nothing and reads silence as "nothing happened". Postern knows the health of every connection (`src/core/freshness.ts`), and serves it only to someone who asks.

Telling it is not a small addition to `changes.matched`, for three reasons that the design note found in the code. Some health states begin by the clock alone, with no write that a trigger could see. The words of the freshness tuple do not map onto news: one word is both calm and loud. And a removed connection leaves nothing in the database that says it existed.

Plan: `docs/specs/when-a-source-goes-quiet.md`. Design note: `docs/specs/when-a-source-goes-quiet.design.md`.

## Decision

1. **Six words, decided in one place.** What an agent is told about a connection is one of `delivering`, `quiet`, `stopped`, `needs_person`, `paused`, `removed`. One pure function beside `src/core/freshness.ts` decides the word from the freshness tuple, a finance connection's standing (`financeHealth`) and the row. No adapter, no wake-up path and no front end decides it again. `describe_context` serves the same word for each connection it lists, from the same function, so an agent can read what it was told.
2. **Calm is the default.** `delivering` covers a healthy connection, a first load, a run in progress, an unfinished run, a tick that is a little late, and a fault that has not yet lasted. A fault becomes `stopped` only when it has lasted its dwell: for a poll connection the bound after which the freshness tuple itself stops being calm, for a stream five minutes. `needs_person`, `paused` and `removed` have no dwell. A webhook source that has been silent is `quiet`, never `stopped`: it promised nothing.
3. **The person's acts are states, not faults.** A pause, a resume, a removal and a reconnect are told as what they are. After a resume or a reconnect, the one derivation stays calm until the connection's first run ends, within a bound.
4. **Postern records the present word of each connection, and nothing more.** One control-plane row per connection holds the word, when Postern recorded it, and its place in one order. A removed connection keeps its row for the record's age bound; then the row goes, once its connector row is gone too. There is one row per connection, never one per step: this is not a history. What is too old for a position to continue from is kept per user and sector, so nothing that another user or another sector does can move it. The row is a fact about Postern's own work, like `connectors.status`. It holds no label, no account, no error text and nothing of the person's data, so the rule against derived data in the store is not touched.
5. **A check that nobody asked for.** Every process runs a check on a timer, always, whether or not any agent asked. It takes a lock that lives in its own writing transaction, judges every connection on the database's clock, and writes only the words that changed. That transaction ends by itself on the server within a bound, so a process that is frozen cannot hold the lock. `describe_context` judges on the same clock. A clock-born state is not recorded in the first minutes after a process starts: Postern's own downtime is not a source's fault.
6. **Its own event, asked for by name.** The event is `connections.health`. A request for `changes.matched` gets exactly what it got before. A health wake-up carries, for each connection, its id, its sector, the word and a time, in a closed shape with no free text. An answer has no pages: it is bounded by the number of the user's connections. The detail is read through `describe_context`, under the grant.
7. **The position belongs to the event.** There is no read of health with a position, so ADR 0046 decision 10 (the agent reads the record from its own position) does not apply here. The event's own cursor is the position, in one sealed format for all three ways: the client keeps it for poll and push, and Postern keeps it for a saved request.
8. **A start is told the present.** A position that has told nothing owes a baseline: every connection in its sectors that is not `delivering`. An agent that starts while a source is down hears of it. A sector that a key gets back after a look without it gets the baseline only, and not the steps of the time it was away. A position that was held across that time with no look in between can still read those steps, as a `get_changes` position can: nothing records when a key lost a sector.
9. **Grants as for a read.** Every look filters by the sectors that the key holds now. An event's id is a digest of the caller's own entries and never carries a place of the order.

## Rejected

- **Health as an argument or a kind of `changes.matched`.** Its payload is closed and published, its cursor is a `get_changes` cursor, and requests that exist would change their meaning.
- **Telling the words of the freshness tuple.** `stale`, `syncing` and `error` each mean two things. A wake-up that carried them would tell a late tick as news, or hide the difference between "Postern tries again" and "the person must act".
- **What each request was last told, kept per request.** It serves a stream and a saved request and cannot serve a poll, for which Postern keeps nothing; and a caller's cursor has no room for a list of connections.
- **A history of health.** Nothing in the plan needs the steps in between. An agent that was away needs the present.
- **Health entries in the record of changes.** ADR 0042's record holds observations of served records. A connection is not one, and its health can change with no write.
- **A check that rides the wake tick.** That tick takes its lock only when a saved request exists, so a state that begins by the clock would never be recorded for an agent that only polls.
- **Recording when each key lost each sector, and binding a position to one key.** A position is bound to the user, as a position of the record of changes is, and permission is per sector. What a held position can read of the gap is the word of connections in a sector that the person has given back.
- **A watchdog for Postern itself.** Postern cannot report its own death. An agent that must know watches its poll or its stream fail.

## Consequences

- An idle install does a few more statements a minute for the check, measured at about one millisecond for a hundred connections.
- Silence means "nothing changed" only up to a bound: the source's own cadence and retries, the check, and the request's interval. A webhook source is told `quiet` only after two days. The texts that an agent reads say so.
- A fault on a provider whose errors Postern cannot classify is told only if it lasts, even where the Console shows it at once.
- `needs_person` says that the person must act. It does not say whether data still arrives: a bank consent that ends within days is `needs_person` while it delivers.
- A resumed or reconnected connection reads calm until its first run, in the Console too.
- A person can pause a connection that is retrying.
- **A limit that is recorded and not fixed here.** Every process holds its own socket to a stream source and writes that stream's state, so the row says what the last transition of any process said. The stream's dwell keeps a short drop quiet. The fix is that only the process that holds the writer lock writes the state; that is its own change.
- Every process runs the check. Two processes of one install on different builds can each write the word where their rules differ, and each change is told. Upgrade all processes of an install together.
- The working notes' line that the MCP Events methods map onto `countChanges` becomes false with the event's first pull request, and changes with it.
