<!-- SPDX-License-Identifier: Apache-2.0 -->

# A brokerage linked by Plaid shows nothing: design note

The plan is `a-brokerage-by-plaid-links-as-empty.md`. This note records how it is built. Every claim about the code was read on this branch first; every claim about Plaid is quoted from its published reference, with the page.

## The evidence, confirmed in the code

1. Both new-link minters (`linkTokenCreate`, `hostedLinkCreate` in `src/connectors/plaid.ts`) send `products: ["transactions"]` and nothing else. The update-mode minter (`relinkTokenCreate`) sends no product.
2. `sync()` builds the account list only from the `accounts` of the `/transactions/sync` pages (`drain`, `accountsById`). Plaid's reference for that response says: "Only accounts that have associated transactions will be shown." and "For example, `investment`-type accounts will be omitted." (plaid.com/docs/api/products/transactions/, `/transactions/sync` response, `accounts`). It also says: "This endpoint supports `credit`, `depository`, and `loan`-type accounts."
3. The holdings call sits behind `hasInvestmentAccount`, read off that same list, and only for the type `investment`. A link whose accounts are all investment accounts can never open it. Plaid also names an older word for the same type: "An investment account. In API versions 2018-05-22 and earlier, this type is called `brokerage`." (plaid.com/docs/api/accounts/).
4. Every record carries the final cursor; the runner stores the last cursor a record carried (`attemptSync`, `lastCursor`). A run that yields no record stores none and still writes `status = 'active'`, `last_synced_at = now()`. `SyncContext.keepCursor` exists for exactly that case; the Plaid connector never calls it.
5. The bank's name is written only onto account rows (`AccountRaw.institution_name`). The banks view labels a connection with no account `"Plaid"` (`connectorPlaceholderLabel`, `src/rest/finance-routes.ts`), and `describe_context` falls back to the credential's username, which a Plaid credential does not have.
6. The three holdings answers `PRODUCTS_NOT_SUPPORTED`, `NO_INVESTMENT_ACCOUNTS` and `PRODUCT_NOT_READY` are swallowed with no trace (`isBenignHoldingsSkip`).

## Where the account list comes from now

`/accounts/get`, called on every sync, after `/item/get` and before the `/transactions/sync` drain. Plaid: "The /accounts/get endpoint can be used to retrieve a list of accounts associated with any linked Item." and "/accounts/get is free to use and retrieves cached information, rather than extracting fresh information from the institution." (plaid.com/docs/api/accounts/). It is free, so it adds no cost; its balances are the same cached balances the sync pages carried ("The balance returned will reflect the balance at the time of the last successful Item update."), so an account that was already stored is written with the same values and makes no change entry (`balance_at` is a dates-only field).

- Every account it returns is yielded, of every type, on every sync. The `/transactions/sync` pages are still drained for transactions and for the cursor; their `accounts` are no longer the list.
- A 2xx answer without an `accounts` array is an error that fails the sync (the golden-fixture rule: a changed shape must never read as "no accounts"). A non-2xx answer fails the sync the way any other Plaid failure does today (the same secret-free error, classified by `src/sync/retryability.ts`).
- No account is ever removed because it is absent from an answer: accounts get no snapshot sweep, as today. Plaid: "Closed accounts are not returned by the Plaid API." A closed account therefore stays stored as last seen, as it does today.
- The holdings gate reads this list, and takes both `investment` and `brokerage` (case-insensitive).
- The connector now calls `ctx.keepCursor(finalCursor)` on every run, so a run with no record still stores the position Plaid gave it (Acceptance 7). A run with records stores the same cursor it stored before.

## What a new link asks for, and what it costs

Both new-link minters send `products: ["transactions"]` and `required_if_supported_products: ["investments"]`.

What Plaid says about that array (plaid.com/docs/api/link/, `/link/token/create`): "List of Plaid product(s) you wish to use only if the institution and account(s) selected by the user support the product." · "Institutions that do not support these products will still be shown in Link." · "The products will only be extracted and billed if the user selects an institution and account type that supports them." And on the billing model (plaid.com/docs/link/initializing-products/, "Impacts of product initialization on billing"): "If you initialize Link with a product that is billed under a one-time or subscription fee model (such as Auth, Identity, Income, Investments, Liabilities, or Transactions) you will be billed when the Item is created" · "Initializing Link with Investments adds only Investments Holdings;" · "the Investments Transactions subscription will not be added until you call /investments/transactions/get for the first time on the Item." And (plaid.com/docs/account/billing/): "an Item will incur a monthly subscription fee as long as a valid access_token exists for the Item".

