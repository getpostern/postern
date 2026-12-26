<!-- SPDX-License-Identifier: Apache-2.0 -->

# A brokerage linked by Plaid shows nothing: design note

The plan is `a-brokerage-by-plaid-links-as-empty.md`. This note records how it is built. Every claim about the code was read on this branch first; every claim about Plaid is quoted from its published reference, with the page.

**The owner's decision of 26 December 2026: holdings through Plaid are not part of this release.** Reading them adds Plaid's monthly Investments Holdings fee to a link, and a brokerage's holdings already arrive through another provider (SimpleFIN). So no link uses Plaid's Investments product because of this change, and nothing new is billed. Acceptance 2, 3, 4 and 9 changed with it (the plan's last section). The first draft of this note designed holdings through Plaid; what it learned is kept below in "Holdings through Plaid, later".

## The evidence, confirmed in the code

1. Both new-link minters (`linkTokenCreate`, `hostedLinkCreate` in `src/connectors/plaid.ts`) send `products: ["transactions"]` and nothing else. The update-mode minter (`relinkTokenCreate`) sends no product. All three are unchanged by this unit.
2. `sync()` built the account list only from the `accounts` of the `/transactions/sync` pages. Plaid's reference for that response says: "Only accounts that have associated transactions will be shown." and "For example, `investment`-type accounts will be omitted." (plaid.com/docs/api/products/transactions/, `/transactions/sync` response, `accounts`). It also says: "This endpoint supports `credit`, `depository`, and `loan`-type accounts."
3. The holdings call sits behind `hasInvestmentAccount`, read off that same list, for the type `investment` only.
4. Every record carries the final cursor; the runner stores the last cursor a record carried (`attemptSync`, `lastCursor`). A run that yields no record stored none and still wrote `status = 'active'`, `last_synced_at = now()`. `SyncContext.keepCursor` exists for exactly that case; the Plaid connector never called it.
5. The bank's name was written only onto account rows. The banks view labelled a connection with no account `"Plaid"` (`connectorPlaceholderLabel`, `src/rest/finance-routes.ts`), and `describe_context` fell back to the credential's username, which a Plaid credential does not have.
6. The holdings answers `PRODUCTS_NOT_SUPPORTED`, `NO_INVESTMENT_ACCOUNTS` and `PRODUCT_NOT_READY` are skipped with no trace (`isBenignHoldingsSkip`).

## The holdings call: when it can happen, before and after

**On `main`:** only when a `/transactions/sync` page names an account of type `investment` (issue 36's gate). Plaid's reference says that answer leaves investment accounts out (quote above), so by the reference the call never happens. Nothing in this repository records that it ever did; a Plaid answer that broke its own reference is the only way.

**After this change:** exactly the same, and nowhere else. The gate is still read off the `/transactions/sync` pages with `main`'s predicate (`type === "investment"`). The account list now also comes from `/accounts/get`, but **listing an investment account never opens the gate**. This is held by one switch, `HOLDINGS_GATE_READS_LISTED_ACCOUNTS` in `src/connectors/plaid.ts`, which is **off** (`false`); a unit test pins that it is off and that a listed investment account makes no holdings call. Turning it on is the one-line change a later unit makes, together with a link that asks Plaid for Investments (below). The holdings reading code and its snapshot rule are kept as they are; existing holdings rows are never swept by this change (a link that lists an investment account whose holdings were not read sweeps nothing).

## Where the account list comes from now

`/accounts/get`, called on every sync, after `/item/get` and before the `/transactions/sync` drain. Plaid: "The /accounts/get endpoint can be used to retrieve a list of accounts associated with any linked Item." and "/accounts/get is free to use and retrieves cached information, rather than extracting fresh information from the institution." (plaid.com/docs/api/accounts/). It is free, so it adds no cost. Its balances are the same cached balances the sync pages carried ("The balance returned will reflect the balance at the time of the last successful Item update."), so an account that was already stored is rewritten with the same values and records no change (`balance_at` is a dates-only field).

- Every account it returns is yielded, of every type, on every sync. The `/transactions/sync` pages are still drained for transactions and for the cursor; an account that only they name is still written (never lost), and the `/accounts/get` copy wins where both name one.
- A 2xx answer without an `accounts` array, or with an account that has no `account_id`, fails the sync (the golden-fixture rule: a changed shape must never read as "no accounts"). A non-2xx answer fails the sync the way any other Plaid failure does (the same secret-free error, classified by `src/sync/retryability.ts`).
- No account is ever removed because it is absent from an answer: accounts get no snapshot sweep, as before. Plaid: "Closed accounts are not returned by the Plaid API." A closed account stays stored as last seen, as before.
- The connector calls `ctx.keepCursor(finalCursor)` on every run, so a run with no record still stores the position Plaid gave it (Acceptance 7).
- Every sync now makes one more Plaid call, `/accounts/get`. It is free, and it counts against Plaid's own per-Item rate limits like every other call; at the cadence floor (15 minutes) that is 96 calls a day per link.
- Investment accounts keep the sign rule: an asset, passed through (`normalizeBalance`).

## "No accounts": represented, stored and served

A new connector-set field, `SyncContext.needsPerson`: one of the named sentences in `NEEDS_PERSON_SENTENCES` (`src/connectors/types.ts`; the type admits no other string), set when the source answered and what it shares cannot be read until the person acts at the source. The Plaid connector sets it when the account list is empty. The runner writes such a run as: cursor saved, `last_synced_at = now()` (it ran to the end), `status = 'error'`, `last_error` = the sentence, `last_error_at = now()`, `needs_person = true`, `refused_at = null`, and `failing_since` kept while the same sentence continues (else now). It is not a failed run (no retry, no classification, no refusal hold), and it is not a success that reads `active`.

The one freshness derivation serves it through its existing `error` branch: `state: "error"`, `alarm: true`, `error: { message, since, retrying: true, needs_person: true }`. `retrying` is true because the scheduler polls an `error` row with no refusal at its cadence, so the next sync clears the complaint by itself once the link shares an account. The health word is `needs_person`, never `delivering`. `financeHealth` reads it as `error`. No new branch in `src/core/freshness.ts`.

The sentence: "this bank link shares no accounts; disconnect it, or use SimpleFIN for a brokerage". It names only what works for certain. "Reconnect at Plaid" is not offered: our update mode turns on no Account Select, and Plaid's reference does not show that update mode shares an account that a link made for transactions left out (Link omits "Account types and subtypes that are not compatible with the products used to initialize Link"). Disconnecting matters: an empty link still carries Plaid's Transactions fee ("an Item will incur a monthly subscription fee as long as a valid access_token exists for the Item").

The connection detail serves `shares_no_accounts: true` when the stored complaint is exactly this sentence. The bank's page then shows the banner "This bank link shares no accounts with Postern.", the sentence as its detail, the one action "Disconnect" (the typed confirm), and the note "For a brokerage, connect it through SimpleFIN instead." with a link to that screen.

The first load: a needs-person run that wrote no live record does not end the connection's first load (the source shares nothing yet, so the read was not a full read of the person's data). What arrives once the link shares accounts is then loaded history, not news. A needs-person run that wrote records ends it, as a success does.

## A listed investment account: its holdings are not read here

A fact about the link, derived at read time from the cached rows (nothing is stored): `plaidHoldingsFacts` counts the link's live investment-type accounts (`investment` or `brokerage`, Plaid's two names for the type) and whether any live position of the link exists. For a link that lists one, it serves `{ investment_accounts, read, message }`. With the switch off, `read` is false (unless a position was read through `main`'s gate) and `message` says: "Postern lists this link's investment accounts without their holdings: it does not read holdings through Plaid. Connected through SimpleFIN, the holdings it sends are read." That last sentence is what the SimpleFIN connector does: it reads the holdings its Bridge sends with an account (`src/connectors/simplefin.ts`); the SimpleFIN protocol page documents no holdings, so the words promise only what is sent.

- An agent reads it in `describe_context`, on the Plaid connection's `health.holdings` (present only when the link lists an investment account). The tool description says it is a fact, not a fault. The freshness tuple and the health word are untouched by it (`ok`, `delivering`).
- The person reads it on the bank's page, under Controls: "Investment accounts are listed without their holdings." with a link to the SimpleFIN connect screen, and the reason in a folded note. Not a banner, not an ask.
- The Plaid connect screen says what a Plaid link reads, in its creates line: "— read-only: bank and card accounts with their transactions. No holdings." It promises no listing of investment accounts (Plaid may share none). No cost is stated: nothing new is billed (Acceptance 9 as changed).
- A failed read of the fact is not silent: `describe_context` writes one line on stderr (masked error, no account detail) and serves the connections without it.

## Where the bank's name is stored, and when it can change

`provider_credentials.institution_name`: the Item's institution, written by the sync's `/item/get` read in the same statement as the Item's health (scoped to the credential's own user). It is control-plane metadata of the Item, beside `item_status` and `external_item_id`; it is not a derived fact and not in any domain row. Account rows still carry the name, as before.

