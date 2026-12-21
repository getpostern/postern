# Google: mail, calendar and contacts with one app password

## The problem

A person who uses Google has the hardest setup in Postern.

- Mail is one screen: a Gmail address and an app password.
- Calendar and contacts are a second, separate setup, and it is the longest one in the product. The person must open the Google Cloud console, pick or create a project, enable two APIs, set up a consent screen, add their own address as a test user, create an OAuth client, copy a redirect address, copy a client id and a secret, and then pass two Google screens that read as failures.
- The mail screen has its own defect. A first-time user took the Postern form for a Google sign-in form, and came away believing that Google makes the app password by itself once 2-Step Verification is on. It does not: the person makes it.

iCloud shows what the setup could be: one address and one app password, and mail, calendar and contacts all connect.

## Proof that it is real

- The two Google cards in the Console are `gmail` ("app-password over IMAP") and `google` ("register your own app, then consent") in `apps/web/src/pages/connect/catalog.ts`. The comments on the second card list the dead ends that were hit on a fresh install: the API that must be enabled and the deprecated one that looks like it, the test-user rule, and the two consent screens. Each step exists because somebody was stuck there.
- The words of the first-time user about the mail screen, in general terms: the address and password boxes next to the steps looked like a Google sign-in, and the steps read as if Google would make the password after 2-Step Verification was on.
- A trial on one real personal Google account, in December 2026, counts only:
  - The app password that opens Gmail over IMAP also opened Google's CalDAV and CardDAV servers.
  - Contacts ran through Postern's existing iCloud contacts code with no change to it. Several hundred contacts came in on the first sync and none on the second.
  - Calendar failed in Postern's existing code ("DAV connect failed"), for two reasons that the trial then isolated.
    1. Google does not answer the question the code asks first, "which account is signed in". The library then cannot find the account and stops.
    2. Google sends the list of changes in parts of 250, each part with a "more to come" mark and the position for the next part. The existing code reads one part and then takes the calendar's newest position. Everything in the later parts would be skipped, in silence, and never read.
  - With both points corrected in a trial copy, more than 800 calendar rows came in from three calendars, the second sync wrote nothing, and every one-time event that Google itself listed was there.
- Google's own documents describe CalDAV and CardDAV with OAuth only. Access with an app password works today. It is not promised.

## What must be true at the end

### One setup

- A person enters one Google address and one app password, once, and gets mail, calendar and contacts. It is one screen in the Console and one request for an agent that does the setup.
- A person who connected Gmail before this change keeps that connection, its rows and its sync position, untouched. Nothing new is read after the upgrade. Calendar and contacts start only when the person asks for them, and they can ask from the Console without making a new password if the stored one still works.
- The OAuth path stays and still works, as the second path. The screen says when to use it: an account that cannot make app passwords (a work or school account whose administrator turned them off, an account in Advanced Protection), or the day Google stops accepting an app password for calendar and contacts.
- A person cannot end up, without being told, with the same Google calendar or address book connected by both paths, because an agent would then get every event and every contact twice. Postern cannot know from what it stores that two connections are the same Google account, so it does not guess. When the second path would read a sector that the first path already reads, Postern does not start it until the person has said whether it is the same account and what to do then.
- One Google account by app password at a time. Today a second Gmail address silently replaces the first and keeps its sync position. That is refused, with words that say why.
- The general request that adds a sector to a stored credential (`POST /api/connectors`) cannot be used to add calendar or contacts to a Gmail credential around these checks.

### The screen cannot be misread

- The form cannot be taken for a Google sign-in. The steps come first and in order: turn on 2-Step Verification, make an app password yourself, paste the address and the app password into Postern.
- The label of the field carries the warning (an app password, not the Google password), and one line that is easy to see says never to enter the normal Google password.
- The steps say that 2-Step Verification only makes the app-passwords page exist. The person makes the password.
- The screen says what one app password opens, and that Postern only reads.

### It fails loudly

