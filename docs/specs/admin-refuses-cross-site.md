# The admin API refuses requests that another website makes

## The problem

Postern's admin routes have no sign-in. They trust whoever can reach the port: the Console on the same machine, a command line, the person's agent during setup. One check guards them: the `Host` header must name the local machine. That check stops one attack (a foreign website that points its own name at the local machine).

It does not stop the simpler attack. Any web page that the person opens in a browser on the same machine can send a request straight to `http://127.0.0.1:<port>/api/…`. The browser sets `Host` to the local machine, so the check passes. The page cannot read the answer, because Postern sends no cross-origin permission. It does not need to: the request has already been carried out.

A browser sends such a request with no question to the server when it is a "simple" one: a `POST` whose body is declared as plain text or as a form. Postern reads the body as JSON whatever the declared type.

## The evidence

A security review of the Google work sent this through the real application: `POST /api/onboard/google`, `Content-Type: text/plain`, `Origin: https://evil.example`, `Sec-Fetch-Site: cross-site`, a JSON text as body. Answer: `201`, three connectors created. Nothing in `src/rest/` reads `Origin` or `Sec-Fetch-Site`, and `readJson` in `src/rest/router.ts` ignores the content type.

What a hostile page can do today, without reading any answer:

- Connect a source that the attacker controls (their own mail account, their own calendar, a Home Assistant address they run). The person's agent then reads the attacker's text as the person's own data. For an agent, that is an instruction channel.
- Add calendar and contacts to a stored Google password ("use the stored password"), which widens what Postern reads with no action by the person.
- Create agents and keys (it cannot read the key), and call any other route that needs only a `POST` or a `GET`.

Some browsers now ask the person before a public page may reach a local address. That is a help, not a guard: it differs by browser and version, and a self-hoster may run the Console behind another local name.

## What must be true

- A request that a browser made on behalf of another site is refused on every route that has no bearer check, before the body is read and before any handler runs. Nothing is written, no request goes to a provider, no secret is sealed.
- "Another site" is decided from what the browser itself states and a page cannot forge. Say exactly which facts are used and why each cannot be set by a page.
- A body is treated as JSON only when the request says it is JSON. A request that declares another type is refused on a route that expects JSON.
- The Console keeps working, on every address a person can reach it by: the loopback names, a host name allowed through `REST_ALLOWED_HOSTS`, and behind a local reverse proxy or `tailscale serve`, where the name the browser used and the name Postern sees can differ. Prove each, or say which is not supported and what the person must set.
- Clients that are not browsers keep working with no change: `curl`, the agent-led setup in `setup-with-your-agent.md`, scripts. They send no `Origin`. Read that document's requests and make sure each still passes.
- Routes that a provider's website must reach by design keep working: the OAuth callback (a navigation from Google or Microsoft), the push-ingest endpoint, the health probe. For each, say why it is safe: what binds the request to something the person started. (The design check found that Plaid has no inbound callback, and that the MCP edge and its OAuth bridge are a separate server with their own guards: a bearer, and for the bridge a pasted key, a single-use token and frame refusal. They are named in the design note and are not changed here.)
- No route changes state on a `GET`, apart from those callbacks. List every `GET` route and show it.
- The check covers a route that is added later, with no action by its author. A test walks the router's own table and fails when a route with no bearer check accepts a cross-site request.
- The refusal says what happened in words a person can act on, and it is the same for every route, so that it tells a page nothing about what exists.
- The Console cannot be shown inside another site's page. A hostile page that frames the Console and gets one click from the person is the same attack by another road: the framed Console's own requests are same-origin, so the guard lets them through. A review did it against the real build: an invisible frame over "Click anywhere", one click on "Sync now", and a provider read started. Every response that can carry the Console says that it must not be framed, in the two ways browsers honour.

## What binds

- The admin routes stay without sign-in. This plan does not add accounts, tokens or cookies. It closes the browser path only. A program on the same machine can still call the API, as today.
- No CORS headers are added. `src/rest/router.ts` records why compression is safe only while no route permits cross-origin reads.
- The bearer-gated read mirror and the MCP edge are separate and are not changed.
- The working notes say "the loopback `Host` allowlist is the only authz on the admin/OAuth/Plaid routes". After this change that sentence is still true about authorization and must gain the new guard. ADR 0044 records the rule.

## Known limits, recorded and not closed here

- A Console that is reached by a plain-http name from `REST_ALLOWED_HOSTS` (not loopback): browsers send neither `Origin` nor `Sec-Fetch-*` on some plain-http requests to such a name, so a guarded `GET` can still be started by a page. Reads only; a page cannot read the answer. The documents say to serve a named Console over https.
- A navigation that the browser itself started (a bookmark, a link opened from another app) is marked as "no site". It reaches `GET` routes only.
- A reverse proxy must forward the original `Host`, with its port. The refusal text and the documents say so.

## Traps

- `Origin: null` is sent by sandboxed frames, by `data:` pages and after some redirects. It is another site.
- A form that posts by navigation sends `Origin` too. A top-level navigation by `GET` sends none in some browsers.
- `Sec-Fetch-Site` is missing in old browsers and in every non-browser client. Missing is not proof of same site, and it is not proof of cross site.
- `same-site` is not `same-origin`: another port on `localhost` is another program.
- A host name compare must not be a suffix or substring compare, and must handle the port, upper case, a trailing dot, the IPv6 bracket form and `localhost` against `127.0.0.1` (the Console opened at one and the API called at the other is the same person).
- The Console's own requests: check what its `fetch` calls send today (`apps/web`), and what the built bundle does behind a proxy that rewrites `Host`.
- A test that sends a foreign `Origin` to one route proves one route. The signature defect of this repository is a test that cannot fail: run the mutation for every property.
- A refusal that happens after the body was read has already let a large body in, and a refusal after the handler started may have sealed a secret.

## Order of work

One pull request. First a short design note (`admin-refuses-cross-site.design.md`, under 500 words): the full list of routes with no bearer check and how each is reached by its real clients, which browser facts decide, and anything in this plan that is wrong. If a requirement is wrong, stop and report. If not, build.
