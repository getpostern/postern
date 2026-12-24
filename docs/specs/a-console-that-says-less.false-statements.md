<!-- SPDX-License-Identifier: Apache-2.0 -->

> A check of the statements that the cut list calls false, made on 24 December 2026 against `main` by reading the code. It is an input for the units of `a-console-that-says-less.md`. Confirm in the code before you change anything. Items marked as server-side are NOT part of that plan unless it says so.

# False statements in the Console, verified from the code

Repository: `this repository`, branch `main`, HEAD `884ebf1`. All paths below are relative to that root. I read the code only. I ran nothing, and I changed no file in the repository.

Ranks: HARM (a person can lose something, or is misled about an act that cannot be undone). MISLEADING (a false state is shown). COSMETIC.

## Summary

| # | Claim | Verdict | Rank | Fix needs |
|---|---|---|---|---|
| 1 | Erase says a Plaid bank "stays connected" | CONFIRMED | HARM | text (behaviour for the remedy after an erase) |
| 2 | Merge answer is "reversible" and "stays answered" | PARTLY | MISLEADING | text now; behaviour if the promise stays |
| 3 | "Exported." shows before the download, and it unlocks erase | CONFIRMED | HARM | behaviour |
| 4 | "Stream · live" shows when the stream is down | CONFIRMED | MISLEADING | behaviour (or delete the cell) |
| 5 | Gatehouse "nothing stale" and "need you" are false | CONFIRMED | MISLEADING | behaviour (the count) and text |
| 6 | No screen says where the vault key lives | CONFIRMED | HARM (by omission) | text |
| 7 | A mistyped URL says "This page is being ported" | CONFIRMED | COSMETIC | text (a real not-found body) |
| 8 | "Needs you" where the person need not act | PARTLY | MISLEADING | behaviour (Gatehouse, Plaid header) and text (Plaid remedy) |
| 9 | Clock and "live" words break the grammar | CONFIRMED | MISLEADING for "live", COSMETIC for the rest | text; one doc change |
| N1 | Boot banner says "acknowledge in the Console" | NEW, FALSE | MISLEADING | text or behaviour |
| N2 | After an erase, a Plaid bank says "needs re-approving" and offers update-mode Reconnect | NEW, FALSE | HARM | behaviour and text |
| N3 | "consent lapsed" for a bank whose Item is gone | NEW, FALSE | MISLEADING | text |
| N4 | Erase marks a Plaid bank dead even when the removal at Plaid failed | NEW, behaviour | MISLEADING | behaviour |
| N5 | "A device is already pushing Health data here." | CONFIRMED (review item 9) | MISLEADING | text |
| N6 | "set once, for all Plaid banks" and "Change it on the Plaid group →" | CONFIRMED (review item 8) | MISLEADING | text |

## 1. Erase says the source stays connected. For Plaid it does not.

Verdict: CONFIRMED.

Console text:
- `apps/web/src/pages/records/erase.ts:69` (One connection): "Only {c}'s cached rows are hard-deleted. It stays connected and a re-sync repopulates it — but what is here now is gone, and there is no undo."
- `apps/web/src/pages/records/erase.ts:62` (A sector): "All cached rows in {s}, across every provider, are hard-deleted. The connections stay connected and a re-sync repopulates them — but what is here now is gone, and there is no undo."
- `apps/web/src/pages/records/erase.ts:52-54` (Everything): title "This erases every sector and every connection." and blast "All cached rows across finance, mail, calendar, contacts, health, and home are hard-deleted. The gate keeps its identity and your agent keys — but the data is gone, and there is no undo."
- The file's own comment states the false premise: "Erase drops CACHED DATA only — the connection stays connected" (`erase.ts:43-45`).

Code that proves it:
- `apps/web/src/pages/records/EraseConfirmPage.tsx:114` posts to `/api/erase`. `src/rest/index.ts:283` routes it. `src/rest/erase-routes.ts:88` calls `eraseData`.
- `src/core/erase.ts:152` (connection), `:173-176` (sector, when the sector is finance) and `:187` (all) each call `stopPlaidItems` before any row is deleted.
- `stopPlaidItems` (`src/core/erase.ts:57-77`) calls `removePlaidItem` for every Plaid credential in scope. `removePlaidItem` (`src/connectors/plaid.ts:531-540`) calls Plaid `/item/remove`. Then it sets `item_status = 'dead'` on the kept credential (`:67-73`).
- The server's own comment says it: "/item/remove INVALIDATES the access_token upstream, so a post-erase re-sync of an erased Plaid connection CANNOT just resume — it needs a brand-new (NOT update-mode) Link" (`src/core/erase.ts:50-53`).
- Scope of the fault: "One connection" is false only for a Plaid bank. "A sector" is false only for finance with a Plaid bank in it. "Everything" removes every Plaid bank. Every other provider keeps its credential, so the text is true for them.

