<!-- SPDX-License-Identifier: Apache-2.0 -->

# Postern speaks the new MCP revision, and old clients do not notice

Postern's direction is one sentence: nothing important slips past your agent. Step 1 made Postern know what changed and let an agent ask (`docs/specs/know-what-changed.md`). The next step is that Postern tells an agent, so that the agent does not have to ask. The standard way to do that is the MCP Events extension. This plan covers the one thing that stands in front of it: Postern cannot speak the MCP revision that Events needs. Events itself is the next plan.

## The problem

- MCP Events (extension `io.modelcontextprotocol/events`) exists only on MCP revision `2026-07-28`. That revision is stateless: there is no `initialize` and no session.
- Postern's MCP adapter is built on `@modelcontextprotocol/sdk` 1.x. That line will never serve the new revision. The new revision is served by another package, `@modelcontextprotocol/server` 2.x.
- So today no client can open a `2026-07-28` conversation with Postern, and Postern can offer no standard wake-up to the agent clients that support one.
- Every client that Postern serves today speaks an older revision and opens a session. Those clients must keep working, unchanged, for as long as they exist.

## Proof that it is real

- `package.json` pins `@modelcontextprotocol/sdk` `^1.12.0`, resolved to 1.32.2. The 2.x server package says in its README that it replaces the single 1.x package and implements the `2026-07-28` revision. Events ships in 2.6.0 under `@modelcontextprotocol/server/ext/events`, marked experimental, and is served only on `2026-07-28`.
- Postern's whole HTTP security model hangs off one `initialize` per session (`src/mcp/http.ts`, `src/mcp/bearer.ts`): the bearer is resolved once, the `AuthContext` is cached by session id, a revoke sweeps open sessions, the session cap and its reclaim (ADR 0037) count sessions, denials at `initialize` are audited with a throttle, and the `401` carries the RFC 9728 challenge that starts the OAuth bridge. The new revision has none of these hooks.
- With the 2.x package's defaults, an older client is served with no session, and `GET` and `DELETE` answer `405`. Postern's resolver refuses a tool call that has no bound session. So a careless move would refuse every tool call of every client that works today.
- The findings that this plan rests on were read from the unpacked 2.6.0 package and from the code on `main`. They are summarized in "Traps". What was not verified is listed there too, and settling it is part of this work.

## What must be true at the end

### Old clients do not notice

- A client that speaks an older revision gets what it gets today on the same endpoint: a session, the session header, answers as an event stream with the same framing, the standing `GET` stream, `DELETE`, the same eight tools with the same names and arguments, the same `401` with its challenge, and the OAuth bridge. A valid call answers as today. Two answers to a wrong call change with the new package, and that is accepted: a call to a tool that does not exist becomes a protocol error where it was a tool result marked as an error, and the text that explains a wrong argument changes. Both new shapes get a test. The published tool list differs at most in the schema dialect line; if the session edge can publish exactly today's list without reaching into the package, it does.
- Everything that guards the session edge today still guards it: bearer at `initialize`, default deny, the cap and the reclaim (ADR 0037), revocation that reaches open sessions, expiry in the middle of a session, the audit of allows, denials and errors, and the throttle on denied `initialize` calls. The tests that pin these keep asserting the same things. If a test must change, the change is to how it reaches the server, never to what it asserts, and the report lists each one.
- stdio works as today for a local agent.
- Prove the first point with a client built on the 1.x package against the new server, over HTTP and in memory. A client from the 2.x line talking to itself proves nothing about the clients that people have.

### A new client can talk to Postern

- A client that speaks `2026-07-28` can discover Postern and list and call the eight tools, over HTTP and over stdio. Both eras are served on the one `/mcp` endpoint that people already configured.
- The core is untouched. The adapter stays a thin 1:1 map onto the core primitives, and there is still one implementation of each tool for both eras.

### The stateless edge is as safe as the session edge

