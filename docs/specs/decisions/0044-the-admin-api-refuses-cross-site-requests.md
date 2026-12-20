<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0044 — The admin API refuses cross-site requests

**Status:** Accepted · **Date:** 2026-12-20 · **Refines:** ADR 0035 (public exposure is a supported path; loopback is the default). It stands.

## Context

The admin, onboarding and OAuth-start routes have no per-request sign-in (ADR 0035 and the working notes: reachability of the port means the operator is trusted). A loopback `Host` allowlist guards them against DNS rebinding. A review showed that a web page in the person's own browser can still send "simple" requests to those routes: the browser sets a loopback `Host`, Postern parses any body as JSON, and the request is carried out. The page cannot read the answer and does not need to. Plan: `docs/specs/admin-refuses-cross-site.md`.

## Decision

1. Every route without a bearer check refuses a request that a browser states it made for another site. The decision uses only facts that the browser sets and a page cannot forge: `Sec-Fetch-Site`, which must be `same-origin` or `none` when it is present, and `Origin`, which when present must name the same host and port as `Host` (the loopback names count as one machine).
2. A body is parsed as JSON only when the request declares JSON.
3. A request with no browser facts at all (a command line, an agent, a script) is treated as local, as before. The trust model does not change: this closes the browser path, it adds no sign-in.
4. No CORS permission is added anywhere.
5. The guard is applied where routes are registered, so that a new route gets it without an action by its author, and a test walks the route table.
6. Routes that a provider's site must reach by design (the OAuth callback, push ingest, the health probe) are named one by one where they are registered, each with what binds it to an action of the person. The MCP edge and its OAuth bridge are a separate server with their own guards and are not changed.
7. The Console refuses to be framed by any page. A framed Console makes same-origin requests, so framing is the same attack by another road.

## Consequences

- A person who serves the Console behind a reverse proxy must forward the original `Host`, with its port, and list that name in `REST_ALLOWED_HOSTS`. A proxy that rewrites `Host` has its writes refused. The refusal says so.
- A client that sends a JSON body without saying so (plain `curl -d`) gets a `415` that names the fix.
- The working notes' sentence about the `Host` allowlist gains this guard.
- Two instincts stay wrong here: adding a confirmation prompt, and adding accounts. Neither is part of this decision.
