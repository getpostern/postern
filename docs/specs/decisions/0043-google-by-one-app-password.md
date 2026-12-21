<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0043 — One app password is the first path for Google; OAuth stays as the second

**Status:** Accepted · **Date:** 2026-12-20 · **Refines:** ADR 0002 (Gmail by app password over IMAP) and ADR 0006 (Google calendar and contacts by OAuth). Both stand.

## Context

Google is connected in two parts. Mail uses an app password over IMAP (ADR 0002). Calendar and contacts use OAuth with an app that each person registers in the Google Cloud console (ADR 0006). That second part is the longest setup in the product, and each of its steps was added after somebody got stuck there.

In December 2026 a trial on one real personal account showed that the app password that opens Gmail over IMAP also opens Google's CalDAV and CardDAV servers. Postern already reads those two protocols for iCloud. So one address and one app password can connect mail, calendar and contacts, as they do for iCloud (plan `google-by-one-app-password`, with the proof).

Google's documents describe CalDAV and CardDAV with OAuth only. Access with an app password is observed. It is not promised.

Postern has no shared Google app that people could sign in to, and will not have one. A shared app needs a verified publisher and a service that somebody runs, and the project has no hosted part (ADR 0039).

## Decision

1. **The first path for a Google account is one app password** for mail (IMAP), calendar (CalDAV) and contacts (CardDAV).
2. **OAuth stays as the second path.** It is the only path that Google documents for calendar and contacts, and some accounts cannot make app passwords. It is kept working and tested, not left to decay.
3. **Nothing widens by itself.** A Gmail app password that is already stored is used for calendar and contacts only after the person asks for them.
4. **One account, one path for each sector.** Postern does not serve the same calendar or address book through both paths at the same time without the person knowing. It cannot know from what it stores that two connections are the same account, so it does not guess: it asks the person before the second path starts a sector that the first already reads. There is no cross-provider dedup for calendar or contacts, and this decision does not add one.
5. **The app password goes to named Google hosts only**, also under a redirect. The hosts are exact names, not a rule on the end of a name.
6. **A refusal is loud.** If Google stops accepting an app password for calendar or contacts, those connections show an error that names the OAuth path. Mail is not affected.

## Rejected

- **OAuth as the only path.** It keeps the hardest step of the whole setup for every person who uses Google.
- **Remove OAuth.** Then there is no way back on the day Google closes the app-password path, and no path at all for an account that cannot make app passwords.
- **A shared Google app that people sign in to.** See the context.
- **Read Google only through iCloud**, for people who also add their Google calendar to an Apple device. It reaches only people who have both, and it depends on a setting on a phone.

## Consequences

- An app password has no scopes. It can do more than read, and it opens more than these three services. Postern reads mail, calendar and contacts with it, and writes nothing. This was already true for Gmail. The screen says it.
- The app-password path reads every calendar that the account lists. The OAuth path reads the main calendar only. A person who moves from one path to the other gets more data under the same sector permission. The screen and the guide say so.
- The first path depends on behaviour that Google can change without notice. The guide says so in plain words, and the second path is the answer when it happens.
- Two fixes in the shared CalDAV code come with this change and also serve iCloud: a list of changes that arrives in parts is read to the end before the position is stored, and a server that does not name the signed-in account can still be read.
- One entry that cannot be read never holds back a connection. Two builds failed here in opposite directions: the first skipped such an entry for good, the second kept the whole connection pending for good. The rule now: the entry is tried again on three polls, then once a day, and is given up a week after its first failure, until the source reports a new version of it. Meanwhile the connection is healthy for everything else, its first load ends, and an entry that is read late is recorded as new, unless Postern first met it in a first read of its calendar: then it is history like the rest of that read, and the source's own edit time decides (refined with the calendars' "not news" rule, plan `docs/specs/know-what-changed.md`). A run fails as a whole only when the server drops a large share of the bodies it was asked for. The rule is shared by the calendar and contacts code, so iCloud gets it too.
- What could not be read is said. A connection's freshness gains one field, `unreadable` (a count and a sentence), served from `src/core/freshness.ts` to agents and to the Console. It adds to the freshness tuple of ADR 0023 and changes no state word: a connection with unreadable entries is still "ok".
- After any credential write, the vault holds exactly what the rows point to. The seal of a new secret and the removal of the one it replaces happen in the transaction that writes the row, under one lock per user and provider, for every provider that these routes serve.

