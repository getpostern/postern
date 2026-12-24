<!-- SPDX-License-Identifier: Apache-2.0 -->

# A Console that says less

## The problem

The Console makes a person read too much. A person opens it for a minute: to connect a source, to see why something is red, to mint a key, to see what an agent asked for. On most screens they must first read a paragraph that explains the idea of the page, then notes under each control, then the caveats.

The cause is structural. The Console has no place to put an explanation, so every reason and every proof sits in the page in full. Each review round of the last weeks asked that a text be exactly true, and exact became long, because the only place for the proof was the sentence itself.

Some of what the Console says is also false today. A short version of a false text is still false, so those are part of this work.

## Evidence

A review of every user-facing string against `main` on 24 December 2026. The full result, with each text before and after, is the annex `a-console-that-says-less.cut-list.md`.

1. About 11,400 words of copy in all; 5,762 on the first view of all screens. 191 sentences of more than 14 words. The longest single text is 96 words (the note under the Wake-ups list).
2. The same fact is said again on one screen: about 1,390 words. Example: what Revoke ends is said in seven places.
3. A mechanism is explained where the person needs only the state and the next step: about 1,110 words.
4. Text repeats what the layout already shows: about 400 words. One count is said four times on the home page.
5. The whole app has one disclosure (`aria-expanded` once, in the inspector). There is no fold and no footnote part.
6. `/agents` does three jobs on one page and shows 690 words on load. Four paragraphs stand before a two-row table. `/agents/:agentId` draws the full wake-up help again.
7. Settings shows every person the private callback origins (59 words and an input) and an eight-row table of what a stranger can reach, always open. It also copies the remote-access runbook into the page; a comment in the code says the Console cannot link to a document, which is no longer true.
8. "Add a source" shows Google twice: a tile named for mail that also opens calendar and contacts, and a second tile for Google sign-in.
9. Controls that cannot act are shown with a paragraph that excuses them (a disabled Reconnect, a disabled Sync now, a per-connection Export that exports everything).
10. Fifteen statements that are false or cannot be reached: section 5 of the annex, "Statements that are false or unreachable today". Among them: the erase screen says a Plaid bank "stays connected" when the erase unlinks it at Plaid; "Exported." shows before the download has worked and unlocks erase; "Stream · live" prints for a stream that is down; the home page says "nothing stale" and "need you" when neither holds; the merge question says "reversible" and "stays answered"; a mistyped address shows "This page is being ported."

Confirm each item in the code before you change it. The annex can be wrong in a detail, and line numbers drift.

## Acceptance

1. **The first view says the state and the next step.** On every screen, in its common state, no sentence that shows without an action has more than 14 words, and no block of prose that shows without an action has more than two sentences. The one exception is the banner for a connection that is loud and does not need the person: the freshness grammar's four facts stay, in short sentences.
2. **An explanation has a place.** The Console has one part for a folded note, closed on load, opened by the person, usable by keyboard and by a screen reader. The claim stays visible on its line; only its proof folds. Every mechanism that the cut removes from a page either goes into such a note, into a confirm, into the guide it links to, or is deleted because another place already says it. Nothing true that protects the person is lost.
3. **A fact is said once per screen,** at the control where it changes the decision. A consequence is said in the confirm.
4. **One word per thing, across the Console.** One name for the clock, one verb for the button that syncs, one word for the finance merge, and the freshness captions word for word as the server serves them.
5. **A warning that protects the person stays,** shorter: the vault key, erase, publishing to the internet, a key shown once. One of them is added: a screen says where the vault key lives and what destroys it.
6. **Every statement in section 5 of the annex ("Truths that must survive") is still true and still findable** after the change. The builder's report says where each one lives.
7. **No statement of the "false or unreachable" list remains.** Each is corrected by a changed text or a changed behaviour, whichever makes it true with the least change, or is shown to be true after all. Where the honest correction is a behaviour (the export seal, the stream label), it is a behaviour.
8. **The layout changes** of section 6 of the annex are made: the key register first and the wake-up help folded; one agent's page without the second copy of the help; the rarely needed Settings parts closed until opened; one Google tile with the app password as the first way; the guide link at the top of the steps; no control that cannot act; a count shown once; an own page for an unknown address.
9. **The numbers are reported the same way they were measured:** words on first view and in all, and sentences over 14 words, per screen, before and after.
10. **Nothing else changes.** No route, no API call, no data shape, no colour, no mark. A screen keeps its jobs.

## Constraints that bind

- **The design constitution** (`docs/design/soul.md`) and **the freshness grammar** (`docs/design/freshness-grammar.md`). Where a rule of this plan meets the grammar, the grammar wins: agents read the same words. One line of the grammar changes with this work: its verb for the button becomes the one the Console ships.
- **The locked-assets plate is the source for every mark and colour.** The new folded-note part uses the tokens, type and spacing the Console already has. No new colour, no new icon, no size taken from a picture. If it needs something that does not exist, stop and report.
- **The freshness derivation stays in one place.** A page never works out for itself whether a connection is stale, loud or needs the person.
- **Every value is real.** No text or number from a design plate or an example goes into the product.
- **Text for a state the code can reach, and a claim the code checks.** When you cut a text, check that its state exists.
- **Tests that assert a text are changed with the text,** and each new test is shown to fail when the thing it guards is broken.
- **Do not start the Console's dev server or preview on this machine.** The local address it would proxy to can be a live install. Verify with the test suites.

## Traps already paid for

- **A caveat on every sentence** is how the Console got here. Say a limit once, where the person decides.
- **A healthy word is a lie waiting to happen.** "live", "streaming", "Delivering" were each shown for a thing that was down. A healthy thing shows its last time, not a word.
- **"Needs you" is narrow.** It is said only when the server says the person must act. A source that fails and is retried is "not syncing".
- **A tooltip is not a place.** It hides from touch and from a keyboard. The folded note must be reachable by both.
- **A cut can remove the only statement of a truth.** Before you delete a sentence because "another place says it", open that place.
- **A disabled control with a reason** was each time a missing decision. Show the control when it can act.

## Units

One unit goes first, because the others use its part. Then four run side by side. Each touches only its own files.

- **Unit 0:** the folded-note part and the shared texts (`apps/web/src/kit/**`, `apps/web/src/api/exposure.ts`, the shared constants the annex lists in 4.0); the shell, the home page, the sector lenses, the inspector, the record drill, the unknown-address page (`apps/web/src/App.tsx`, `pages/gatehouse/**`, `pages/lenses/**`, `pages/inspector/**`, `pages/_placeholder/**`); the one changed line of `docs/design/freshness-grammar.md`. Annex 4.0 and 4.1.
- **Unit 1:** Sources and the connection detail (`pages/sources/**`). Annex 4.2.
- **Unit 2:** Add a source and the connect screens (`pages/connect/**`). Annex 4.3.
- **Unit 3:** Agents and keys, mint a key, the hosted-client page, one agent (`pages/agents/**`). Annex 4.4.
- **Unit 4:** the ledger, Settings, erase (`pages/records/**`). Annex 4.5.

A text that one unit owns and another unit's screen shows is changed by its owner. A unit that needs a change in a file it does not own reports it and does not make it.

## Out of scope

- The setup guide and the documentation site. They quote the Console and follow this change.
- Any change to what the server does, except where a false statement can only be made true there; then stop and report first.
