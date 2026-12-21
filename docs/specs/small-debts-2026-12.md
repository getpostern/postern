<!-- SPDX-License-Identifier: Apache-2.0 -->

# Four small debts

Reviews of the last two weeks found four faults that were outside the change under review each time. They were written down and not fixed. This plan pays them. Each is small; none needs a new decision record. If the evidence for one does not hold when you look, say so and leave it.

## 1. A connection that cannot sign in keeps trying

**The problem.** When a source refuses a password or a token for good (wrong app password, revoked consent), the connection goes to an error state that asks the person to reconnect. The scheduler still polls it at its usual interval. Each poll sends the refused credential again. For a Google account by app password one poll is several sign-in attempts (mail, calendar, contacts). A person who changed their password and did not open the Console for a day sends hundreds of failed sign-ins to their own account, which is how accounts get locked.

**Evidence to confirm first.** How the runner classifies an error as one that needs the person (`src/sync/retryability.ts`, ADR 0034), what state the connection gets, and whether the scheduler (`src/sync/scheduler.ts`) still picks it up. Show it with a test before you change anything.

**What must be true at the end.**
- A connection whose credential the source refused for good is not polled again until the person acts (reconnects, or presses "Sync now", which is one deliberate attempt).
- A failure that can heal (a timeout, a `5xx`, a rate limit) keeps its retries, with the backoff it has today.
- The line between the two is the classification that exists. Do not invent a second one. If a provider's refusal cannot be told from a passing fault, it counts as passing, and you say which providers that is.
- The Console and `describe_context` show what they show today for such a connection; only the polling stops.
- A push source (Home Assistant, Apple Health) is not part of this.

## 2. A passing fault tells the person to reconnect

**The problem.** A source that answers `503` once puts the connection in a state whose label in the Console is "Reconnect", until the next good run. Nothing is wrong with the connection; the person is told to do work that will not help, and may delete a working connection.

**Evidence to confirm first.** Which state and label a single passing failure produces today (`src/core/freshness.ts` is the one derivation; the Console reads it). A test or a rendered state that shows the wrong label.

**What must be true at the end.**
- A failure that can heal never shows an action that asks the person to reconnect. It shows that the last attempt failed and that Postern will try again.
- The derivation stays in `src/core/freshness.ts`. No consumer derives its own.
- A failure that needs the person still says so, as today.

## 3. An internal error's text reaches the agent

**The problem.** When a tool call fails with an error that Postern did not expect, the error's own message goes to the agent as the tool's result. A security review saw a database driver's message with a host name and a port. It was so before the recent changes and is so on both MCP edges and the REST mirror.

**Evidence to confirm first.** Where a tool handler's thrown error becomes a result (`src/mcp/server.ts`, the wrapper that audits each call) and what the REST mirror does (`src/rest/`). A test that throws an error with an internal detail from below the core and reads it at the client.

**What must be true at the end.**
- An error that Postern raises on purpose for the caller (access denied, a validation error, a refusal with a reason, an action's stated outcome) reaches the agent with its text, as today. Agents rely on those sentences.
- Any other error reaches the agent as one fixed sentence with nothing from inside: no message, no host, no path, no SQL, no stack. The detail goes to the server's log and to the audit row, tied to the call by the request id that the audit row already has.
- The same rule on the session edge, the stateless edge, stdio and the REST mirror.
- The line between the two kinds is a closed list of error types, stated in one place. An error type that is added later is treated as internal until someone puts it on the list.

## 4. One test fails some of the time

**The problem.** `src/connectors/homeassistant.order.db.test.ts` has a test (a read "from now" while a write is held open) that failed about one run in three for two reviewers, also on `main`, also alone. A test that fails at random teaches everyone to ignore red.

**What must be true at the end.**
- Find why, and say whether it is the test or the product. If the product can really give that answer, it is a defect and gets a fix and its own test.
- The file passes 30 times in a row, alone and inside the full suite.

## After the review

A review blocked the first build on three points and confirmed one correction to this plan.

- **Item 1: "refused" was read too widely.** The first build treated any failed sign-in answer from a mail server as a refusal, and a passing answer such as "too many connections" stopped a healthy connection for good. Two rules were added. Refused means that the source itself said that this credential is not valid; a limit, an alert or a temporary error is a passing fault. And a hold is never for ever: a held connection gets one automatic attempt a day, which keeps failed sign-ins to a handful a day and heals every wrong hold by itself. A fault in the operator's own OAuth app is held the same way, and setting the app again ends that hold. Two processes that refresh one token at the same moment are not a refusal. Re-approving a bank at Plaid ends the hold when the re-approval completes.
- **Item 2 was not real as written.** One `503` shows "Syncing…", which is right. Its real form: a bank that is down showed "Reconnect", through a second place that decided a connection's health and bypassed `src/core/freshness.ts`. That second place is gone. Two related things are left for later and are real: an iCloud or Gmail mail connection shows "Error" for a passing fault that its server's answer does not let Postern tell apart; and while a connection retries, the person is not told that the last attempt failed.
- **Item 3 also covers what a sync records.** A sync used to record whatever it threw, and that text reached agents through `fetch_live` and `describe_context`. A sentence that a connector wrote about its source is kept; anything else is recorded as one fixed sentence, with the detail in the log.
- **Item 4:** the cause was the test. A read that starts "from now" begins at the oldest write that is still open on the server, so it can repeat entries from just before; the read's description says so.

## Limits that bind

- The invariants in `CLAUDE.md`. `src/core/freshness.ts` is the one derivation of a connection's health.
- No change to what a healthy connection does, and no change to the write path.
- Each of the four is its own commit, so that one can be taken without the others.

## Traps

- "Stop polling" must not become "never try again": a connection that the person fixed at the source (they turned an app password back on) should come back with one click, and the Console must say that the click exists.
- An agent's own input can cause an error deep in the core. Its text must not come back either, unless it is one of the caller's errors on the list.
- Tests that touch the scheduler must drive the clock; the database suite has a time budget.