The new revision has no session, so each request stands alone. For every guard that the session edge has, this edge has the same guard or a stated reason why it needs none. A guard that is silently missing is the failure this plan exists to prevent.

- Every request is authorized on its own. Default deny. A request with no valid bearer gets the `401` with the same challenge, so the OAuth bridge works for a new client as it does for an old one.
- Permission is what it is at the moment of the request: sectors granted now, for this user. `AuthContext` is still the first argument of every core call.
- A key that was revoked or that expired is refused on the next request, on every Postern process, with no sweep to wait for.
- Each call is in the audit log as today, never awaited. A flood of denied requests cannot flood the audit log or the database, and cannot lock out the real owner of a key (ADR 0035: behind a public address, every limiter is a lever for locking someone out).
- A request cannot name a session, a user or a principal and be believed. Whatever the package passes through as "auth info" comes from Postern's own check of the bearer and from nothing that the client sent.
- State per client: say what the stateless edge keeps in memory between requests, if anything, and what bounds it. The session cap exists because sessions cost memory; show that this edge has no way to grow without bound.

### It stays fast

- A tool call on the session edge costs what it costs today. Measure before and after.
- A tool call on the stateless edge has a stated cost. Authorizing each request means a lookup on each request. The REST mirror already does exactly that. Measure it, and measure what building the server for each request costs. If either is more than a small part of a core read (core reads take 2 to 12 ms), say so and say what you propose; do not add a cache of secrets or contexts without showing that revocation still takes effect at once.

### The dependency is clean

- Every new package in the production tree is permissive (Apache-2.0, MIT, BSD, ISC; one MPL-2.0 package is already accepted). A GPL, AGPL or SSPL package is a licence violation for this project. Check the whole tree that the move adds, not only the direct dependencies, and update `THIRD-PARTY-NOTICES.md`.
- The 1.x package leaves the production tree, or the report says why it cannot yet. It may stay as a development dependency if that is what proves "old clients do not notice".

### What Postern learns about its clients

- Nobody knows today which revision each client sends. Postern logs a count of the revisions it sees, per era, with no client id, no key and no address, so that a self-hoster and the project can see it. This is a witness for later decisions, not a gate for this one.

### After the reviews of the move

Two reviews compared the old and the new build with raw requests (238 and 277 exchanges). They found no hole and no break for a client that follows the protocol. This is the full list of what a client of an older revision can see differently, and it is closed: a difference that is not on it is a defect.

1. Each tool's published schema names draft 2020-12 where it named draft-07.
2. Each tool no longer carries an `execution` field.
3. A call to a tool that does not exist is a protocol error (`-32602`), where it was a tool result marked as an error.
4. The text that explains a wrong argument is worded differently.
5. A `tools/call` with no `params`, or with `arguments: null`, answers `-32602`, where it answered `-32603`.
6. A malformed `initialize` on an open session answers `-32602`, where it answered `-32603`.
7. Over stdio, the transport closes once input has ended and every request that was read has its answer. Before, it never closed.

What does not change, and is pinned: a request that asks for a task is refused and runs nothing, as before (the protocol says a receiver must declare support for tasks, and Postern declares none); every tool description, every schema and the server instructions, compared in full against a stored copy; a tool result is one text block and nothing else.

With the stateless edge (part 2) one more group exists, and it concerns no client of an older revision: a request that carries the new revision's header or its `_meta` key is now handled by the new edge, so six such shapes answer differently than before (for example `401` where it was `400` when there is no bearer). The design note's section 12 lists each with both answers. A client of an older revision sends none of them: after `initialize` its header carries the negotiated revision, and Postern never negotiates the new one on a session.

#### After the reviews of the stateless edge

