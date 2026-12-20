# Design note: the admin API refuses cross-site requests

Checks [the plan](admin-refuses-cross-site.md) against the code at `204089c`.

## Routes with no bearer check

All are on the REST edge. The MCP edge is a separate server; its OAuth bridge is bound by a pasted agent key, a single-use token, and frame refusal on every page.

| Routes | Method | State | Clients |
|---|---|---|---|
| admin, onboarding, lifecycle, erase, oauth app, plaid, exposure, operator reads | POST, PATCH, DELETE | writes; some call a provider | Console, agent setup, curl |
| their read side | GET | none | same |
| `/api/oauth/:p/start` | GET | in-memory one-shot state | same |
| `/api/oauth/:p/callback` | GET | writes | navigation from the provider |
| `/api/ingest/:id` | POST | writes | phone app |
| `/healthz` | GET | none | probes |

Exempt: the callback (the one-shot `state` only `/start` mints, and the PKCE verifier), ingest (the per-connection secret, checked before the body), the probe (reads nothing). The bearer mirror keeps its bearer.

## The facts that decide

`Sec-Fetch-Site`, `Sec-Fetch-Dest`, `Origin` and `Host` are forbidden request headers: no page can set them.

1. `Sec-Fetch-Site` present: `same-origin` or `none` passes; anything else is refused.
2. `Origin` present: `null` is refused; else its host and port must equal those of `Host` (case, trailing dot, brackets, default port normalized; the loopback names are one machine on one port).
3. Neither present: passes, as today.

The listener applies this first, before any route, file or 404 answers. A Console GET is exempt, but a Console document that another site loads into a frame or embed is refused, and every response carries `X-Frame-Options: DENY` and `frame-ancestors 'none'`: a framed Console's own requests are same-origin.

A body is parsed only when it declares `application/json`, which a page cannot send without a preflight; none is approved.

Step 2 alone holds where a browser always sends `Origin` on a cross-site POST: Chrome and Safari from the start, Firefox 70, Edge 79 (MDN browser-compat-data). `Sec-Fetch-Site`: Chrome 76, Firefox 90, Safari 16.4.

## What a browser sends (headless Chrome, local probe)

- Console on `localhost` or `127.0.0.1`: POST has `Origin` = page origin and `Sec-Fetch-Site: same-origin`; GET has no `Origin`.
- Plain-http name from `REST_ALLOWED_HOSTS`: no `Sec-Fetch-*`; POST `Origin` matches `Host`. Step 2 is load-bearing.
- Another port: `same-site`. Another name: `cross-site`. Sandboxed frame: `Origin: null`. Typeless Blob: no `Content-Type`.
- Page on `localhost:P` calling `127.0.0.1:P`: `cross-site`, JSON preflighted; never works without CORS.

Firefox would not start here; the Fetch standard stands in.

## Proxies

Forwards `Host` with its port (Caddy; nginx with `$http_host`, not `$host`): works when the name is in `REST_ALLOWED_HOSTS`. `tailscale serve` forwards the tailnet name, which is never listed (ADR 0024), so it never reaches the Console. Rewrites `Host` (nginx default): writes are refused; the refusal says so.

## Where the plan is wrong or not reachable

- "Page on one loopback name, request to the other" is unreachable in a current browser; the alias rule serves older clients.
- `POST /api/onboard/google` is not on `main`; the gate covers it on merge.
- Plaid has no inbound callback.
- `/start` writes in-memory state. A POST would break the agent setup contract; it stays a guarded GET.
- `curl -d` with no type header now gets 415; the docs say so.
- The plan missed framing; review found it, and the plan now requires it.

No requirement is wrong. Build.
