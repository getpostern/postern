# Design note: the admin API refuses cross-site requests

Checks [the plan](admin-refuses-cross-site.md) against the code at `204089c`.

## Routes with no bearer check

All are on the REST edge. The MCP edge is a separate server on `MCP_HTTP_PORT`.

| Routes | Method | State | Clients |
|---|---|---|---|
| credentials, connectors, onboard, agents, connector lifecycle and webhook, credential revoke, erase, dedup confirmations, oauth app, plaid, exposure, operator fetch_live, data query | POST, PATCH, DELETE | writes (data query reads); some call a provider | Console, agent setup, curl |
| their read side | GET | none | same |
| `/api/oauth/:p/start` | GET | in-memory one-shot state | same |
| `/api/oauth/:p/callback` | GET | writes | navigation from the provider |
| `/api/ingest/:id` | POST | writes | phone app |
| `/healthz` | GET | none | probes |

Exempt: the callback (bound by the one-shot `state` only `/start` mints, and the PKCE verifier), ingest (the per-connection secret, checked before the body), the probe (reads nothing). The bearer mirror keeps its bearer.

## The facts that decide

`Sec-Fetch-Site`, `Origin` and `Host` are forbidden request headers: no `fetch`, XHR or form can set them.

1. `Sec-Fetch-Site` present: `same-origin` or `none` passes; anything else is refused.
2. `Origin` present: `null` is refused; else its host and port must equal those of `Host` (case, trailing dot, brackets, default port normalized; the loopback names are one machine).
3. Neither present: passes, as today.

A body is parsed only when it declares `application/json`. A page cannot send that type without a preflight, and no preflight is approved.

## What a browser sends (headless Chrome, local probe)

- Console on `localhost` or `127.0.0.1`: POST has `Origin` = page origin and `Sec-Fetch-Site: same-origin`; GET has no `Origin`. Passes.
- Plain-http name from `REST_ALLOWED_HOSTS`: no `Sec-Fetch-*`; POST `Origin` matches `Host`. Step 2 is load-bearing.
- Another port: `same-site`. Another name: `cross-site`. Sandboxed frame: `Origin: null`. Typeless Blob: a body without `Content-Type`.
- Page on `localhost:P` calling `127.0.0.1:P`: `cross-site`, JSON POST preflighted. Without CORS this never works.

Firefox would not start here; the Fetch standard stands in.

## Proxies

Forwards `Host` (Caddy, `tailscale serve`): `Origin` matches; the name must be in `REST_ALLOWED_HOSTS` as today, a tailnet name never (ADR 0024). Rewrites `Host` (nginx default): writes are refused. ADR 0024 §D2 already requires forwarding `Host`; the refusal says so.

## Where the plan is wrong or not reachable

- "Page on one loopback name, request to the other" is unreachable in a current browser. The alias rule serves older clients.
- `POST /api/onboard/google` is not on `main`. The default at registration covers it on merge.
- Plaid has no inbound callback; its routes are guarded.
- `/start` writes in-memory state. A POST would break the agent setup contract; it stays a guarded GET.
- `curl -d` with no type header now gets 415 (ADR 0044 §2). The docs gain one line. The bearer mirror and ingest keep today's parsing.

No requirement is wrong. Build.