How a person meets it: Settings → Erase… → pick a Plaid bank, or the Finance sector, or Everything → read "It stays connected and a re-sync repopulates it" → export, type ERASE, erase. The bank link at Plaid is gone. The bank stops syncing, and the person must do a full new Plaid Link (bank login, MFA). The page told them the opposite just before an act with no undo.

Rank: HARM.

Smallest honest correction (text): in each blast line, when the scope reaches a Plaid bank, replace the middle sentence with "Plaid unlinks this bank. To read it again, add it again from Add a source." On "Everything" and "A sector" for finance, say "Your Plaid banks are unlinked at Plaid; other sources stay connected." The remedy after the erase also needs a behaviour fix (see N2).

## 2. The merge question: "reversible" and "stays answered"

Verdict: PARTLY. "Reversible" is false in the Console. "Stays answered" is true for "They're the same account" through re-syncs, and false for "Keep them separate" and after a re-link.

Console text:
- `apps/web/src/pages/lenses/MergeQuestion.tsx:77`: "Either answer is reversible, from the account’s own page."
- `apps/web/src/pages/lenses/MergeQuestion.tsx:56-57`: "One provider publishes no last-4, so the engine will not guess — it never merges on a resemblance. You can settle it. Answer once and it stays answered."

Code that proves it:
- What is stored: "They're the same account" calls `api.confirmDedupMerge` (`apps/web/src/pages/lenses/SectorLens.tsx:257-263`, `apps/web/src/api/client.ts:550-551`). The server inserts one row in `finance_dedup_confirmations`, keyed by both sides' `(connection_id, source_object_id)` (`src/core/finance-dedup.ts:1515-1523`; table in `db/migrations/0013_dedup_confirmations.sql`).
- "Keep them separate" stores nothing. It only navigates: `onKeepSeparate={() => navigate("/sectors/finance")}` (`SectorLens.tsx:299`). The pair stays in `listDedupCandidates` (`src/core/finance-dedup.ts:1396-1481`), so the trust flag comes back on the finance lens (`SectorLens.tsx:444-447`).
- Reversal: the server has it. `DELETE /api/finance/dedup-confirmations/:id` (`src/rest/index.ts:320`, `src/rest/finance-routes.ts:536-540`, `src/core/finance-dedup.ts:1549-1568`). The id is even served on each merged bank card as `confirmedMerge.confirmationId` (`src/rest/finance-routes.ts:389`). The Console type says "reversible via the id (Unmerge)" (`apps/web/src/api/types.ts:336-337`). But the Console client has no call for it (`client.ts` has only `getFinanceDedupCandidates` and `confirmDedupMerge`, `:547-551`), and no page renders an Unmerge control. The record drill shows dedup provenance only (`apps/web/src/pages/inspector/record.ts:94-99`). MCP does not expose it either.
- Re-sync: the key is the provider's `source_object_id`, which is stable across syncs (`0013` header), so a confirmed merge survives re-syncs. It also survives a Plaid update-mode re-approval, because the Item and its token stay the same (`src/rest/plaid-routes.ts:189-191`).
- Re-link: the key includes `connection_id`. A new Plaid Link makes a new Item, so a new credential and connector (`src/connectors/plaid.ts:560-569`). The old confirmation no longer matches, and `listDedupCandidates` flags the new pair again (`:1464-1470` checks by connection id). A Disconnect deletes the confirmation through `on delete cascade` (`0013`, the `references connectors(id) on delete cascade` lines). A Plaid erase forces a new Link (claim 1), so it also asks again.

How a person meets it: finance lens → the "possible duplicate" flag → the merge page. (a) They press "Keep them separate", trusting "Answer once and it stays answered". The flag is back on the next visit. (b) They press "They're the same account", trusting "reversible". They then find no way to undo it on any page. Undoing it needs a loopback `curl` with an id from a JSON response.

