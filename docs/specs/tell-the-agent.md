<!-- SPDX-License-Identifier: Apache-2.0 -->

# Postern tells the agent

Postern's direction is one sentence: nothing important slips past your agent. Step 1 made Postern know what changed and let an agent ask (`docs/specs/know-what-changed.md`). Step 2 made Postern speak the MCP revision that the standard for wake-ups needs (`docs/specs/serve-the-new-mcp-revision.md`). This plan is step 3: an agent says once what it wants to hear about, and Postern tells it when that happens.

## The problem

- An agent that reads Postern learns of a change only when it asks. An agent that is not running, or is busy with something else, learns nothing. A new charge, a moved meeting or an open door waits until someone starts a conversation.
- Agents work around this with timers: wake every few minutes, read everything, compare. Each wake-up is a model turn that costs money and usually finds nothing. Builders report that these loops are the least reliable part of their agents.
- `get_changes` took the "read everything and compare" out of that loop. It did not take the loop out. Postern knows the moment something changed, and it says nothing.

## Proof that it is real

- The plan for step 1 says so itself, under "What this change will not do": "No wake-up. Postern still sends nothing by itself."
- The standard exists and is in use. The MCP Events extension (`io.modelcontextprotocol/events`, revision `2026-07-28`) defines how a server offers event types and how a client receives them: by asking (poll), by an open stream (push), or by a signed HTTPS request to an address the client names (webhook).
- The agent clients that can be woken today receive by webhook only. A local coding agent and at least one agent framework receive by poll or push. The clients' own documentation and source were read for this (December 2026); what they showed is under "Traps".
- Postern can reach none of them: it implements no part of the extension.

## What must be true at the end

### An agent can save a request

- An agent says what it wants to hear about, once: which sectors, which kinds of change, and, for one kind of record, conditions on its values. The conditions are the ones that `query` already accepts for that record, checked against the same schema. "Transactions over 500", "mail from this sender", "this lock".
- Postern decides a match from facts in its own data, with the same deterministic checks as a read. There is no model on Postern's side, and no judging of meaning.
- A saved request belongs to the authorization that made it: the agent key, or, for an app that signed in through Postern's own sign-in flow, that sign-in (it outlives the short-lived token of each hour and ends when the sign-in is withdrawn, expires, or the flow is turned off). It can never reach more than that key may read at the moment of each match: sectors granted now, for that user. Taking a sector away, revoking the key, or erasing the data ends what the request can see at once.
- An agent can list its own saved requests and remove one.

### Postern tells, and nothing is lost when it cannot

- **A wake-up is a hint. The record is the truth.** A wake-up says that there are changes that match, how many, of what kinds, and the position to read from. The agent then reads them with `get_changes`. A wake-up that is late, lost, or merged with another loses nothing, because the record still holds every change and the agent's position has not moved.
- A wake-up carries no content of the person's data: no amounts, no subjects, no names, no values. It carries counts, kinds, sectors, record types, and a position. The content is read through the same authorized read as always. This keeps personal data out of delivery queues, logs and the receiving service, and it means that a key which is misused to point wake-ups somewhere gains almost nothing.
- A burst does not become a flood. A sync that brings 500 new mails gives one wake-up for a saved request, not 500. State the rule (how soon after a match, how often at most) and let the agent choose within bounds.
- First loads, history and everything else that step 1 keeps out of the record never cause a wake-up.

### Every agent that can be woken, can be woken by Postern

- The three ways of the standard are served: an agent can ask (poll), hold a stream (push), or be called (webhook), on the stateless edge, and where the standard allows it over stdio.
- The agent clients that exist are served as they are, not as the specification says they should be. Where a deployed client departs from the specification, Postern is accepted by both: by a client that follows the text and by the clients read for this plan. Each such departure is listed in "Traps"; each one gets a fixture taken from that client's own documentation or source, and a test.
- Clients of older revisions cannot be woken by the standard. They keep `get_changes`, unchanged.

### Calling out is safe

Postern has never called an address that someone else named. This is the new risk in this plan.