Every account is now written on every sync, and for Plaid the name is the only cross-provider merge key (`org_domain` is null), so a changed name would re-key the merge and tell every account as changed. So a KNOWN name always wins (review B1, S1):

- **An account row that already carries a name keeps it, exactly, on every sync.** The sync reads each account's stored name and writes it back.
- **Any other account** (a new one, or one stored with no name) takes the link's known name: the credential's, else the first name the link's accounts carry (by source id).
- **The credential's name is set once and never changed**: from the name its accounts carry, else from the first fresh read. A read that gives no name, or fails, never changes or erases a known one.
- **Only a link with no name at all reads one fresh**, in the order the name was read before this change: `/institutions/get_by_id` first ("name: The official name of the institution.", plaid.com/docs/api/institutions/), the Item's own `institution_name` only as the fallback ("The name of the institution associated with the Item.", plaid.com/docs/api/items/).

So after this change a stored name changes only from none to a first name, never from one name to another. A bank that Plaid renames keeps its old name in Postern (a later change can decide otherwise). An erase keeps the credential, and with it the stored name, so a bank whose link is gone is still named; its accounts, when they come again, take that name.

Readers: the banks view (a connection with no account is labelled by it, never `"Plaid"` once Plaid has named the bank), `describe_context`'s label (the accounts' names first, then this, then the username), and the Plaid poll view.

