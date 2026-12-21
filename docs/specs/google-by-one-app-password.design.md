# Google by one app password: design note (phase 1)

Checked against `main` at `1cde6b5`, installed tsdav 2.3.1 (`node_modules/tsdav/dist/tsdav.js`) and the repeating-events working copy of 20 December 2026.

## 1. Where the plan is wrong

1. **"... and an account with no 2-Step Verification each fail at the moment of connecting."** Postern cannot see that state: without 2-Step Verification there is no app password, so Postern gets another password, most often the normal one. Instead: refuse what is not shaped like an app password (16 letters once spaces go) before sending it. For a Google refusal, one message names the causes in order.

2. **"... as the iCloud connections do today."** iCloud's message is not clear: a refused password ends as `apple: DAV connect failed` (`src/connectors/dav-core.ts:325`), also the text of a network failure (`src/sync/retryability.ts:125-130`). Instead: the model is `AUTH_REFUSED_MESSAGE` (`src/connectors/gmail.ts:362`).

3. **"In the trial copy, a wrong password gave zero rows and no error."** It is the shipped code. tsdav turns a non-multistatus answer into one entry with the request URL and no properties (`tsdav.js:2578`); dav-core drops it as the collection's own entry (`dav-core.ts:400, 473, 506`); tsdav's calendar list filters it out (`tsdav.js:3307`). So: no rows, status active, `last_synced_at` moves. iCloud escapes a 401 only because each call repeats principal discovery, which throws (`tsdav.js:3637`); Google skips it. On a 5xx iCloud is hit too: an empty etag listing marks every contact removed (`dav-core.ts:120`, `src/connectors/icloud-contacts.ts:338-342`), and a failed REPORT plus a good token PROPFIND (`dav-core.ts:421`) can move past changes nobody read. Instead: check every DAV answer. A 401/403 is a refusal, any other non-multistatus answer is an error, never an empty list. iCloud's failed answers change, on purpose.

4. **Hosts.** "From one Google host to another": the trial shows one host, `www.googleapis.com`, on both sides. "A list you can show is complete": not against Google's next change. ADR 0043 §5's "same guard" is a suffix rule (`dav-core.ts:183`); for `google.com` it admits hosts that serve other people's content. Instead: exact host names, and the provable property "every request goes to a listed host; any other is refused and gets no password".

5. **"Revoking it must stop all three."** Already true (`src/core/lifecycle.ts:516-526`). The hole is `POST /api/connectors`, which puts any sector on any credential (`src/rest/admin.ts:205-229`): an agent could add calendar to Gmail with no checks. Instead: that route refuses calendar and contacts for `gmail`.

6. **Missing: one account by app password.** Credentials are unique per user and provider (`db/schema.sql:82-83`). A second Gmail address silently replaces the first and keeps its cursor (`admin.ts:180-191`). Instead: refuse another address while one is stored.

7. **"Load the `console-design` skill."** It does not exist here; `CLAUDE.md` names `docs/design/soul.md` and ADR 0031.

## 2. Provider and credential shape

The key stays `gmail`. A composite registered as `gmail` routes on the connection's sector, like `AppleConnector` (`src/connectors/apple.ts:75-86`): mail to the unchanged `GmailConnector`, calendar and contacts to the existing DAV classes with a Google transport. Gmail's policy. No migration. On upgrade a Gmail connection keeps its credential, secret, row, cursor and warm-pool key, and nothing new is read: the upgrade adds no connector rows, and only rows are scheduled.

A new key is rejected. The vault binds the provider into each secret (`src/secrets/index.ts:49`), so a rename means sealing every secret again with the master key, which SQL cannot do.

"Add calendar and contacts" is the connect request without a password. The server opens the stored secret, checks calendar and contacts (§5, §6), and adds two rows to the same credential.

## 3. The two shared CalDAV fixes

Both live in `dav-core.ts`, which the repeating branch does not touch.

**Parts.** Today one REPORT is read, its 507 entry is dropped as the collection's own (`:400`), and the token comes from a new PROPFIND (`:421`). Instead, `syncCollection` asks again from each answer's token (`raw.multistatus.syncToken`, where tsdav reads it, `tsdav.js:2929`) while the answer has a 507 for the collection. It multigets each part and returns once, with every part and the last token, or throws. The connector yields only at the end, with the cursor on the last record, and the runner writes it after the stream (`src/sync/runner.ts:709-725`). So a stop between parts stores nothing. A bound on parts and a "token did not move" check stop a looping server loudly. Built (`60beec7`): the bound is 200 parts, any 507 entry is the cut whatever form it names, and a token the server refuses (`DAV:valid-sync-token`) is read again from the start once. Without that, a refusal that is now an error would fail the connection on every poll.