- Only HTTPS. An address that leads to the machine itself, to the home network, or to any private or special range is refused, when the request is saved and again at each call, because a name can be pointed somewhere else later. Redirects are not followed.
- The person who runs Postern can allow named private origins, for an agent on the same network that has its own HTTPS name. It is off by default, it is a setting in the Console, and it lists exact origins.
- Nothing is sent to an address until the address has shown that it wants it, in one of the ways the standard gives.
- Each call is signed as the standard says, with the secret that the client gave. That secret is a secret: it goes in the vault, never in a row, a log or an error.
- A call has a short time limit and a size limit, and failures are retried a bounded number of times over a bounded time. A receiver that keeps failing is put on hold, and the agent can see why when it next refreshes. Postern never retries for ever.
- What Postern learns from a call (status, timing, errors) is never returned to the caller in a way that lets it map the network. Before an address has confirmed that it wants the calls, a failure says one thing, after the same time, whatever happened. After that, errors are categories, not messages.
- A saved request with a callback survives a restart of Postern. It ends when its lifetime ends and the client did not renew it, when the key is revoked, when the sector is taken away, or when the person removes it.
- There are limits per key and in total, and reaching one is a clear refusal.

### The person can see and stop it

- The Console shows every saved request: which agent, what it asks for, how it is delivered (and to which origin), when it last matched, when it was last delivered, and whether delivery is failing. The person can pause one and remove one. Removing takes effect at once.
- Saving, removing, pausing, and each delivery are in the audit log, as detective records, never awaited.

### It stays fast

- Reads and syncs cost what they cost today. Matching and delivery happen off the path of a sync and of a tool call. A sync never waits for a receiver.
- State the cost of matching: for 100 saved requests after a sync that changed 1,000 records, how long, and how many statements.
- State how long it takes from a change to a wake-up, and call it what it is. Nothing here is "real time".

## Order of work

1. A design note first, then stop for a check. It names the event type or types and their arguments; the matching rule and the burst rule; the tables; how each of the three ways is served and authorized; the table of client departures with its fixtures; the threat list for calling out.
2. Asking and streaming (poll and push), with saved requests that carry sectors and kinds. This is the smallest piece that a real client can use.
3. Calling (webhook), with everything under "Calling out is safe".
4. The Console page and the setting for private origins.
5. Conditions on values.

Each is its own pull request. Every one gets a security review: the second adds streams that the public edge holds open, the third calls out, the fourth adds admin routes, and the fifth builds SQL from an agent's conditions.

### After the design check

The design note (`docs/specs/tell-the-agent.design.md`) is accepted. It changed four things here.

- "A burst gives one wake-up" means: at most one wake-up per interval for each saved request. The agent chooses the interval within bounds.
- Taking away one of several sectors narrows a saved request. It does not end it.
- Postern serves the extension's wire itself and uses none of the server package's Events engine. That engine keeps poll state in memory, loses the position of a saved request at a restart, and its switch for private addresses also allows plain HTTP.
- One client that people use documents wake-ups on a session of an older revision too. Whether it uses the new revision against Postern is not known. If a live check shows that it does not, the same event methods are served to its session, and ADR 0046 records it. Build the methods so that this is a registration, not a rewrite.

### After the reviews of asking and streaming

- **A sector that is taken away and given back.** The first build went silent for good: the stream kept sending errors, and a poll was refused for ever. A stream now narrows while the sector is away and follows it again when it is back. A check that fails for a reason that will not heal ends the stream with a stated reason; it never sits in an error loop.
- **The agent keeps its own position.** The first description told the agent to read from the position in each wake-up, and offered "the time of your last turn" as a fallback. The first made an agent read changes twice on a busy record, and the second could miss a change. The description now teaches one model (ADR 0046 decision 10), and a test follows it word for word, as an agent would, under concurrent writes.
- **A wake-up, like a position, tells nothing about what the key may not read** (`docs/specs/know-what-changed.md`). The id of a wake-up is made from what the caller may read, never from a position's text.
- **Streams cannot be used to lock anyone out.** At a key's own limit, its least recently active stream is ended for the new one. A stream has a lifetime of an hour, and a client that stops reading is cut.
- **An idle stream is cheap.** A check first asks one small question and counts only what is new.