- A wrong password and a revoked password fail at the moment of connecting, with words that say what to do. A connection never shows as connected with no rows because the password was refused.
- Postern cannot see that an account has no 2-Step Verification. Such an account has no app password, so what arrives is the normal Google password. Anything that is not shaped like an app password is refused before it is sent anywhere, and the words for a refusal name the possible causes in order.
- Every answer from a calendar or contacts server is checked. An answer that is not what was asked for (a refusal, a server error, a web page) is an error. It is never read as an empty list. The shipped code has this defect for iCloud too: a server error on a contacts listing marks every contact removed, and a failed change report can move the position past changes that nobody read. Fixing it changes what iCloud does on a failed answer, on purpose.
- If Google refuses the password for calendar or contacts at the moment of connecting while mail works, mail is connected, and the refused sectors are not created, so Google is not asked again every few minutes with a password it refused. The person reads which sectors were refused and that the OAuth path is the answer.
- A password that stops working later puts each connection that uses it in an error state, with a message that says the password was refused, as the Gmail mail connection does today. (The iCloud message for a refused password is the same text as for a network failure. That is a defect, not a model.)

### The rows are right

- Postern never skips part of a list of changes. When a server sends the list in parts, Postern reads every part before it stores the new position. If a sync stops between two parts, the next sync loses nothing. Prove it with a fake server that sends parts, and with the mutation that stops after the first part.
- A server that does not answer the account question can still be read. iCloud keeps working exactly as before: the iCloud tests pass unchanged, and you say what you did to be sure.
- Repeating events, all-day events, events in other time zones and the person's own reply to an invitation come out as they do for iCloud. All calendars that the account lists are read, as for iCloud. The OAuth path reads the main calendar only. The screen and the guide say so, because the person gets more data this way.
- A second sync of an unchanged account writes nothing.
- Removed events and removed contacts are marked removed.

#### After the reviews of the gateway build

Two rounds of review changed this section. The first build skipped an entry for good when its body did not come back. The fix round then kept such an entry pending for good, and with it the whole connection. Two failures of one kind, in opposite directions, mean that the requirement was missing. Here it is.

- **An event that any calendar of the account still serves is not removed.** One event can be in two calendars of one account (same UID). The row keeps its id while any copy exists. When the copy that is shown goes, the row takes the other copy's values as a change to the same row.
- **One entry that cannot be read never holds back the rest.** An entry can fail in ways that do not heal: the server refuses that one entry every time, or its body is not valid calendar or contact data. Such an entry is tried again on the next poll and then on a slow schedule, and it is given up after a stated bound. Meanwhile, and after, the connection is healthy for everything else: it is not shown as syncing, its first load ends, and its changes are recorded. A body that came back and cannot be read is the same case whether or not that entry failed before.
- **What could not be read is said, not hidden.** Where the person and an agent already look at a connection's health, they can see that some entries could not be read, and how many. A gap that nobody can see is the thing this product must not have. Use the surface that exists; if none fits, report what is missing and do not invent one.
- **A broken run is still a failed run.** When a server drops a large share of the bodies in one run, that is the server failing, not a few bad entries. The run fails loudly and is tried again, as before. Say where the line is and why.
- **An entry that arrives late is recorded as new.** If an entry is read after the first load ended, the record of changes says it appeared. That reports a little too much. It never hides a change. Refined later for calendars: an entry that Postern first met in a first read of its calendar is history like the rest of that read, and stays quiet when the source says it was last changed before Postern began to watch.
- **The position is stored together with the list of entries still owed**, so nothing is skipped and nothing is read twice. A missing entry (`404`) is a removal only in the answer to the request that the list of changes started; in a re-read it means "not back yet".
- **Connecting adds what it names and leaves the rest as it is.** "Add contacts" does not start a calendar that the person paused. A new password for a connection in an error state makes it work again; it does not undo a pause or an unanswered same-account question.

### The password stays safe

- The app password goes to named Google hosts and nowhere else, also when a server answers with a redirect. The iCloud code has a guard for Apple's hosts (`makeGuardedFetch` in `src/connectors/dav-core.ts`), but it is a rule on the end of the host name. The same rule for `google.com` would allow hosts that serve other people's content. Google needs exact host names: the trial saw `www.google.com` for calendar and `www.googleapis.com` for contacts. The property to prove: every request goes to a listed host, each hop of a redirect is checked, and any other host is refused and gets no password.
- The password is never in a log line, an error message, a URL or a row. Only its reference into the vault is stored.
- Nothing is written to Google. Every sector stays read-only.

