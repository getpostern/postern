<!-- SPDX-License-Identifier: Apache-2.0 -->

# After an erase, a bank is told truly: design note

The plan is `after-an-erase-a-bank-is-told-truly.md`. This note records how it is built. Every claim below was read in the code on this branch first.

## Found on the way: the Console's erase never reached the server

`eraseBodyFrom` (`apps/web/src/pages/records/erase.ts`) sends `confirm: "ERASE"` for every scope. `POST /api/erase` (`src/rest/erase-routes.ts`) expects the connection id, the sector name, or `ERASE-ALL`, and answers any other token with a 400 before it deletes a row. So every erase from the Console fails today, and the Console tests pinned the wrong token. Acceptance 6 needs an erase that works, so the Console now sends the token the server checks (the scope's own target). The person still types ERASE; that stays the Console's guard.

## Part 1: a Plaid bank after an erase

### What Plaid's answer means, and what is recorded

`removePlaidItem` (`src/connectors/plaid.ts`) returns true only when Plaid confirmed that the Item is gone: a 2xx from `/item/remove`, or the error code `ITEM_NOT_FOUND`. Every other answer, a network failure, a missing token and a vault that will not open are "not confirmed". It still never throws.

**Assumption A (from Plaid's documentation, not from a recorded answer):** `/item/remove` answers `ITEM_NOT_FOUND` only for an Item that does not exist, including one already removed. The project holds no recorded `/item/remove` answer, so the tests pin what Postern does with each shape, not what Plaid sends. If A is false in the direction of a live Item answering `ITEM_NOT_FOUND`, Postern would say that link is gone while it is billed; nothing in the code can tell that case apart, and the code's own `DEAD` bucket (`src/plaid/health.ts`) already reads the code the same way. If A is false in the other direction (a removed Item answers something else), a bank removed outside Postern is reported as not confirmed on every try: the person is told so, and Disconnect's "Remove here only" still ends it.

When Plaid confirmed, the erase stamps the credential `item_status = 'removed'`. This is a new value of an existing free-text column, so no migration is needed. It is a fact about what Postern did and what Plaid answered, never derived. It is not `dead`, because `dead` also means a terminal Plaid quota, where the Item still exists. When Plaid did not confirm, nothing is stamped: the bank keeps its link, its token and its status.

`'removed'` is sticky. The `/item/get` health read at each sync (`persistItemHealth`) never overwrites it, so whatever Plaid answers for a removed Item at the next sync (not known from the code, and not needed) cannot turn the bank back into "re-approve". Only a new exchange of the same Item writes `'ok'` again (`exchangeAndStore`), which is the one case where the link is live again.

### What the erase answers and records

The answer of `POST /api/erase` keeps `{scope, deleted, total}` and adds `plaid`: one entry per Plaid bank in scope, `{connectionId, institution, unlinked}`. `institution` is read before the rows go (the label rule of `describe_context`, `institutionsLabel`), because the erase deletes the accounts that carry it; it is null when no name is cached. A bank already stamped `'removed'` is not asked again and answers `unlinked: true`. A bank whose connection is revoked, or whose credential holds no token, is left out: Postern can never unlink it, so it is not offered a retry that cannot work.

The audit line of the erase gains `plaidUnlinked` and `plaidNotUnlinked`, two counts. No id of a bank, no name, no token.

A failure at Plaid never stops or undoes the erase of the rows (Acceptance 2). A failed database write does stop it, before any row goes. **Assumption B, which rests on A:** a second erase then finishes, because the Item already removed answers `ITEM_NOT_FOUND`. If B is false, the second erase reports that bank as not confirmed although its link is gone: an untrue "may still be linked", never an untrue "gone". The person can then Disconnect it with "Remove here only". A bank stamped `removed` is never asked again, so B matters only for this one failure.

### A bank that may still be linked

The erase clears the cursor of every connection in scope (`resetFirstLoad`), so a bank that kept its link reads its whole history again at its next sync. That is what the person is told. It is not stored as a state: the bank is a working bank, and the stored fact would be overwritten by its next health read. The person finishes the job in one of three ways, each of which asks Plaid again: "Try again" on the erase result (it repeats the erase for that one bank), the erase page later, or Disconnect on the bank's page.

### A bank whose link is gone, served by the one derivation

`deriveFreshness` takes the Item's standing as one more input (`itemStatus`; every reader of a connector row already joins it, and `fetch_live`'s post-sync read now joins it too). For `'removed'` it returns state `error`, `alarm: true`, and the complaint `{message, since: null, retrying: false, needs_person: true, link_gone: true}`. The message is served to agents in `describe_context` and drawn by the Console as the banner's detail. The person's-act calm window never applies to it, since no run can clear it. Only a revoked connection wins over it. `link_gone` is a new optional field of the complaint, present only when true. `financeHealth` reads `'removed'` as `error`, so the health word is `needs_person` (and not `paused` for a paused bank, so the word and the tuple agree). `describe_context`'s `health.status` serves `removed`, and the tool description names both.

`POST /api/plaid/relink` refuses a removed bank with a 400 that says to add the bank again, so no client can start an update-mode flow for a void token.

### What the Console draws

- **Erase result.** When the scope held a Plaid bank, the page stays and shows, per bank, "{bank}: unlinked at Plaid." or "{bank}: Plaid did not confirm the unlink." with "Try again", and the warning "It may still be linked and billed. If so, it fills again at its next sync." in plain view ("…once you resume it." for a paused bank). An erase with no Plaid bank behaves as before.
- **The bank's page, link gone** (read from the served `link_gone`): cause "This bank's link is gone.", the served message as detail, the action "Add the bank again" (to the Plaid connect screen), and the note "Then disconnect this entry. It cannot sync again." No "Reconnect at Plaid", no Sync now, and no "on hold".
- **"Consent lapsed"** is said nowhere: the banks view serves no reason, and `action_required` also covers a consent that ends within days, a login to renew and unknown codes. Every standing that asks the person reads "needs you", the Sources page's word for it; the bank's own page says what to do. The Sources summary says "{n} Plaid bank(s) need(s) you" instead of "due for re-approval".

### Disconnect

Disconnect calls the same removal and had a fault of its own: it never claims the link is gone, but when Plaid does not confirm, it deletes the only token that could still remove the Item. The link stays live and billed, Postern can no longer reach it, and nothing tells the person. By the same rule, Disconnect now removes the bank from Postern only when Plaid confirmed. When Plaid did not, nothing is removed and the answer is a 409 with the code `plaid_not_unlinked`. The person can try again, or remove the bank from Postern anyway with the body flag `removeEvenIfStillLinked: true`. That is a deliberate act, and the Console states its cost beside the button. The flag is the way out of a removal that can never succeed (a token from another Plaid environment, an app that was cleared), so a bank is never stuck. A bank already stamped `'removed'` is not asked again. The answer gains `plaid: {unlinked}` (null for other providers), and the audit line gains `plaidUnlinked`.

## Part 2: the vault key

The banner's words do not change, and the Console uses its own verb, "acknowledge". Review found that an acknowledgement belonged to the key's path, not to the key, so two of ADR 0033's functions changed behaviour (ADR 0033, addendum of 24 December 2026): `vaultKeyStatus()` counts a marker only for the key file now at the path, and `acknowledgeVaultKey()` writes that file's inode beside the timestamp.

- `GET /api/vault-key` answers `vaultKeyStatus()`, with the key path made absolute against the process directory: `{custody, keyPath, keyExists, backupAcknowledged}`.
- `POST /api/vault-key/acknowledge` takes `{confirm: keyPath}`. The person echoes the path they were shown, so an acknowledgement is bound to the key on screen. A wrong path, or no key file, is a 400. For a self-managed key it changes nothing and answers the status. It calls `acknowledgeVaultKey()` and writes one audit line with no arguments.
- Both are registered behind `localOnly`, so the loopback allowlist and the cross-site guard of ADR 0044 apply as they do to every admin route. No route reads the key's bytes: the status reads only whether two files exist, and the acknowledgement writes a timestamp.

The Console card is a row "Vault key" in Settings, Your data. While the key is not acknowledged, its warning is in plain view: "Not acknowledged as backed up. Without this key, no stored credential opens." It shows the path, where the key lives in Docker and what destroys it (the sentence the cleanup added, moved here from the Back up row, because it is false for a self-managed key), and the documented copy command. "Acknowledge…" opens a confirm bar: "Postern cannot check your copy. The boot warning stops for this key." Acknowledged: "Acknowledged as backed up. Postern cannot check the copy." A self-managed key: "You manage this key yourself, in PCI_MASTER_KEY.", with no path and no button. The Console never takes the copy.

## What this does not do

- It does not change when an erase asks Plaid to remove a bank, nor delete a connection row on an erase.
- It does not change the `dead` classification. A bank that Plaid reads as `ITEM_NOT_FOUND` outside an erase still shows the update-mode Reconnect. Splitting `dead` into "gone" and "terminal quota" is a change to the classifier and to what every reader serves, so it is reported, not done.
- It does not stop the scheduler from trying a removed bank. Each attempt fails without cost and cannot change the stamp.
- It does not make Revoke credential ask Plaid to remove an Item (it does not today). That is reported.
- No migration: `item_status` is free text and the new value needs no column.