The review of PR 1 proved four of these rules incomplete; PR 2 fixes them. A read from the start lists every member and no removal, so the caller could not mark an event removed while the token was stale: the result now says it was a full read and names every member, and the calendar removes what it holds that is not listed. A `507` status line with no reason phrase (`HTTP/1.1 507`) was not read as a cut, because tsdav reads a status line only with a phrase: entry statuses are now read by their number. A `403` on one entry was a removal: only a `404` is now, and any other refused entry is kept as stored and not fetched (contacts too). The bound failed with the generic message: it now says the list was too long and nothing was stored.

When an answer has no entries, tsdav gives no token (`tsdav.js:2636`). Then the PROPFIND is read as today, so iCloud is unchanged there and `dav-core.test.ts:289` and `:329` stand. The cost is today's race, now only for empty answers.

**No account named.** The transport takes a profile per provider: hosts, how collections are found, message prefix. The iCloud profile is today's path, unchanged. Google calendar lists the account address (`https://www.google.com/calendar/dav/<encoded address>/`) at Depth 1 with tsdav's standalone functions, never `createDAVClient`, which forces discovery. tsdav keeps only `calendar` types (`tsdav.js:3307`), so `/user`, `/inbox/` and `/outbox/` drop out. Each call is told its kind: `kindOfUrl` (`dav-core.ts:544`) guesses it from the URL, so an address with "contact" in it would read calendars as address books.

**Proof for iCloud.** A first, test-only change records today's iCloud requests and output through a fake HTTP server under tsdav (`2f650ea`). The build proved "the record stays unchanged" wrong: besides the failed answers, two good-path lines changed, each named in its commit. Discovery reads the home listing itself, to check it, so tsdav's unread supported-report-set PROPFINDs are gone. A report with entries gives the position, so the token PROPFIND after it is gone. The iCloud suites are unchanged.

**Hrefs.** One key per href, made in dav-core (`davHrefKey`) and nowhere else: the report, the multiget, the listing, the cursor and every lookup use it, and a cursor that stored other forms is read by key (§11). One `<response>` may name several hrefs with one status (RFC 4918 §14.24); every answer is read one entry per href.

The calendar stored the collection tag it read after the sync, so an event booked while bodies were fetched was skipped by the next poll's tag gate (review of PR 1). It now stores the tag read before the report.

## 4. The host guard for Google

`www.google.com` (CalDAV) and `www.googleapis.com` (CardDAV): exact names, `https`, port 443, in the Google profile's own guarded fetch. Mail stays on `imap.gmail.com:993`. Every discovered URL and every `Location` is checked before the password is attached. Any other host throws a fixed message and gets no password, and the connection shows an error.

Built, with one change. The check runs on every request, every `Location` and every discovered URL. The first two cover each other: either one alone removed stays green, both removed turn red. "A redirect off the list throws" was not enough: tsdav catches a refused hop and goes on to another root, which can answer. So a refused host anywhere in a call now fails the whole call at its end. Every Google request has a 60-second limit, and the IMAP sign-in check 20 seconds.

## 5. Loud failures

Each dav-core call checks that it got a multistatus. tsdav's entry for a failed answer carries the HTTP status, so a 401/403 is read there. A note in the guarded fetch would be wrong: one instance serves every connection at once. An HTML 200 is a failure.

| Case | Expected from Google (not recorded) | At connect | Later |
|---|---|---|---|
| Wrong or revoked | IMAP `AUTHENTICATIONFAILED`, DAV 401 | nothing written; "Google did not accept this app password", then the steps | every connection on it: terminal error, Reconnect |
| No 2-Step Verification | arrives as the normal password: IMAP refusal | refused by the 16-letter check first | as above |
| Mail works, calendar or contacts refused | DAV 401 or 403 | mail is made, refused sectors are not; "connect them with Google sign-in" | that connection: "If mail still works, connect calendar with Google sign-in. If not, make a new app password." Mail goes on |
| Unreachable | network error, 5xx | nothing written; "try again" | transient, retried |

New messages carry a prefix that the `gmail` entry in `retryability.ts` declares terminal; transients are `RetryableError`. iCloud keeps its `apple:` texts and its classification.

