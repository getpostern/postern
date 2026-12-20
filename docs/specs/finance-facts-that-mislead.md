# Two finance facts that mislead an agent

Both problems were found the same way. A person asked their agent for their investment portfolio. Everything was connected and had synced in the last day. The agent answered that it had no current portfolio and that the brokerages were not connected. It was reading Postern correctly. Postern was telling it two wrong things.

## Problem 1: the date on a SimpleFIN holding never moves

`finance.holding.as_of` is the time field an agent reads to judge how current a position is (`primaryTime`, `src/core/schema.ts:184`). For SimpleFIN the connector fills it from the bridge's `created` field (`src/connectors/simplefin.ts:393`). That field is the moment the bridge first saw the position. It is not the date of the value.

Proof, from a real install, in general words:

- More than half of the holding rows carried the same minute: the minute the bridge link was created, months earlier. The other rows carried the day each position was opened.
- The values were fresh. For two brokerage accounts, the sum of `market_value` over the holdings was equal, to the cent, to the account's `current_balance`, and that balance was dated the day before. Months-old values cannot match yesterday's balance. Each sync updates the value and leaves the date alone.
- The SimpleFIN protocol page does not document holdings. `created` is an extension field, and its meaning was taken from its name.

The result: an agent says the portfolio is months out of date and declines to present it as current.

### What must be true at the end

- After a sync that carried a position, the `as_of` of that position says when its values were last reported. It moves forward on later syncs. The account row already trusts the account's `balance-date` for `balance_at`; that is the natural candidate, with the sync time as the fallback. Choose, and give the reason.
- A position that the sync did not carry does not get a new date.
- `raw` keeps `created` exactly as the bridge sent it.
- The field documentation that `get_schema` serves for `as_of` says what the field means for each provider.
- An existing install corrects itself on its next sync, with no migration and no action by the person. Prove it or say what is needed.
- Plaid holdings do not change. Their date is a real price date.
- When the same brokerage is linked through two providers, the dedup pass picks one row by the freshest `as_of` (ADR 0022, `src/core/finance-dedup.ts`). A SimpleFIN date that now moves on every sync must not win over a Plaid row only because the sync ran later than the price. Show what happens in that case and make it defensible.

An example that must still fail: a test that feeds a holding whose `created` is months older than the account's `balance-date` goes red when the old mapping is put back.

## Problem 2: one connection with many institutions is named after one of them

`describe_context` gives each connection a `label`, so that an agent can say which source it means. For finance the label is `min(institution_name)` over the accounts of the connection (`src/core/context.ts:104-124`). That is right for a provider with one institution per connection. An aggregator connection carries many institutions, and the first one in the alphabet wins.

Proof, from a real install: one aggregator connection that carried eleven institutions, four of them brokerages, was labelled with the name of a single card issuer. A second connection to that same issuer sat beside it with the same label. The agent read the list as two issuers and concluded that no brokerage was connected.

The label is the only thing in `describe_context` that says which institutions a connection reaches. A wrong label hides real data as surely as leaving the connection out.

### What must be true at the end

- A connection that carries more than one institution has a label from which an agent can tell which institutions are behind it. The label alone must be enough: an agent must not need a second call to learn that a brokerage is there.
- A connection with one institution keeps the label it has today.
- The rule comes from the data (how many different institutions the connection has), not from a list of provider names in the read path.
- The label query stays a separate query that fails to "no label" and never blanks the connection list. The comment above `institutionLabels` gives the history.
- Every reader of `label` is checked for the assumption that it is one short name: the Console, the REST mirror, and the tool description of `describe_context`, which is updated to say what the label means now.
- A long list stays usable. Decide what a connection with fifty institutions looks like, and say why.

An example that must still fail: a test with one connection and three institutions goes red when `min()` is put back.

## Limits that bind

- Nothing derived is written to the store. The label is computed at read time, as it is today.
- Only REGISTRY table and column names reach SQL, and every value is a parameter.
- `describe_context` is the first call of every agent session. Its cost must not grow in a way a person would notice; give the timing before and after on a store with a few thousand finance rows.
- Fixtures use invented institutions and amounts. This repository is public.

## What this change will not do

- It does not change how often a bridge refreshes its own data. Postern reports the date the bridge gives.
- It does not add a new field for the list of institutions unless the label cannot carry the answer. If you add one, it is part of the read contract and needs the same care.

## Traps

- The real SimpleFIN payload has shapes a hand-written fixture misses: empty strings for a missing symbol or currency, and accounts without `balance-date`. `simplefin.fixtures.ts` has the captured shape. Use it.
- A date that is "now" on every row makes the freshness rule useless. The date must come from what the bridge reported when it can.