Rank: MISLEADING. The merge changes only what is served. Both provider rows are kept, so no data is lost.

Smallest honest correction (text, now): delete "Either answer is reversible, from the account’s own page." Replace "Answer once and it stays answered." with "Postern remembers a merge. It asks again if you link either account again." Rename "Keep them separate" to "Decide later". If the reversibility promise must stay (behaviour): add an Unmerge button on the merged bank row that calls the existing DELETE route, and store a "keep separate" answer.

## 3. "Exported." shows before the download has worked, and it unlocks erase

Verdict: CONFIRMED.

Console text: `apps/web/src/kit/ConfirmBar.tsx:79`: "Exported. Keep that file safe — it is the only copy; there is no undo and no import." The button becomes "Export again" (`:90`).

Code that proves it:
- The click handler calls `exportFirst.onExport()` and then `setExported(true)` on the same tick, without waiting for anything (`ConfirmBar.tsx:85-88`).
- The erase page's `onExport` starts the download and returns at once: `void downloadExport().then(…)` (`apps/web/src/pages/records/EraseConfirmPage.tsx:207-212`). `downloadExport` must first fetch the whole bundle (`apps/web/src/pages/records/download.ts:27-28`).
- The seal is gated on that flag: `exportOk = !exportFirst || exported`, `canConfirm = typedOk && exportOk && !busy` (`ConfirmBar.tsx:58-59`).
- A failed export shows only a passing toast, "Export failed — …" (`EraseConfirmPage.tsx:210`). The bar still says "Exported." and the seal stays unlocked.
- For contrast, Settings' own Export button waits for the download (`apps/web/src/pages/records/SettingsPage.tsx:681-691`).

How a person meets it: Erase page → "Export first" → the export fails (a server error, a lost loopback, a large bundle that times out). The bar says "Exported. Keep that file safe — it is the only copy". The toast fades. They type ERASE and erase, with no copy.

Rank: HARM. The export-first gate is the only guard against the #17 data loss, and it can be passed with no file.

Smallest honest correction (behaviour): `onExport` returns the download's promise. The bar shows "Exporting…" while it runs, sets `exported` only when it resolves, and on failure shows "Export failed. Try again." and keeps the seal locked.

## 4. "Stream · live" shows when the stream is down

Verdict: CONFIRMED.

Console text: `apps/web/src/pages/sources/ConnectionDetail.tsx:1204`: the coverage strip item `{ label: "Stream", value: "live" }`. Also on the Sources list, the cadence cell "push · live" (`apps/web/src/pages/sources/model.ts:218`).

Code that proves it:
- `coverageItems` returns that item for every connection with `policy_mode === "push"` and `push_kind === "stream"` (`ConnectionDetail.tsx:1201-1205`). It reads neither `freshness.stream_state`, nor the state, nor `disconnected`. It renders on every detail page (`:526`).
- On the same page, `StreamMiddle` reads the served state and prints "Stream down" when the socket is not connected (`ConnectionDetail.tsx:807`, `:819`). The status pill prints "Unreachable". So a down Home Assistant page shows "Unreachable", "Stream down" and "Stream · live" together.
- The server: `stream_state` `retrying` or `down` gives state `unreachable` (`src/core/freshness.ts:483-492`). A revoked connection is `disconnected`. Neither reaches the strip.
- `cadenceCell` returns "push · live" for every push stream, down ones too; only `paused` changes it (`model.ts:213-219`).
- The gloss under it is present tense and always shown: "Postern holds an open connection to your Home Assistant instance — state changes arrive the instant they happen." (`ConnectionDetail.tsx:825-826`).

How a person meets it: Home Assistant goes offline, or its token is revoked → Sources → the Home connection. The strip says the stream is live.

Rank: MISLEADING. This is the #39/#40 shape (a glowing "Live" on a dead socket) that grammar hard ban 2 exists for.

Smallest honest correction (behaviour): delete the "Stream" item from the strip. The pill, the "Stream down" word and the `nextLine` "Instant — connected" (`apps/web/src/api/freshness.ts:123`, gated on `stream_state`) already carry it. In the Sources cadence cell, use "push · stream" or "instant", never "live".

## 5. The Gatehouse says "nothing stale" and "need you" when neither is true

Verdict: CONFIRMED, both parts.