### After the reviews of calling out

Two reviews blocked the first build on seven points. Five were about what one key can do to others and to third parties; two were about the promise itself. These lines are now part of the plan.

- **Every budget for calling out belongs to one key.** A key gets a small number of attempts to confirm an address per minute and per day, and a small number of calls at once. Nothing that one key does can refuse another key. A limit that protects the whole process makes work wait and shares it fairly; it never refuses. The first build counted per host name for the whole process: one key could lock every other key out of an address, and a thousand names for one victim were all called.
- **Before an address confirms, a failure tells nothing about the home network, and little about anything else.** One answer, after the same time, with no category. The first build's categories let a key map which ports are open at a third party, from the person's home address. A second review showed that the time an answer took, and the slots that a call held, still told whether a public address stalled. Two blockers of one kind meant that the requirement asked for too much in one place and was not sharp enough in the other. It is now two rules. About the home network and the machine itself a caller learns nothing, by any means: such an address is never called, and its answer cannot be told from any other failure, alone or through contention with other calls. That rule is absolute. About public addresses perfect silence is not promised: there is no detail before an address confirms, each key has a small budget, and the cheap signals are closed (a call holds its place until a fixed answer time). `SECURITY.md` says what remains: a key can make Postern send a few hundred short HTTPS requests a day to public addresses, and may learn roughly whether something answered. Whoever holds that key can already read the person's data, so this adds little.
- **A saved request ends with its authorization, whichever kind it is.** A request saved through the sign-in flow follows that sign-in, not the token of the hour. The first build checked only the key behind it, so such a request lived for up to seven days after the sign-in was withdrawn. The kind of authorization is fixed when a request is saved and is part of what the request is: a save by another authorization is another request, and a request never moves from one sign-in to another. A process that cannot judge a request's authorization leaves it alone.
- **The home network includes what the machine can reach directly.** Any address inside a network that one of the machine's interfaces is on counts as the home network, for IPv4 and IPv6. Home devices often have public-style IPv6 addresses that the router shields from outside and not from inside. Inside a container the machine's interfaces are the container's; `SECURITY.md` says what the rule cannot know.
- **What Postern gave up on is told again.** While a request is alive and not suspended, anything it has examined and not had accepted is told by the same interval rule, with no new change needed: after the retries ran out, after a suspended request is resumed, after an erase dropped a queued wake-up that also covered other data. The first build waited for a new change. A receiver that stays down gets fewer and fewer calls: the rounds back off to one an hour, and a day of failures suspends the request. Resuming it costs the key one attempt of its budget and confirms the address again.
- **A request's end ends only that life.** A request that is saved again while its end is being told is a new life and survives.
- **A secret sweep cannot touch a credential.** Wake-up secrets are marked in a way no other route can produce.
- **The callback address is a secret too.** Its path can carry a token. It is sealed in the vault; rows, logs and the Console see the origin only.
- **One thing is open until a live check:** one client that people use documents that a delivery's id equals the event's id, and the specification forbids deriving one from the other. Postern follows the specification. The choice is one function, so that the answer of a live check costs a line.

### After the review of the Console page

- **A removal by the person is one more way a request ends, and it goes the same road.** The first build deleted the request and then told the agent directly. A renewal that landed in between was then told that its new request had ended, while Postern kept calling it. The end is now queued like every other end, so the rule holds: the end of a life is told before a new life of the same request is confirmed, and an end that no longer applies is cancelled.
- **The texts say what is true.** Postern tries once to tell the agent; it does not promise that the agent heard. A wake-up carries how many changes, of which kinds, in which sectors and record types, and when; never their content. Removing a request does not stop the agent from saving it again.
- **Open streams are listed where they can be seen.** A stream lives in the memory of the one Postern process that holds it. The Console lists the streams of the process that serves it, and the person can end one. A stream cannot be paused. A stream that another process holds (one that an agent started over stdio, or a second server) is not shown; revoking the agent's key ends it within seconds, and a stream over stdio ends with its process or after an hour. The page says this.

### After the review of conditions on values

