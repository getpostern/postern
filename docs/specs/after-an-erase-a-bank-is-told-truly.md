<!-- SPDX-License-Identifier: Apache-2.0 -->

# After an erase, a bank is told truly; and a banner that can be answered

Two problems in one plan, because one check found both and both leave a person with a statement they cannot act on. Each can be built and judged alone.

## Part 1: a Plaid bank after an erase

### The problem

An erase that reaches a Plaid bank also asks Plaid to remove the bank link, so that a paid link does not go on running. After that erase the person is told two things that are not true, and is offered an action that cannot work.

1. **Postern says the link is gone when it may not be.** The removal at Plaid is tried once and its result is thrown away. Postern then marks every bank in scope as dead. If Plaid could not be reached at that moment, the link is still live at Plaid, and still billed, while Postern says it is gone. The person has no way to learn this and no way to try again from the Console.
2. **The bank's page offers the wrong repair.** A dead bank is shown as "needs re-approving" with "Reconnect at Plaid". That button asks Plaid to renew a link with the stored token. For a removed link that token is void. What the bank needs is a new link, and nothing on the page says so.
3. **"Consent lapsed" is said for a link that is gone.** The Console uses one phrase for a consent that lapsed and for a link that no longer exists. Only the first is a consent matter.

### Evidence

Read in the code on 24 December 2026. The longer account is in `a-console-that-says-less.false-statements.md`, items 1 and N2 to N4.

- `src/core/erase.ts`, `stopPlaidItems`: it calls `removePlaidItem` for each bank in scope, ignores the returned boolean, and sets `item_status = 'dead'` for all of them. The whole step is inside one `try` with an empty `catch`.
- `src/connectors/plaid.ts`, `removePlaidItem`: it returns `false` on a missing token, an open failure or any Plaid error, and never throws.
- The server's own comment in `erase.ts` says that a removed link "needs a brand-new (NOT update-mode) Link", and that `dead` is the cue for it.
- `src/core/freshness.ts` maps a dead link to the state where the person must act. The Console's connection detail then draws "This bank needs re-approving." and "Reconnect at Plaid", which calls the update-mode route (`src/rest/plaid-routes.ts`) with the stored token.
- The Console's finance model says "consent lapsed" for both `action_required` and `error`.
- The erase route's answer to the Console carries no word about what happened at Plaid.

Not known from the code: what Plaid answers when asked to renew a removed link, and which status a removed link shows after its next sync. Do not build on a guess about either. Confirm what you can with the project's recorded Plaid answers and its sandbox tests, and say what stays unknown.

### Acceptance

1. **Postern says a bank's link is gone only when Plaid confirmed the removal.** When the removal did not succeed, the bank is not marked as gone, and the person is told, by name, which banks are still linked at Plaid.
2. **The erase still erases.** A failure at Plaid never stops the erase of the cached rows, and never undoes it. This was decided before and stays.
3. **A person can finish the job.** For a bank that is still linked at Plaid after an erase, the Console gives a way that works to remove the link, and says what happens until then (for example that the bank fills again at its next sync, if that is what the code does: find out and say what is true).
4. **A bank whose link is gone is shown as that.** Its page says the link is gone and leads to adding the bank again. It does not offer to renew the old link. The same words reach an agent through `describe_context`, by the one freshness derivation, not by a second rule in a page.
5. **"Consent lapsed" is said only for a lapsed consent.**
6. **The erase screen says what will happen, and the result says what did happen.** Before the act: the texts of the Console cleanup stand ("Postern also asks Plaid to unlink this bank…"). After the act: the person sees, for each bank in scope, whether it was unlinked.
7. **The record shows it.** The audit line of an erase says how many bank links were removed and how many were not. No token, no account detail.
8. **Disconnect is looked at too.** A disconnect uses the same removal. If it has the same fault (a link said to be removed that was not), it is corrected by the same rule. If it does not, the report says why.

### Constraints that bind

- **The freshness derivation stays in one place** (`src/core/freshness.ts`). The Console draws what is served.
- **No fabricated rows, nothing derived written to the store.** A status is a fact about the link, read from Plaid or from what Postern did.
- **Never log or return a token.** Never put an account detail in an error or in the record.
- **An erase is the person's last word on their data.** Nothing here may make an erase fail closed on a third party.
- **Plaid is paid for by the person.** A link that stays live costs money. That is why this matters, and why "tell the person" is part of the fix and not an extra.
- **Tests use the project's recorded Plaid answers.** A test with an invented Plaid answer proves nothing about Plaid. Each new test is shown to fail when the thing it guards is broken.

### Traps already paid for

- **A swallowed error wrote a false status.** The cure is to carry the result to the person. Turning the empty `catch` into a thrown error would break acceptance 2.
- **"Needs you" must come with an action that works.** A state that asks the person to act and offers a dead button is worse than a quiet failure.
- **Tests run only against a test database** (`npm run test:db`). Never point a suite at a live one.

## Part 2: the vault key banner

### The problem

At every start, Postern prints a banner that the vault key is not backed up. The banner ends: "Then acknowledge in the Console once you have a copy — this banner prints on every boot until you do." The Console has no such control. The person looks for it and does not find it, and the banner comes back at every start. A warning that cannot be answered teaches people to ignore it, and this one is about the one key that cannot be replaced.

### Evidence

- `src/secrets/key.ts`: the banner text; `acknowledgeVaultKey()` exists and has no caller; no route serves `vaultKeyStatus`.
- ADR 0033, Consequences: the three functions are "frozen for the Console first-run 'back up your vault key' card", and "until that ships, the only ways to acknowledge are the exported function or `touch <keyPath>.backed-up`".
- The Console cleanup adds one sentence that says where the key lives. It adds no control.

### Acceptance

1. **The banner's instruction can be followed.** A person who reads the banner finds in the Console what it names, and can acknowledge there. After that the banner does not print again, as ADR 0033 says.
2. **The Console says the state.** A person can see whether the key is acknowledged as backed up, where the key lives, and what destroys it. The warning is in plain view while it is not acknowledged; it is not behind a fold.
3. **Acknowledging is a deliberate act.** It is the person's statement that they hold a copy. Postern cannot check that, and the Console does not pretend to. It must not be something a person clicks through on the way to something else.
4. **The key never leaves by this path.** No route returns the key or any part of it, and the Console never shows it. The Console says how to take the copy (the documented way), and does not take it for the person.
5. **A key the person manages themselves** (set by `PCI_MASTER_KEY`) has no banner today. The Console's state for that case is true as well.
6. **The route is an admin route like the others:** loopback only, and it refuses a cross-site request (ADR 0044).

### Constraints that bind

- ADR 0033 stands. Its three functions are the seam. If one of them must change, stop and report why.
- **The loopback allowlist is the only authorisation on admin routes.** A new admin route gets no weaker treatment than its neighbours.
- **The Console's rules** (`docs/design/soul.md`, the plan `a-console-that-says-less.md` and its design note): short sentences, one place for an explanation (`FoldedNote`), a warning that protects the person stays visible, existing tokens and marks only.

## Order and files

This plan is built on the branch of the Console cleanup, which is still in review. Its Console files may change under you. Write a short design note first (`after-an-erase-a-bank-is-told-truly.design.md`): what the erase answers, how a still-linked bank and a gone link are each represented and served, what the Console draws for each, the vault key route and card, and what you will not do. Then build the server side, then the Console side.

## Out of scope

- A change to when an erase removes a bank link. It does so on purpose.
- Undoing a merge of two accounts, and storing a "keep separate" answer.
- Retiring old vault blobs (named in ADR 0033 as not closed).