Console text:
- `apps/web/src/pages/gatehouse/GatehousePage.tsx:112-118` (the register gloss): "{n} connected · nothing stale", or "{n} connected · {n} need(s) you".
- Related: the headline "Your gate is open, / and everything is flowing." (`apps/web/src/pages/gatehouse/helpers.ts:157`) and the sub-line "… · nothing needs your attention." (`GatehousePage.tsx:97`).

Code that proves it:
- The count: `attention = live.filter(needsAttention)` (`GatehousePage.tsx:176`). `needsAttention` is `d.tone === "attention" || d.tone === "error" || d.needsPerson` (`helpers.ts:106-110`).
- A calm Stale has tone `idle`: `stale` is `attention` only when loud (`apps/web/src/api/freshness.ts:251-269`). The server serves calm Stale in two cases: a webhook source silent for 48 hours (`src/core/freshness.ts:475-478`, `WEBHOOK_STALE_MS` at `:90`), and a poll source that is merely late (`:520-525`). Both carry no error, so `alarm` is false (`:401`).
- So with a calm Stale connection, `attentionCount` is 0 and the gloss prints "nothing stale". On the same screen, the sector card row prints the label "Stale" (`apps/web/src/pages/gatehouse/SectorCard.tsx:68-71`).
- "need you": the same count includes every loud connection. The server marks many loud states `needs_person: false`: a poll far overdue (`src/core/freshness.ts:515-518`), a failed run Postern retries (`:460-462`), an unreachable stream (`:484-491`), a silent stream (`:499-501`). The grammar allows "needs you" only on `needs_person` (`docs/design/freshness-grammar.md:30`, `:60`).

How a person meets it: (a) the phone has not pushed Apple Health for two days. The Health card says "Stale", and the gloss above it says "nothing stale" and the headline says "everything is flowing". (b) Home Assistant's socket is down and retrying. The Gatehouse says "one needs you" and "but one needs your attention", although Postern is retrying and the person has nothing to do.

Rank: MISLEADING.

Smallest honest correction: text for the gloss: delete the right half ("{n} of {m} connected" alone), as the review proposes. Behaviour for the count: the headline and sub-line must split the two kinds, as `apps/web/src/pages/sources/model.ts:485-489` already does: "{n} need(s) you" from `needsPerson` only, "{n} not syncing" for the other loud ones.

## 6. No screen says where the vault key lives

Verdict: CONFIRMED.

Console text (all that exists about the key):
- `apps/web/src/pages/records/SettingsPage.tsx:739-743`: "Backup runs on the box — its status isn’t served to the Console. — only the master key and Apple Health are irreplaceable; everything else re-syncs from the providers."
- `apps/web/src/pages/records/SettingsPage.tsx:827`: "The master key plus a pg_dump tarball. Backup runs on the box — its status isn’t served to the Console." (the text from `apps/web/src/pages/records/settings.ts:50`).

Code that proves it:
- A search of `apps/web/src` for "master key", "vault key", "volume", "down -v" finds only those two lines and one code comment (`apps/web/src/pages/agents/ConnectRecipes.tsx:20`). No screen names the place, the Docker volume, or `docker compose down -v`.
- The server knows and says it, but only on stderr: the generation notice (`src/secrets/key.ts:230-233`), the per-boot banner (`:297-313`: "Under Docker that path lives INSIDE the `pci_master_key` volume. `docker compose down -v` DELETES that volume."), and the vault-gate failure (`src/secrets/verify.ts:177-179`). The volume is `pci_master_key:/app/.pci` (`docker-compose.yml:186`).
- `vaultKeyStatus()` (`src/secrets/key.ts:261`) has no REST route, so the Console cannot read the path today.

How a person meets it: a person who runs Postern in Docker and never reads the container logs does a routine Docker clean-up with `docker compose down -v`. Every stored credential becomes unopenable. Nothing in the Console warned them.

Rank: HARM (by omission).

Smallest honest correction (text): one sentence in the "Back up now" row: "In Docker, the master key lives in the `pci_master_key` volume. `docker compose down -v` deletes it, and every stored credential with it."

## 7. A mistyped URL says the page is being ported

Verdict: CONFIRMED.

Console text: `apps/web/src/pages/_placeholder/PlaceholderBody.tsx:11-14`: "The Console · in progress" / "This page is being ported." / "Its chrome is live; its body arrives with the page group that owns it." plus the unit "— not found".