So the cost is: **a link where the person picks an investment account at an institution that supports Investments carries Plaid's Investments Holdings subscription, monthly, from the moment the link is made. A link with no investment account costs what it costs today.** Investment transactions are never called, so their subscription never starts. This is the billing rule the project already chose in ADR 0022 (decision 3, "connecting a brokerage IS the opt-in"), which never took effect only because the gate never opened. The Console's Plaid card says it where the person decides to link (Acceptance 9).

Why this array and not the others:
- `products: ["investments"]` would hide every bank that does not support Investments ("Only institutions that support all products in this array will be available in Link.").
- `optional_products` bills the same way at Item creation (the billing section's exception is only "Auth or Identity in the Optional Products array") and is "best-effort", so a brokerage whose investments Plaid fails to read would link with no holdings and say nothing at Link. `required_if_supported_products` fails at Plaid's own page instead ("Item creation will fail if Plaid experiences an extraction error"), where the person sees it. Plaid: "Required if Supported Products is recommended over Optional Products if it is important to your use case that your user not" opt out.
- `additional_consented_products` collects consent only: "Plaid will not extract data for these products". Link filters the accounts it shows by the products it is initialized with ("Account types and subtypes that are not compatible with the products used to initialize Link will be automatically omitted.", plaid.com/docs/link/customization/), and Transactions does not support investment accounts, so a consent-only ask cannot be shown to put the brokerage accounts on the list. It is the right tool for an existing link (below), not for a new one.

All institutions that support Investments can still be picked: "all institutions that support Investments, and virtually all that support Liabilities" also support Transactions (plaid.com/docs/link/initializing-products/).

**A Plaid app without Investments access.** Each person runs their own Plaid app (ADR 0014), and not every app has every product. If `/link/token/create` with Investments answers `INVALID_PRODUCT` (Plaid: "The endpoint you are trying to access is not enabled for your account in the environment where you are trying to use it.", plaid.com/docs/errors/invalid-input/), the minter asks once more without it, so adding a bank never breaks. Every other answer fails as today. Such a brokerage then links with no investment account, and the sync tells it (below).

## How an existing link gets the investment access

Nothing is asked of the person while Plaid gives the data. On the first sync after this change, `/accounts/get` lists whatever accounts the link shares. If one is an investment account, the holdings call is made. Plaid: "calling an endpoint for that product will automatically attempt to add that product to the Item." (plaid.com/docs/link/initializing-products/). When it answers 2xx, the holdings are read and Plaid starts the subscription ("calling /investments/holdings/get adds the Investments Holdings subscription", plaid.com/docs/account/billing/). No re-link, no click.

When Plaid needs the person, the bank's page says so and offers one action, **"Choose accounts at Plaid"**: Plaid's update mode, carrying the stored access token, with `update.account_selection_enabled: true` and `additional_consented_products: ["investments"]`. What Plaid says (plaid.com/docs/link/update-mode/): "To collect a user's consent for additional products on an existing Item via the additional_consented_products field of /link/token/create, send the user through update mode." · "The new products will only be billed once the related API endpoints are called," · "You can allow end users to add new accounts to an Item by enabling Account Select when initializing Link in update mode." · "An Item's `access_token` does not change when using Link in update mode." So the credential, the connection, its rows and its cursor stay; nothing is re-keyed. The cost is the one above, and it starts only when Postern's next sync reads the holdings. The plain "Reconnect at Plaid" for a login or a consent that lapsed is unchanged.

The person is never told to remove the bank first. The fold beside the action says it only as the last step: if Plaid still shares nothing after the person chose, remove the bank and add it again (a new link asks for Investments, above).

Which answers ask the person (the reading of each code is Plaid's own, plaid.com/docs/errors/item/ and /errors/invalid-input/):
- `/accounts/get` returns no account at all → **ask**, kind `accounts`.
- the holdings call answers `ADDITIONAL_CONSENT_REQUIRED` ("The end user has not provided consent to the requested product") → **ask**, kind `investments`.
- `PRODUCTS_NOT_SUPPORTED` (a cause Plaid lists: the product "was not included in either the `products` or `optional_products` arrays") or `NO_INVESTMENT_ACCOUNTS` (a cause Plaid lists: "The user at an OAuth institution didn't grant permission to share investment account details.") → **ask**, kind `investments`, unless the institution itself does not offer Investments. That is read from `/institutions/get_by_id`, which the sync already calls for the name: "products: A list of the Plaid products supported by the institution." (plaid.com/docs/api/institutions/). When the list is known and has no `investments`, asking cannot help: the investment accounts whose holdings could not be read are counted as `unreadable` (calm, served on the tuple, below). An unknown list asks: a fault is never hidden for want of a fact.
- `PRODUCT_NOT_READY` ("Returned when a data request is made for a product that is not yet ready.") → the run is `unfinished` with a sentence: calm, retried at the next sync, and (for a new link) the first load is not ended until the holdings are read.
- Any other failure of the holdings call still fails the sync, as today.

None of these answers sweeps the stored positions: only a complete holdings answer reconciles them (ADR 0022's snapshot rule, kept), and the gate-false empty sweep still needs a non-empty account list.

## How "no accounts" is represented, stored and served

A new connector-set field, `SyncContext.needsPerson`: a sentence with no data in it, set when the source answered and what it shares cannot be read until the person acts at the source. The runner writes such a run as: cursor saved, `last_synced_at = now()`, `status = 'error'`, `last_error` = the sentence, `last_error_at = now()`, `needs_person = true`, `refused_at = null`, `failing_since` kept while the same sentence continues (else now). It is not a failure of the run (no retry, no classification), and it is not a success that reads `active`.

The one freshness derivation serves it unchanged, through its `error` branch: `state: "error"`, `alarm: true`, `error: { message, since, retrying: true, needs_person: true }` (`retrying` is true because the scheduler polls an `error` row with no refusal at its cadence, so the next sync clears it by itself once the person has acted). The health word is `needs_person` (rule 3 of `healthWordOf`), never `delivering`. `financeHealth` reads `needsPerson` as `error`. No new branch in `src/core/freshness.ts`: the plan's requirement that the derivation stays in one place holds by construction.

Served sentences (exported constants, secret-free, no account detail):
- kind `accounts`: "this bank link shares no accounts with Postern; choose the accounts to share at Plaid"
- kind `investments`: "Plaid has no approval to share this bank's investment holdings; approve it at Plaid"
- not ready (unfinished): "Plaid has not prepared this bank's holdings yet; Postern reads them at its next sync"

The first load: a needs-person run that wrote no live record does not end the connection's first load (the source said it shares nothing, so the read was not a full read of the person's data). A needs-person run that wrote records (an `investments` ask on a bank with accounts) ends it, as a success does. So the history that arrives once the person shares is loaded history for a link that never shared anything.

The kind of ask is a Plaid Item fact, `provider_credentials.item_share_needed` (`accounts` | `investments` | null). The connector clears it at the start of each sync and sets it at the end, beside `needsPerson`, so a run that fails in between never leaves a stale ask on a different complaint. It is read by `POST /api/plaid/relink` (which minter flavor to send) and served on the connection wire as `share_needed` (the Console's words and button). It is not in the freshness tuple: the tuple already says what is wrong; this says which Plaid flow fixes it.

What a person sees: the bank's page shows the banner "This bank shares no accounts with Postern." (or "This bank's investments need your approval."), the served sentence as its detail, and the button "Choose accounts at Plaid". After the Plaid session finishes, the Console runs Sync now for that bank. What an agent sees: `describe_context` lists the connection with its bank's name, `freshness.state: "error"`, the sentence in `freshness.error.message`, `needs_person: true`, and `health_word: "needs_person"`; a `connections.health` wake-up tells `needs_person` once.

## Where the bank's name is stored

`provider_credentials.institution_name`: the Item's own word, written by the sync's `/item/get` read in the same statement as the Item's health. Plaid's `/item/get` returns it on the Item: "institution_name: The name of the institution associated with the Item." (plaid.com/docs/api/items/; also on `/accounts/get`'s `item`, plaid.com/docs/api/accounts/). When `/item/get` gives no name, the sync falls back to `/institutions/get_by_id` (as today). A read that gives no name never erases a known one. It is control-plane metadata of the Item, beside `item_status` and `external_item_id`; it is not a derived fact and it is not in any domain row. Account rows still carry the name, as today.

Readers: the banks view (a connection with no account is labelled by it, never `"Plaid"` when Plaid has named the bank), `describe_context`'s label (accounts' names first, then this, then the username), and the Plaid poll view. An erase keeps it, as it keeps the credential, so a bank whose link is gone is still named.

## What changes in the registry and the database

- The REGISTRY does not change. Accounts and holdings land in the existing objects with the existing columns.
- One forward-only migration, `0029_plaid_item_reading.sql`: two nullable columns on `provider_credentials` (`institution_name text`, `item_share_needed text` with a check on its two values). Adding a nullable column with no default rewrites no row; existing links, accounts, transactions, holdings and cursors are untouched. Nothing is back-filled: the next sync fills the name.

## What an agent sees when an existing link's accounts and holdings first appear

The transaction stream does not change: the `/transactions/sync` cursor is read and stored as before, so no transaction is fetched again and none is replayed. What is new on an existing (already loaded) link is the accounts `/transactions/sync` left out and their positions. Each appears once in the record of changes: one `appeared` per newly listed account and one per position, published through the finance dedup like any other finance write. An account that was already stored is rewritten with the same values and records nothing. An investment account that another provider already serves is merged by the existing rules (the dedup decides what is served; the publish tells the change to the served row, not a second copy). For a brokerage with three accounts and forty positions that is 43 entries, once. On a new link, the accounts and positions arrive during the first load and record nothing. The DB test `plaid.reading.db.test.ts` measures this on an invented brokerage.

## Plaid answers the tests use, and where each shape comes from

| Answer | Shape source |
|---|---|
| `/transactions/sync` pages | **Recorded** in this repo: `src/connectors/plaid.fixtures.ts` (sandbox-shaped `accounts`/`added`/`modified`/`removed`/`next_cursor`/`has_more`). Reference: plaid.com/docs/api/products/transactions/. |
| `/accounts/get` 200 `{accounts, item}` | **Reference**: plaid.com/docs/api/accounts/ (`accounts`, `item`). Each account is the same Account object as the recorded `/transactions/sync` account in `plaid.fixtures.ts` (`account_id`, `name`, `official_name`, `type`, `subtype`, `mask`, `balances`). Investment accounts use `type: "investment"` / `"brokerage"` (reference). |
| `/item/get` 200 `{item: {institution_id, institution_name, products, consented_products, error, ...}}` | **Recorded** subset in `plaid.fixtures.ts` (`ITEM_GET_RESPONSE`: `item_id`, `institution_id`); the added fields from the **reference**, plaid.com/docs/api/items/. |
| `/institutions/get_by_id` 200 `{institution: {name, products}}` | **Recorded** subset in `plaid.fixtures.ts` (`name`); `products` from the **reference**, plaid.com/docs/api/institutions/. |
| `/investments/holdings/get` 200 `{accounts, holdings, securities, item}` | **Reference**, plaid.com/docs/api/products/investments/; already used in `plaid.test.ts` (`HOLDINGS_GET_RESPONSE`). |
| Error bodies `{error_type, error_code, error_message}` with status 400 | **Reference**: plaid.com/docs/errors/item/ (`ITEM_ERROR`: `PRODUCTS_NOT_SUPPORTED`, `NO_INVESTMENT_ACCOUNTS`, `PRODUCT_NOT_READY`) and /errors/invalid-input/ (`INVALID_INPUT`: `ADDITIONAL_CONSENT_REQUIRED`, `INVALID_PRODUCT`). The code reads only `error_code` (as `plaidPost` already does). |
| `/link/token/create` 200 `{link_token, hosted_link_url, expiration, request_id}` | **Recorded** in a code comment (`hostedLinkCreate`: "verified live: response keys = expiration / hosted_link_url / link_token / request_id"). Request fields from the **reference**, plaid.com/docs/api/link/. |

Every value in the tests is invented and obviously fake ("Sample Brokerage", `acc_sample_1`, `ins_sample_1`).

## What stays unknown until a live link is tried

1. What `/accounts/get` returns for the empty brokerage link made with `transactions` only: its investment accounts, or nothing. Link's account filter ("Account types and subtypes that are not compatible with the products used to initialize Link will be automatically omitted.") suggests nothing; Account Select's "Require all" setting ("Link shows every account the institution returns.") suggests they may be there. The design handles both: listed and read, or told as "shares no accounts" with the action.
2. What the holdings call answers for an existing `transactions`-only Item: 2xx (the product is added), `ADDITIONAL_CONSENT_REQUIRED` (a DTM Item), or `PRODUCTS_NOT_SUPPORTED`. All three are handled.
3. Whether update mode with both `update.account_selection_enabled` and `additional_consented_products` in one session shows investment accounts in Account Select, and whether a DTM Item also needs a `link_customization_name` ("For Items enrolled in DTM, the link_customization_name should be set to a customization with Data Transparency Messaging enabled."). Postern sets no customization (the person's app's default applies). If it fails, the fold's last step (remove and add again) is the fallback.
4. That `/link/token/create` answers `INVALID_PRODUCT` for an app without Investments access. If it answers another code, adding a bank fails loudly for that app (no silent loss), and the code is the one to add.
5. Whether `item.consented_products` lists `investments` after the person approves; the design does not depend on it.

## What this does not do

- No investment transactions (out of scope; their own subscription).
- No change to SimpleFIN or any other provider, and no change to the freshness derivation's branches.
- No change to the record of changes' rules; no reset of a first load that already ended.
- No webhook (`NEW_ACCOUNTS_AVAILABLE`, `HOLDINGS`): Postern polls (ADR 0020).
- No sweep of accounts, ever.
- No Console derivation: the page reads the served tuple, the served word and the served `share_needed`.

## ADR 0022

Decision 3 of ADR 0022 ("benign per-Item skips") is changed by this note: the three codes now leave a trace, and two of them ask the person. A postscript in ADR 0022 points here.
