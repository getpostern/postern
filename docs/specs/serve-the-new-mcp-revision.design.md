<!-- SPDX-License-Identifier: Apache-2.0 -->

# Design note: one `/mcp` edge, two protocol eras

This note settles what the plan (`docs/specs/serve-the-new-mcp-revision.md`) left open, before any build. It binds together with the plan and ADR 0045. Words used here: the **legacy era** is every revision before `2026-07-28` (a session opened by `initialize`); the **modern era** is `2026-07-28` (no session; each request carries an **envelope claim**, the `_meta` key `io.modelcontextprotocol/protocolVersion`). The **session edge** is today's code. The **stateless edge** is the new one.

All experiments ran in a separate scratch project (not committed): `@modelcontextprotocol/server` 2.6.0, `@modelcontextprotocol/node` 2.1.3, `@modelcontextprotocol/client` 2.6.0, `@modelcontextprotocol/sdk` 1.32.2 (the version locked today), zod 4.6.7, Node 23 on a development machine, loopback only. Script names below are files in that project. "server", "core", "node", "client" and "sdk" in a citation mean that package's installed folder.

## 1. Facts settled

| Question | Answer | How it was settled |
|---|---|---|
| Which legacy revisions does 2.x accept? | `2024-10-07`, `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`: the same list as 1.32.2. `2025-03-26` is in it, and so are the two revisions published after it and before `2026-07-28` (`2025-06-18`, `2025-11-25`). The server echoes the revision asked for. | core `dist/schemas-BYQFHtSy.mjs:4-12`; server `dist/mcp-BsZdsxbD.mjs:976-981`; `old-clients.mjs`: `"2024-10-07":"200 -> 2024-10-07"` … `"2025-11-25":"200 -> 2025-11-25"` |
| A revision not in the list? | `initialize` still answers 200 and proposes `2025-11-25`; the client goes on or closes, as with 1.x. A later request with an unsupported `MCP-Protocol-Version` header gets 400. | `old-clients.mjs`: `"2025-01-01":"200 -> 2025-11-25","2026-07-28":"200 -> 2025-11-25"` (the last one sent without an envelope); server `dist/index.mjs:753-758` |
| Does a 1.x client work against a 2.x sessionful server over HTTP? | Yes, with both adapters: `initialize`, `tools/list` (8 tools), a tool call, the standing `GET` stream, `DELETE`, and refusal after `DELETE`. Wire: SSE with `event: message` framing, the session header, 202 for a notification, `GET` 200 `text/event-stream`, `DELETE` 200, no `Content-Encoding` with gzip offered. | `old-clients.mjs mcpnode` and `hono`: `edge saw: ["POST sid=no -> legacy","POST sid=yes -> legacy","GET sid=yes -> legacy",…]`, `raw tools/call: {"status":200,"ct":"text/event-stream","ce":null,"startsWith":"event: message\ndata: {"}` |
| And in memory? | Yes, over a 1.x pair and over a 2.x pair: `tools: 8`, call served. | `old-clients.mjs`: `1.x client in memory over 2.x pair: {"tools":8,"call":"rid=2 sid=none","isError":false}` |
| Is the legacy wire otherwise the same? | `initialize`, a tool call, a thrown tool error (`isError: true`), an unknown argument and an unknown method answer the same. Three things differ: each tool's `$schema` and the missing `execution` field; an unknown tool name is now a JSON-RPC error `-32602` (1.x: a result with `isError`); argument-validation text changes (for example, it loses its `MCP error -32602:` prefix). | `wire-diff.mjs` (a 1.x and a 2.x server side by side, raw HTTP) |
| Where does a 2.x test client come from? | `@modelcontextprotocol/client` 2.6.0, Apache-2.0; its dependencies are core (Apache-2.0), `@opentelemetry/api` (Apache-2.0), zod, jose, cross-spawn, eventsource, eventsource-parser, pkce-challenge (MIT). Its default is the legacy sequence (client `dist/extension-5PuVK59J.d.mts:313`). Pinned to `2026-07-28`, and in `auto`, it opened a modern conversation through the routing of section 2: three modern requests, 8 tools, the call served as the bearer's agent. Without a bearer it reports the 401. | `old-clients.mjs`: `edgeSaw: ["POST sid=no -> modern",…]`; `Version negotiation failed: the server requires authorization (HTTP 401)` |
| Do the declarations compile here? | Yes. A probe that uses the server, node adapter, hono listener, client, stdio and the project's zod helpers compiles with the project's compiler options under TypeScript 5.9.3 (locked) and 5.7.2 (range floor). With `skipLibCheck` off, the only error is in hono's own websocket types. A 1.x field name on the typed context fails to compile. | `tsc`: `5.9.3 skipLibCheck=true exit=0 errors=0`, `5.7.2 … exit=0`; `CloseEvent` (hono); `TS2339: Property 'requestId' does not exist on type 'ServerContext'` |
| Licences of the production tree after the move | 134 packages become 53. Added: server 2.6.0, core 2.6.0, node 2.1.3, `@opentelemetry/api` 1.9.1, all Apache-2.0. Kept: `@hono/node-server` 2.1.13 and `hono` 4.13.27 (MIT, locked today), zod. 85 leave. Bundled inside the server's `dist` (not separate packages): ajv, ajv-formats, `@cfworker/json-schema`, fast-deep-equal, json-schema-traverse, content-type (MIT), fast-uri (BSD-3-Clause); the server's LICENSE does not carry their notices. No GPL, AGPL or SSPL anywhere. | lock-only resolution of the project's own `package.json` in the scratch project; the `license` field of every entry; `//#region` paths in server `dist/*.mjs` |
| stdio when stdin ends at once | The 2.x transport closes itself within 5 ms (stdin ignored, or a pipe closed at once). 1.x never does. `server.close()` afterwards resolves, and so does a second one; so does `serveStdio`'s `close()`. The process stays up while other handles exist. A 1.x client is served by both `connect` and `serveStdio`; a modern client only by `serveStdio`. | `stdio-run.mjs`: `transport-2x … onclose at +5 ms`, `transport-1x … onclose at +405 ms` (our own close); `server.close() resolved`, `second server.close() resolved`; `the server did not offer pinned protocol version 2026-07-28 via server/discover` |
| Cost of one server with eight tools | 0.010 ms median (p95 0.017, n=3000); 1.x: 0.038 ms. A whole in-process stateless `tools/call` (factory and dispatch): 0.10 ms (p95 0.30); `tools/list`: 0.18 ms. A session-edge tool call: 0.047 ms on 2.x, 0.042 ms on 1.x today. | `bench-build.mjs`, `bench-session-1x.mjs` |
| The handler context | `ctx.sessionId` (server `dist/index-Bw6eohQt.d.mts:1910`), `ctx.mcpReq.id`, the JSON-RPC id (`:1918`), `ctx.http.authInfo` (`:2008`). `authInfo` is pass-through only, never read from headers (server `dist/createMcpHandler-CUuLaePG.d.mts:241-250`). `ctx.http.req` holds the raw request, headers included. 1.x `extra.requestId` is gone. | Run: session edge `sessionId` set, `requestId: 2`, no `authInfo`, `legacyRequestId: null`; stateless edge `sessionId` undefined, `requestId` set, `authInfo` = the object we passed |
| Is the request id unique per call? | No, on either edge: it is the id the client chose. Two stateless calls that both use id 11 are seen as `[11,11]`. Across two sessions it repeats today too, because each client numbers its own requests. | `old-clients.mjs`: `request ids seen: [11,11]`; the first tool call of every 1.x session in the runs had id 2 |
| Is the event stream buffered or compressed? | No. A tool sends one progress event, waits 500 ms, then answers: the first byte arrives in 4 to 15 ms and the end at 507 to 519 ms, on both edges and both adapters, with no `Content-Encoding`. The existing pin is `src/mcp/http.test.ts:982-1080`. | `stream-timing.mjs` |
| State the modern handler keeps | One open SSE stream per `subscriptions/listen`, up to `maxSubscriptions` (default 1024, server `dist/listenRouter-CksYYEMh.mjs:128,168`). They outlive a revoke. Tools advertise `listChanged: true` unless told otherwise (server `dist/mcp-BsZdsxbD.mjs:1400`). With `tools.listChanged: false` on modern instances, a listen is acknowledged with no notifications and closed in 1 ms. The legacy `initialize` advertises `{"tools":{"listChanged":true}}` on 1.x and 2.x alike. | `listen-probe.mjs`: ninth listen with a cap of 8 → `Subscription limit reached`, tools/list after revoke → 401; `listen-off.mjs` |

