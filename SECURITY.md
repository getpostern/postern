# Security

Postern holds a person's finances, health, mail, contacts, calendar and home. This document states exactly what protects them, and — more importantly — what does not. Nothing here is aspirational: if a protection is best-effort, it says so.

## Reporting a vulnerability

Use **GitHub's private vulnerability reporting** on this repository: the **Security** tab → **Report a vulnerability**. That opens a private advisory visible only to the maintainers.

There is no security mailbox. Please do not open a public issue for anything exploitable, and please do not disclose publicly before a fix is available.

Include what you would want to receive: the version or commit, the topology (loopback only? behind a tunnel? published?), the exact request, and what an attacker gains. A proof of concept against a throwaway install is worth more than a description.

## The trust boundary, stated plainly

**Trusted:** the person who owns the gateway, and the machine it runs on. Anyone with an interactive session on that machine already has your database, your vault key file and your browser.

**Not trusted:** everything else — the network the box sits on, other devices in the house, web pages your browser has open, and any agent holding a key.

Every design decision below follows from that line, and the line is drawn where it is because Postern is self-hosted personal software, not a multi-tenant service.

**A machine with other user accounts is inside that line too.** Only the person's user can read Postern's home folder, and only that user can connect to its database. The Console port is different: it is a loopback port, and every user account on the same machine can reach a loopback port. The admin routes have no sign-in of their own (below), so another account on the machine can use them, mint an agent key, and read through it. So the conclusion is plain: do not run Postern on a machine whose other users you do not trust.

## What actually guards what

### The admin surface has no authentication. Reachability is the authorization.

Port 8787 serves the Console and the admin API together: onboarding, credential paste, the audit read, the full export, erase, and the route that **mints an agent key**. That group has no bearer, no password and no session. What sits in front of it is a `Host`-header allowlist, and the `Host` header is a string the client chooses.

The allowlist is a **DNS-rebinding guard** — it stops a web page that points its own name at your machine. A second guard stops a page that sends straight to `127.0.0.1` through your browser: every route without a bearer refuses a request the browser says another site made (`Sec-Fetch-Site`, `Origin`), and a body is read only when it is declared JSON ([ADR 0044](docs/specs/decisions/0044-the-admin-api-refuses-cross-site-requests.md)). Neither is authentication, and neither was meant to be. Anyone who can reach the port can send `Host: localhost:8787` and mint a key with one request, no credentials, and the key comes back in the response.

**So the whole boundary is the address the port listens on, and the bind address in the code is the whole control.** Nothing stands between the port and the network: the address that Postern binds is the address where it can be reached. The code binds the Console and admin port, and the agent port, to `127.0.0.1` by default, and a test fails if that default becomes anything else. `settings.env` refuses `REST_HOST` and `MCP_HTTP_HOST`, so no setting widens the bind. The database that Postern starts listens on no network address at all, also not on `127.0.0.1`. It has only a socket in the home folder, which only the person's user can open.

To reach the Console from another machine, do not change the address that Postern listens on. Use an SSH tunnel (`ssh -L 127.0.0.1:8787:127.0.0.1:8787 …`): the browser then talks to `localhost`, the port stays local, and the tunnel carries the identity. A reverse proxy that authenticates before forwarding also works, if it passes on the original `Host` header with its port (nginx: `proxy_set_header Host $http_host;`, since `$host` drops a non-default port) and you list its name in `REST_ALLOWED_HOSTS`. A proxy that replaces `Host` with `127.0.0.1` has the Console's changes refused as cross-site. `tailscale serve` does not reach the Console: it passes on the tailnet name, which the allowlist refuses ([ADR 0024](docs/specs/decisions/0024-remote-access-tailscale.md)), and a tailnet name must never be added (below).

`REST_ALLOWED_HOSTS` widens which `Host` values are *accepted*. It adds no identity check, so it does not make the admin surface safe to publish.

#### If you still run the old Docker install

