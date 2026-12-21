<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0045 — The MCP edge serves two protocol eras, and the stateless one authorizes every request

**Status:** Accepted · **Date:** 2026-12-21 · **Refines:** ADR 0034 and ADR 0037 (the session edge and its cap). They stand for clients that open a session.

## Context

MCP revision `2026-07-28` is stateless: no `initialize`, no session. The MCP Events extension, which is how an agent is told that something changed, exists only on that revision. Postern's adapter is built on the 1.x SDK, which will never serve it. Every client that Postern serves today speaks an older revision and opens a session, and Postern's guards on the MCP edge all hang off that session: the bearer is resolved once at `initialize`, the context is cached by session id, a revoke sweeps open sessions, and a cap bounds how many sessions exist.

Plan: `docs/specs/serve-the-new-mcp-revision.md`.

## Decision

1. One endpoint serves both eras. Postern decides the era of each request before anything else handles it. A request of an older revision goes to the session edge, which behaves as it does today. A request of the new revision goes to the stateless edge. A client is never moved from one era to the other by Postern.
2. The session edge keeps its rules: the bearer is resolved once per session, and the cap, the reclaim and the revoke sweep stay (ADR 0037).
3. The stateless edge authorizes every request on its own, with the same check that the session edge runs at `initialize` (static keys, and bridge tokens while this process serves the bridge). It reads the database on every request, as the REST mirror does for its keys. There is no cache of resolved keys or contexts. A revoked or expired key is refused on the next request, on every process, with no sweep.
4. For every guard of the session edge, the stateless edge has the same guard or a recorded reason why it needs none.
5. The eight tools are one implementation, registered for both eras. The adapter stays a 1:1 map onto the core.
6. Postern logs how many authorized requests of each revision it serves (one unit for both eras), with nothing that identifies a client and with a closed set of keys: a revision that Postern does not know is counted as "other", because the client chooses that text.
7. The stateless edge keeps no state for a client between requests over HTTP. The package's standing notification streams are switched off there, because Postern's tool list never changes and an open stream would outlive a revoke. Over stdio, a connection of the new revision keeps each stream that it asked for until the connection ends: nothing is delivered on it, the package caps the number per connection, and it is the operator's own local process, where no revoke applies.
8. On the stateless edge, nothing of the package runs for a request that Postern has not authorized. Postern decides with a cheap look whether a request could be of the new revision, checks the bearer, and only then lets the package classify and validate it. A request without a valid bearer costs no more than it did before this change, because behind a public address that cost is the only bound on denying service to the owner (ADR 0035).

## Rejected

- **Move every client to stateless serving** (the new package's default). Old clients would lose their session, the standing stream and `DELETE`, and Postern's session guards would have nothing to hold on to.
- **A second endpoint for the new revision.** People configured one URL, cloud clients reach only port 443, and a second path is one more thing to expose and explain.
- **Cache the resolved key for some seconds on the stateless edge.** It saves one indexed lookup per request and makes revocation late by the cache's lifetime. The REST mirror already pays that lookup on every request. A cache can be weighed again with a measurement, never by default.
- **Wait for the 1.x line to serve the new revision.** It will not.

## Consequences

- Two code paths on a public edge. Each guard exists twice, in two shapes, and a guard that is missing on one side is a silent hole. The plan asks for a table of the guards and a test for each on both sides.
- A lookup on every request of the stateless edge. It is measured, and the number is recorded with the change.
- The session edge will stay for as long as clients of older revisions exist. Removing it is a later decision that needs the counts from point 6.
- The new package is young and moves fast. Its Events API is experimental, and nothing in this decision depends on it.