- **Nothing of the package runs before the bearer check.** The first build let the package classify a request before Postern had authorized it, and that made a request without a key cost about ten times more than before. Behind a public address that cost is the only bound on denying service to the owner. The order is now: a cheap look, the bearer, and only then the package (ADR 0045 decision 8).
- **A long call does not leave the connection silent.** The package held the response's head until the first byte of the body, so a 33-second call sent nothing for 33 seconds. Postern is reached through tunnels and proxies that cut silent connections. The stateless edge now sends the head at once and the same keep-alive as the session edge.
- **The revision counts use one unit**: authorized requests, for both eras, with the number of sessions opened as a separate figure.

Before a release, two things need a live connection, because no test here can stand in for a hosted client: that each hosted client accepts points 1 and 2, and which revisions clients really send.

## Order of work

1. A design note first, and then stop for a check. It settles what the findings left open (see "Traps"), names the routing between the two eras, and lists each guard of the session edge with what it becomes on the stateless edge.
2. The move with no new behaviour: old clients on the new package, every existing test green.
3. The stateless edge.

Pull requests may follow that split if it keeps each one reviewable. Events is not in any of them.

## Limits that bind

- The invariants in `CLAUDE.md`: `AuthContext` first; permission at the level of a sector; audit async and never awaited; no confirmation prompts; Postgres is the cache, no second tier.
- ADR 0035: the edge may be public. Nothing here may assume a private network.
- ADR 0037: the session cap and its reclaim stay for the session edge.
- Cloud MCP clients reach Postern on port 443 only, and claude.ai's connect URL must end in `/mcp`. The endpoint does not move.
- No tool is added, removed or renamed, and no argument changes.
- The 2.x Events API and its `extensions` option are experimental. Nothing in this work may depend on them.

## What this change will not do

- No Events, no subscriptions, no webhooks, no wake-ups.
- No change to the OAuth bridge's own routes.
- No change to REST.
- No removal of the session edge.

## Traps

Already paid for by reading the package; each one is a way for a careful builder to break the product.

- **The package's default serves old clients without a session.** `createMcpHandler` alone turns every existing client into a stateless one and answers `GET` and `DELETE` with `405`. The package itself shows the other way: decide the era of a request first (`isLegacyRequest`), send the older ones to a transport that keeps sessions, and send the rest to a handler that refuses older traffic.
- **The handler context changed shape, and the compiler will not say so.** Postern reads the session id and the request id from the handler's second argument through a cast from `unknown`. In 2.x those fields have other names and places. Only the request id has a test today. A moved field fails at run time, as "access denied" or as a missing audit id.
- **The request id that ties an audit row to an action** must be the same value in both places, on both edges. It is the id that the client chose, so it is not unique, today or after. A server-made id would be a separate decision.
- **With the package's defaults the stateless edge is not stateless.** It keeps standing notification streams open, up to a cap, and they outlive a revoke. Postern's tool list never changes, so the stateless edge offers no such stream.
- **The published tool schemas change draft** (draft-7 to draft-2020-12). Dump the tool list before and after and compare. A hosted client that rejects the new form would lose every tool.
- **The server package has no transport for Node's request and response objects.** The 1.x transport hid a conversion to web-standard requests, with streaming. It becomes Postern's code or a new dependency. The event stream must not be buffered or compressed on the way out (an existing test pins this).
- **The 2.x stdio transport closes when stdin ends.** In the container stdin is not open. The process must stay up and shut down cleanly.
- **Per-request authorization reverses a recorded choice.** `src/mcp/bearer.ts` says that the MCP edge resolves the bearer once per session on purpose. That stays true for the session edge. The stateless edge needs a new decision, recorded in ADR 0045. The check is the session edge's own (it also accepts tokens from the OAuth bridge), not the REST mirror's, which knows static keys only: with the mirror's check, every new client that connected through the bridge would be refused.
- **Not verified, settle it in the design note:** which older revisions the 2.x package accepts (Postern's tests open with `2025-03-26`); where a 2.x client for tests comes from; whether the package's Node adapter is permissive and what it pulls in; whether the declarations compile under this project's TypeScript; whether `server.close()` is safe after the stdio transport closed itself.