The container image is no longer published; 0.1.4 is the last, and [`docs/SETUP.md`](docs/SETUP.md#moving-from-the-docker-install) moves an install to npm. Until then, its boundary is the address the container's port is published on. The image binds every address inside the container, as it must, so the publish address decides everything:

```
SAFE      docker run -p 127.0.0.1:8787:8787 …     reachable only from this machine
UNSAFE    docker run -p 8787:8787 …               reachable from your whole network
```

The bare form is not "the default" — it means `0.0.0.0`, every interface. On Linux, Docker's publish rules sit ahead of most host firewalls, so a `ufw deny 8787` does **not** save you. The compose file in this repository publishes `127.0.0.1`-only, and that prefix is the reason it is safe to run. A port published on loopback is reachable from every user account on the machine, as above. The vault key of that install lives in a Docker volume mounted at `/app/.pci`, and `docker compose down -v` destroys it and every sealed credential with it.

### The bearer-gated MCP edge is the surface designed to face a tunnel

Port 8788 is different, and it is the only surface built for remote agents. Every call carries a per-agent bearer token, resolved to a default-deny grant, and audited. That is authentication. A client of MCP revision `2026-07-28` has its key checked on every request. A client of an older revision has its key checked when it opens a session, and the later calls of that session use that check ([ADR 0045](docs/specs/decisions/0045-the-mcp-edge-serves-two-protocol-eras.md)).

An agent on revision `2026-07-28` can also hold a stream open to be told when something changed (the MCP Events extension). A wake-up carries counts and a position, never the data itself. The stream reads its key's grant again before every check, and it ends when the key is revoked, rotated or expired ([ADR 0046](docs/specs/decisions/0046-a-wake-up-is-a-hint-the-record-is-the-truth.md)).

Grants are **domain-level**: a granted sector covers reading *and* acting across every provider in it. There is no per-connector, per-action or per-call gating, and no confirmation prompt — those were considered and rejected, deliberately, in [ADR 0003](docs/specs/decisions/0003-ha-action-model.md). The one carve-out is that Home Assistant's admin and system service domains are denylisted from both the action catalog and dispatch.

Revoking or rotating a key takes effect on the next call, not the next session handshake, and it kills every OAuth-bridge token derived from that key in the same transaction ([ADR 0034](docs/specs/decisions/0034-sync-error-classification-and-session-revocation.md)). Rotation *is* the compromise response.

If you publish this edge to the internet — which is supported, opt-in, and never a default — read [`docs/runbooks/remote-access.md`](docs/runbooks/remote-access.md) in full first. It states exactly which routes become anonymously reachable, why "expose only `/mcp`" is not achievable, and what to harden before you arm it. Two things matter most: give every cloud-facing key an **expiry**, and assume the endpoint is **discovered** — enabling tailnet HTTPS publishes the hostname to a public Certificate Transparency ledger, so hostname obscurity has zero security value.

Behind a Tailscale Funnel there is **no recoverable client address**, so any rate limiter is necessarily global — one bucket for the whole internet. Setting `MCP_TRUSTED_PROXIES` does not change that; it is useful only when you front the gateway with a proxy of your own that genuinely supplies a client address. The honest cost is narrow: a stranger who finds your URL can disrupt *connection setup*. No data is exposed, no key is at risk, and the reads and actions behind `/mcp` stay bearer-gated throughout.

### The push-ingest route is intentionally not loopback-only

`POST /api/ingest/:connectionId` has no `Host` allowlist and no bearer, because a phone has to reach it. Its gate is a per-connection 256-bit secret, compared in constant time, fail-closed, and giving no oracle about whether the connection id exists ([ADR 0008](docs/specs/decisions/0008-push-ingest.md)). Exempting this route does not unguard anything else — admin, OAuth and Plaid remain behind the allowlist.

### Postern now calls addresses that an agent names

An agent with a key can ask to be woken by a webhook: it gives Postern an `https` address, and Postern calls it when something it asked about changed. That is server-side request forgery by design, so the caller decides only *whether* Postern calls, never *where on your network*.

- **Only `https`, and only public addresses.** At every attempt Postern resolves the name once, judges every address it got, and refuses the call if any of them is private or special. It then connects to those exact addresses, by number: there is no second lookup between the check and the connect, so a name that changes cannot race it. Redirects are never followed.
- **Never** loopback, link-local, unspecified, multicast or reserved addresses, the cloud metadata and host addresses (such as `169.254.169.254`, `100.100.100.200`, `168.63.129.16`, `fd00:ec2::254` and `fd20:ce::254`), or the IPv6 forms that carry one of those (IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64, ISATAP, 6to4, Teredo). An IPv4 address carried in an IPv6 form is judged in full as itself. No setting lifts this, not even a listed origin.
- **This machine counts as private, and Postern's own ports stay closed to a callback.** An address of the machine Postern runs on that is not loopback (its network address, a VPN address, a container's own address) is called only for an origin you listed. The admin API has no sign-in, so three things keep a callback from it and from the agent port. The npm install listens on loopback only, which is never called. Postern never calls an address of this machine at a port where one of its edges listens on that address or on all addresses, as an image's edges do inside its container. And every call carries a mark, its user agent and its webhook headers, which both edges refuse before anything else, so a proxy on this machine that forwards a listed origin to Postern's own port gets a refusal. A proxy that removes the whole mark still gets nothing done. A call always carries a body, which Postern writes and the agent cannot choose. Every admin route that reads no body refuses a request that has one (only no body, or exactly `{}`, passes, and Postern never sends either), and every route that reads a body refuses the body Postern sends. A test walks every route through such a proxy, and nothing in the store changes. What this cannot see: the edges of another Postern process on the machine (they speak plain HTTP, so a direct call fails at TLS before a request exists). Never list an origin that leads back to Postern itself.
- **Your home network counts as private, as this machine sees it.** An address inside a prefix that is on-link for one of this machine's interfaces (IPv4 and IPv6, from each interface's own address and mask) is treated like a private range, even when it is a public or a global IPv6 address: a device at home can be reachable from inside and shielded from outside. What this cannot know: a network behind another router of yours, a prefix routed to you that no interface of this machine is on, or a public address of yours that this machine does not hold (for example behind NAT). In the old container install, only the container's own interfaces are known, not the host's network. An interface whose mask covers a single address protects no neighbour. The list of interfaces is read again every 60 seconds, so a network joined a moment ago may not be known yet. What this cannot know looks public, so Postern may call it.
- **Private origins are off by default.** You can list exact `https://host:port` origins that may resolve to a private range or your home network (an agent on your own network with its own HTTPS name). You set the list in the Console (**Settings → Private callback origins**); it is read again at every call, so an origin you remove is not called from the next attempt. An entry is refused when you save it if it is plain `http`, more than an origin (a path, a query, a user name or password), `localhost`, or an address in the "never" line above, written as a number or among the addresses its name resolves to then; the rule above refuses those again at every call, whatever the list says. A new entry that is this machine when you save it, written as its number or resolving to it then, is stored only after the Console has said so and you confirmed it. One at a port where Postern itself listens is refused. A name that resolves to nothing when you save it is stored with no question, and so is a name that resolves elsewhere then: a listed name is trusted by its text, so if its address later becomes this machine's, it is called with no new confirmation, and the check of the certificate against that name is what limits who answers. The Console marks such an entry as this computer each time it shows the list. It loosens nothing else: plain `http` stays refused, and so does every address in the "never" line above.
- **Nothing is sent before the address agreed.** Postern first posts a challenge, signed with the secret the client gave, and saves the request only if the answer echoes it. Each key has its own budget for this: 10 verification attempts a minute and 300 a day, kept in the database (so every process and a restart count them together), and 2 at once. Only an attempt that goes ahead spends: a refusal for the key's own 2 at once spends nothing, and neither does a renewal. One key's use never refuses another key. A caller without a key reaches none of this.
- **About your home network and this machine, a caller learns nothing.** An address that the rules refuse is never called. Before an address agreed, every failure is the same answer, "the callback could not be verified", with no category, given at the same moment after the attempt began (one attempt's deadline and a quarter second), whatever happened. Each attempt holds its key's verification place until that moment, whatever its target, so a refused address and a called one also look alike to a caller that watches its own other attempts; a refusal for the key's own limit is given at that same moment; and verifications share nothing with other keys or with deliveries, so no other key's calls can show either.
- **About public addresses, a caller may learn a little, and this is the residual.** Ports are not restricted. A key can, a few hundred times a day (at most 10 a minute and 300 a day, 2 at once), make Postern send a short HTTPS request to a public address that never agreed, and may learn roughly whether something answered there. It learns no category, status or time from Postern's answer; what it could learn would come from elsewhere, for example from a server of its own that the request reached. Revoke the key to stop it.
- **No total across keys, on purpose.** With N keys, up to 2N verification calls can be open at once; the keys are the owner's own, and a limit across them that refused would let one key lock the others out.
- **Bounded calls.** One call has 5 seconds in all and reads at most 4 KiB of the answer. Wake-ups and `terminated` have their own calls, which verifications cannot take: in each Postern process at most 2 at once per key, 8 in all, 2 to one origin. Those last two only make a wake-up wait its turn, taken fairly between keys: a key whose receivers stall holds only its own 2 calls. A lookup through the system resolver (for a listed origin) is also bounded, at most 4 at once, because its thread is not cancelled by the deadline.
- **Retries, and a receiver that stays down.** A failed wake-up is retried four times over about 8 minutes and then given up. Given up, it is not forgotten: what it was about is told again with whatever came meanwhile, but each round given up in a row makes the next one wait longer, from 5 minutes doubling to an hour, and a request that has failed for a day is suspended. So a receiver that stays down gets at most 125 calls a day from one saved request, and at most 2,300 from one key (16 requests, and its verifications). A suspended request is resumed only by a renewal that the address answers again, as a new one is verified, and that spends one attempt of the key's budget. One exception: a request whose failures in a row were all refusals by the rules was never called in that time, so when you list its origin, or when Postern starts with new rules, it is judged again and, if it may be called now, it is told at once and its suspension is lifted. The agent sees only that its address began to answer.
- **What a wake-up carries:** counts, kinds of change, sectors, record types and two positions. No value of your data. The agent reads the changes through the same authorized read as always.
- **What a health wake-up carries** (`connections.health`, the event that says a source stopped delivering, needs you, or delivers again): for each connection, its id, its sector, one word from a closed list of six, and when Postern recorded that word; the sectors it is the baseline for; and a position. Nothing else: no label, no provider, no account, no error text, in the body, a header, a log line, an audit row or the Console. It covers only the sectors the key is granted, and it goes out through the same sender, the same budgets per key and the same checks as any other wake-up.
- **What the agent learns from a failure of a verified address** is one of six categories (`connection_refused`, `timeout`, `tls_error`, `http_4xx`, `http_5xx`, `challenge_failed`), never a status code, a message, an address or a time. A call that the rules refuse is `connection_refused` to the agent, as a closed port is. Only you see, in the Console, that its address is not allowed and why, for a saved request and for the last three attempts of each key that were refused before anything was saved.
- **The client's signing secret and the callback URL are in the vault**, like a credential, and are opened only to sign and to send. The URL is sealed because its path may carry the receiver's own token; the saved request, the logs and the audit rows hold the origin only. The vault rows of wake-ups carry a mark that the credentials route refuses, and the sweep of orphaned rows never deletes a row that any credential points at.
- **A revoke during an attempt.** Postern re-checks the key, its sectors, the bridge's sign-in and that the wake-up is still wanted, in one statement just before each call. A call already on the wire when the key is revoked still completes; it is bounded by the 5 s of one attempt, and nothing is sent after it.

A saved request is state that an agent asked for, with a stated end: it ends when its key is revoked, rotated or expires, when none of its sectors is granted any more, when its lifetime passes, or when its client removes it. A request saved through the OAuth bridge belongs to the bridge's own authorization (the consent and its refresh-token family, not the hourly access token): it also ends when that family is revoked, expires or is killed by reuse detection, or when the bridge is turned off, and its lifetime never runs past the family's. The kind of authorization is part of a request's identity: the same agent through its key and through the bridge, or through two sign-ins, saves separate requests, and a request never moves from one sign-in to another. A Postern process that runs no MCP edge cannot tell whether the bridge is on, so it leaves the bridge's requests to one that can. A suspended request ends like any other. A grant deleted outright takes its requests with it, with no `terminated`: the client learns at its next renewal. You see every saved request in the Console (**Agents & keys → Wake-ups**, and on each agent's page), with its origin, never its path. You can pause one (no call goes out until you resume it, and the agent's own renewal keeps it paused and reports it inactive), or remove one: it ends at once, exactly as any other end does. A wake-up that waits is not sent, Postern tries to tell its address with one signed `terminated` (tried again on no answer, like every end), and the request and its secrets are deleted once that is done or given up, within about 8 minutes. A call already on its way still arrives, within its 5 seconds. These are admin routes with the same loopback and cross-site guards as the rest of the admin surface, and each action is in the audit log with the origin only. An agent can ask again after a removal; to stop it for good, revoke its key or take the sector away. The same list shows the open streams that the Console's own gateway process holds, and you can end one there: it gets `terminated` at once, its place is freed, and the agent can open another. A stream lives in the memory of the one Postern process that holds it, so a stream held by another process (one an agent started over stdio, or a second server) is not shown: revoking the agent's key ends it within five seconds. A stream over stdio has no key; it ends when the agent closes it, when its process stops, or after an hour.

### The vault encrypts credentials. It does not encrypt your data.

This distinction matters and is easy to get backwards.

**Sealed in the vault:** OAuth access and refresh tokens, app-specific passwords, SimpleFIN access URLs, Home Assistant tokens, Plaid item tokens, provider client secrets. They are stored encrypted and referenced from rows only by an opaque `secret_ref`. They are never written into a data row, never returned by any route, and never logged.

**Not encrypted by Postern:** the cached personal data itself — your transactions, mail envelopes, calendar events, contacts, health samples. Those are ordinary rows in your Postgres. They are protected by database access control and by whatever disk encryption your machine provides, and by nothing else that this project supplies. If you want them encrypted at rest, encrypt the disk that holds the home folder.

The vault's master key lives in the home folder, at `vault/master.key`, which only your user can read. Deleting the home folder destroys it and every sealed credential with it. Boot is fail-closed: a gateway whose resolved key cannot open the credentials it needs **refuses to start** rather than booting green and failing at the first sync. There is no bypass flag, on purpose ([ADR 0033](docs/specs/decisions/0033-vault-key-fail-closed-boot.md)).

### The audit log is detective, not preventive — and it is best-effort

Every agent read and every action is logged with the agent, the sector, the decision and the outcome. That log is written **asynchronously, off the response path, and is not awaited**. A write that fails is dropped.

So: the audit log tells the owner what happened. It is **not a security control**, it cannot deny anything, and no flow should depend on a line having been written. It is a lower bound on activity, and the direction of that error is safe for the question it answers ("is this key still in use?") — a dropped line can only make a key look quieter than it was.

### Things that look like authorization and are not

- **The `Host` allowlist** on the admin, OAuth and Plaid routes — a same-origin guard, per above.
- **The cross-site guard** on every route without a bearer — it refuses a browser acting for another site, and every response refuses to be framed. It identifies nobody.
- **The `confirm` token on `POST /api/erase`** — a fat-finger guard so nobody destroys a sector by fumbling a request. It is server-resolvable, so it stops mistakes, not attackers.
- **A tailnet hostname.** Never add one to `REST_ALLOWED_HOSTS`: that opens every no-authentication admin route to every peer on your tailnet.
- **Hostname obscurity**, for anything published. See above.

## What the code does structurally

Some properties are enforced by shape rather than by vigilance, and they are the ones worth knowing when you review a patch:

- **Only registry table and column names ever reach SQL.** Every value is parameterized. Agent input never becomes an identifier; the schema registry is both the read contract and the ingest write allow-list.
- **`AuthContext` is the mandatory first argument** of every data-returning core function and of `invokeAction`. `assertSector` denies before any SQL runs, and every read is scoped to the user.
- **Secrets are never stored in rows** — only a `secret_ref` into the vault.
- **`union:%` is a reserved id namespace** for deduplication synthetics; the ingest path fail-closed rejects any provider record that tries to plant or tombstone one.
- **No LLM runs inside the gateway.** The agent composes queries and actions; Postern validates and executes them deterministically. There is no prompt to inject into on this side of the wire.

## Scope

**In scope:** anything that lets a party outside the trust boundary read data, act on a source, obtain a credential or a key, escalate a grant beyond its sectors, or reach the admin surface from a non-loopback origin. Also: secrets appearing in logs, responses or error messages; a fail-closed gate that fails open; SQL built from agent input; a webhook call that reaches an address the rules above refuse, or that tells the caller something about your network beyond the six categories.

**Out of scope**, because they are the documented design:

- The admin API having no per-request authentication when reached from loopback.
- An agent key reading everything within its granted sectors — that is what a grant means.
- Cached personal data not being encrypted at rest by the application.
- Anything requiring an interactive session on the box, or the owner's own browser being already compromised.
- Publishing port 8787 to a network yourself.

**Supported versions:** the latest release. This is pre-1.0 software; fixes land on `main` and in the next tag rather than being backported.