The published input schema of `get_changes`, from the same zod schema (`schema-dump.mjs`):

| 1.x (draft-07) | 2.x (draft 2020-12) |
|---|---|
| `{"type":"object","properties":{"cursor":{"type":["string","null"]},"since":{"type":"string"},"sectors":{"type":"array","items":{"type":"string"}},"kinds":{"type":"array","items":{"type":"string","enum":["appeared","changed","removed","returned","replaced"]}},"limit":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991},"includeCurrent":{"type":"boolean"}},"$schema":"http://json-schema.org/draft-07/schema#","additionalProperties":false}` | `{"type":"object","properties":{"cursor":{"type":["string","null"]},"since":{"type":"string"},"sectors":{"type":"array","items":{"type":"string"}},"kinds":{"type":"array","items":{"type":"string","enum":["appeared","changed","removed","returned","replaced"]}},"limit":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991},"includeCurrent":{"type":"boolean"}},"$schema":"https://json-schema.org/draft/2020-12/schema","additionalProperties":false}` |

Only the `$schema` value differs. The same holds for `query` and the other six tools: every `additionalProperties: false` stays, `where` stays an open map, and no `propertyNames` appears. Every keyword used means the same in both drafts. The risk left is a hosted client that refuses the 2020-12 `$schema` value itself (section 7).

