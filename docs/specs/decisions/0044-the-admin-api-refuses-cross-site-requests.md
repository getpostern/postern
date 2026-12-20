<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0044 — The admin API refuses cross-site requests

**Status:** Accepted · **Date:** 2026-12-20 · **Refines:** ADR 0035 (public exposure is a supported path; loopback is the default). It stands.

## Context

The admin, onboarding and OAuth-start routes have no per-request sign-in (ADR 0035 and the working notes: reachability of the port means the operator is trusted). A loopback `Host` allowlist guards them against DNS rebinding. A review showed that a web page in the person's own browser can still send "simple" requests to those routes: the browser sets a loopback `Host`, Postern parses any body as JSON, and the request is carried out. The page cannot read the answer and does not need to. Plan: `docs/specs/admin-refuses-cross-site.md`.

## Decision

1. Every route without a bearer check refuses a request that a browser states it made for another site. The decision uses only facts that the browser sets and a page cannot forge.
2. A body is parsed as JSON only when the request declares JSON.
3. A request with no browser facts at all (a command line, an agent, a script) is treated as local, as before. The trust model does not change: this closes the browser path, it adds no sign-in.
4. No CORS permission is added anywhere.
5. The guard is applied where routes are registered, so that a new route gets it without an action by its author, and a test walks the route table.
6. Routes that a provider's site must reach by design (OAuth callbacks, push ingest, the MCP edge and its bridge, the health probe) are named one by one, each with what binds it to an action of the person.

## Consequences

- A person who serves the Console under a name that Postern does not see (a reverse proxy that rewrites `Host`) may have to declare that name. The refusal says so.
- The working notes' sentence about the `Host` allowlist gains this guard.
- Two instincts stay wrong here: adding a confirmation prompt, and adding accounts. Neither is part of this decision.
