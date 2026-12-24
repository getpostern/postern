<!-- SPDX-License-Identifier: Apache-2.0 -->

# An events call without its name header

## The problem

An agent client of protocol revision `2026-07-28` cannot save a wake-up request at Postern, cannot poll and cannot open a stream, when its MCP library is one minor version older than Postern's. The call is refused with HTTP `400` before any of Postern's own code runs. The client learns only that the call failed, and the person sees nothing: no audit line, no saved request, no log line.

The cause is one header. The standard headers of that revision (SEP-2243) say that a request whose body carries a name also carries it in the `Mcp-Name` header. Which methods that covers changed between two versions of the MCP package. The version Postern uses requires the header for the four event methods (`events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`). The version before it knows the header only for tools, prompts, resources and tasks, so a client built on it sends an event call without the header, correct by its own table.

## Evidence

Seen on a real install in December 2026, with one agent client that carries the older package.

1. The client read `server/discover` and `events/list` from Postern (both answered), then sent `events/subscribe` for `connections.health`. Postern recorded nothing: no `events_subscribe` audit line, no saved request, no call out. The client stored `subscribe_failed` and tried again every few minutes.
2. The same call replayed by hand, with the envelope and the `Mcp-Method` header and without `Mcp-Name`, gets `400` with code `-32020`: "the body carries params.name=… but the required Mcp-Name header is absent". With `Mcp-Name` added, Postern's handler runs, calls the callback and audits the result.
3. The refusal comes from the package's standard-header validation, which runs on a request the package has classed as modern, after Postern's bearer check and before the handler. In the package Postern uses, the table of methods that need the header holds the four event methods. In the package one minor version older, it does not.
4. Postern's edge already reads the three standard headers (`src/mcp/http.ts`, `packageSaysModern`), and Postern serves the event methods through its own extension (ADR 0046 decision 9).

Confirm 2 and 3 with a test against the real edge before you change anything.

## Who has this problem

Every agent client that speaks the new revision with a package older than Postern's. The Events extension is marked experimental and its clients update at their own pace, so this gap opens again each time the table grows. A client cannot work around it: its library decides the headers.

## What must be true at the end

- An authorized request of the new revision for one of the four event methods, whose body carries `params.name` and which has no `Mcp-Name` header, is served as if the header carried that name. Poll, stream, subscribe and unsubscribe, on the HTTP edge.
- A request whose `Mcp-Name` header is present and disagrees with the body is refused exactly as today. So is a request without `Mcp-Method`, and every other header rule of the package. Only the absent name header of these four methods is forgiven.
- Nothing changes for a method that is not one of the four. A `tools/call` without its name header is refused as today.
- Nothing runs earlier. The order of ADR 0045 decision 8 holds: the cheap look, then the bearer check, then the package. A caller without a valid key gets the same `401` as today for every shape of this request, with the same work done.
- The name that is taken from the body is the one the handler already reads and validates. It gives a caller no way to reach an event, a sector or an answer that the same call with the header would not reach.
- Requests that exist are unchanged: a client that sends the header gets byte for byte what it gets today.
- The person can see a refused event call. If any event call can still be refused before Postern's handler, say which and why it cannot be audited.
- stdio has no HTTP headers; say in the pull request that it is not affected, with the test that shows it.

## Limits that bind

- `CLAUDE.md` invariants. ADR 0045 (nothing of the package runs before the bearer check; the stateless edge keeps no state). ADR 0046 decision 9 (Postern owns the events engine). `SECURITY.md`.
- No fork and no patch of the package. The fix lives in Postern's edge.
- The published tool list and the event descriptions do not change.

## What this change will not do

- It does not relax any other header rule, and it does not serve event methods to a client of an older revision.
- It does not change what a client must send. A client that sends the header stays correct.

## Traps

- A test that cannot fail. Run the mutation: with the forgiveness removed, the test for the absent header must go red; with it widened to a disagreeing header or to `tools/call`, the tests for those must go red.
- The header value is encoded (the package decodes `Mcp-Name`; a name can hold characters a header cannot). If you write a header, write it the way the package reads it. If you avoid writing one, show which path the package then takes.
- A batch. The cheap look accepts a batch of up to 100. Decide what an event call inside a batch gets, and test it.
- The same request is read twice today (the era decision in `packageSaysModern`, then the package's entry). Both must see the same thing.
- This file is public: invented values, and "agent clients", not product names.

## Review

One security review: the change sits on the public edge, between the bearer check and the package.

After the merge, record the departure in `docs/specs/tell-the-agent.design.md`, section 7, with its test.
