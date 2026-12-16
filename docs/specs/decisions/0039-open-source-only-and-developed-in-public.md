<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0039 — Postern is open source only, and it is developed in public

**Status:** Accepted · **Date:** 2026-12-15 · **Replaces:** the earlier plan for paid features beside an open core. The Apache-2.0 licence is unchanged.

## Context

Postern is for people who build and run their own agents. Two things worked against that audience.

The public README, website and FAQ promised paid tiers and a hosted version. None existed. A promise of a paid tier tells a builder that the free one may get worse later.

The public repository was a filtered copy of a private one. Work happened in private and arrived as a snapshot. The contributing guide asked strangers for connectors while the working rule was that a public pull request is never merged. The copy also fell behind: by December it was missing every code change made after 10 August.

## Decision

1. **There is no paid version and no hosted version, and none is planned.** Public text does not hint at one. Changing this takes a new ADR.
2. **The public repository is the source of truth for code.** Features, fixes, releases and the decision records all land there first. Nothing is filtered out of a private copy.
3. **Outside pull requests are reviewed and merged there**, under the rules in `CONTRIBUTING.md`.
4. **Private material stays out by living somewhere else**, not by being stripped on the way out. Business notes, one person's server details and anything from a real person's data never enter the public repository, its issues, its branches or its commit messages.

## Consequences

- A push is now a publication. The check for private details has to run before a push, not only in public CI, because CI sees a mistake after everyone else can.
- Specs for public features are written in public, from problems many people have. Evidence from one household stays private and is summarised without identifying anyone.
- The snapshot pipeline is retired after its last run.
- Connectors from outside are held to the same conformance harness as ours (ADR 0007).