**The Node adapter.** Recommended: `@modelcontextprotocol/node` 2.1.3. It is Apache-2.0 and pulls only `@hono/node-server` 2.1.13 and `hono` 4.13.27 (MIT), both locked today as 1.x dependencies. Neither it nor `@hono/node-server` holds any compression code (a search for zlib, gzip and compress finds only a websocket option). Its session transport is the conversion that 1.x uses today, `getRequestListener` from `@hono/node-server` over the web-standard transport (node `dist/index.mjs:147-153,238-239`; sdk 1.32.2 `dist/esm/server/streamableHttp.js:9-10,52-57`), behind the same `handleRequest(req, res, parsedBody)` call. So the session edge's bytes come from the same code as today. Its `toNodeHandler` (node `dist/index.mjs:294-337`) serves the modern handler with backpressure and with abort when the client goes away, and copies the response headers as given. It ships from the same project as the server and declares it as a peer (`^2.6.0`). Rejected: `@hono/node-server` alone (it works the same and is one package fewer, but Postern then owns the wrapping, and its peer range admits `hono` 5: a fresh install resolved `hono@5.0.3`); Postern's own conversion (no new package, but streaming, backpressure and abort become Postern's code, the trap the plan names).

## 2. The routing

(Corrected after the security review of pull request 2: the bearer is now checked before the package's predicate runs. Section 12 states the order as built.)

Order, for every request: the bridge routes, then the 404 for any path that is not `/mcp`, both as today (`src/mcp/http.ts:384-402`). For a `POST`, Postern reads the body with its own 4 MiB cap (`:101-115`); a body over the cap or not JSON gets today's answer (500, `:443-446`) before any era is decided. Then the era is decided by the package's own predicate, `isLegacyRequest`, given the parsed body (server `dist/index.mjs:1132-1136`). It is the same code that `createMcpHandler` uses to route, so the two can never disagree. Legacy goes to today's code path, unchanged. Everything else goes to the stateless edge: Postern checks the bearer first, and only then hands the request to `createMcpHandler(factory, { legacy: "reject" })`, which can never serve a legacy request.

| Request | Era | Who answers |
|---|---|---|
| `GET` or `DELETE`, any headers (server `dist/src-Bhyim4Xz.mjs:5400`) | legacy | session edge as today: a known session id, else 400 (`GET`) or 404 (`DELETE`) |
| `POST`, empty body | legacy | session edge: 400 without a known session |
| `POST`, over 4 MiB or not JSON | before the era | 500, as today |
| `POST initialize`, no envelope, with or without a session header | legacy | as today: a known session id goes to its transport; otherwise bearer, then a new session |
| `POST` with an envelope claim (request or notification), with or without a session header | modern | bearer on this request; the session header is ignored |
| `POST` with a modern `MCP-Protocol-Version` header but no claim, `initialize` with a modern header, a malformed envelope, a header that disagrees with the body | modern (the package's rejection) | 401 without a valid bearer, else the package's 400 |
| `POST` claim-less request or notification, a posted response, a batch with no claim | legacy | session edge (400 without a known session) |
| `POST` batch with any element carrying a claim | modern (rejection) | 401 or 400; no element is served |
| `POST` JSON that is not JSON-RPC (e.g. `{}`) | modern (rejection) | 401 or 400. Today: 400 with no bearer check. This is the one changed answer; no client of an older revision sends it. |

**Lying about the era gains nothing.** A request that claims the modern era to skip the session guards lands on an edge that checks its bearer on that very request: revocation, expiry and default deny hold by construction, the session header it carries is ignored, and there is no per-client state for a cap to bound. Seen: a modern claim with a refused bearer and a session header got 401 with the challenge. A request that claims the legacy era to skip per-request authorization lands on the session edge: without a known session id only `initialize` is served, and it checks the bearer; with one, it runs under the context bound at `initialize`, which the operator-verb sweep evicts and the resolver checks for expiry on every call, as today. A session id is 122 random bits and is never logged. A claim that names a revision the edge does not serve gets the package's 400 after the bearer check.

## 3. The guard table

| # | Guard of the session edge | Where on `main` | On the stateless edge | Test, session edge | Test, stateless edge |
|---|---|---|---|---|---|
| 1 | Bridge routes first; other paths 404 | `http.ts:389-402` | Unchanged: the era is decided inside `/mcp` only | `http.test.ts:746-822,878` | the same cells (no change) |
| 2 | Body cap 4 MiB | `http.ts:19,101-115` | The same reader runs before the era is known (the package does not re-read a body it is handed) | none today | new, one cell per era |
| 3 | Malformed body answered, never parsed further | `http.ts:114,443-446` | The same, before the era is known | none today | new |
| 4 | Bearer before any tool; 401 | `http.ts:288-317`, `bearer.ts:166-182` | Bearer on every request, with the same `authorize()`, before the package sees the request | `http.test.ts:79-92` | new: no, refused, valid bearer per request |
| 5 | Bridge tokens only while this process serves the bridge | `bearer.ts:177` | The same `authorize()` | `oauth-bridge.db.test.ts:884` | add a stateless cell to it |
| 6 | Default deny: no bound context, no data | `bearer.ts:212-220` | The resolver reads only the `authInfo` Postern built after its check; absent means deny. It never reads headers, `_meta`, `requestState` or `ctx.http.req`. | `bearer.test.ts:140` | new |
| 7 | Grants as they are now | cached at `initialize`, cleared by the sweep (`bearer.ts:121-137`) | Read on each request | `http.test.ts:199` | new: a narrowed grant applies on the next request |
| 8 | Revocation reaches live clients; a closed edge leaves the registry | sweep and transport close (`bearer.ts:121-137`, `http.ts:160-169,461-462`) | Needs none: the next request reads `revoked_at` again (`resolve.ts:61`, `oauth-bridge.ts:930`). A request already running finishes, as on the session edge. Nothing is registered. | `http.test.ts:173,279`; `oauth-bridge.db.test.ts:775` | new: revoke between two requests |
| 9 | Fence against a bind that races a revoke | `bearer.ts:93-100,184-196`; `http.ts:297,344-349,372` | Needs none: nothing is bound. The window is one request, as on the REST mirror. | `http.test.ts:219`; `bearer.test.ts:217-255` | none (nothing to bind) |
| 10 | Expiry in the middle of a session | `bearer.ts:224-226` | Checked at each lookup (`resolve.ts:62-63`; bridge: the earlier of token and grant expiry), and the same per-call check in the resolver | `http.test.ts:142` | new |
| 11 | Session cap 512, 503 refusal | `http.ts:55,319-327` | Needs none: no per-client state (row 13). Memory per request is bounded as on the session edge (row 2). | `http.test.ts:303` | new: many requests leave no entry behind |
| 12 | Reclaim of the most idle session, recency stamp | `http.ts:263-286,421-425` | Needs none: no sessions | `http.test.ts:353-705` | none |
| 13 | Not named in the plan: open listen streams | none today | The package holds up to 1024 `subscriptions/listen` streams, which outlive a revoke. Modern instances advertise `tools.listChanged: false` (Postern's tool list never changes), so a listen is acknowledged and closed at once. | none | new: a listen returns and closes |
| 14 | Capacity lines, closed grammar, nothing a client chose | `http.ts:238-246` | No capacity events. The revision counts (ADR 0045 point 6) obey the same rule: a closed set of keys, with every unknown revision counted as one "other" key, because revision strings are chosen by the client and an open map would grow without bound. | `http.test.ts:552` | new: the count line's grammar |
| 15 | Audit of allow, deny and error per call, never awaited | `server.ts:102-164` | The same `withEdge` for both eras: one implementation | `server.test.ts:74-131,541-560` | new: one stateless call, one row, with Postern's identity |
| 16 | One request id for the row and the action | `server.ts:79-82,117,417-421` | `ctx.mcpReq.id` on both eras | `server.test.ts:211-224` | the same cell through the stateless path |
| 17 | Denied `initialize` audited, 30 per minute plus one coalesced line; anonymous probes silent with the bridge off | `http.ts:183-225` | The same rule and shape, with its own counter: a shared one would let a flood on one era hide the other's denials. A denied stateless request needs its own value in the audit `tool` vocabulary (`src/audit/index.ts:26-42`; the column is free text, `db/schema.sql:132`). | `http.test.ts:764,903,924,967` | new, including independence from the `initialize` counter |
| 18 | 401 with the RFC 9728 challenge when the bridge is on; none when off | `http.ts:304-313` | The same header, the same envelope, built in one place | `http.test.ts:758,859` | new; a 2.x client saw the 401 (section 1) |
| 19 | Unknown session: 400; `DELETE` of one: 404 | `http.ts:407-418,431-442` | Needs none: a session header is ignored | `http.test.ts:593` | new: a stranger's session id changes nothing |
| 20 | Not named in the plan: the session id is a credential | `http.ts:343`; never logged, `:231-237` | Not minted and not honoured | covered by rows 4 and 19 | the lie cells of section 2 |
| 21 | Internal errors never reach the wire | `http.ts:443-446` | Two answers, neither with the failure's text (corrected after review): Postern's catch answers `-32603 "Internal error"` for a failure before the package is reached; a failure inside the package's handler gets the package's own `-32603 "Internal server error"` | none today | new: both pinned |
| 22 | No compression; SSE framing `event: message` | `http.ts:76-94,336-341` | Answers stream as SSE from dispatch (`responseMode: "sse"`, corrected after review: long calls send keep-alive comments), never compressed | `http.test.ts:982-1080` | new: a modern call with gzip offered |
| 23 | Not named in the plan: `Content-Type` must be JSON on `POST` (415) | inside the 1.x transport | `createMcpHandler` checks it itself (server `dist/index.mjs:1329`) | none today | new |

## 4. Per-request authorization on the stateless edge

The resolver is the MCP edge's own `authorize()` (`bearer.ts:166-182`): static keys and bridge tokens, one database read per request, no cache. Measured with a throwaway probe test through `npm run test:db:file` (Postgres 16, 1000 sequential calls each; the probe was deleted): `select 1` 0.35 ms median; a valid static key 0.44 ms (p95 0.73); an unknown key 0.45 ms (p95 0.77); a missing bearer 0.006 ms (no database); an unknown `pcgat_` token with the bridge on 0.95 ms (p95 1.46), because it reads the bridge table and then the static keys.

So a stateless tool call costs about 0.5 ms more than a session call, almost all of it the database round trip: about 4% of a 12 ms core read and about a quarter of a 2 ms one. The proposal is no cache now, as ADR 0045 decides. If the production number matters, the only cache that keeps revocation instant is one that the operator-verb sweep clears in the same process; weigh it then, with a measurement.

The denied path. A missing bearer costs no database read, answers 401 with the challenge, and is audited only with the bridge on (today's rule). A refused bearer costs one read (two for `pcgat_` while the bridge is on), exactly what a refused `initialize` costs today (`http.ts:300`), so the new edge adds no amplification. Denials go through the throttle of row 17, so the audit rows per window stay at the cap plus one, whatever the flood. Reads share the pool (`src/db.ts`, max 10); 200 concurrent unknown-key reads drained in 27 ms wall. No limiter is keyed on the caller: behind a public tunnel every caller has one address (ADR 0035 D3 item 1), so it would throttle the owner with the attacker. No counter of failures per key: that is the lever for locking out a real key. This is the choice already made for `resolveBridgeToken` (`oauth-bridge.ts:914-915`).

## 5. What changes in each file

- `package.json`, `package-lock.json`: add the server and node packages to production and the 2.x client to development; move the 1.x package to development, where it stays only as the old-client proof. Pin exactly: the package line is young and moves fast.
- `THIRD-PARTY-NOTICES.md`: the new count, the four new packages, and the notices of the code bundled inside the server package (section 1).
- `src/mcp/server.ts`: the import; the handler's second argument typed as the package's `ServerContext` instead of `unknown`, so a moved field fails `typecheck`; the request id from `ctx.mcpReq.id`; modern instances advertise `tools.listChanged: false`.
- `src/mcp/bearer.ts`: the session resolver keeps its meaning (`ctx.sessionId` kept its name), and its "once per session on purpose" comment now speaks for the session edge only. (Corrected after review: the stateless resolver is not here. It is `createStatelessResolver` in `src/mcp/http.ts`, given nothing but Postern's own identity map, so it cannot reach the session resolver.)
- `src/mcp/http.ts`: first the transport class and the `isInitializeRequest` import; then the era routing, the stateless leg, its denial audit and throttle, the shared challenge, and the revision counts.
- `src/index.ts`: first the 2.x stdio transport with `connect`; then `serveStdio` with a factory that injects `resolveLocal()`, so a modern stdio client can open. Shutdown's `close()` is safe after the transport closed itself.
- `src/core/actions.ts:66-68`: the comment names the 1.x package; the value it cites is 60000 in 2.x too.
- No change: `src/core/`, `src/rest/`, the bridge's routes, the database. (Corrected after review: `src/auth/resolve.ts` changes one comment, which said the context is resolved once per session.)
- Tests that change only in how they reach the server: `src/mcp/http.test.ts:9,632` (the transport class that is spied on) and `src/index.boot.test.ts:70-72` (the mocked stdio module; later the `serveStdio` shape). `server.test.ts`, `server.fetch-live.test.ts`, `oauth-bridge.db.test.ts`, `bearer.test.ts` and `src/core/changes.db.test.ts` keep their 1.x clients unchanged, and so they become the proof that old clients do not notice.

## 6. Pull requests

1. **The move, no new feature.** The package swap, the files above in their first form, the notices. Proves: every existing test green with only the edits listed in section 5; the 1.x client over HTTP and in memory; a tool-list dump before and after that differs only in `$schema` and `execution`; new cells that pin the two changed error shapes; the session-edge cost before and after. Its report lists the visible changes: the schema draft, the `execution` field, the two error shapes, and the stdio transport closing at end-of-file.
2. **The stateless edge.** The routing, per-request authorization, rows 2 to 23 of section 3, `listChanged: false` on modern instances, `serveStdio`, the revision counts, and the costs recorded. Proves: the stateless test of each row; a 2.x client over HTTP (pinned and `auto`) and over stdio; the routing table and each lie as cells; the bound on denial rows under a flood.

## 7. What is not settled

- Whether each hosted client accepts the 2020-12 `$schema` value. Settled by one live connection of each to a branch build. Fallback: leave `$schema` out; the rest of each schema reads the same in both drafts.
- Which revisions real clients send. Settled by the counts on a live edge for some days.
- The lookup cost on the production box, and on Node 22 (the numbers above are from a development machine on Node 23). Settled by a duration line around the stateless edge's bearer check.
- A 2.x client completing the whole OAuth flow through the bridge on the stateless edge. The 401 is proven; the flow needs a database test with the bridge on and a 2.x client's auth provider.
- Whether a modern hosted client expects a `subscriptions/listen` stream to stay open. With `listChanged: false` it is closed at once; a client that then reconnects in a loop would show in the counts.

## 8. Where the plan is wrong

- **"The same resolver as the REST mirror"** (ADR 0045 decision 3). The mirror resolves static keys only (`src/rest/mirror.ts:80-82` calls `resolveBearer`). The MCP edge's `authorize()` also accepts bridge tokens (`bearer.ts:177-181`). With the mirror's resolver, every request from a new client that connected through the OAuth bridge would be refused. Use `authorize()`; it reads the database on every call, so the ADR's "no cache" still holds. The ADR's wording should change at merge.
- **"The same error shapes"** for old clients. Two change under 2.x (section 1, `wire-diff.mjs`): an unknown tool name becomes a JSON-RPC error, and argument-validation text changes. No existing test pins either. A valid call to the eight tools is not affected. Accept both and pin the new shapes; keeping the old ones would mean overriding the package's `tools/call`, which the thin-adapter rule forbids.
- **"One value per call" for the request id.** If it means unique, it is not true today: the id is the client's, and it repeats across sessions. On the stateless edge it can repeat within one agent's traffic. This note keeps today's meaning: the audit row and the action get the same value. A server-made id would be a separate, small decision.
- **The traps miss the listen streams** (row 13). With the package's defaults the stateless edge is not stateless.

## 9. Measured for pull request 1 (the move)

All on a development machine under heavy load from other work (load average 30 to 80), so each comparison interleaves the two builds: the old source on the same installed packages, and the branch.

- **The published list.** A raw dump of `initialize` and `tools/list` from `buildServer`, old and new: `initialize` is identical (revision echo, `{"tools":{"listChanged":true}}`, server name, instructions), and so are every name, description and schema body. Each of the eight tools differs in exactly two places: `inputSchema.$schema` (`http://json-schema.org/draft-07/schema#` became `https://json-schema.org/draft/2020-12/schema`) and `execution` (`{"taskSupport":"forbidden"}` became absent; the 1.x types say "If not present, defaults to forbidden"). Exactly today's list is not reachable through the public API: the 2.x `registerTool` takes no `execution`, and the package asks each schema for draft 2020-12 (a schema object that answers draft-07 anyway does reproduce the old `$schema` line, by disobeying the dialect it is asked for). So the 2020-12 form is kept and pinned against a stored copy (`src/mcp/published-tools.json`). If a hosted client is ever seen to refuse it, that schema wrapper is the known fallback for the `$schema` line.
- **Odd requests, same answers.** Over 5 MiB: 500 or a reset socket, never parsed. Not JSON: 500. `text/plain`: 415, at `initialize` and on a session. An internal error: the bare 500 envelope. Every answer is byte-identical before and after.
- **A request that claims `2026-07-28`, before the stateless edge exists.** Without a session, with or without a bearer: 400 `Missing or invalid Mcp-Session-Id`, before and after, with no bearer lookup. On an open session with the modern header: 400 `Unsupported protocol version`, before and after. A 2.x client pinned to `2026-07-28` fails to connect; one in `auto` mode falls back to a session and works.
- **The session edge's cost.** A tool call over HTTP on an open session, median of 3000 with core mocked, five interleaved runs: 0.18 to 0.35 ms with 1.x (median of runs 0.24), 0.18 to 0.33 ms with 2.x (median of runs 0.29). The same within noise.
- **Cold start.** The module load of `dist/index.js` (everything the process imports; the boot itself needs a database), median of 25 fresh processes, three interleaved rounds: 213, 212 and 238 ms with 1.x; 217, 383 and 246 ms with 2.x. The calm rounds differ by 5 to 8 ms.
- **The production tree.** 134 packages become 53.

## 10. After the review of pull request 1

- **Task metadata.** The 2025-11-25 schema says: "Task augmentation is subject to capability negotiation - receivers MUST declare support for task augmentation of specific request types in their capabilities" (sdk 1.32.2 `dist/esm/spec.types.d.ts:44-45`, `dist/esm/types.js:73-74`), and that a tool without `execution.taskSupport` is "forbidden": "Clients MUST NOT attempt to invoke the tool as a task" (`dist/esm/types.js:1218-1222`). The 2.x core keeps the field only as "2025-11-25 wire vocabulary with no SDK runtime" (core `dist/schemas-BH_QzZbf.d.mts:65-67`). Nothing says what a receiver that declared no support does with one. Postern declares no `tasks` capability, so it keeps the 1.x answer: `initialize`, `ping`, `tools/list` and `tools/call` with `params.task` answer -32603 `Server does not support task creation (required for <method>)` and nothing runs. It is done with the package's documented request middleware (`server.use`, server `dist/index-Bw6eohQt.d.mts:2355-2380`), which wraps the package's `tools/call` and does not replace it.
- **stdio at end of input.** The 2.x transport aborts what is in flight when its input ends. Postern's stdio edge now holds the end of the input back until every request it has read is answered on stdout, then lets the transport close as before. Pinned by a test that pipes `initialize`, `tools/list` and a slow `tools/call` and closes stdin at once.
- **A forgotten session is always closed.** A `DELETE` that the transport refuses (a bad `MCP-Protocol-Version` header) made the edge forget the session but left its transport and standing stream open (on `main` too). The edge now closes the transport on that path too. The mirror case stays: an authorized `initialize` that the transport then refuses (415, 406) can still reclaim one idle session at the cap. Avoiding it would mean either repeating the transport's own request checks before the cap (a second validator that can drift and refuse a valid client) or reclaiming from inside the transport's callback, where a refusal can no longer be answered. The cost is the class ADR 0037 already accepts: only an authenticated caller, one session idle for at least an hour, and it recovers by re-initializing.
- **Accepted wire differences for clients of older revisions**, each pinned by a test: (1) each tool's `$schema` is draft 2020-12, not draft-07; (2) each tool's `execution: {"taskSupport":"forbidden"}` is absent (same meaning); (3) a call to a tool that does not exist is a JSON-RPC error -32602 `Tool <name> not found`, not a tool result marked `isError`; (4) the text that explains a wrong argument changed (still a tool result marked `isError`); (5) a `tools/call` with no `params` or with `arguments: null` is -32602 `Invalid tools/call request: …`, not -32603; (6) a malformed `initialize` on an open session is -32602 `Invalid params for initialize: …`, not -32603; (7) a `params.task` that is not an object gets the task refusal instead of a -32603 validation dump; (8) on stdio the transport closes once the input ends and every request read has its answer.

## 12. The stateless edge as built

Rewritten after the security and correctness reviews of pull request 2. Where it and an earlier section disagree, this section is what the code does.

**Routing.** For a `POST`, the edge reads the body under its 4 MiB cap; a body over the cap or not JSON gets the 500 it always got, before any era is decided. Then the order is: a cheap look, the bearer, the package. The cheap look asks only whether the request could be modern: an `MCP-Protocol-Version` header that sorts at or after `2026-07-28` once spaces and tabs are stripped (the package's own `stripHttpOws`, so a non-breaking space is kept), or the envelope's protocol-version key present in `params._meta` of the message or of any element of a batch of at most 100. If it could be modern, the bearer is checked with the session edge's own `authorize()`, and only an authorized request goes further: a batch of more than 100 messages is refused (400, -32600) without being walked, then the package's own predicate (`isLegacyRequest`) decides, and a modern request goes to `createMcpHandler(factory, { legacy: "reject", responseMode: "sse" })`.

So no code of the package runs for a caller Postern has not authorized. A missing bearer costs no read; a refused one costs one read (two for a `pcgat_` token with the bridge on), what a refused `initialize` costs on `main`. A test counts the package's classifier and handler calls: zero for every anonymous and refused shape, and zero for a body with no modern sign.

The cheap look and the package cannot disagree in a way that skips a guard. Where the cheap look says no, the session edge answers, and it demands a known session id, or an `initialize` with a bearer, as on `main`. Where the cheap look says yes and the package says legacy, the session edge answers too; an `initialize` there reuses the bearer already checked (one read, not two). The reviewer's routing probe (65 shapes, 5 callers each) was run again on this branch and on `main`. On the branch, no anonymous or refused caller ran a tool, no row made more than one read, and no row answered 5xx. Four rows ran as another agent; each carried that agent's own session id, and each does the same on `main` (row 20).

`GET`, `DELETE` and an empty body are always legacy. The auth info handed to the package is built after the check: `{ token: "", clientId, scopes: [] }`. Its identity sits in a WeakMap keyed by that object, read only by `createStatelessResolver` in `http.ts`, which denies by default, checks expiry on each call, and cannot reach the session resolver. The seven accepted differences of the plan stay the whole list for a client of an older revision. Every session-edge test passes without an edit, except the cells that pull request 1 pinned as "refused until the stateless edge exists" (now served) and the `initialize` case below.

**The CPU an anonymous caller can spend** (the security reviewer's probe, run on this branch twice and on `main` once, the same machine, load average about 12; medians; no row makes a database read):

| Body (no bearer) | `main` | branch, run 1 / run 2 |
|---|---|---|
| A: 4 MiB batch of notifications, modern header | 400, 28.4 ms | 401, 22.1 / 22.0 ms |
| A0: the same body, no header | 400, 20.7 ms | 400, 23.1 / 24.1 ms |
| B: 4 MiB batch of result responses, modern header | 400, 19.8 ms | 401, 21.6 / 22.0 ms |
| C: 4 MiB batch of error responses, modern header | 400, 29.8 ms | 401, 24.3 / 24.9 ms |
| D: 4 MiB batch of requests, modern header | 400, 20.3 ms | 401, 18.6 / 17.0 ms |
| E: claimed request, 150,000 keys in `capabilities.experimental` (2.6 MB) | 400, 45.8 ms | 401, 40.2 / 37.1 ms |
| F: claimed request, 200,000 extra keys in `_meta` (2.3 MB) | 400, 94.4 ms | 401, 35.1 / 37.9 ms |
| H: legacy `initialize` with a 4 MiB name (control) | 401, 11.7 ms | 401, 10.3 / 9.9 ms |
| The owner's `initialize` under 4 anonymous loops of A | 43.0 ms (p95 64.9) | 46.4 / 47.8 ms (p95 59.2 / 58.8) |
| The same under 4 loops of A0 | 57.1 ms (p95 85.2) | 41.8 / 46.9 ms (p95 61.5 / 62.4) |
| The owner's `initialize`, idle | 0.8 ms | 0.5 / 0.5 ms |

What is left is the JSON parse, which `main` pays too. Before the rebuild the branch ran the package's classifier first, and an anonymous batch cost about ten times this.

**An `initialize` that names `2026-07-28` without the envelope** (reviewer note N5) still opens a legacy session, answered at `2025-11-25`. The revision has no `initialize`, so an `initialize` is a legacy client's opening, and the legacy rule proposes the newest legacy revision. The package's own predicate routes it the same way. Sent with a modern header, it is the stateless edge's to refuse (401, or 400 after the bearer; no session).

**Answers stream.** With `responseMode: "sse"` the package streams an answer from dispatch. The head goes out at once, a `: keepalive` comment every 15 s while the call runs, then the result; nothing is buffered or compressed. Measured on a raw socket, a tool call that takes 33 s: the head at 31 ms, keep-alive comments at 15.0 s and 30.0 s, the result at 33.0 s. The adapter leaves the head buffered until the first byte of the body, so Postern flushes a stream's head itself; a test fails without it. A protocol error the package finds before dispatch keeps its JSON answer and HTTP status. The package sets `Connection: keep-alive` on a stream; Postern removes it, so a client's `Connection: close` closes the socket when the stream ends. A short call is not slower (costs below).

**What the stateless edge answers by itself.** Postern registers the eight tools only. With no bearer, every method gets 401 and no read. With a bearer:

| Method | Answer |
|---|---|
| `server/discover` | `supportedVersions: ["2026-07-28"]`, `tools.listChanged: false`, the same instructions as `initialize` |
| `subscriptions/listen` | acknowledged with nothing to deliver, then closed at once |
| `tools/list`, `tools/call` | the eight tools, the same list as the session edge, inside the revision's envelope (`resultType`, server identity in `_meta`, and on the list `ttlMs: 0`, `cacheScope: "private"`) |
| `tools/call` with a name that is not one of the eight, `__proto__` and `constructor` included | -32602 "Tool <name> not found", on both edges (a middleware answers it before the package looks the name up) |
| a tool that throws an error Postern did not expect | a result with `isError: true` and the error's message only, no stack and no file path; the same as on `main`, on both edges |
| `ping`, `initialize`, `resources/*` lists, `prompts/list`, `completion/complete`, `logging/setLevel`, `tasks/list`, any unknown method | -32601, HTTP 404 |
| `resources/read`, `prompts/get`, `tasks/get` without their `Mcp-Name` header | -32020, HTTP 400 |
| a notification | 202 |

**stdio.** It is served by `serveStdio` through Postern's own streams, so a client of an older revision gets byte-identical answers to pull request 1, including the reviewer's odd-order sequence and "every request read before the end of input is answered". A 2026-07-28 client opens with `server/discover`. One difference from HTTP: on stdio, a 2026-07-28 connection keeps each acknowledged `subscriptions/listen` until the connection ends, even with nothing to deliver. The package's stdio entry answers a listen before any middleware, so Postern cannot close it. Measured cap: 1024 listens per connection; the 1025th gets -32603 "Subscription limit reached". Such a listen belongs to one local connection and is the operator's own (no revoke applies). The end of input does not wait for a listen.

**Revision counts.** One unit: served requests. A session's requests, its `initialize` included, count under the revision negotiated at that `initialize` (the requested revision when the edge serves it, else `2025-11-25`). A stateless request counts under the revision it claims. Only an authorized request that is served counts; an `initialize` refused with 503 at the session cap does not. Sessions opened is a separate figure. The keys are fixed: the five legacy revisions, `2026-07-28`, and one `other` per era, because a revision string is chosen by the client. A self-hoster sees one stderr line per interval (an hour by default), only when something was counted, and one at shutdown, beside the session-capacity lines in `docker compose logs`. The span is the real time since the last line, in seconds below two minutes. The timer does not hold the process open. stdio is not counted.

`[pci-gateway] mcp_revisions over the last 60 min: requests legacy 2024-10-07=0 2024-11-05=0 2025-03-26=0 2025-06-18=0 2025-11-25=14 other=0; requests modern 2026-07-28=5 other=0; legacy sessions opened=2`

**Answers that changed.** Six request shapes carry the modern header or the envelope's key and got a different answer on `main`. No client of an older revision sends them unless it sends a header or a `_meta` key of the new revision.

| Shape | `main` | Now |
|---|---|---|
| 1. `initialize` with a header the package reads as modern: `2026-07-28`, a repeated header whose first value is modern, or a non-breaking space before any date | 200, a legacy session | 401 without a valid bearer; with one, 400 -32020 ("the request headers and body disagree: an initialize request … was sent with a modern" header), no session |
| 2. A request on an open session with the envelope's protocol-version key in `params._meta` | 200, served as the session's agent | 401 without a valid bearer. With one, it is a modern request: served as the bearer's agent when the envelope is whole (the session id is ignored), else 400: -32602 for an incomplete envelope, -32020 when the header disagrees with it, -32022 for a revision the edge does not serve (for example `2025-06-18`) |
| 3. A request on an open session with header `2026-07-28` and no claim, with a valid bearer | 400 -32000 "Unsupported protocol version" | 400 -32602 (a modern header with no envelope) |
| 4. The same with header `latest` | 400 -32000 | 400 -32602 |
| 5. Shapes 3 and 4 without a valid bearer | 400 -32000 | 401 with the challenge |
| 6. A notification with the modern header or the envelope's key, with a valid bearer | 400 -32000 | 202 |

**Limits.**

- A stateless call already running when its key is revoked finishes, and its answer is delivered. The next request is refused. The session edge behaves the same.
- The body cap and the JSON parse run before the bearer, on both edges, as on `main` (the CPU table above).
- The 100-message batch bound applies after the bearer. An anonymous batch costs the parse, then 401.
- A tool's thrown message reaches the caller, as on `main`. Core errors are written for the agent; an error from below the core (the database driver, say) would carry its own message too, on both edges.
- stdio listens stay open as described above.

**Tests.** All 22 rows of the guard table (rows 2 to 23) have a stateless-edge test, or a test that the thing a row guards against cannot happen. For example, 5,000 mixed stateless requests leave no session, bound context, registry entry, fence, timer or process listener. Every lie from section 2 is a test: the answer is 401 without a key, and with a key it is served as the key's agent or refused with 400, never a 500 and never more than one read. After the reviews, new tests pin:

- the order: the package's classifier and handler are not called for any anonymous or refused shape (counted, not timed);
- a bearer that the header and the claim disagree about is still checked;
- one server instance can never serve two requests: two keys with different grants call at once, in waves, and every answer and audit row carries its own caller;
- `GET` and `DELETE` with the modern header never reach the stateless edge;
- the stateless resolver denies with no identity, and a slow call from one agent with a fast call from another in its middle keeps each identity;
- the counts' unit, the uncounted 503, and the timer that does not hold the process;
- the stream's head at once, keep-alive gaps no longer than the interval, and the socket closed after `Connection: close`;
- the header read with only spaces and tabs stripped, sent as raw bytes.

A 2.x client (pinned and `auto`) runs end to end over HTTP and stdio, interleaved with a 1.x client, and one revoke ends both. A 2.x client also completes the whole OAuth flow through the bridge, in a database test. Mutations: 50, each removing one guard (the security review's 22, the correctness review's 16, and 12 of this round); all go red. One stayed green at first: the test's client sent the non-breaking space as two UTF-8 bytes, which the server reads as two characters, so `trim()` had nothing to strip. The test now sends the single byte.

**Measured** after the eight schemas moved to module scope (a development machine, load average 8 to 12; medians of 2,000 calls, three rounds, unless stated):

| What | Cost |
|---|---|
| Building one modern server instance (the eight schemas are shared) | 0.005 ms (p95 0.015) |
| Session tool call over HTTP | 0.15 to 0.17 ms (p95 0.49 to 0.59) |
| Stateless tool call over HTTP, real `authorize()` against the test database | 1.09 to 1.32 ms (p95 2.1 to 2.5) |
| Stateless `tools/list`, real `authorize()` | 1.46 to 1.53 ms (p95 2.4 to 2.6) |
| Stateless tool call, resolver mocked (protocol work only) | 0.18 to 0.26 ms; session call with the same mocks 0.09 to 0.10 ms |
| Stateless `tools/list`, resolver mocked | 0.34 to 0.37 ms (before the move: 1.3 to 1.4 ms) |
| Denied, no bearer | 0.10 ms, no read |
| Denied, unknown static key | 0.67 ms, one read |
| Denied, unknown `pcgat_` token, bridge on | 1.31 ms, two reads |
| Heap after GC over 300,000 stateless calls (before this round) | between 0.2 and 1.4 MiB above the start, with no slope |
| A valid call during a flood of 10,000 bad bearers, 100 at a time (before this round) | median 12 ms, p95 20 ms (idle: 0.9 ms); the audit rows stay at the cap plus one |

So a stateless tool call costs about 1 ms more than a session call. About 0.1 to 0.15 ms of it is the per-request server; the rest is the database read of `authorize()`, which depends on load. Against a core read of 2 to 12 ms, that is small at the high end and comparable at the low end. ADR 0045 rejects a cache by default, and nothing here adds one.