Code that proves it: the catch-all route is `{ path: "*", element: <PlaceholderBody unit="— not found" /> }` (`apps/web/src/App.tsx:233`). The server serves `index.html` for any unmatched extensionless path (`src/rest/static.ts:290-294`), so any mistyped Console URL reaches it.

How a person meets it: type `/setings` or follow an old link. The page says the Console is unfinished.

Rank: COSMETIC. It misleads about the product, not about data.

Smallest honest correction (text): a not-found body: "No page at this address." and "Back to the Gatehouse →".

## 8. "Needs you" where the person need not act

Verdict: PARTLY. The Sources page and the sector lens follow the rule. The Gatehouse does not, in four places, and neither does the Plaid group header. Two Plaid texts are gated correctly but name a remedy that cannot work for a dead Item.

Every place, and its condition:

| Text | Place | Condition | Follows the rule? |
|---|---|---|---|
| "but one needs your attention." / "but {n} need your attention." | `apps/web/src/pages/gatehouse/helpers.ts:160`, `:164` | `needsAttention` (loud or needs_person), `helpers.ts:109` | No |
| "{n} need(s) your attention" | `apps/web/src/pages/gatehouse/GatehousePage.tsx:104-105` | same | No |
| "{n} need(s) you" | `GatehousePage.tsx:117` | same | No |
| "Needs attention {n}" band header | `apps/web/src/pages/gatehouse/AttentionBand.tsx:31-32` | same set | No (grammar `:60`: "An alarm is not an ask") |
| "{n} lapsed" | `apps/web/src/pages/sources/SourcesPage.tsx:281` | `groupUnhealthyCount`, every loud bank (`model.ts:440-442`), including a `failing` bank that asks nothing | No |
| "consent lapsed" | `apps/web/src/pages/sources/financeModel.ts:100` | health `action_required` or `error`; `error` also covers a dead Item, a removed connection and other needs-person faults (`src/core/freshness.ts:318-321`) | Gated right, wrong word for some (N3) |
| "This bank needs re-approving." | `apps/web/src/pages/sources/ConnectionDetail.tsx:1126` | `needsPerson` | Gated right, wrong remedy for a dead Item (N2) |
| "{n} Plaid bank(s) is/are due for re-approval" | `apps/web/src/pages/sources/model.ts:533` | `needsPerson` | Gated right, wrong remedy for a dead Item |
| "needs you" | `SourcesPage.tsx:161` | `needsPerson` | Yes |
| "{n} held" | `SourcesPage.tsx:165-170` | `needsPerson` and loud | Yes (the word "held" is a naming point) |
| "{n} need you" | `SourcesPage.tsx:572` | `summary.needsYou`, needs_person only (`model.ts:485-489`, `:512`) | Yes |
| "{name} needs you" | `model.ts:539` | `theirs > 0` | Yes |
| "{p} · {s} needs your attention." | `ConnectionDetail.tsx:1128` | after the `!needsPerson` return at `:1127` | Yes |
| "{name} needs you ({label})." | `apps/web/src/pages/lenses/lensmeta.ts:195` | `u.needsPerson` | Yes |
| "Reconnect" button | `SourcesPage.tsx:190-196` | always drawn on a fan-out group; only its weight follows `needsPerson`; it only opens the detail page | A control, not a claim; COSMETIC |

How a person meets it: a stream retrying, or a poll source far overdue, appears on the Gatehouse as "needs your attention" and "need you". On Sources the same connection reads "not syncing". The two pages disagree about whether the person must act.

Rank: MISLEADING.

Smallest honest correction (behaviour): the Gatehouse headline, sub-line, gloss and band take the split that `sourcesSummary` already uses: "needs you" only for `needsPerson`, "not syncing" for the rest. The band header becomes "Not syncing" when no row needs the person. The Plaid header counts "{n} need you · {n} not syncing", as the review proposes.

## 9. The clock words and "live" against `docs/design/freshness-grammar.md`

Verdict: CONFIRMED. The Console breaks the grammar. On vocabulary the grammar is the better truth. In two small places the code is better, and the doc should change.