- **A change matches when its record meets the condition as the record is now.** One rule for every kind of change. A record that left the condition is not told. So a condition on a state hears one direction only; to hear both, the agent names the record. The descriptions say this.
- **A condition takes exact values.** A number, a true or false, a real date and time with a zone, text. Nothing that the database could refuse is ever saved. The first build accepted an impossible date, and from then on every wake-up of that user failed, for all their agents.
- **One request's failure never costs another.** Each request with a condition is checked on its own. A request that can no longer be checked ends, and the agent is told; it never fails quietly for ever.
- **`query` did not change.** It answers what it answered before for every input it answered. The exact values are for conditions only.
- **A count is a read at the moment it is sent**, for a stream too.
- **What a read with a condition returns is always part of what the same read without one returns.** And when Postern cannot check a removed record against the condition, because its values are gone, it tells. That tells a little too much. It never hides a removal.
- **A tick's work for one user has a bound**, so that one user's backlog cannot delay another user's wake-ups by more than one tick.
- The REST mirror of the read takes the same conditions.

## Limits that bind

- The invariants in `CLAUDE.md`. No model on Postern's side. `AuthContext` first; a match is a read and is authorized like one. Permission is at the level of a sector: no per-request approval by the person is added (a client may ask its own user, and some do). Audit is async. Postgres is the cache and the queue: no second store.
- Secrets are never in rows.
- ADR 0035: the edge may be public, and every limiter is a lever for locking the owner out.
- ADR 0045: the stateless edge keeps no state for a client between requests. A stream that an agent holds open, and a saved request with a callback, are state. Each needs its own answer to "what ends it when the key is revoked", and that answer is part of the design note. ADR 0046 records the decision.
- The Events API of the server package is marked experimental and changes fast. What Postern's wake-ups mean must not depend on it: if the package's part is replaced, the saved requests, the matching and the safety rules stay.
- Claims: Postern reads and tells; it does not act on a wake-up. Actions stay with Home Assistant, through `invoke_action`, when an agent asks.

## What this change will not do

- No content of the person's data in a wake-up.
- No rules that act ("when X, do Y"). Postern tells; the agent decides.
- No wake-up for a client of an older revision, and no private wake-up protocol beside the standard.
- No events about a connection's health (a source that went quiet or needs a new sign-in). That is the next plan, and it uses what this one builds.
- No relay or tunnel for agents that have no public HTTPS address. The clients that need one say so in their own setup; the Console setting covers the case of an HTTPS name on a private network.

## Traps

From reading the specification, the server package and the clients, December 2026. Verify each against the source before you rely on it; they move.

- **Deployed clients read a capability key that the specification says is not part of the extension.** The specification puts the extension under `extensions`. At least two deployed clients look for a top-level `events` key and refuse a server that lacks it. One bridge in the wild advertises both.
- **The id of a delivery.** The specification says it must not be derived from the event's id. One vendor's page says it is the same value. Find what each client accepts.
- **Control messages.** The specification defines messages that say "you missed some" and "this request has ended". One client answers them with an error, which a sender then retries. One vendor's page says they are not supported.
- **An event without a cursor** is refused by one client, though the specification says a receiver must not fail on that.
- **The server package's default store for saved requests is in memory.** A restart loses every one. A vendor's page requires that they survive a restart.
- **The package's sender refuses private addresses unless an origin is listed, and retries by itself.** Know what it does before adding a second retry on top.
- **Event callbacks in the package get a principal as a string, and no request.** Postern's rule is that every read takes an `AuthContext` and checks grants now. The path from that string back to a current `AuthContext` is where a mistake becomes a data leak instead of a crash.
- **Calling out is server-side request forgery by design.** The classic holes: a name that resolves to a public address when checked and a private one when called; a redirect to a private address; an IPv6 or encoded form of a private address; a slow receiver that holds a worker; a receiver that answers with a huge body.
- **One wake-up per change does not scale.** A mailbox, a busy home and a bank feed each produce bursts. The record is bounded and cheap to read; a model turn per event is neither.
- **A client may drop the data of an event before the agent sees it.** The wake-up must be useful with no data at all: "something you asked about changed; read the changes."
