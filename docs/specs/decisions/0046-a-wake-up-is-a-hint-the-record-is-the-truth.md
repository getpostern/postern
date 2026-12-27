<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0046 — A wake-up is a hint, and the record is the truth

**Status:** Accepted · **Date:** 2026-12-21 · **Amended:** 2026-12-27 (decision 6) · **Builds on:** ADR 0042 (a bounded record of what changed) and ADR 0045 (two protocol eras). **Refines:** ADR 0045 decision 7, for streams and callbacks that an agent asked for.

## Context

Postern knows what changed (ADR 0042) and an agent can ask (`get_changes`). An agent that is not running learns nothing until it asks. The MCP Events extension is the standard way for a server to tell a client; it offers three ways to deliver (poll, push, webhook), and the agent clients that can be woken today use the webhook way.

Telling is new in three respects. Postern holds a request on behalf of an agent between calls. Postern calls an address that a client named. And what Postern sends leaves the path on which every read is authorized.

Plan: `docs/specs/tell-the-agent.md`.

## Decision

1. An agent can save a request: sectors, kinds of change, and conditions on a record's values that `query` already accepts. Matching is deterministic and uses Postern's own data. There is no model on Postern's side.
2. A wake-up is a hint. It says that changes match, how many and of what kinds, and the position to read from. It carries no content of the person's data. The agent reads the changes with `get_changes`. A wake-up that is late, lost or merged loses nothing.
3. A stream and a saved request get at most one wake-up per interval, however many changes match. The agent chooses the interval within bounds. A sync that commits at once gives one wake-up; a sync that commits over a longer time gives one per interval. An answer to a poll carries at most one wake-up and says when to ask again; Postern keeps no state for a poll, so a client that asks sooner gets one wake-up for each answer.
4. A match is a read. It runs with the permission that the agent's key has at that moment, and it counts exactly what `get_changes` would return for the same key. Revoking, rotating or expiring the key ends the saved request. Taking away one of several sectors narrows it, as it narrows a position of the read; it ends when no sector that it named is left. Erasing data removes what was waiting to be told about that data. A saved request belongs to the authorization that made it, a key or a sign-in through Postern's own flow, and ends with it.
5. The standard is served in all three ways, on the stateless edge. Deployed clients are served as they are: where one departs from the specification, Postern is accepted by both. Where both cannot be met, Postern follows the specification until a live check shows that a client people use is then not woken; that case is decided on the evidence and recorded here.
6. Postern calls only HTTPS addresses that are public, that confirmed they want the calls, with a signature, a time limit, a size limit and bounded retries. The person who runs Postern can allow named private origins. This is off by default. Public means: not this machine, not a private or special range, and not inside a network that one of the machine's interfaces is on. Every budget for calling out belongs to one key, so that no key can refuse or delay another; a shared limit only makes work wait. Before an address confirms, a failure tells the caller one thing and nothing more.
7. A saved request with a callback is durable. Its secret is in the vault. The person sees every saved request in the Console and can pause and remove it. An open stream is state in one process's memory: the Console lists the streams of the process that serves it, and the person can end one.
8. A stream or a saved request is state that an agent asked for, with a stated end: its lifetime, the revoke of its key, the loss of its sector, or its removal. ADR 0045 decision 7 stands for everything that an agent did not ask for.
9. Postern owns what a wake-up means, the saved requests, the matching, the queue and the sender. The MCP adapter maps the extension's wire methods onto them. The server package's own Events engine is not used: it keeps state in memory that a restart loses, and its switch for private addresses also lifts the HTTPS rule.
10. The agent keeps its own position. A wake-up says that there is something to read; the agent reads with `get_changes` from the position that its last read returned. The position in a wake-up is only for an agent that has none.

## Rejected

- **Send the change itself** (the amount, the subject, the sender). The specification asks for small payloads, clients treat payloads as untrusted text, at least one client drops them, and the content would then live in queues and logs on both sides. The agent has an authorized read one call away.
- **One wake-up for each change.** Each one is a model turn for the agent. A mailbox or a busy home would make the feature unusable and expensive.
- **A private protocol for home agents** (a plain HTTP call on the local network). The agent clients refuse it on their own side, and it would be a second delivery path to secure and explain.
- **Rules that act** ("when the door opens, turn on the light"). Postern tells; the agent decides and asks for the action.
- **A model on Postern's side to decide what is important.** The agent reasons. Postern authenticates, stores, serves and dispatches.

## Consequences

- The time from a change to an agent's turn is the sync interval, plus the matching interval, plus the client's own delay. It is not "real time", and no text says so.
- Postern now makes outbound calls to addresses it did not choose. That is a new attack surface, and it gets its own security review.
- Saved requests are control-plane state, like grants. They are not derived facts about the person's data.
- The server package's Events API is experimental. Postern's saved requests, matching and safety rules are its own, so that the package's part can change under them.
- An agent that never reads after a wake-up gets wake-ups and no data. That is by design.
- A key that is deleted outright before Postern has told the receiver gets no end message; its client learns when its renewal is refused.
- What Postern gave up on is told again without a new change, at the pace of the interval, until a day of failures suspends the request. A receiver that stays down therefore gets a bounded number of calls per day.
- The person sees every saved request in the Console and can pause or remove it. Removing ends that request, on the same road as every other end. It does not forbid the agent to save the request again; only revoking the key does that.

## Addendum, 27 December 2026: an address of this machine

Decision 6 said that public means "not this machine", and the code refused every address of the machine's own interfaces, listed or not. That rule was made for the container install, where "this machine" is the container and the admin API listens on all of its addresses. On the npm install (ADR 0048) Postern is a process of the machine itself, and the agents of the people it is for often run beside it, with an `https` name on the machine's own network address. A listed origin there was refused at every call, and the agent was told `connection_refused`.

Decision 6 now holds this sentence in place of the old meaning of public: an address of this machine that is not loopback counts as private, so it is called only for an origin that the person listed, and never at a port where one of Postern's own edges listens on that address or on all addresses. Loopback, link-local, metadata and the reserved ranges stay never called, listed or not. Every call carries a mark, and Postern's own edges refuse a request with it before anything else.

What keeps a callback from the admin API, which has no sign-in, now rests on: the loopback bind of the npm install, the refusal of the edges' own ports, the mark, the Host allow-list, and TLS (Postern's edges speak plain HTTP). The cost: a listed origin on this machine reaches whatever program answers there, so the Console says so before it stores one. A proxy that removes the mark is outside what Postern can see. Plan: `docs/specs/an-agent-on-the-same-machine-is-told.md`; design note: `docs/specs/an-agent-on-the-same-machine-is-told.design.md`.
