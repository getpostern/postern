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

## As built

The evidence held. Before the change, each of the four methods with the envelope and `Mcp-Method` and without `Mcp-Name` got 400, `-32020`, "the body carries params.name="changes.matched" but the required Mcp-Name header is absent", and no audit line. The server and client packages at 2.5.0 have no Events rows in their header table; 2.6.0 has the four.

**The design.** `forgiveEventName` in `src/mcp/http.ts`. On the stateless path it runs only once `checkBearer` has returned a context and the batch bound has passed, and before `packageSaysModern`. It writes `Mcp-Name` into the request's headers, which the era decision and the package's entry both read, so both see the same value. It writes only when all of these hold:

- no `Mcp-Name` is present (an empty one counts as present);
- the body is a single message, it carries the envelope claim, and its method is one of the four, from Postern's own list;
- `params.name` is a string of at most 1 KiB of UTF-8 (the bound, below);
- decoding the header as the package does (Base64, then UTF-8 with a fatal decoder that drops a leading byte-order mark) gives back exactly the name.

The value is `=?base64?…?=` of the name's UTF-8 bytes. The last rule leaves out exactly two kinds of name: one with a lone surrogate, which UTF-8 cannot carry, and one that begins with U+FEFF, which the package's decoder would drop. So every header Postern writes decodes to exactly the body's name. That holds for a name that itself looks like the sentinel too: written plain, the package would decode it to a different name. A scratch fuzz of 200,000 random names against the package's own validator (not committed) found no written header that it refused, and a committed test sends 1,500 random names through the real edge.

With the claim, a message that is not `initialize` is never legacy, so the session edge never sees the header. The package reads `Mcp-Name` for nothing but its comparison with the body, and the handler reads the same `params.name`. The tests compare the answer and the audit lines with those of the same call with the header, byte for byte.

**The bound** is 1 KiB of UTF-8, so the header written is at most 1,379 characters. Every event that Postern serves has a name under 20 characters. Node refuses a request whose headers together pass 16 KiB (its default limit), so a real `Mcp-Name` header is always far shorter than that. A name within the bound is one a real header could carry beside the other headers of a request. A longer name is left alone and refused exactly as before: 400, `-32020`, "the required Mcp-Name header is absent". Without the bound, a name of about 3.4 MB or more (inside the 4 MiB body cap) became a header that Node never limits, since it is written in-process, and the package's Base64 check of it overflowed the stack: 500, with no log and no audit line.

**Rejected.** Forgiving by the package's own table: it is not exported, it grows, and it would forgive `tools/call` and the others. Writing a safe name plain, as the package's client does: an extra branch for no gain. Writing the header after the era decision: the package's two reads would then see different headers. Driving the package's building blocks to skip its header rung: a second implementation of its entry. Answering the four methods before the package: that skips its other rules.

**A batch.** It is not forgiven. An Events call in a batch is refused whole by the package, as before, with the header or without: 400, `-32600`, "JSON-RPC batches may not contain requests for protocol revision 2026-07-28 or later". No header is written, and nothing in the batch runs.

**Still refused before Postern's handler, with no audit line.** Three groups, each for its own reason.

The package refuses these for a caller with a valid key, on these methods as on any other:

- no `MCP-Protocol-Version` header, or no `Mcp-Method` header;
- an `Mcp-Method` that disagrees with the body;
- an `Mcp-Name` that disagrees, is empty, or carries a broken sentinel;
- a name that Postern leaves alone: one with a lone surrogate, one that begins with U+FEFF, or one past the bound (400, `-32020`, "absent", as before the change);
- an incomplete or malformed envelope, a modern header without the envelope, or a revision that the edge does not serve;
- the wrong content type (415);
- a batch of at most 100 messages that holds a message of the new revision (400, `-32600`);
- params that do not match the handler's schema (`-32602`, in band), such as `events/subscribe` without `delivery`.

They cannot be audited from the handler, because the handler never runs. The package decides them inside its entry, which Postern calls once and which answers only with bytes. It gives Postern no hook between its checks and the handler. Postern could audit them only by running the package's checks again (a second judge of the same rules) or by reading the package's answer: the HTTP status marks the header and envelope refusals, but not the in-band schema ones.

Postern's own edge refuses one shape after the bearer check: a batch of more than 100 messages (400, `-32600`, "Batch must not exceed 100 messages"), before anything of the package runs. Here the key is known and Postern writes the answer itself, so it could be audited. It is not, on any method, as before this change.

Postern's own edge also refuses two shapes before the bearer check, where no key is known yet: a body that is not JSON, and a body over 4 MiB. Each gets Postern's own 500 (`-32603`, "Internal error"). There is no caller to name in an audit line, and the work done before the bearer check is kept to the minimum (ADR 0045 decision 8).

Auditing any of these would be a new audit source on the public edge, and this change does not build one. For a caller without a valid key, the 401 is audited as `mcp_request`, as before: throttled, and only when a token was sent or the bridge is on.

**stdio** has no headers and runs no code of `src/mcp/http.ts`, so this change does not affect it. All four methods reach Postern's handler there and are audited (`src/mcp/http.stateless-event-name.test.ts`, "stdio has no headers and is not affected").

## Review

One security review: the change sits on the public edge, between the bearer check and the package.

After the merge, record the departure in `docs/specs/tell-the-agent.design.md`, section 7, with its test.