What the grammar requires:
- Rule 1: the primary line for every connection is "Last synced {t}" (`freshness-grammar.md:14`). "No synonyms anywhere in the app" (`:47`).
- Hard ban 2: no healthy-state badge, "especially 'Live'" (`:91`). Connectedness is a caption fact.
- The stream's next line is "Instant — connected", from `stream_state` only (`:72`). The poll next line is "Next check ~{time}" (`:71`).

What the Console shows:
- "Last heard" as the Sources column head (`apps/web/src/pages/sources/SourcesPage.tsx:111`).
- "last heard {t}" on the Gatehouse sub-line (`apps/web/src/pages/gatehouse/GatehousePage.tsx:95`).
- "streaming" in the clock cell (`apps/web/src/pages/sources/model.ts:229-236`). It is gated on `stream_state === "connected"` and state `ok`, so it is true, but it is a second name for the clock.
- "last event {t}" (`apps/web/src/pages/sources/ConnectionDetail.tsx:821`) and "Next poll" (`:1222`).
- "Stream · live" (`ConnectionDetail.tsx:1204`, ungated, false when down; claim 4) and "push · live" (`model.ts:218`, ungated).

Which is the better truth:
- The grammar, on the clock and on "live". Its ban 2 predicted the exact false label that ships today (claim 4). One name for one clock is also what lets the person compare rows.
- The code, on two points. (a) The verb: the grammar says "Check now" (`:84`), and every button says "Sync now" (`apps/web/src/pages/lenses/LensMasthead.tsx:83`, `ConnectionDetail.tsx:993`). "Sync now" matches the clock "Last synced", so change the doc. (b) The grammar's table adds " — trying again" whenever `retrying` (`:52-55`). The code rightly drops it when `needs_person` is also true (`apps/web/src/api/freshness.ts:139`), because a failure that needs the person will not clear by a retry. Change the doc.
- One gap in the grammar itself: its webhook caption is "last heard from your device {t}" (`:53`). So the doc uses "heard" too. Keep it there, as the review does; it names the device, which is the point.

Rank: MISLEADING for "live". COSMETIC for "Last heard", "streaming", "last event" and "Next poll".

Smallest honest correction (text): "Last synced" for the column head and the Gatehouse clock; "{t}" in the clock cell for a connected stream; "Next check" for "Next poll"; delete "Stream · live" and "push · live". One doc change: "Check now" becomes "Sync now", and the "— trying again" rule gains "except when `needs_person`".

## New findings

### N1. The boot banner tells the person to acknowledge in the Console. There is no such control.

Text: `src/secrets/key.ts:310-311`: "Then acknowledge in the Console once you have a copy — this banner prints on every boot until you do."

Proof: `acknowledgeVaultKey()` (`src/secrets/key.ts:279`) has no caller. No REST route serves `vaultKeyStatus` or the acknowledgement (search of `src/` and `apps/web/src`). ADR 0033 says so: "Until that ships, the only ways to acknowledge are the exported function or `touch <keyPath>.backed-up`" (`docs/specs/decisions/0033-vault-key-fail-closed-boot.md:107`).

Harm: the person looks for a Console control that does not exist, and the banner repeats on every boot. A warning that cannot be cleared teaches people to ignore it, and this is the warning about the one key that cannot be replaced. Rank: MISLEADING.

Correction: text now: "Then mark it backed up: `touch {path}.backed-up` (inside the container)". Behaviour later: the Console card that ADR 0033 planned.

### N2. After an erase, a Plaid bank asks to be re-approved, but the Item no longer exists.

Text: `apps/web/src/pages/sources/ConnectionDetail.tsx:1126` "This bank needs re-approving."; the banner action "Reconnect at Plaid" (`:429-430`); the Consent gloss "if it lapses, Reconnect runs Plaid’s hosted update flow. No re-paste, no re-link from scratch." (`:764-765`); on Sources, "{n} Plaid bank(s) is/are due for re-approval" (`apps/web/src/pages/sources/model.ts:533`).

Proof: an erase sets `item_status = 'dead'` (`src/core/erase.ts:67-73`). `financeHealth` maps `dead` to `error`, and so to needs-person (`src/core/freshness.ts:319`). The banner's "Reconnect at Plaid" calls `POST /api/plaid/relink` (`apps/web/src/api/client.ts:636`). The route opens the stored access token (`src/rest/plaid-routes.ts:214-218`) and asks Plaid for an update-mode Link with it (`src/connectors/plaid.ts:366-377`). That token was invalidated by `/item/remove`. The server's own comment says the bank "needs a brand-new (NOT update-mode) Link" (`src/core/erase.ts:50-53`), and it calls `dead` "exactly the Console/describe_context cue 'this needs a fresh Link'" (`:54`). The Console does not render it that way.

