<!-- SPDX-License-Identifier: Apache-2.0 -->

# A Console that says less: Unit 2 design note

Unit 2 owns "Add a source" and every connect screen (`apps/web/src/pages/connect/**`). This note says how the one Google tile and its two ways are shown, what happens to each address and to the tile's connected state, where the folds and the one section toggle go, and what this unit does not do. The plan is `a-console-that-says-less.md`; the cut list (4.3) is its input; the folded-note part is Unit 0's `FoldedNote`.

## 1. One Google tile

What the code does today: "Add a source" draws two Google cards. `gmail` ("your Google account, by one app password", Gmail mark) sits in "Paste a token" and opens `/connect/gmail`. `google` ("confidential · client id + secret", Google mark) sits in "Sign in with the provider" and opens `/connect/google`. Each screen names the other in a 52-word and a 68-word paragraph.

After:

- **"Add a source" draws one card for Google**, in "Paste a token", where the Gmail card was. Its mark is the Google mark the Console already draws for the sign-in card (the `google` provider tile). Its name is "Google". Its sub-line is "one app password, or Google sign-in", so a person whose account cannot make an app password still sees that this card covers them. Its sector run is "Mail · Calendar · Contacts". "Sign in with the provider" keeps Microsoft and Whoop.
- **The card opens the first way**: the app-password screen at `/connect/gmail`. That screen is now named "Google" (masthead, toasts, guide link), with the sub-line "mail, calendar and contacts, by one app password".
- **The other way is one block and a link under the form**: "Google does not promise app passwords for calendar and contacts. If it stops working there, or your account cannot make one, use Google sign-in." The claim "your account cannot make one" carries a fold with its proof (a work or school administrator can turn app passwords off; Advanced Protection does too). Then the link "Connect with Google sign-in →" to `/connect/google`.
- **The Google sign-in screen** (`/connect/google`) is named "Google", sub-line "Google sign-in, with your own app". Its own other way: "Or use one app password: mail, contacts and every calendar, with no Cloud project. Google does not promise it for calendar and contacts." and "Connect with an app password →". Its creates line says "main calendar only".

### The addresses

Nothing moves. Both screens keep their address and render what they rendered:

| Address | Before | After |
|---|---|---|
| `/connect/gmail` | the Gmail app-password screen | the same screen, named Google |
| `/connect/google` | the Google sign-in screen | the same screen. It stays the OAuth return target (`?oauth_error=`) and the target of Settings' link to edit the OAuth app. |

No redirect is added, and no slug or provider key changes (`gmail` is the key existing rows carry, and the field-guide slug).

### The connected state

A card is "connected" when either way of connecting it holds a live (not revoked) connection. The relation "these two screens are the same account" already exists once in the catalog (`otherPath`), so the card's provider keys are derived from it: the Google card is connected for a live `gmail` connection or a live `google` connection. Every other card has no other way, so its rule is unchanged.

### The truths it keeps, and where

- Google does not promise app passwords for calendar and contacts: the other-way line on both screens.
- A work or school account may not be able to make one: the fold on "your account cannot make one".
- The app password reads every calendar; Google sign-in reads only the main calendar: the app-password footnote ("every calendar included"), the sign-in creates line ("main calendar only"), and the sign-in screen's other-way line ("every calendar").
- The same account by both paths gives every item twice, so the second path starts paused and asks: the same-account question on the app-password screen; on the sign-in screen, the held notice with a fold that gives the reason.
- Never enter the Google password itself: the form lead and the field label.

## 2. The guide link

It moves from the foot of the steps to the top, directly under the steps header, on all nine screens. Same words, same one derivation (`guideUrl`). The long walkthroughs of Google's and Microsoft's screens shrink to one line each; what they lose (the 403 diagnosis, what the wrong button does) is already in the field guide.

The Apple Health screen, once an endpoint is minted, also links the remote-access guide beside the sentence about the host (`REMOTE_ACCESS_GUIDE_URL`, which the Console already links). No new guide address.

## 3. Folds and the section toggle

- `FoldedNote` on: the Google other-way line (which accounts cannot make one); the Google sign-in held notice (why it starts paused); the Apple Health footnote (nothing can read Apple Health from off the phone); the Apple Health body, "How Postern reads this body" (the five key rules).
- One section toggle: "Build the request yourself" on the Apple Health screen, a plain `<button aria-expanded aria-controls>`, closed on load. It holds the JSON body, its copy button, the Shortcuts route, the date rule and the key-rules fold. The lead path (Health Auto Export) never needs it.

## 4. The false statements in these files

- "A device is already pushing Health data here." The code checks only that a connection exists. It becomes "Apple Health already has an endpoint here. Create another only for a second device."
- "the shortcut posts straight to your own gateway" while the steps lead with Health Auto Export: "Your phone posts straight to your own gateway". "samples stream in" and "state changes stream in live" are deleted.
- Found here: "waiting for the first push" stays on screen after the phone has pushed, because nothing checks it. The minted screen now reads the minted connection from the list it already polls, and shows "Last synced {t}" once the served clock is set.
- Also: iCloud's "scoped" app password (an app password has no scopes), and Plaid's "Console defaults to Production" (it always sends production; there is no choice to default).

## 5. What this unit does not do

- No route, no redirect, no API call, no data shape, no colour, no new mark. The Gmail envelope mark leaves the connect pages; Sources keeps drawing it.
- It does not rename the `gmail` provider anywhere outside `pages/connect`. Sources still names those connections "Gmail" (`api/format.ts`); that is reported, not changed here. (Superseded by the fix round: see section 6.)
- It does not remove Microsoft's disabled client-secret field: it is the plate's form, and its ghost text is the one place the screen says no secret is needed.
- It does not touch the docs site. The history line ("when this was written") leaves the Console; README, SETUP and the agent setup contract keep it.

## 6. One name for a Google connection (fix round, F6)

The rule: **a Google connection is "Google", whichever way it was made, and its way follows in parentheses: "Google (app password)" for a `gmail` connection, "Google (sign-in)" for a `google` one.** The way is always said, because the two ways can stand side by side: both can hold calendar and contacts, and the second starts paused. Where the subject is the Google account rather than a connection (the Add-a-source tile, the two connect screens' mastheads, "Google refused it", "Google does not promise…"), the word is "Google" alone and the screen's sub-line names the way, as section 1 set.

It lives in one place, the brand table of `api/format.ts`, so every surface that names a provider gets it: Sources (group heads, the masthead sentence, the revoke confirm and toast), the connection detail (title, crumb, banner, the held label, the resume refusal), the erase picker, Home (the sector card and the attention band), the lens, the inspector's source cell and the record drill, and the OAuth return toast. On the app-password screen, the toast and the stored-password line name the connection the same way. The Sources sub-line for an app-password connection drops "app-password ·", since the name says it. The mail glyph keeps its drawing and is named "Google", like the Google glyph; the text beside it carries the way. No provider key, route or wire value changes.