### The texts agree

- The setup guide, the setup contract for agents (`setup-with-your-agent.md`), the README and the Console say the same thing: one app password is the first path, OAuth is the second, and the first path depends on behaviour that Google does not promise.
- List in the pull request every text outside this repository's code that becomes false. The public documentation site is a separate repository and is corrected at merge.

## Order of work

Three pull requests.

1. The shared fixes in the CalDAV and CardDAV code: every answer is checked, and a list of changes that arrives in parts is read to the end. First a record of what the iCloud path does today, then the fixes, so that the record shows what changed for iCloud and what did not. This can start at once: it does not touch the calendar file that the repeating-events fix changes.
2. Google in the gateway: the path for a server that names no account, the host guard, one credential for three sectors, the connect request, the same-account question. It starts from `main` after the fix for repeating events (`docs/specs/repeating-events-right-dates.md`) is merged, because it edits the same calendar file.
3. The Console screen and the texts.

The builder's design is in `google-by-one-app-password.design.md`. It is the builder's own note, and it may change during the build. Where it differs from this plan, this plan decides.

## Limits that bind

- ADR 0043 is part of this plan. Read it first.
- No Gmail scope and no Gmail API, ever (ADR 0002). Mail stays IMAP.
- Read-only, and never more than the credential allows.
- Permission is by sector. A granted sector covers every provider in it. Do not add a switch per calendar.
- The control plane does not change shape: one credential, one connector row per sector. The registry is keyed by provider, and the iCloud composite (`src/connectors/apple.ts`) shows how one credential serves three sectors.
- The loopback `Host` allowlist is the only guard on the connect routes. Do not add a second kind of auth there, and do not weaken that one.
- No new dependency with a GPL, AGPL or SSPL licence.
- Fixtures use invented people, addresses and events. This repository is public. A real response captured from a server must be scrubbed before it becomes a fixture.
- The Console has its own rules for layout, marks and colour. Read `docs/design/soul.md` and ADR 0031 before you touch `apps/web`.

## What this change will not do

- It does not remove OAuth, and it does not move an existing OAuth connection.
- It does not protect the gateway from a hostile invitation. A calendar event that the library cannot finish can stall or crash the process today, for iCloud. A Google calendar takes invitations from strangers too, so this change gives that problem a second way in. The protection is its own plan. Say in the pull request that the risk is there.
- It does not add writing to calendar or contacts.
- It does not add Outlook, or any other provider.

## Traps

- The trial proved one personal account, on one day. Not proven: a work or school account, an account with many thousands of events, changes after the first sync, and a repeating event checked date by date against Google's own list. The last check with a real account is done at merge, by a person. Say what you could not prove.
- A wrong password gives zero rows and no error on the calendar path. That is in the shipped code, not only in the trial copy, and it is the exact failure this plan forbids.
- Google's answers have shapes the iCloud fixtures do not have: XML prefixes `D:`, `cs:` and `caldav:`, an `@` written as `%40` in addresses, a position that looks like a URL, a `507` mark on the last entry of a part that is not the last part, and no CDATA. A fixture written from the iCloud shape will pass and prove nothing.
- Google lists more than calendars at the account address: an inbox, an outbox and a user entry. Only the calendars are calendars.
- The contacts address is reached through a redirect. In the trial it stayed on one host. A guard that follows any redirect sends the password to whoever answers.
- Google answers a wrong password and a missing 2-Step Verification in ways that are easy to mistake for an empty account. Find out what each answer is, with a fake server that copies the real status codes.
- The mail connector keeps a warm IMAP session per credential and closes it when the credential is revoked. One credential now serves three connections. Revoking it must stop all three.
- `gmail` is a provider key that existing rows carry. A rename, or a second key for the same password, must not orphan a connection, its rows or its stored secret.
- The signature defect of this repository is a test that cannot fail. For each property above, run the mutation and show the test go red.