Harm: right after an erase, the one action the Console offers to fix the bank cannot work, and nothing tells the person to add the bank again. Rank: HARM (it ends with no path to the bank link from the page that should give one).

Correction (behaviour and text): when the bank's served health is `dead`, the banner says "This bank's link is gone. Add it again from Add a source." and links to `/connect/plaid`, and no update-mode Reconnect is drawn.

### N3. "consent lapsed" for a bank whose Item is gone

Text: `apps/web/src/pages/sources/financeModel.ts:100`, "consent lapsed", for finance health `action_required` or `error`.

Proof: `error` covers a dead Item (an erase, `ITEM_NOT_FOUND`, a terminal Plaid quota), a removed connection, and any needs-person fault (`src/core/freshness.ts:318-321`, `src/plaid/health.ts:49-63`). Only `action_required` is a consent matter.

Rank: MISLEADING. Correction (text): "consent lapsed" for `action_required`; "link gone" (or "needs you") for `error`.

### N4. Erase marks a Plaid bank dead even when the removal at Plaid failed

Proof: `removePlaidItem` returns `false` on any failure and never throws (`src/connectors/plaid.ts:531-540`). `stopPlaidItems` ignores that result and stamps `item_status = 'dead'` on every Plaid credential in scope (`src/core/erase.ts:64-73`). If Plaid was unreachable during the erase, the Item stays live at Plaid (and billed), while Postern says it is gone.

Rank: MISLEADING (and a billing leak, which is the reason the step exists). Correction (behaviour): stamp `dead` only for the Items whose removal succeeded, and tell the person which banks could not be unlinked.

### N5. "A device is already pushing Health data here."

Text: `apps/web/src/pages/connect/ConnectProvider.tsx:707`.

Proof: the condition is only that a non-revoked Apple Health connection exists (`ConnectProvider.tsx:85-88`). A connection that has never received a push ("Awaiting first push", `apps/web/src/api/freshness.ts:238`) also meets it.

Rank: MISLEADING. Correction (text): "Apple Health already has an endpoint here. Create another only for a second device."

### N6. "set once, for all Plaid banks" and "Change it on the Plaid group →"

Text: `apps/web/src/pages/sources/ConnectionDetail.tsx:749-752` and the gloss "they share one cadence — so a bank you add tomorrow can’t quietly drift onto a different schedule" (`:755-756`).

Proof: the link goes to `/sources`. The Plaid group there has no cadence control: `SourcesPage.tsx` has no interval call, and the only caller of `setSyncInterval` is `ConnectionDetail.tsx` for poll connections. The server stores cadence per connection and changes one row at a time (`src/core/lifecycle.ts:1018`). The Console itself knows banks can diverge and prints "{k} cadences" for that case (`apps/web/src/pages/sources/model.ts:444-446`). Nothing sets a cadence "for all Plaid banks".

Rank: MISLEADING. Correction (text): "Every {t}, the Plaid default." and delete the link and the "can’t drift" clause.

## What I could not decide from the code alone

- What Plaid returns when Postern asks for an update-mode Link with a token that `/item/remove` invalidated (N2). Every path I traced ends there. That the call fails rests on the server's own comment (`src/core/erase.ts:50-53`) and on Plaid's documented behaviour, not on code I can run. A sandbox erase followed by "Reconnect at Plaid" would settle it.
- Which `item_status` an erased bank shows after its next sync. A sync's `/item/get` health read can overwrite `dead` (`src/connectors/plaid.ts:659-667`). An error code that is not in a bucket maps to `action_required` (`src/plaid/health.ts:79`). Either way, the Console offers the same update-mode Reconnect, so N2 holds. But the word on screen ("consent lapsed" or the dead state) depends on Plaid's code.
- Whether a Plaid re-link can keep the same `account_id`s. If Plaid reuses them, a confirmed merge could survive a re-link. The code keys on `connection_id` too, so it would still ask again. I am confident about that part, but not about Plaid's ids.
- Whether the browser saves the file. Even the corrected export (claim 3) can only know that the fetch worked and the download started. A person who cancels a Save dialog still "exported". No code can see that.
