<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0040 — The holdings dedup compares like with like: a price date against a refresh time

**Status:** Accepted · **Date:** 2026-12-19 · **Refines:** ADR 0022 decision 4 (the holdings tuple pick). The rest of 0022 stands, and the tuple is still one tuple.

## Context

ADR 0022 serves one row when the same position is seen through two providers, and takes its quantity, market value, cost basis and `as_of` together from the member with the freshest `as_of`.

Until December 2026, SimpleFIN's `as_of` came from the holding's `created` field. That undocumented field is when the bridge first saw the position: the minute the link was made, or the day the position was opened. It never moved, so current values carried a months-old date, and an agent declined to present the portfolio as current (plan `finance-facts-that-mislead`). SimpleFIN `as_of` is now the parent account's `balance-date`, which the protocol defines as the time the balance became what it is. A brokerage balance is the sum of its positions, so this is the bridge's own date for them. When the bridge sends no `balance-date`, `as_of` is null, not the sync time: the sync time is the transport clock, which `describe_context` already serves (ADR 0023).

That fix changes the dedup. The two providers date a position from different events. Plaid dates it by the price (`institution_price_datetime`, else `institution_price_as_of` read as 00:00 UTC). SimpleFIN now dates it by the bridge's refresh, a timestamp that moves forward on every refresh. Compared as raw instants, the bridge's refresh the morning after a close, or over a weekend, carries that same close but always looks newer. SimpleFIN's tuple would win almost every day only because the bridge ran after the price was set, and the served row would carry SimpleFIN's cost basis, which is often a junk `0.00`, instead of Plaid's real one.

## Decision

1. **Each provider's holding date has a kind.** `HOLDING_AS_OF_IS_PRICE_DATE` in `src/core/finance-dedup.ts`: `plaid: true` (the date of the price), `simplefin: false` (the time the values were observed).
2. **Members are compared by the UTC day through which their values can be presumed current.** An observed date counts as its own day. A price date counts as its day plus `PRICE_DATE_CURRENT_DAYS` (4). The later day wins. So a refresh outranks a price only once it falls after the price's window, and that is also how a provider that still refreshes takes over from one that has stalled.
3. **Why 4.** Three closed days in a row (a weekend plus a Friday or Monday holiday) is the longest regular closure of the exchanges these providers cover. A Friday close is still the latest price at a Tuesday-morning refresh, four days later.
4. **On the same day, two dates of the same kind compare by the exact instant, and the later one wins.** Two price dates, or two refresh times, measure the same thing (for example, two Plaid Items for one brokerage priced at 14:00 and at 20:00). Two dates of different kinds on the same day do not measure the same thing, so the provider order (`PROVIDER_RANK`) decides, never the instant.
5. **A null `as_of` sorts last.** It never beats a dated member.
6. **A provider missing from the map is refresh-dated.** Its date is taken at face value and never stretched. A new finance provider must be placed on purpose in each of the three provider-keyed policy maps in that file: `PROVIDER_RANK`, `BALANCE_TIME_NATIVELY_SYNTHETIC` and `HOLDING_AS_OF_IS_PRICE_DATE`. The new-connector skill says so.

An existing install needs no migration. The runner's upsert rewrites every column, so the next SimpleFIN sync corrects `as_of`, and the finance reconcile that runs after each finance sync picks the winner again under these rules.

## Rejected

- **Comparing the raw instants (the rule before this change).** The bridge's refresh after a close wins almost every day.
- **Comparing calendar days with no window.** The next-morning refresh, and every weekend refresh, still wins.
- **A fixed provider order that ignores dates ("Plaid always wins").** A dead Plaid link would serve its last values forever while a live bridge reports newer ones. Seven existing dedup tests encode the takeover.
- **The sync time as SimpleFIN's fallback date.** It is the transport clock, it says nothing about the values, and in this dedup it would claim the bridge saw the values just now, which the bridge never said.
- **Breaking a same-kind day tie by row order** (the first cut of this change). Two Plaid Items priced the same day served the 14:00 price over the 20:00 one, where the earlier rule served the 20:00 one.
- **A window per provider, or a configurable window.** One number, recorded here, with the reason it has.

## Consequences / accepted residuals

- **A closure longer than three days** (rare on US exchanges; some markets have longer holidays) lets a bridge refresh that carries the same close win early.
- **A genuinely newer SimpleFIN value inside the window waits up to four days** behind Plaid's price before it is served.
- **A dead price-dated link beats a live account that has no date at all, forever.** Plaid's last price is in January; the SimpleFIN account has no `balance-date`; Plaid's January values are served. A null date gives no evidence that the other values are newer, the served `as_of` says January so an agent can see the age, and the protocol makes `balance-date` required, so the dateless case is a bridge fault.
- **Plaid's own fallback date counts as a price date.** When the institution sends no price date, Plaid's `as_of` is the sync time, and it still gets the four-day window. Plaid holdings were out of scope for this change.
- **A new finance provider that dates holdings by price is under-weighted** until someone places it in `HOLDING_AS_OF_IS_PRICE_DATE`. Decision 6 and the new-connector skill exist so that this is a choice, not an accident.