Pinning the codes: decisions use only "refused" (DAV 401/403, or an IMAP refusal with server evidence, `gmail.ts:381-388`), never Google's words. The fake answers 401 with `WWW-Authenticate: Basic`, 403, and an HTML 200. At merge, a person connects with a wrong, a revoked and the normal password, and records only each service's status or IMAP code. A difference fixes the fake first.

## 6. The same account by both paths

Superseded by the plan (`e6cb5db`): Postern does not try to detect the same account. Before the second path starts a sector that the first already reads, it asks the person. The facts stand: the OAuth credential stores no address (`src/rest/oauth-routes.ts:390-401`) and has no email scope (`src/oauth/providers.ts:71-74`).

Built. "Already reads" means a connector row in any status, because the rows of a paused or revoked connection are still served. Disconnecting deletes the row and clears it. The sign-in side starts such a sector paused and names it in the redirect (`held`). A new consent keeps it paused until the person resumes it, and leaves it running after that. The rule and the lock are in §11.

## 7. The connect request and the Console screen

`POST /api/onboard/google` with `{ address, appPassword }` or `{ useStoredPassword: true }`, plus the person's answer to a `409`. `201` lists connections made and sectors refused; `422` refused or misshapen; `409` another address or the same account; `502` unreachable. `POST /api/credentials` for `gmail` keeps working for mail.

Built, with these additions. `POST /api/credentials` refuses a misshapen password too (`400`) and another address (`409`), with a guarded upsert against a change in between. For `gmail.com` and `googlemail.com`, dots and a `+tag` do not make another account. A listing with no calendar or no address book is an error, never an empty account: a Google account always has both.

The screen uses `ConnectScreen`, `StepsColumn` (steps first), `PasteForm`, `FieldInput` with `hint`, `FieldError`, `AlreadyNotice`, `IntentCheckbox` and `CreatesFooter`.

1. "Turn on 2-Step Verification. It only makes the app-passwords page appear. It does not make a password."
2. "Open myaccount.google.com/apppasswords and make an app password yourself." Warning: go there directly.
3. "Paste your Google address and that app password here."

Fields: "Google address" and "App password (not your Google password)". Hint: "Never enter your normal Google password. This is not a Google sign-in." Button: "Connect with app password". Footnote: one app password opens mail, calendar and contacts and can do more than read; Postern only reads; it says what was measured (an app password opened calendar and contacts on a personal Google account when this was written) and that Google documents only sign-in for them and does not promise the app password; Google sign-in is the other path. "Scoped" in today's footnote is false (`apps/web/src/pages/connect/catalog.ts:179`). A stored Gmail credential offers "Add calendar and contacts".

## 8. Fixtures and tests

The fake server is the global `fetch`, which the guarded fetch reads at call time; tsdav's own bound `fetch` is a trap. It runs over invented accounts and the repeating branch's event store, in the recorded shapes: `D:`, `cs:`, `caldav:`, `%40`, URL-shaped tokens, no CDATA, a 507 on every part but the last, the seven-entry listing, the CardDAV 301. It logs requests and `Authorization` per host.

| Property | Test | Mutation that turns it red |
|---|---|---|
| Every part read | 565 events, three parts | stop after part one |
| A stop between parts | part two fails, then a clean run | yield part one with a cursor |
| Looping server | endless 507 | remove the bound |
| No account named | listing without a principal | route Google through `createDAVClient` |
| iCloud unchanged | the record | any change to the iCloud path |
| Hosts | off-list `Location`, absolute href, `http` | drop the per-hop check |
| Loud | 401, 403, HTML 200, 5xx listing | drop the answer check |
| Mail survives | IMAP ok, DAV 401 | error the whole credential |
| Upgrade | Gmail rows, then a scan | add calendar on upgrade |
| Same account | second path, overlapping sector | start it without asking |
| Revoke | three revoked, no DAV request after | revoke mail only |
| No leak | sentinel password and address | a URL in a message |
| Read-only | methods seen | add a PUT |
| Rows | weekly with TZID, all-day yearly, other zone, own reply | drop the address normalizing |
| Second sync writes nothing | two runs | drop the ctag gate |
| Removals | 404 in another href form | key by the multiget form |

These fixtures come from shape facts, not the captured response the `new-connector` skill requires. Before merge, a person with a real account captures and scrubs: the Depth 1 listing, a cut part and a last part, a multiget, the CardDAV principal, one refusal per service.

