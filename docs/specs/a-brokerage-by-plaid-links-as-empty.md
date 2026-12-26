<!-- SPDX-License-Identifier: Apache-2.0 -->

# A brokerage linked by Plaid shows nothing

## The problem

A person links a brokerage through Plaid. The link succeeds. Postern then shows a connection with no accounts, no holdings and no name, only the word "Plaid", and it shows that connection as healthy and synced. Nothing tells the person that anything is missing, and an agent that asks about their investments gets an empty answer from a source that says it is fine.

This is the fault this project fears most: everything green, data quietly absent.

## Evidence

Seen on a real install on 25 and 26 December 2026. Two banks were linked by Plaid one minute apart.

1. The first, an ordinary bank, has six accounts and about two thousand transactions.
2. The second, a brokerage, has zero accounts, zero transactions and no saved position. Its link reads `ok`, it has no error, and its last sync time is fresh. The Console names it "Plaid".

Read in the code at the same time:

3. A link is made asking Plaid for one product, `transactions` (`linkTokenCreate` and its sibling in `src/connectors/plaid.ts`).
4. The list of accounts is taken only from the answer of `/transactions/sync`. Plaid's reference for that endpoint says that the `accounts` array holds only accounts that have transactions in the response, and that investment-type accounts are left out.
5. Holdings are read only when that same list holds an investment account (the gate before `/investments/holdings/get`). For a link whose accounts are all investment accounts the gate can never open.
6. A sync saves its position on the records it yields. A sync that yields no record saves nothing and still ends as a success.
7. The name of a bank is stored on its account rows. With no account there is no name.

So a link with only investment accounts can never show anything, and a link with both kinds shows its investment accounts only on a sync in which they happen to appear, if they ever do.

Confirm 3 to 7 in the code, and 4 in Plaid's reference, before you change anything. What is not known: what Plaid returns for the accounts and the holdings of a link that was made asking only for `transactions`. See "Traps".

## Who has this problem

Everyone who links a brokerage, a retirement account or an investment-only institution by Plaid, and everyone whose bank holds both kinds.

## Acceptance

1. **Every account of a link is listed,** whatever its type, on the first sync and on every later one, whether or not it had a transaction.
2. **Holdings are read for every link that has an investment account,** by the rule the project already has for holdings (a complete snapshot, positions that are gone are removed).
3. **A new link asks for what Postern reads.** A person who links a brokerage is asked, at Plaid, for the access that the holdings need, in the same session.
4. **A link made before this change is brought to full reading,** or the person is told exactly what to do. If Plaid needs a new approval for the investment data of an existing link, the Console says so on that bank's page and offers the action that works. The person is never told to remove the bank and add it again if a lighter way exists.
5. **A link is never shown as healthy and empty.** If a sync succeeds and the link has no account at all, the person and an agent are told that the link shares no accounts, by the one freshness derivation. This state is not "delivering".
6. **A bank has its name from the first sync,** also when it has no account yet or none at all. The Console never shows a linked bank as only "Plaid" when Plaid has said which institution it is.
7. **A sync that reads nothing new still records that it ran to the end,** so that a quiet link and a broken link can be told apart by what is stored.
8. **Nothing is lost for links that work today.** Their accounts, transactions, positions and saved sync positions stay as they are. No account is removed because it is absent from one answer.
9. **The cost is said.** Plaid bills by product. If this change makes Postern use a product for links where it did not before, the plan's design note says for which links, and the Console's Plaid setup text says it where the person decides to link.
10. **The cross-provider merge of finance accounts still holds** for the newly listed accounts: an investment account that also arrives through another provider is merged or asked about by the existing rules, not listed twice.

## Constraints that bind

- **Lossless gateway.** Expose what the credential supports. Never exceed what the person approved at Plaid.
- **No fabricated rows.** An account or a holding is a row only when Plaid returned it.
- **`amount` and balances keep their sign rule** (negative is money out; a liability is negative). Read the existing normalisation before you touch a balance.
- **The freshness derivation stays in one place** (`src/core/freshness.ts`). A page never works out a state.
- **`union:%` is a reserved id namespace** for merged finance rows.
- **A new object or column goes through the registry** (`src/core/schema.ts`) and a forward-only migration. Load the `new-connector` skill before you write either. A merged migration file is never edited.
- **Never log or return a token.** No account number, balance or name in an error or in the record.
- **Tests run only against the throwaway test database** (`npm run test:db`).

## Traps already paid for

- **A test with an invented answer of Plaid proves nothing about Plaid.** The project's signature defect is correct code behind a test that cannot fail. For every Plaid answer a test uses, the design note says where its shape comes from: a recorded answer already in this repository, or Plaid's published reference (give the page). Mark which is which. A shape you could not ground is not used; the gap is reported.
- **What Plaid does for a link made with one product is not known here.** Plaid's reference describes ways to ask for more products at link time and ways to add consent to an existing link. Read it, choose, and say why in the design note. Do not assume that a call to a holdings endpoint adds the product for every institution: the existing code already treats three answers as "not now" and stays silent, and that silence is part of how this fault hid.
- **A silent skip is how this stayed hidden.** Each place where the sync decides to read nothing must leave a trace a person can find.
- **An empty answer is not a deletion.** A quiet answer must never remove real accounts or positions. The existing snapshot rule for holdings says the same; keep it.
- **The first sync of a new bank writes thousands of rows.** Agents that watch finance get every one as a change. Do not make that worse: a link brought to full reading by this change must not replay its history as new changes. Say in the design note what an agent sees when the accounts and holdings of an existing link first appear.

## Order

Write a design note first (`a-brokerage-by-plaid-links-as-empty.design.md`): where the account list comes from now; what is asked at link time and what it costs; how an existing link gets the investment access; how "no accounts" is represented, stored and served; where the bank's name is stored; what changes in the registry and the database; what an agent sees; each Plaid answer the tests use and its source; what you will not do. If the design needs a decision that has no defensible default (for example a choice that makes every person pay for a product), stop and report before you build.

## Out of scope

- Investment transactions (buys, sells, dividends) as records. Holdings and accounts are the scope.
- Any change to how other finance providers are read.
- The agent's side: how an agent should treat a large first batch of changes.

## Changed after the design note

By the owner's decision of 26 December 2026, holdings through Plaid are not part of this release. Reading them adds Plaid's monthly Investments Holdings fee to a link, and a brokerage's holdings already arrive through another provider (SimpleFIN). So:

- **Acceptance 2 and 3 are deferred.** No link asks Plaid for Investments, and the holdings call is made no more often than before (only through issue 36's gate, which Plaid's reference says does not open). The design note's "Holdings through Plaid, later" records what a later unit needs.
- **Acceptance 4 becomes:** a listed investment account says, to the person and to an agent, that its holdings are not read here and that SimpleFIN reads the holdings it sends. A fact, not an error and not an ask. A link with no account at all is still told as such (Acceptance 5).
- **Acceptance 9 becomes: no new cost.** The Plaid connect screen says what a Plaid link reads instead.