## What changes in the registry and the database

- The REGISTRY does not change.
- One forward-only migration, `0029_plaid_item_reading.sql`: one nullable column, `provider_credentials.institution_name text`. Adding a nullable column with no default rewrites no row; existing links, accounts, transactions, holdings and cursors are untouched. Nothing is back-filled: the next sync fills it. `db/schema.sql` mirrors it.

## What an agent sees when an existing link's accounts first appear

The transaction stream does not change: the `/transactions/sync` cursor is read and stored as before, so no transaction is fetched again and none is replayed. What is new on an existing, already loaded link is the accounts `/transactions/sync` left out: each appears once in the record of changes, one `appeared` per newly listed account, published through the finance dedup like any other finance write. No holding appears (none is read). An account that was already stored is rewritten with the same values and records nothing. An investment account that SimpleFIN already serves is merged by the existing rules (the dedup decides what is served). On a new link, the accounts arrive during the first load and record nothing. `src/connectors/plaid.reading.db.test.ts` measures it: an invented brokerage with two investment accounts records exactly two `appeared account` entries; a working bank's second read records none.

## Plaid answers the tests use, and where each shape comes from

| Answer | Shape source |
|---|---|
| `/transactions/sync` pages | **Recorded** in this repo: `src/connectors/plaid.fixtures.ts` (sandbox-shaped `accounts`/`added`/`modified`/`removed`/`next_cursor`/`has_more`). Reference: plaid.com/docs/api/products/transactions/. |
| `/accounts/get` 200 `{accounts, item, request_id}` | **Reference**: plaid.com/docs/api/accounts/. Each account is the same Account object as the recorded `/transactions/sync` account in `plaid.fixtures.ts` (`account_id`, `name`, `official_name`, `type`, `subtype`, `mask`, `balances`). The types `investment` and `brokerage` are from that page. |
| `/item/get` 200 `{item: {institution_id, institution_name}}` | **Recorded** subset in `plaid.fixtures.ts` (`ITEM_GET_RESPONSE`); `institution_name` from the **reference**, plaid.com/docs/api/items/. |
| `/institutions/get_by_id` 200 `{institution: {name}}` | **Recorded** in `plaid.fixtures.ts` (`INSTITUTIONS_GET_RESPONSE`). |
| `/investments/holdings/get` 200 and its three skip codes | Already in `plaid.test.ts` before this unit (the kept path through `main`'s gate). |
| Error bodies `{error_type, error_code}` with status 400 | **Reference**: plaid.com/docs/errors/item/ (`ITEM_LOGIN_REQUIRED`). The code reads only `error_code`, as `plaidPost` already does. |
| `/link/token/create` 200 `{link_token, hosted_link_url}` | **Recorded** in a code comment (`hostedLinkCreate`: "verified live: response keys = expiration / hosted_link_url / link_token / request_id"). |

Every value in the tests is invented and obviously fake ("Sample Brokerage", `acc_sample_1`, `ins_sample_1`).

## What stays unknown until a live link is tried

1. What `/accounts/get` returns for a brokerage link made with `transactions` only: its investment accounts (then they are listed, without holdings), or nothing (then the link is told as sharing no accounts). Link's account filter suggests nothing ("Account types and subtypes that are not compatible with the products used to initialize Link will be automatically omitted.", plaid.com/docs/link/customization/); Account Select's "Require all" setting suggests they may be there ("Link shows every account the institution returns."). Both cases are handled.
2. Whether Plaid's update mode can share an account with a link that shares none. For most OAuth institutions Plaid always shows Account Select in update mode; whether it then offers accounts that the link's products left out is not in the reference. So the page does not offer it for this state; it offers Disconnect and SimpleFIN, which work for certain.
3. That `/accounts/get`'s balances equal the ones the sync pages carried for an account already stored (the reference says both are the cached balances). If they differ, an existing account records one `changed` entry once.

## Holdings through Plaid, later

What a later unit starts from. Turning holdings on takes three things: a link that asks Plaid for Investments, the switch on, and a way to tell the person the fee.

**The three ways to ask for Investments at link time** (plaid.com/docs/api/link/, `/link/token/create`; billing from plaid.com/docs/link/initializing-products/, "Impacts of product initialization on billing"):
- `required_if_supported_products: ["investments"]`: "The products will only be extracted and billed if the user selects an institution and account type that supports them." Billed at Item creation ("If you initialize Link with a product that is billed under a one-time or subscription fee model (such as Auth, Identity, Income, Investments, Liabilities, or Transactions) you will be billed when the Item is created"). Investment accounts become selectable in Link. "Item creation will fail if Plaid experiences an extraction error."
- `optional_products: ["investments"]`: best-effort ("failure to support these products will not affect Item creation"); billed at Item creation like the above (the exception is only "Auth or Identity in the Optional Products array").
- `additional_consented_products: ["investments"]`: consent only, "You will not be billed for any products in the Additional Consented Products array until you use their endpoints." and "Plaid will not extract data for these products". It may not make investment accounts selectable in Link (the account filter above).
- `products: ["investments"]` hides every bank that does not support it ("Only institutions that support all products in this array will be available in Link.").
- The fee: "Initializing Link with Investments adds only Investments Holdings"; "calling /investments/holdings/get adds the Investments Holdings subscription" and "an Item will incur a monthly subscription fee as long as a valid access_token exists for the Item" (plaid.com/docs/account/billing/). Investment transactions are a second subscription, started only by `/investments/transactions/get`.

**What an existing link would need.** Calling the endpoint can add the product: "calling an endpoint for that product will automatically attempt to add that product to the Item." (plaid.com/docs/link/initializing-products/). But with Data Transparency Messaging, "you can only add products by calling an endpoint if you specified those products in Additional Consented Products"; otherwise update mode: "To collect a user's consent for additional products on an existing Item via the additional_consented_products field of /link/token/create, send the user through update mode." with Account Select to add accounts ("You can allow end users to add new accounts to an Item by enabling Account Select when initializing Link in update mode.", `update.account_selection_enabled`). "The new products will only be billed once the related API endpoints are called". "An Item's `access_token` does not change when using Link in update mode." For DTM Items, "the link_customization_name should be set to a customization with Data Transparency Messaging enabled."

**How each holdings answer should be read then** (plaid.com/docs/errors/item/, /errors/invalid-input/): `ADDITIONAL_CONSENT_REQUIRED` ("The end user has not provided consent to the requested product") and, on a link made without Investments, `PRODUCTS_NOT_SUPPORTED` (a listed cause: the product "was not included in either the `products` or `optional_products` arrays") ask the person; `NO_INVESTMENT_ACCOUNTS` has an OAuth cause ("The user at an OAuth institution didn't grant permission to share investment account details."); `PRODUCT_NOT_READY` is "a product that is not yet ready". `/institutions/get_by_id` lists "the Plaid products supported by the institution", which tells an ask that can help from one that cannot. A Plaid app without Investments access is answered `INVALID_PRODUCT` ("The endpoint you are trying to access is not enabled for your account in the environment where you are trying to use it."), so a minter that asks for Investments must fall back without it, or adding any bank breaks for that app.

## What this does not do

- It does not read holdings through Plaid, and asks Plaid for no new product.
- No change to SimpleFIN or any other provider, and no change to the freshness derivation's branches.
- No change to the record of changes' rules; no reset of a first load that already ended.
- No sweep of accounts, ever.
- No Console derivation: the page reads the served tuple, the served word and the served `holdings`.

## ADR 0022

Decision 3 of ADR 0022 is narrowed by the owner's decision, not changed: the billing gate stays as it was and is not widened. A postscript in ADR 0022 points here.