Not provable here: work accounts, thousands of events, changes after the first sync, Google's multiget limit (the re-read asks for 500), whether bodies carry `VTIMEZONE` (without it, times are silently wrong), and repeating dates against Google's own list.

## 9. Open choices

- **Token when an answer has none:** today's PROPFIND, or the token the request used. PROPFIND: iCloud cannot be checked live, and the other rule freezes the token on a server that never sends one.
- **Refused sectors at connect:** in error, or not created. Not created: error rows are polled (`src/sync/scheduler.ts:126`), so Google would get a refused password every ten minutes.
- **The 16-letter check on the server:** refuse or warn. Refuse: the Console already refuses a wrong length, and the normal password never leaves.
- **Google contacts:** documented discovery (proven in the trial) or a fixed address. Discovery.

## 10. Size

As the plan orders them: (1) the record, then the dav-core fixes (built: `2f650ea`, `729be9d`, `60beec7`); (2) Google: profile, guard, composite, connect request, same-account question, the `/api/connectors` refusal, retryability; (3) the Console and texts.

Facts the PR 1 record showed, for PR 2. tsdav resolves a collection's href against the service root, not the home set, so iCloud collections are addressed on `caldav.icloud.com`; dav-core keeps that, because the cursor is keyed by that URL. tsdav turns a value of digits into a number, which `propStr` reads as none: a numeric ctag or token is lost. A calendar with no component set is dropped (an old comment said kept). Each call runs discovery twice. A refused iCloud password is sent three times a poll. The apple note in `retryability.ts` cites old `dav-core.ts` lines.

Shared lines with the repeating branch, in `icloud-calendar.ts`, edited in (3) after it merges: the missing-password message (near line 1120), the warning label (near 1357), the constructor options (near 1080), the `res.changed` loop (near 1295), and `hrefKey` moving out.

## 11. After the gateway reviews

What the security, rows and second reviews of PR 2 settled. Where this differs from §1-§10, this section is current.

**The lock.** Every writer of a Google credential or connector takes one advisory lock per user (`lockGoogleAccounts`, `src/core/google-accounts.ts`) inside its transaction, and checks again under it: the connect request, `POST /api/credentials` for `gmail`, the sign-in callback, `POST /api/connectors`, resume. Every credential write also takes one lock per user and provider (`lockCredential`, `src/core/credential-lock.ts`), after the Google lock: a `select … for update` locks nothing when there is no row, so two first writes at once left a secret no row pointed to. The row lock stays on the read of the row a write replaces, so a token refresh's write-back and a re-consent wait for each other; the refresh writes back only if the row still holds the refs it started from (`src/oauth/refresh.ts`). Every secret is sealed inside the transaction that points a row at it, and the one it replaces is deleted inside it: after commit the vault holds exactly what the rows point to.

**The one rule.** Before one Google path starts a sector the other path reads (any status), the person answers: the connect request asks (`409 signed_in_overlap`), the callback and `POST /api/connectors` start it paused (held), resume asks for `{"anotherAccount": true}` (`409 read_by_both_paths`), and sync-now refuses a held row. Connecting adds what it names and leaves the rest as it is: "use the stored password" adds only sectors the password does not read yet, and a new password heals a connection in an error state but never undoes a pause.

**The owed list.** A changed entry whose body did not come back is owed a read, in the same cursor as the position that moved past it, so nothing is skipped and nothing is read twice. A `404` is a removal only in the answer to the multiget the change report started; in a re-read it means "not back yet". When the copy an id shows goes, the row takes another copy's values as a change; a copy that cannot be fetched is owed, and asked for on the next polls.

**The give-up rule** (`src/connectors/dav-unread.ts`, shared by calendars and contacts, iCloud and Google). One entry that cannot be read (refused or left out every time, or not calendar or contact data; owed before or not) never holds back the rest. It is asked again on the next polls (three tries in all), then once a day, and given up a week after its first failure, until the source reports a new version. The run is a success: the connection is active, its first load ends, changes are recorded, and an entry read late is recorded as appeared. The connector reports the count (`SyncContext.unreadable`), the runner stores it (`connectors.unreadable_count`, migration 0019), and `src/core/freshness.ts` serves it as `freshness.unreadable` `{count, message}`, so the Console, `GET /api/connectors` and `describe_context` show it from one derivation. A broken run is still a failed run: when a change report's bodies come back short by at least five entries that were not failing before and at least a quarter of those asked for, the run throws and is tried again. A re-read of unchanged events never fails a run.

