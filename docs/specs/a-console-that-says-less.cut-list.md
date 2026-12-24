<!-- SPDX-License-Identifier: Apache-2.0 -->

> This file is the cut list for `a-console-that-says-less.md`: a reviewed proposal, made on 24 December 2026 against `main`. It is an input. A row may be improved by its builder as long as the plan's rules and the truths in section 5 hold. Line numbers drift: find the text, not the line.

# Postern Console: copy and UX review

24 December 2026. Read-only review of `apps/web/src` of this repository. Nothing in the repository was changed, run or tested. All `file:line` references are under `apps/web/src/` unless they say otherwise.

**The short version.** The Console renders about 11,400 Console-authored words across its screens and states. That is about 10,700 when a shared text counts once. It also renders about 191 sentences of more than 14 words. The cut proposed here takes it to about 7,400 words and 0 such sentences, and it makes no statement false. The words a person sees on first load drop by 42%. Most of the length comes from five habits: the same fact said again on one screen, a mechanism explained where only the state and the next step are needed, text that repeats the layout, hedges, and precise statements about what Postern does not do. The Console also has no footnote or disclosure device at all, so every proof has to sit inline at full length. The cut also exposed 15 texts that are false or unreachable today (section 5). They need fixing whether or not the cut happens.

**How the numbers were made.** I made a mechanical inventory of every string literal, template and JSX text in the non-test source files: 995 strings of 3 or more words, about 10,300 words in all. Five parallel passes, one per page group, then traced each string to the screen and the state where it renders, and wrote the cut. I checked their quotes against the source with a script: every flagged quote was a template or a sentence built from adjacent parts, and none was invented. I also checked the serious findings myself in the code (the merge reversal, the erase of Plaid banks, "Stream · live", "nothing stale", the export seal). A word is a token with a letter, a digit or a brace. A placeholder such as `{t}` is one word, and "—", "·" and "→" are not words. Data values (names, amounts, record contents) are not counted.

**A note on soul.md.** `docs/design/soul.md` sets the voice, but it has no rule on word count, density or length. Its §10 says the Console was "deliberately out of scope for now". The passages that bind copy are: §3 (the keeper "never hovers, never hedges"), §5 ("claims carry footnote markers; footnotes point at the source"; "every claim traceable to code"), §2 ("instruments, not dashboards — a few meaningful gauges beat a grid of widgets"), §8 (exactly one wink per surface), §11 (no marketing absolutes; no claims without footnotes) and §12 ("a technical reader trusts it more because of how it looks"). `docs/design/freshness-grammar.md` binds every sync caption, state word and verb. Section 3 checks each rule against these.

## 1. The picture in numbers

Common state: a gateway with several healthy sources, two agents with keys, nothing wrong. First load is everything visible without a click. Worst state is the most words visible at once in one realistic state: an error, an empty state, help that is expanded, or a confirm that is open. "All copy" is every Console-authored word that the screen can render in any state. "Long" counts the sentences of more than 14 words that the screen can render in any state. The shell (the rail and its footer, 23 words) is counted once and not in each page.

| Screen | Route | First load | Worst state | Long sentences | All copy |
|---|---|---|---|---|---|
| Shell: rail, footer | every page | 23 | +0 | 0 | 37 |
| Gatehouse | `/` | 177 (first run 93) | +20 (two attention banners) | 6 | 341 |
| Sector lens | `/sectors/:sector` | calendar 107 · mail 130 · home 103 · finance 146 | +45 (finance: one needs you, one not syncing, two trust flags) | 3 | 530 (six sectors) |
| Confirm a merge | `/sectors/finance/merges/:bankKey` | 225 (finance lens 146 + question 79) | 28 in place of the question | 2 | 102 (the question block) |
| Inspector | `/sectors/:sector/inspect` | finance 68 · calendar 62 | +27 (schema on an older gate) | 2 | 404 (six sectors) |
| Record drill | `/sectors/:sector/inspect/:id` | 61 | +55 (merged row, live fetch fell back) | 4 | 202 |
| Sources | `/sources` | 177 | +75 (banks read failed, a group needs you, Remove confirm) | 3 | 354 |
| Connection detail | `/sources/:connectionId` | poll, shared credential 176 · single poll 108 · Plaid 180 · Home Assistant 150 · Apple Health 161 | +68 poll · +67 Plaid · +83 Home Assistant · +30 Apple Health · +82 Google same-account hold | 14 | 972 (+71 freshness captions, shared) |
| Add a source | `/connect` | 153 | +3 | 1 | 156 |
| Connect iCloud | `/connect/icloud` | 81 | +54 | 2 | 173 |
| Connect Gmail (Google by app password) | `/connect/gmail` | 309 | +231 | 11 | 603 |
| Connect SimpleFIN | `/connect/simplefin` | 100 | +42 | 0 | 188 |
| Connect Home Assistant | `/connect/home-assistant` | 136 | +52 | 1 | 221 |
| Connect Microsoft | `/connect/microsoft` | 154 | +43 | 4 | 218 |
| Connect Google (own OAuth app) | `/connect/google` | 326 | +96 | 13 | 443 |
| Connect Whoop | `/connect/whoop` | 96 | +53 | 3 | 170 |
| Connect Plaid | `/connect/plaid` | 116 | +73 | 4 | 234 |
| Connect Apple Health | `/connect/apple-health` | 325 | +100 (endpoint just minted) | 12 | 479 |
| No such source | `/connect/<unknown>` | 24 | +0 | 0 | 24 |
| Agents & keys | `/agents` | 690 | +80 | 30 | 1,235 |
| Mint a key: form | `/agents/new` | 116 | +14 | 5 | 229 |
| Mint a key: reveal once | `/agents/new` (a state) | 211 | +27 | 6 | 285 |
| Connect claude.ai or ChatGPT | `/agents/connect/hosted` | 298 | +22 | 14 | 650 |
| One agent | `/agents/:agentId` | 437 | +188 | 22 | 912 |
| The ledger | `/ledger` | 77 | +109 | 7 | 290 |
| Settings | `/settings` | 402 | +517 (published by the box, nothing arrived, setup open) | 38 | about 1,550 |
| Erase data | `/settings/erase` | 50 | +57 | 3 | 248 |
| Not found | `*` | 25 | +0 | 0 | 25 |
| Page failed to load | any | 23 | +0 | 0 | 23 |
| **All screens** | | **5,762** (summed over the 33 rows and variants) | | **210** (191 counting a shared text once) | **about 11,400** (about 10,700 counting a shared text once) |

What the numbers say:

- **Four screens are a page of prose before anything else.** On first load, `/agents` shows 690 words, `/agents/:agentId` 437, Settings 402, the Google connect screen 326 and Apple Health 325. A person who comes to mint a key reads more than a long email first.
- **The worst states are where the length grows.** Settings goes from 402 to 919 words when the gate is published by the box and nothing has arrived. An agent page goes from 437 to 625. The Gmail connect screen goes from 309 to 540.
- **Agents is the heaviest group.** On `/agents`, 379 of the 690 first-load words are wake-up help (166 words of help, a 96-word actions note, a 68-word streams note). The same 166-word help renders again on every agent page (`pages/agents/WakeUps.tsx:289-295` ignores `agentId`).
- **The long sentences cluster.** Settings has 38, `/agents` 30, the agent page 22, the hosted-connect page 14, connection detail 14, and the Google and Apple Health connect screens 13 and 12. The longest single text is 96 words (`pages/agents/wakeUpModel.ts:34`).

## 2. The patterns that make it wordy

How much each pattern costs: I added up the words that each cut row removes, and split a row evenly between its tags. The ranking: **P2 same fact again** about 1,390 words · **P3 mechanism** about 1,110 · **P7 repeats the layout** about 400 · **P1 hedge** about 240 · **P4 what Postern does not do** about 230 · P10 sentence for a value about 200 · P6 docs material about 140 (undercounted, because moved text is counted as kept) · P9 history about 130 · P5 two paths in full about 130 · the rest under 70 each. Two habits of style feed most of these. Of the 157 strings that hold a sentence over 14 words, 61% contain an em dash, which joins two sentences into one. And 56% contain a negative ("not", "never", "nothing", "can't").

1. **P1. A caveat or hedge attached to the sentence.** "An app password opened calendar and contacts on a personal Google account when this was written." (`pages/connect/catalog.ts:200`) · "That is not the same as having reached the end — nothing on this page can tell you whether there are older entries or not." (`pages/records/ledger.ts:241`)
2. **P2. The same fact said again on one screen.** On Erase, "no undo" shows three times at once: "Hard-delete by scope. Export a bundle first — there is no undo and no import." (`pages/records/EraseConfirmPage.tsx:134`), "…but the data is gone, and there is no undo." (`pages/records/erase.ts:54`) and "Export a copy first — there is no undo and no import." (`kit/ConfirmBar.tsx:80`) · "Granting a sector grants read and act across every provider in it — there is nothing narrower to grant." (`pages/agents/AgentsPage.tsx:251`) is said six times across three agent screens (also `pages/agents/MintKeyPage.tsx:259`, `pages/agents/ReadActNote.tsx:75`, `pages/agents/AgentDetailPage.tsx:288`).
3. **P3. A mechanism where the state and the next step are enough.** "The gateway serving this Console is already running and already owns its stdin — nothing can attach to it, and under the Docker quickstart there is no stdin to reach at all." (`pages/agents/ConnectRecipes.tsx:68`) · "This gateway is answering on this address right now — it mounted it when it started, and it keeps answering until it restarts." (`pages/records/settings.ts:184`)
4. **P4. A legal-sounding precision about what Postern does not do.** "This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again." (`api/exposure.ts:31`, rendered on five screens) · "Connecting again replaces the stored credential — it won’t create a second copy." (`pages/connect/ConnectProvider.tsx:709`)
5. **P5. Two paths explained in full where one is the default.** "Use Google sign-in instead if your account cannot make app passwords (a work or school administrator turned them off, or Advanced Protection is on), for a second Google account, or if Google stops accepting the app password for calendar and contacts. Google sign-in reads calendar and contacts, and only your main calendar." (`pages/connect/catalog.ts:217`, and its 68-word mirror at `:393`) · "Off by default; stdio and pasted keys need no exposure at all." (`pages/agents/ConnectHostedPage.tsx:74`, inside the step that tells you to publish)
6. **P6. Help that belongs in the docs.** "Keep the --bg: without it the command holds the configuration in the foreground and never gives you a prompt back, and a Ctrl-C is then the only thing between you and a configuration you never read." (`pages/records/settings.ts:517`) · "Searching "contacts" surfaces the deprecated legacy Contacts API first; enabling it does nothing. Contacts come through the People API. A 403 right after a good consent means one of these APIs isn't enabled yet." (`pages/connect/catalog.ts:368`)
7. **P7. Text that repeats what the layout already shows.** "Three steps." above a numbered list of three steps (`pages/agents/ConnectHostedPage.tsx:269`) · "How often Postern re-syncs this connection." under the label "Poll cadence" (`pages/sources/ConnectionDetail.tsx:675`)
8. **P8. A build or version apology.** "This gate is running a build from before it could show the Console what an agent sees. Nothing is wrong with your data — update the gate and this will fill in." (`pages/inspector/InspectorPage.tsx:206`) · the same shape at `pages/lenses/AgentsBand.tsx:205` and `pages/inspector/RecordDrillPage.tsx:74`
9. **P9. History or design rationale shown to the person.** "so a bank you add tomorrow can’t quietly drift onto a different schedule" (`pages/sources/ConnectionDetail.tsx:755`) · "Step five is the kind one; the command below refuses out loud and hands you the link." (`pages/records/settings.ts:495`)
10. **P10. A sentence where a value would do.** "This key lapses in {days} days, which isn’t one of the presets." (`pages/agents/AgentDetailPage.tsx:390`) · "The Bridge charges a small fee, by the month or by the year." (`pages/connect/catalog.ts:236`)
11. **P11. A creed or slogan inside a working caption.** "The raw cache — for verification, not analysis." opens six subtitles (`pages/inspector/registry.ts:300`, `:326`, `:333`, `:340`, `:347`; `pages/lenses/lensmeta.ts:99`) · "swap the harness, keep the context" inside the address caption (`pages/gatehouse/GateAddress.tsx:67`)
12. **P12. Two words for one thing, or one word for two.** The grammar's one clock "Last synced {t}" is also "Last heard" (`pages/sources/SourcesPage.tsx:111`), "last heard {t}" (`pages/gatehouse/GatehousePage.tsx:95`), "streaming" (`pages/sources/model.ts:235`) and "last event {t}" (`pages/sources/ConnectionDetail.tsx:821`) · one merge is "union", "shadowed", "merged (winner)" and "deduped" (`pages/inspector/cells.tsx:161-169`, `pages/inspector/record.ts:103`, `pages/lenses/SectorLens.tsx:439`)
13. **P13. A sentence that argues with a past bug, not with today's reader.** "which says nothing about how the gate is configured" (`api/exposure.ts:31`) · "The trail has no total to quote — say what you searched, not what you assume." (`pages/records/LedgerPage.tsx:262`)
14. **P14. Copy the code no longer backs.** "Either answer is reversible, from the account’s own page." (`pages/lenses/MergeQuestion.tsx:77`) · "A device is already pushing Health data here." (`pages/connect/ConnectProvider.tsx:707`, the code checks only that a connection exists)
15. **P15. One text drawn twice by construction.** `EXPOSURE_UNANSWERED` fills three slots of Settings at once (`pages/records/SettingsPage.tsx:145`, `:356`, `:544`) and two slots of one card (`pages/agents/ConnectHostedPage.tsx:190`, `:312`) · the 166-word wake-up help on `/agents` and again on every agent page (`pages/agents/WakeUps.tsx:289-295`)

The root cause sits under the patterns. The Console has no footnote, no disclosure and almost no docs links: there is one `aria-expanded` in the whole app (`pages/inspector/InspectorPage.tsx:187`), no `<details>`, and the only external links are the field guides and one remote-access guide (`pages/connect/catalog.ts:557-601`). When each review asked for a text to be exactly true, the only place to put the proof was the sentence itself.

## 3. The rules I propose for a cut

1. **A state line has at most 10 words. It uses the freshness grammar's captions verbatim, and one word per state and per concept across the whole Console.**
2. **A sentence that shows by default has at most 14 words. A text block that shows by default has at most two sentences and 25 words.**
3. **A banner is a cause of at most 8 words, one sentence of state or next step, and at most one action. Reconnect is the action only when the server says `needs_person`.**
4. **A mechanism goes into a folded footnote of at most 60 words, marked on its line ("Why?" or a footnote mark). A walkthrough of another company's console goes to the field guide, linked once at the top of the steps.**
5. **Say a fact once per screen, at the control where it changes the decision. Put a consequence in the confirm, not in the page prose.**
6. **Say what Postern does. A "does not / cannot / never" sentence stays only when it protects the person, and then it points at its proof.**
7. **Tell the default path in full. An alternative is one line that links to its own screen or section.**
8. **Never repeat the layout: a heading, a label, a button or the count beside it. No creed or slogan in a working caption. One wink per surface.**
9. **Use a value in place of a sentence where you can: "Expires in 45 days", "Shown once", "443 only", "10 s to daily".**
10. **Write copy only for a state the code can reach and a claim the code checks. When a flow changes, change its copy in the same commit.**

Where each N comes from, and how each rule holds against the constitution:

| Rule | Evidence for the number | soul.md / freshness-grammar.md | Which wins |
|---|---|---|---|
| 1 | Every caption the server serves is 2 to 7 words today (`api/freshness.ts:116-238`). The drift words ("Last heard", "streaming", "held", "live", "union", "shadowed", "deduped") add few words, but they make the person decode a second name. | This is the grammar's own law: "One phrasing per state — no synonyms anywhere in the app". | No conflict. One open naming call: the grammar says "Check now", while the Console ships "Sync now" on Sources, the lens and the detail. I pick "Sync now" and a change to the grammar doc. The clock is "Last synced", so the verb matches it, and one doc line costs less than three buttons. |
| 2 | The median Console string is 6 words and the 90th percentile is 25 (inventory of 995 strings). All 191 long sentences were cut to 14 words or fewer without a false statement. | §3 "never hovers, never hedges"; §2 numerals "exact and legible at speed". | No conflict. One exception: a row marked "protects" in a confirm may go past 25 words (the Plaid erase warning), but no sentence in it goes past 14. |
| 3 | Banner causes are 3 to 5 words today ("This bank needs re-approving.", `pages/sources/ConnectionDetail.tsx:1126`). Their detail lines run to 44 words. | Conflict with `freshness-grammar.md:32`. When `needs_person` is false, the banner must say four things: not syncing; since when; Postern does not know why and tries again; a changed password or a withdrawn consent can cause it, with connecting again offered as a sentence. | **The grammar wins.** Agents read the same words, and each of the four facts was paid for by a bug that shipped. The four facts fit in three short sentences of 27 to 29 words (the cut row for `pages/sources/ConnectionDetail.tsx:1083`). In that one case, rule 3's "one sentence" becomes three. |
| 4 | The largest fold any screen needed is 60 words ("How wake-ups work"). The Apple Health payload notes need 45. The Console already links nine field guides (`pages/connect/parts.tsx:92-94`) and a remote-access guide. | §5: "The apparatus is the brand: footnotes, marginalia… claims carry footnote markers; footnotes point at the source." | No conflict. This rule *is* the soul's apparatus, and the Console has never used it. It holds only if the mark stays visible: the claim stays on the screen, and only its proof folds. A Paper-style footnote fits the soul better than a SaaS tooltip. |
| 5 | P2 alone accounts for about 1,390 of the words the cut rows remove. | §2 "every gauge earns its place". | No conflict. |
| 6 | 56% of the long strings carry a negative. The phrase "Postern can't / cannot / never / does not / isn't" occurs 19 times. | §3 "opens with conviction and closes with finality". §11 forbids "claims without footnotes". | No conflict. Because of §11, a custody sentence that is kept ("Postern never sees your bank login", `pages/connect/catalog.ts:451`) should carry a mark that points at its proof (the field guide or SECURITY.md). |
| 7 | The two Google paths explain each other in 52 and 68 words (`pages/connect/catalog.ts:217`, `:393`). The stdio column offers a path and takes it back in 62 words (`pages/agents/ConnectRecipes.tsx:135-142`). | §2 "instruments, not dashboards". | No conflict. |
| 8 | P7 is about 400 words. "The raw cache — for verification, not analysis." appears six times. Settings carries three winks. | §8 "exactly one wink" per surface. | No conflict: this rule enforces §8. A creed belongs on the landing page, not in a caption. |
| 9 | 32 cut rows are of this kind. | §5 "a typewriter/records mono does the recording — entries, IDs, keys, timestamps". | No conflict. |
| 10 | The cut exposed 15 texts that are false or unreachable today (section 5). | §5 "every claim traceable to code"; §12 "a technical reader trusts it *more*". CLAUDE.md also says "A claim in a doc that the code has made false is a defect". | No conflict. |

One more ruling the rules imply. A healthy wake-up row shows the word "Delivering" (`pages/agents/wakeUpModel.ts:220`). That is a healthy-state word, which hard ban 2 of the grammar forbids for sync. I apply the same reason and rule 1: a healthy request shows only its last delivery time, with no word.

## 4. Screen by screen: what to cut

How to read the tables. Each row gives the text as it is (an exact quote, `file:line` and the word count), the cut version and its word count, where the removed part goes, the pattern tags from section 2, and "protects" for a warning that is kept and only shortened. "keep" means the text already obeys the rules. A template is quoted with its placeholders as `{name}`. In 4.3 a bare file name is under `pages/connect/`. In 4.4 a bare file name is under `pages/agents/`. Everywhere else, paths are under `apps/web/src/`. "(new fold text)" rows are the folded footnotes that the cut creates (rule 4): they are closed on load and count only in "all copy". Rows marked "ADDED (coordinator check)" are corrections I made after checking the server code myself.

### 4.0 Texts shared by several screens: decided once

| Shared text | Where it renders | Decision |
|---|---|---|
| `EXPOSURE_UNANSWERED`: "This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again." (`api/exposure.ts:31`, 24 words) | Gatehouse address card (`pages/gatehouse/GateAddress.tsx:57`), Settings in three slots at once (`pages/records/SettingsPage.tsx:145`, `:356`, `:544`), the reveal-once card (`pages/agents/MintKeyPage.tsx:184`), the recipes in two slots (`pages/agents/ConnectRecipes.tsx:118`, `:179`), the hosted page in two slots (`pages/agents/ConnectHostedPage.tsx:190`, `:312`) | The three drafts proposed three versions. One text for all of them: "The gate did not answer, so its address is unknown. Reload to try again." (14 words). It makes no claim about the configuration, so it keeps the truth that the review fought for (P13). Render it **once per view**, and show "—" in the other slots (P15). |
| The four "no MCP endpoint" texts: `NO_MCP_ENDPOINT` (`pages/records/settings.ts:122`), `NO_ENDPOINT` (`pages/agents/ConnectRecipes.tsx:78-79`), `pages/gatehouse/GateAddress.tsx:39`, `pages/agents/MintKeyPage.tsx:187`, `pages/agents/ConnectHostedPage.tsx:319` | Settings, recipes, Gatehouse, reveal once, hosted | One constant: "This gate serves no MCP endpoint." (6). Where the person can act (Settings, recipes), add "Set MCP_HTTP_PORT on the box and restart it." (8). |
| The freshness captions and state labels (`api/freshness.ts:116-238`, 71 words in all) | Every screen that shows a sync state | Keep them verbatim (table in 4.2). They already obey rule 1, and agents read the same words. |
| The clock and the verb | `pages/sources/SourcesPage.tsx:111` "Last heard", `pages/gatehouse/GatehousePage.tsx:95` "last heard {t}", `pages/sources/model.ts:235` "streaming", `pages/sources/ConnectionDetail.tsx:821` "last event {t}", `:1222` "Next poll"; buttons "Sync now" (`pages/lenses/LensMasthead.tsx:83`, `pages/sources/ConnectionDetail.tsx:993`) | One clock: "Last synced {t}". One next line: "Next check ~{t}". One verb: "Sync now", with a change to `docs/design/freshness-grammar.md` (its verbs section says "Check now"). The reasoning is in section 3, rule 1. |
| The export lines in `kit/ConfirmBar.tsx:79-80` | Erase (the only caller that passes `exportFirst`) | The Records cut wins: "Export a copy first. There is no import." and "Exported. Keep the file safe; it is the only copy." Separately, the code must show "Exported." only after the download has worked (section 5, false statements). |
| One word for the finance merge: "union", "synthetic union", "shadowed", "merged (winner)", "deduped" (`pages/inspector/cells.tsx:161-169`, `pages/inspector/record.ts:81`, `:101-104`, `pages/lenses/SectorLens.tsx:439`, `pages/inspector/registry.ts:300`) | Lens, inspector, record drill | "merged", "behind a merge", "merged (served)", "not merged". This is the word that the merge question and its toast already use. |
| The one wink per surface (soul §8) | — | Keep: "It is the gate that uses the key, never the locksmith." (`pages/connect/AddASource.tsx:95`) · "Nothing here blocked anything at the door; everything here is remembered." (`pages/records/LedgerPage.tsx:272`) · "That is the point, and the whole risk." (cut of `pages/records/SettingsPage.tsx:463`) · on Home, the verdict and the specimen names. Cut: "Step five is the kind one" (`pages/records/settings.ts:495`), "say what you searched, not what you assume" (`pages/records/LedgerPage.tsx:262`), "swap the harness, keep the context" (`pages/gatehouse/GateAddress.tsx:67`), "Postern stores and serves; it never derives." (`pages/inspector/RecordDrillPage.tsx:188`). |

### 4.1 The shell, Home, the sector lenses, the inspector

#### Shell (every page) — rail, masthead frame, footer

- Numbers: first-load words 23 · worst state +0 (the footer swaps "The gate is open" for "The gate is unreachable", same length) · sentences over 14 words 0 → 0 · all copy 37 → 37 · first-load after the cut 23. Common state: the rail with its labels and "The gate is open · operator · {host}". Worst state: the gate unreachable.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "The gate is open" / "The gate is unreachable" / "operator · {host}" | shell/NavRail.tsx:88-91, :117 | 4 / 4 / 2 | keep | 4 / 4 / 2 | — | — | — |


#### Gatehouse — `/`

- Numbers: first-load words 177 · worst state +20 · sentences over 14 words 6 → 0 · all copy 341 → 253 · first-load after the cut 153. Common state: five providers over four sectors, two sectors empty, two agents, nothing wrong; every connected row reads "Last synced {t}"; the 90 words of the six sector cards are mostly names, Latin binomials, counts and "read by {n} agents". Worst state: two connections in the attention band (two banners), the headline and sub in their attention form, one wake-up clause.
- First run (nothing connected, the same route): 93 words → 69.
- Error state (connections read failed): 18 words of page body → 10.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "{Five sources} · {six connections} · last heard {t} · {two agents hold keys} · nothing needs your attention." | pages/gatehouse/GatehousePage.tsx:95 | 15 | "{Five sources} · {six connections} · last synced {t} · {two agents hold keys}." | 11 | "nothing needs your attention" deleted: the headline "and everything is flowing" says it. "last heard" becomes "last synced", the grammar's one phrase for that clock. | P2 | — |
| "{Five sources} · {six connections} · {two} need your attention · {two agents hold keys}." | pages/gatehouse/GatehousePage.tsx:104 | 12 | "{Five sources} · {six connections} · {two agents hold keys}." | 8 | Deleted: the headline ("but two need your attention") and the band header ("Needs attention 2") already carry the count. With the gloss below, the count was on screen four times. | P2 | — |
| "{four} connected · nothing stale" | pages/gatehouse/GatehousePage.tsx:113 | 4 | "{four} of six connected" | 4 | "nothing stale" deleted. It is false when a calm Stale connection exists (a webhook or a merely late poll has tone idle and is not counted, `helpers.ts:106-110`), and it uses a state word as a rollup. | P2 | — |
| "{four} connected · {two} need you" | pages/gatehouse/GatehousePage.tsx:117 | 5 | "{four} of six connected" | 4 | Deleted: third copy of the attention count. | P2 | — |
| "For an agent running on the same machine as this gate — swap the harness, keep the context. An agent anywhere else, including claude.ai and ChatGPT, can’t reach this address; Agents & keys has the recipe for each." | pages/gatehouse/GateAddress.tsx:67 | 36 | "For an agent on this machine only. For claude.ai, ChatGPT or another machine, see Agents & keys." | 16 | The slogan "swap the harness, keep the context" is deleted (a creed inside a functional caption). "can’t reach this address" is carried by "only". | P11, P5 | protects (it stops a person pasting a loopback address into claude.ai) |
| "This gate isn’t serving an MCP endpoint — there is no address to hand an agent." | pages/gatehouse/GateAddress.tsx:39 | 15 | "This gate serves no MCP endpoint." | 6 | "no address to hand an agent" deleted: the empty card under "Your gate's address" shows it. | P7 | — |
| "This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again." | api/exposure.ts:31 (rendered at pages/gatehouse/GateAddress.tsx:57) | 24 | "The gate did not answer. Reload to try again." | 9 | "which says nothing about how the gate is configured" deleted: a failed read makes no claim by itself. Shared constant: Settings, Mint a key, Connect a hosted client and the recipes render it too (their drafts count it). | P4, P3 | — |
| "The gate is unreachable." + "Could not read the connections. The gateway may be down — check the footer status." | pages/gatehouse/GatehousePage.tsx:157-158 | 18 | "The connections could not be read." + "Retrying on its own." | 10 | The hedge "may be down" and the pointer to the footer are deleted. The verdict changes because any failed read (a 403 from the Host guard, a 500) printed "unreachable" while the footer, a separate health read, could say "The gate is open". "Retrying on its own" is true: `useConnectors` polls (`api/hooks.ts:62-68`). | P1 | — |
| "Nothing has passed through yet. Connect the first sector of your life — money, mail, calendar, contacts, health, home — and Postern begins keeping it, ready for any agent you allow." | pages/gatehouse/FirstRun.tsx:44 | 29 | "Nothing has passed through yet." | 5 | The six sectors are the "Waiting" strip below (`FirstRun.tsx:65-69`). "begins keeping it, ready for any agent you allow" is steps 2 and 3 (`FirstRun.tsx:27-33`). | P7, P2 | — |
| "You link the account at its source, once, then hand over the token." / "It lands in a local cache and stays fresh. Reads serve in milliseconds." / "Only with the permission you grant. Every touch is written to the ledger." | pages/gatehouse/FirstRun.tsx:23, :28, :33 | 13 / 13 / 13 | keep (the file asks that their shapes stay unparallel) | 13 / 13 / 13 | — | — | — |
| "Manage this connection →" (banner action) · "No source connected — add one →" · "No agents hold keys. Mint a key →" · "No passage recorded yet." | pages/gatehouse/AttentionBand.tsx:49 · SectorCard.tsx:139 · WhoCameThrough.tsx:81 · RecentPassage.tsx:107 | 3 · 5 · 7 · 4 | keep | same | — | — | — |


#### Sector lens — `/sectors/:sector` (six sectors; finance has extras)

- Numbers (common state, one healthy connection, two agents, read-only act lane): calendar or contacts 107 → 82 · mail 130 → 91 (it adds the envelope note and a coverage sub) · home 103 → 82 (served action list not counted) · finance 146 → 115 (two provider rows, institution run, merged note, three coverage figures). Worst state (finance: one connection that needs you, one not syncing, two trust flags, an older gate in the act lane): +45 → +30. Empty sector: 48 → 25. Sentences over 14 words 3 → 0. All copy, all six sectors and every state: 530 → 368.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "{n} connection{s}{ behind {n} providers}, all flowing · {read by {n} agents} — nothing needs you." | pages/lenses/lensmeta.ts:203 | 14 | "{n} connections{ behind {n} providers} · {read by {n} agents} · all flowing." | 11 | "nothing needs you" deleted: "all flowing" already says it. | P2 | — |
| "{Plaid} needs you ({error}). {SimpleFIN} is not syncing ({stale}). Everything else is flowing — {n} connections behind {n} providers · {read by {n} agents}." | pages/lenses/lensmeta.ts:191-200 | 22 | keep (exceptions first; "needs you" only for needs_person, "is not syncing" for the rest) | 22 | — | — | protects (the needs-you rule) |
| "Nothing is connected here yet." (masthead sub, empty sector) | pages/lenses/lensmeta.ts:177 | 5 | (no sub in the empty state) | 0 | Deleted: the zero state below says it. | P2 | — |
| "Nothing to sync — no source is connected here yet." (under a disabled Sync now) | pages/lenses/SectorLens.tsx:208 | 9 | (deleted with the dead control: see UX) | 0 | Deleted. | P2, P7 | — |
| "No {Calendar} source connected" + "Nothing arrives in {Calendar} until you connect a source. Your agents see an empty domain until then." | pages/lenses/SectorLens.tsx:211-212 | 5 + 17 | "No {Calendar} source connected" + "Agents see an empty {Calendar} until you connect one." | 5 + 9 | "Nothing arrives … until you connect a source" deleted: the headline and the button say it. | P2 | — |
| "The gate isn’t answering" + "The Console couldn’t read your connections just now. It will retry on its own." | pages/lenses/SectorLens.tsx:183-184 | 4 + 14 | "Could not read your connections" + "Retrying on its own." | 5 + 4 | "The gate isn’t answering" claimed an outage for any failed read; deleted. | P1, P7 | — |
| "Envelopes only — sender, subject and snippet are cached; bodies and attachments stay at the source." | pages/lenses/SectorLens.tsx:58 | 15 | "Envelopes only. Bodies and attachments stay at the source." | 9 | "sender, subject and snippet" deleted: the inspector columns show them. This note becomes the ONE place the mail lens says it. | P2 | — |
| "sender · subject · snippet — bodies stay at the source" (mail coverage sub) | pages/lenses/lensmeta.ts:61 | 8 | (empty) | 0 | Deleted: second copy of the note above, on the same screen. | P2 | — |
| "cached as metadata — a recency window" / "cached in full — a bounded source" (coverage gloss) | pages/lenses/lensmeta.ts:79-80 | 6 / 6 | "recent envelopes only" / "cached in full" | 3 / 3 | "a bounded source" and "a recency window" are our design words; deleted. | P3, P12 | — |
| "the live state of every device" (home coverage sub) | pages/lenses/lensmeta.ts:69 | 6 | "live state" | 2 | — | P7 | — |
| "The raw cache — for verification, not analysis. Every row cached, exactly as the source served it." (inspect teaser) | pages/lenses/lensmeta.ts:99 | 16 | "Check any row against what the source sent." | 8 | The creed "for verification, not analysis" is deleted here and on five inspector mastheads: it is said six times. | P11, P2 | — |
| "{n} connected · {Google + iCloud}" (sources band gloss, non-finance) | pages/lenses/SectorLens.tsx:351 | 3 | (empty) | 0 | Deleted: the verdict gives the count and the rows name the providers. | P2, P7 | — |
| "{n} providers · {n} connections · {n} accounts across {n} institutions" (finance gloss) | pages/lenses/SectorLens.tsx:470-473 | 9 | "{n} accounts across {n} institutions" | 5 | Providers and connections deleted: the verdict says them. | P2 | — |
| "{n} banks, each its own connection" (Plaid row sub, beside count "{n} banks") | pages/lenses/SectorLens.tsx:375-376 | 6 | "each bank its own connection" | 5 | The number is in the count cell. | P2 | — |
| "one link · banks chosen at SimpleFIN Bridge" (beside count "one link") | pages/lenses/SectorLens.tsx:378-379 | 7 | "banks chosen at SimpleFIN Bridge" | 5 | "one link" is in the count cell. | P2 | — |
| "{n} connections" (row sub, other providers) beside "{n} connections" (count cell) | pages/lenses/SectorLens.tsx:381-382 | 2 | (empty sub) | 0 | Byte-identical duplicate. | P7 | — |
| "{n} accounts deduped — {Chase, Amex}, served as one." | pages/lenses/SectorLens.tsx:439 | 6 | "{n} accounts merged: {Chase, Amex}." | 4 | "deduped" becomes "merged", the word the merge question and its toast use. | P12 | — |
| "{inst} · Shares a last-4 with a differently-named institution — likely an alias gap; both serve un-merged" | pages/lenses/SourcesBand.tsx:220 | 15 | "{inst} · Same last-4 under another bank name. Not merged." | 9 | "likely an alias gap" is our diagnosis; deleted. | P12, P3 | — |
| "{inst} · Merge held — a {reason} conflict developed; the accounts serve separately" | pages/lenses/SourcesBand.tsx:240 | 11 | "{inst} · Merge held: {reason} conflict. Served separately." | 7 | — | P3 | — |
| "{inst} · Kept apart — the providers report different account kinds" | pages/lenses/SourcesBand.tsx:231 | 9 | keep | 9 | — | — | — |
| "granted at the domain level — read and act together" (agents band gloss) | pages/lenses/AgentsBand.tsx:83 | 9 | keep | 9 | — | — | protects (permission is domain-level) |
| "Read-only. No actions are exposed — a granted sector still only reads here." | pages/lenses/AgentsBand.tsx:192 | 12 | "Read-only. No actions here." | 4 | "a granted sector still only reads here" deleted: the band gloss says what a grant covers. | P2 | — |
| "…and more. The gate stopped at {n}, and the list is cut in id order — so whole groups after the last one above may be missing entirely." | pages/lenses/AgentsBand.tsx:165 | 26 | "…and more. The list stops at {n}, in id order." | 10 | "whole groups … may be missing" is implied by "stops at {n}, in id order"; the narrowing control right below is the next step. | P3 | — |
| "Nothing here is called “{x}”. That is an answer about what you asked for, not about what this domain can do." | pages/lenses/AgentsBand.tsx:181 | 21 | "Nothing here is called “{x}”." | 5 | Second sentence deleted; "Show everything again" sits beside it. | P4 | — |
| "This gate is running a build from before it could list what agents can do here. Nothing is wrong with your data — update the gate and this will fill in." | pages/lenses/AgentsBand.tsx:205 | 30 | "Update the gate to list what agents can do here. Your data is unaffected." | 14 | — | P8 | — |
| "The list of what agents can do here could not be read." / "Reading what agents can do here…" | pages/lenses/AgentsBand.tsx:211, :215 | 12 / 6 | "The actions could not be read." / "Reading the actions…" | 6 / 3 | The band heading "What agents can do here" says the rest. | P7 | — |
| "{Home} is event-driven — these sources push to Postern; there is nothing to pull." (Sync now toast) | pages/lenses/lensmeta.ts:293 | 13 | "{Home} sources push to Postern — nothing to pull." | 8 | "event-driven" deleted: it now names the wake-up architecture, and the grammar's push verb is "… — nothing to pull". | P3 | — |
| "“{x}” is not one of the six domains this gateway serves." (no such sector) | pages/lenses/SectorLensPage.tsx:19 | 11 | "The rail lists the six sectors." | 6 | The headline "No such sector" says the rest. | P7 | — |


#### Confirm a merge — `/sectors/finance/merges/:bankKey`

- Numbers: first-load words 225 (finance lens 146 plus the question block 79) → 162 (115 + 47) · worst state: the pair no longer waits, 28 words in place of the block → 15 · sentences over 14 words 2 → 0 · all copy of the block 102 → 57.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Is this the same account, seen twice?" | pages/lenses/MergeQuestion.tsx:54 | 7 | keep | 7 | — | — | — |
| "One provider publishes no last-4, so the engine will not guess — it never merges on a resemblance. You can settle it. Answer once and it stays answered." | pages/lenses/MergeQuestion.tsx:56 | 27 | "The institution and currency agree. One provider gives no last-4, so Postern will not merge on its own." | 19 | "it never merges on a resemblance" repeats "will not guess". "You can settle it" repeats the buttons. "Answer once and it stays answered" is deleted because it is false for one answer: "Keep them separate" only navigates away and records nothing (`pages/lenses/SectorLens.tsx:299`), so the flag comes back. | P2, P7 | protects (Postern does not merge without proof) |
| "The institution and currency agree; only the last-4 that would prove it is missing." (margin) | pages/lenses/MergeQuestion.tsx:64 | 14 | (deleted; folded into the line above) | 0 | Second statement of the missing last-4. | P2 | — |
| "Either answer is reversible, from the account’s own page." | pages/lenses/MergeQuestion.tsx:77 | 9 | (deleted until it is true) | 0 | False in the Console today: no page and no client call reverses a merge (the client has only `confirmDedupMerge`, `api/client.ts:550-551`; the backend DELETE in `src/rest/finance-routes.ts:531` has no caller), and "Keep them separate" stores nothing. | P1 | — |
| "Keep them separate" (button) | pages/lenses/MergeQuestion.tsx:73 | 3 | "Decide later" | 2 | The label promised a stored answer the code does not store. | — | — |
| "This pair is no longer awaiting a decision — it may already be merged, or the flag cleared on its own." | pages/lenses/MergeQuestion.tsx:40 | 20 | "This pair no longer waits for a decision." | 7 | The two guesses about why are deleted; the page does not know which. | P1 | — |


#### Inspector — `/sectors/:sector/inspect`

- Numbers: first-load words (finance transactions tab) 68 → 40 · (calendar) 62 → 38 · worst state: the schema opened on an older gate +27 → +7; a failed read +9 → +5 · sentences over 14 words 2 → 0 · all copy, six sectors and every state, 404 → 283. Column headers (about 55 words across all objects) are counted and not changed.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "The raw cache — for verification, not analysis. Every row carries its source; a deduped union drills to both pristine provider rows." (finance) | pages/inspector/registry.ts:300 | 21 | "Each row names its source." | 5 | The creed is deleted. "a deduped union drills to both pristine provider rows" is deleted: "union", "drill" and "pristine" are the words `RecordDrillPage.tsx:170-176` already banned as ours, and the drill of a merged row does not open both rows. The toggle "Show provider rows behind merges" says the rest. | P11, P12, P7 | — |
| "The raw cache — envelopes only. Sender, subject and snippet are cached; bodies and attachments stay at the source." (mail) | pages/inspector/registry.ts:319 | 18 | "Envelopes only. Bodies and attachments stay at the source." | 9 | The column headers show sender, subject and snippet. | P2, P7 | — |
| "The raw cache — for verification, not analysis. Each event carries its source calendar; the same meeting from two providers shows as two tagged rows." (calendar) | pages/inspector/registry.ts:326 | 24 | "Each event names its calendar. A meeting from two providers shows twice." | 12 | Creed deleted. | P11 | — |
| "The raw cache — for verification, not analysis. Each contact carries its source book; the same person from two providers shows as two tagged rows." (contacts) | pages/inspector/registry.ts:333 | 24 | "Each contact names its address book. A person from two providers shows twice." | 13 | Creed deleted. | P11 | — |
| "The raw cache — for verification, not analysis. Every sample carries its source connection and exact timestamp." (health) | pages/inspector/registry.ts:340 | 16 | "Each sample names its source and exact time." | 8 | Creed deleted. | P11 | — |
| "The raw cache — for verification, not analysis. Live state per entity; reachable devices show their value, only genuinely-unavailable ones read as error." (home) | pages/inspector/registry.ts:347 | 22 | "Live state per entity. Only an unavailable device shows as error." | 11 | Creed deleted. | P11 | — |
| "View schema — as an agent sees it" + "The exact field list an agent gets here, straight from the gate." | pages/inspector/InspectorPage.tsx:189, :195 | 7 + 12 | "View schema — as an agent sees it" | 7 | The line beside the button deleted: the button says it. | P7 | — |
| "This gate is running a build from before it could show the Console what an agent sees. Nothing is wrong with your data — update the gate and this will fill in." | pages/inspector/InspectorPage.tsx:206 | 31 | "Update the gate to see the schema. Your data is unaffected." | 11 | — | P8 | — |
| "Postern could not reach the gateway for this read. This is a failed read, not an empty store — nothing has been removed from your cache." | pages/inspector/InspectorError.tsx:33 | 25 | "The read failed. Nothing was removed from your cache." | 9 | "Postern could not reach the gateway" is odd (Postern is the gateway) and the mechanism is not needed. | P3 | protects (a failed read must not look like data loss) |
| "The store holds {n} {noun}, but this page came back empty." | pages/inspector/InspectorPage.tsx:378 | 11 | "This page came back empty." | 5 | The total is the zero state's own line "{n} held in total" (`kit/ZeroState.tsx:38`), right below. | P2, P10 | — |
| "No {noun} cached yet" + "Nothing has synced into {finance} · {transactions} yet." | pages/inspector/InspectorPage.tsx:361-362 | 4 + 8 | keep | 12 | — | — | — |
| "union" / "{Plaid} · shadowed" / "not served" (Source cell) | pages/inspector/cells.tsx:161-169 | 1 / 2 / 2 | "merged" / "{Plaid} · behind a merge" / "—" | 1 / 4 / 0 | One word for the concept, the one the rest of finance uses. | P12 | — |


#### Record drill — `/sectors/:sector/inspect/:id`

- Numbers: first-load words (a non-mail record) 61 → 34 · worst state (a merged finance row, then a live fetch that fell back to a sector sync) +55 → +23 · sentences over 14 words 4 → 0 · all copy 202 → 120.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "The faithful cache — the provider's own payload, normalized on top. Postern stores and serves; it never derives." | pages/inspector/RecordDrillPage.tsx:188 | 17 | (deleted) | 0 | The section titles "Normalized" and "Raw · as the provider returned it" say it. "it never derives" is a creed. | P11, P7, P4 | — |
| "Goes out to the source for this one entry. Nothing above changes — what comes back is shown separately, so you can see the difference." | pages/inspector/RecordDrillPage.tsx:209 | 24 | "Asks the source for this entry now. The cached copy stays as it is." | 14 | "so you can see the difference" deleted. | P3 | — |
| "No payload — this entry is the merged one Postern serves for an account more than one provider reports, so it has none of its own. Open the rows behind the merge to read theirs." | pages/inspector/RecordDrillPage.tsx:178 | 34 | "No payload: this is a merged account. Its provider rows hold the payloads." | 12 | — (see UX: give it a link) | P3 | — |
| "The gate ran a whole-sector sync instead of fetching this one entry, so nothing here came from the source just now." | pages/inspector/RecordDrillPage.tsx:63 | 21 | "The gate synced the whole sector instead. Nothing here is live." | 11 | — | P3 | — |
| "This gate is running a build from before it could go out to the source for one entry. Update the gate and this will work." | pages/inspector/RecordDrillPage.tsx:74 | 25 | "Update the gate to fetch one entry live." | 8 | — | P8 | — |
| "The source says this entry no longer exists. The cached copy above is what Postern still holds." | pages/inspector/RecordDrillPage.tsx:220 | 17 | "The source no longer has this entry. The copy above is cached." | 12 | — | — | — |
| "Live · straight from the source, not stored" (section title) | pages/inspector/RecordDrillPage.tsx:217 | 7 | keep | 7 | — | — | protects (a live answer is never mistaken for the cache) |
| "synthetic union" / "shadowed by a merge" / "merged (winner)" / "not shadowed" / "not deduped" (provenance values) | pages/inspector/record.ts:81, :101-104 | 2 / 4 / 2 / 2 / 2 | "merged account" / "behind a merge" / "merged (served)" / "not merged" / "not merged" | 2 / 3 / 2 / 2 / 2 | One concept, one word. | P12 | — |


#### Not found — `*`

- Numbers: first-load words 25 → 11 · worst state +0 · sentences over 14 words 0 → 0 · all copy 25 → 11.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "The Console · in progress" / "This page is being ported." / "Its chrome is live; its body arrives with the page group that owns it." / "— not found" | pages/_placeholder/PlaceholderBody.tsx:11-14, App.tsx:233 | 25 | "Not found" / "No page at this address." / "Back to the Gatehouse →" | 11 | Deleted. A public user who mistypes a URL is told the Console is unfinished. | P9 | — |


#### Page failed to load — any route (`App.tsx` PageUnavailable)

- Numbers: 23 words → 17 · sentences over 14 words 0 → 0.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "This page did not load." + "Its code did not arrive. The gate may have been updated while this tab was open." + "Try again →" | App.tsx:88-90 | 5 + 16 + 2 | "This page did not load." + "The gate may have been updated since this tab opened." + "Try again →" | 5 + 10 + 2 | "Its code did not arrive" is mechanism; deleted. | P3 | — |


### 4.2 Sources

#### Sources — `/sources`

- Numbers: first load 177 words · worst state +75 · sentences over 14 words 3 → 0 · all copy 354 → 274 · first load after the cut 142.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "{lead} — all flowing. One credential can feed several sectors; one app can feed several banks. Removing either takes everything under it." (lead = "{N} connections behind {N} providers, across {N} sectors", `model.ts:504`) | `pages/sources/model.ts:522` | 28 | "{N} connections behind {N} providers, across {N} sectors." | 8 | "all flowing": deleted, quiet is the healthy state (grammar Rule 1). The grouping rule: deleted, the nested rows show it; what a Remove takes is said at the act, in the confirm (`SourcesPage.tsx:670`). | P7, P3 | |
| "{lead}. {Tally}: {clauses}. Everything else is flowing." — rendered e.g. "Twelve connections behind six providers, across six sectors. Two need you, one is not syncing: iCloud needs you — three sectors held at once, and two Plaid banks are due for re-approval and one Plaid bank is not syncing. Everything else is flowing." | `pages/sources/model.ts:556` (tally `:545-546`, clauses `:533-541`) | 42 (example) | One sentence per group: "iCloud needs you — three sectors at once. Two Plaid banks are due for re-approval; one is not syncing." | 18 (example) | Lead and tally: the mono count line beside it already prints "{n} providers · {n} connections · {n} need you · {n} not syncing" (`SourcesPage.tsx:568-579`). "Everything else is flowing": deleted. "held": dropped (P12). | P2, P7, P12 | keeps "needs you" only where served |
| "{name} needs you — {n} sectors held at once" | `pages/sources/model.ts:539` | 7 | "{name} needs you — {n} sectors at once" | 6 | "held" deleted: on this page it also means "not retrying" (`model.ts:220`). | P12 | |
| "feeds {n} sectors" | `pages/sources/SourcesPage.tsx:156` | 3 | "{n} sectors" | 2 | "feeds": deleted, the nested rows show it. | P7, P10 | |
| "feeds {n} sectors · {n} flowing, {n} held, {n} not syncing" | `pages/sources/SourcesPage.tsx:169-172` | 10 | "{n} sectors · {n} need you · {n} not syncing" | 8 | "flowing": the healthy rows show it. "held" → "need you", the word the masthead uses for the same count. | P12 | keeps the needs-you split |
| "feeds {n} banks · every {t}, all of them" | `pages/sources/SourcesPage.tsx:278`, `model.ts:453` | 7 | "{n} banks · every {t}" | 4 | "all of them": deleted (the value says it). | P10, P7 | |
| "feeds {n} banks · {n} flowing, {n} lapsed" | `pages/sources/SourcesPage.tsx:281` | 7 | "{n} banks · {n} need you · {n} not syncing" (each part only when not zero) | 8 | Not a cut, a truth fix: "lapsed" counts every unhealthy bank, but a "failing" bank is not a lapse and asks nothing (`financeModel.ts:99`, `:104`). | P12 | yes — "needs you" only when the person must act |
| "One link carries {it / all {n}} — which banks are in it is chosen at SimpleFIN Bridge ↗" | `pages/sources/SourcesPage.tsx:402-404` | 15 | "Banks chosen at SimpleFIN Bridge ↗" (as a real link to bridge.simplefin.org, the address in `catalog.ts:236`) | 5 | "One link carries all {n}": deleted, the names are listed on the line above. | P7 | |
| "Bank names couldn’t be read. {n} Plaid connections are still linked — reload to try again." | `pages/sources/SourcesPage.tsx:320-322` | 15 | "{n} Plaid connections still linked. Reload to retry." | 8 | "Bank names couldn’t be read": said once, by the page note, which shows at the same time (both need `banksError`). | P2 | |
| "Postern couldn’t read your bank accounts. {message} Account counts and bank names are missing below — your connections themselves are unaffected." | `pages/sources/SourcesPage.tsx:604-607` | 19 | "Bank accounts did not load. {message} Your connections are unaffected." | 9 | "missing below": deleted, the gaps show it. | P7, P1 | |
| "The gateway didn’t answer the connections read. {message}" | `pages/sources/SourcesPage.tsx:613` | 7 | "Connections did not load. {message}" | 4 | "the connections read": wire vocabulary, deleted. | P3 | |
| "No sources connected yet. Add one to give an agent something to read." | `pages/sources/SourcesPage.tsx:688` | 13 | "No sources connected yet." | 4 | The button under it says "Add a source"; the purpose is on the Gatehouse first run. | P7 | |
| "This credential could not be resolved — open the connection to remove it." (error toast) | `pages/sources/SourcesPage.tsx:431` | 12 | keep (unreachable today: Remove is disabled without a credential id, `SourcesPage.tsx:204`) | 12 | — | P14 | |
| Confirm: "Revoke the {p} credential" · "Disconnects {sectors} and deletes the shared credential from the vault. This cannot be undone." · "Type {p} to confirm" | `pages/sources/SourcesPage.tsx:669-673`, `kit/ConfirmBar.tsx:98` | 4 + 14 + 4 | keep | 22 | — | | yes |
| "{p} connected: {sectors}. {held} {is/are} paused, because a Google app password already reads {it/them} here. Open {it/each} to choose." (toast) | `pages/sources/oauthReturn.ts:68-72` | 19 | "{p} connected: {sectors}. {held} paused: a Google app password already reads {it/them}. Open {it/each} to choose." | 16 | — (the reason stays) | | keeps the same-account question |
| "{p} signed in, but granted no sectors. Check the scopes on your app, then sign in again." (toast) | `pages/sources/oauthReturn.ts:78` | 17 | keep | 17 | — | | yes — zero sectors is told, not hidden |
| "held" (cadence cell, a paused-or-errored poll) | `pages/sources/model.ts:220` | 1 | "not syncing" | 2 | — | P12 | |
| "push · live" (cadence cell) | `pages/sources/model.ts:218` | 2 | "push · instant" | 2 | — "Live" is the banned healthy word (grammar ban 2); "Instant" is the grammar's stream word. | P12 | |
| "streaming" (Last heard cell, connected stream) | `pages/sources/model.ts:235` | 1 | "{t} ago" like every other row | 2 | — the grammar's one clock (Rule 1); `api/freshness.ts:14-15` itself lists "streaming" among the killed words. | P12 | |
| "Last heard" (column head) | `pages/sources/SourcesPage.tsx:111` | 2 | "Last synced" | 2 | — one name for the one clock. | P12 | |
| "app-password · imap + dav", "byo app · oauth", "static token · finance", "long-lived token · home", … (descriptor subs) | `pages/sources/model.ts:52-62` | 3–4 each | keep; "byo app" → "own app" | same | — "byo" is jargon. | | |


#### Connection detail — `/sources/:connectionId`


##### Connection detail: Parts every variant shows — breadcrumb, masthead, lifecycle, confirms


| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Export this connection" · "One JSON file of everything Postern has cached, raw records included. It covers your whole gate, not just this connection, and only this machine can download it." | `pages/sources/ConnectionDetail.tsx:534`, `:538` | 3 + 27 | deleted here | 0 | Settings → "Export everything" already does it and says "raw included" and "Loopback only" (`pages/records/SettingsPage.tsx:813-815`). The title here is false (it exports the whole gate) and its body corrects it. | P2, P7, P1 | the raw and loopback facts survive in Settings |
| "Every destructive action confirms with a typed, styled step — never a browser popup." | `pages/sources/ConnectionDetail.tsx:587` | 13 | deleted | 0 | — design rationale; the confirm shows itself when pressed. | P9 | |
| "Removes {s}’s cached data and this connection row. The credential is already gone." | `pages/sources/ConnectionDetail.tsx:1147` | 13 | "Removes {s}’s cached data and this connection row." | 8 | "already gone": the banner says it (`:1122`). | P2 | |
| "Removes {s}’s accounts and this connection, and tells Plaid to revoke the bank link at its end. Your other Plaid banks are untouched." | `pages/sources/ConnectionDetail.tsx:1152` | 23 | "Removes this bank’s accounts and asks Plaid to revoke the link. Other Plaid banks stay connected." | 16 | — ("{s}’s accounts" renders "Finance’s accounts"; "this bank’s" is plainer.) | | yes — the link is revoked at Plaid, not only here |
| "Removes {s}’s cached data and this connection. {others} keep flowing." | `pages/sources/ConnectionDetail.tsx:1156` | 10 | keep | 10 | — | | yes — the siblings stay |
| "Removes {s}’s cached data and this connection. Re-add it anytime." | `pages/sources/ConnectionDetail.tsx:1158` | 10 | keep | 10 | — | | |
| "Disconnects {all} and deletes the shared credential from the vault." | `pages/sources/ConnectionDetail.tsx:1178` | 10 | keep | 10 | — | | yes |
| "Deletes the long-lived token from the vault. Home stops immediately." | `pages/sources/ConnectionDetail.tsx:1181` | 10 | keep | 10 | — | | yes |
| "Deletes the {p} credential from the vault. This connection stops immediately." | `pages/sources/ConnectionDetail.tsx:1183` | 11 | keep | 11 | — | | yes |
| "Checking which other connections share this credential before naming what a revoke removes…" | `pages/sources/ConnectionDetail.tsx:569` | 13 | deleted | 0 | — unreachable: `credentials.ts:44` always returns `resolved: true`. | P14 | |
| "Idle" (status word fallback) | `pages/sources/ConnectionDetail.tsx:87` | 1 | deleted | 0 | — unreachable: `caption` is "" not null, so `??` never falls through. | P14 | |
| "This connection could not be read. {message}" | `pages/sources/ConnectionDetail.tsx:151` | 6 | keep | 6 | — | | |
| "Device push · on-device" (masthead sub) | `pages/sources/ConnectionDetail.tsx:1061` | 3 | "Device push" | 2 | — "on-device" repeats "Device". | P7 | |
| (none) — masthead has no link to the provider's field guide | `pages/sources/ConnectionDetail.tsx:402-418` | 0 | "Field guide →" beside the title (`guideUrl`, `catalog.ts:578`) | 2 | — this is where the moved help lands. | | |
| Toasts: "Plaid re-approval finished. Postern syncs this bank within a minute or two." · "New ingest secret minted — copy it now; it is shown once." · "{other} also reads {s} here. Answer the question on this page first." | `pages/sources/ConnectionDetail.tsx:329`, `:352`, `:299` | 12 · 11 · 11 | keep | — | — | | the secret toast protects |


##### Connection detail: Poll — iCloud, Microsoft, Google, Gmail app password, WHOOP

- Numbers: first load 176 (iCloud Mail, shared credential) / 108 (a single-sector poll, e.g. WHOOP) · worst state +68 (the needs-you banner and the Disconnect confirm) · after the cut: first load 101 / 50, worst state +45.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "This {p} credential also feeds {list}. Revoking the credential disconnects all of them; disconnecting just {s} leaves the others flowing." | `pages/sources/ConnectionDetail.tsx:1135` | 20 | "This {p} credential also feeds {list}." | 6 | The two consequences: the Disconnect row (`:1156`) and the Revoke row (`:1178`) on the same screen say them, at the buttons. | P2 | the consequences survive at the buttons |
| "Poll cadence" · "How often Postern re-syncs this connection. Minimum {floor} — a faster override is clamped to that floor." | `pages/sources/ConnectionDetail.tsx:663`, `:675-676` | 2 + 16 | label "Sync every"; gloss deleted | 2 | "How often": the label. "Minimum": the first chip is the floor (`cadencePresets` never offers less, `model.ts:171-184`). The clamp: only an API call can hit it → field guide / SETUP §7. | P7, P3 | |
| "Envelopes newer than this stay cached; older mail is fetched live on demand." | `pages/sources/ConnectionDetail.tsx:694` | 13 | "Cached: mail newer than this. Older mail is fetched live." | 10 | — | | yes — older mail is not in the cache (the two clocks) |
| "Next poll" (strip label) | `pages/sources/ConnectionDetail.tsx:1222` | 2 | "Next check" | 2 | — the grammar's word (freshness-grammar.md:71). | P12 | |


##### Connection detail: Plaid bank

- Numbers: first load 180 · worst state +67 (the lapse banner, the reason line and the Disconnect confirm) · after: first load 68, worst +47.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "— set once, for all Plaid banks" · "Change it on the Plaid group →" | `pages/sources/ConnectionDetail.tsx:749`, `:751` | 6 + 6 | deleted; the value "Every {t}" stays | 0 | — the link is a dead end (no Plaid cadence control exists; `setSyncInterval` is called only by the poll middle, `:307`), and "set once, for all" is not guaranteed (`model.ts:455` serves "{k} cadences"). | P9 | truth fix |
| "This bank is one of several behind a single Plaid app, and they share one cadence — so a bank you add tomorrow can’t quietly drift onto a different schedule. Finance is read-only: Postern never writes to your bank." | `pages/sources/ConnectionDetail.tsx:755-757` | 38 | deleted; the sub becomes "via Plaid · ••••{mask} · read-only" | 1 | The cadence rationale: deleted (and false for one bank). "Read-only": one value in the sub. "Never writes": the Plaid field guide (`docs.getpostern.com/connect/plaid`). | P9, P4, P10 | "read-only" survives |
| "Linked through Plaid Link. Plaid consent renews about once a year — if it lapses, Reconnect runs Plaid’s hosted update flow. No re-paste, no re-link from scratch." | `pages/sources/ConnectionDetail.tsx:764-765` | 26 | "Renews about once a year. If it lapses, Reconnect at Plaid renews it in place." | 15 | "Linked through Plaid Link": the sub says "via Plaid". "No re-paste, no re-link": said as "in place". | P7, P4 | |
| "Reconnect at Plaid" (button in the Consent field, shown on healthy banks) | `pages/sources/ConnectionDetail.tsx:771-773` | 3 | shown only on a lapse | 0 (healthy) | — | | grammar: only needs_person asks to reconnect |
| "This bank needs re-approving." (banner cause) | `pages/sources/ConnectionDetail.tsx:1126` | 4 | keep | 4 | — | | yes |


##### Connection detail: Home Assistant — push stream

- Numbers: first load 150 · worst state +83 (stream down, the not-syncing banner, the Remove-token confirm) · after: first load 57, worst +62.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Postern holds an open connection to your Home Assistant instance — state changes arrive the instant they happen. There is no cadence to tune, and no polling." | `pages/sources/ConnectionDetail.tsx:825-826` | 26 | "Home Assistant sends each change the moment it happens." | 9 | "no cadence, no polling": the layout has no cadence control. The open connection: the sub says "Live stream". | P4, P7, P3 | |
| "Reconnect" (disabled) · "Postern can’t tell which sign-in this source used, so it can’t reconnect the stream for you. Re-add it from Add a source if the stream stays down." | `pages/sources/ConnectionDetail.tsx:834-836`, `:848-849` | 1 + 27 | deleted (both) | 0 | When the stream is down the banner already says "connect Home Assistant again from Add a source" (`:1091`). The sign-in sentence is also odd here: the Sources page itself labels this source "long-lived token" (`model.ts:61`). | P2, P4 | |
| "last event {t}" / "no events yet" | `pages/sources/ConnectionDetail.tsx:821` | 3 / 3 | deleted while connected (the pill says "Last synced {t}"); when down, "Stream down" + "Last synced {t}" / keep "no events yet" | 0 / 3 | — | P2, P12 | |
| "Stream" · "live" (coverage strip) | `pages/sources/ConnectionDetail.tsx:1204` | 2 | deleted | 0 | — it prints "live" even when the stream is down (unconditional), the #39/#40 shape the grammar bans (ban 2). | P12 | truth fix |
| "Remove the token" · "Deletes the long-lived token from the vault. Home stops immediately." | `pages/sources/ConnectionDetail.tsx:1163`, `:1181` | 3 + 10 | keep | 13 | — | | yes |


##### Connection detail: Apple Health — push webhook

- Numbers: first load 161 · worst state +30 (Stale caption, a new secret revealed, the Disconnect confirm) · after: first load 69, worst +30.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Delivery is on your device’s schedule — its automation posts when it runs, or when you run it by hand. Postern can’t pull; if the data looks stale, run the automation on your phone." | `pages/sources/ConnectionDetail.tsx:883-885` | 33 | "Your phone’s automation sends data when it runs. To send now, run it on your phone." | 16 | "Postern can’t pull": the layout has no Sync now. The rest: the Apple Health field guide (`docs.getpostern.com/connect/apple-health`). | P4, P6 | keeps "device controlled" (no promise of a time) |
| "This is the path your gateway serves. Put your remote-access address in front of it — the tailnet or public one you set up, e.g. https://your-mac.tailnet.ts.net:8443{path}. That isn’t the Console’s own address, and Postern isn’t told it, so you have to add it yourself." | `pages/sources/ConnectionDetail.tsx:899-903` | 43 | "Add your remote-access address in front, e.g. {example}." + link "Remote access guide →" | 11 | "This is the path": the label "Ingest endpoint". Why Postern does not fill it in: the remote-access guide (`REMOTE_ACCESS_GUIDE_URL`, `docs.getpostern.com/start/remote-access`). | P3, P6, P7 | |
| "no secret minted yet" · "New secret — shown once" | `pages/sources/ConnectionDetail.tsx:914`, `:919` | 4 · 4 | keep | — | — | | yes — shown once |


##### Connection detail: Google — the same-account hold (a sign-in and an app password read one sector)

- Numbers: on top of a poll page, +82 → +39 after the cut.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "This sign-in connection is paused, and a Google app password also reads {s} here. If this sign-in is another Google account, press Resume as another account. If it is the same account, disconnect one of the two, or an agent gets every item in {s} twice. Nothing syncs here until you answer." (and the app-password twin at `:469`: "This app-password connection is paused, and Google sign-in also reads {s} here. If the app password is for another Google account, press Resume as another account.") | `pages/sources/ConnectionDetail.tsx:468`, `:469`, `:470-471` | 52 (each variant) | "Another Google account? Press Resume as another account. Same account? Disconnect one, or an agent sees each item twice." (one string for both variants) | 19 | "is paused … also reads {s}": the box label "Also read by an app password" / "Also read by Google sign-in" (`:464`) and the "Paused" pill. "Nothing syncs here until you answer": the pill and its caption "syncing stopped — cached data still serves". | P7, P2 | yes — the same account by both paths doubles every item |
| "Sync now waits for your answer above: resume as another account, or disconnect one of the two." | `pages/sources/ConnectionDetail.tsx:1035` | 17 | "Sync now waits for your answer above." | 7 | The two answers: the box above. | P2 | |
| "Checking which Google connections read this sector." | `pages/sources/ConnectionDetail.tsx:1032` | 7 | keep | 7 | — | | |


##### Connection detail: The banners and the reason line under the controls

- Numbers: these are the worst-state words of 2b to 2e. The not-syncing banner with retrying, today, says "tries again" four times on one screen: the caption "— trying again" (shown twice, pill and banner), the note "It tries again on its own", the reason line "Postern tries again at the next sync, on its own", and the strip value "retrying".

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "{p} · {s} needs your attention." | `pages/sources/ConnectionDetail.tsx:1128` | 4 | "{p} · {s} needs you." | 3 | — the Sources page's word for the same state. | P12 | yes — only when needs_person |
| "Postern can’t clear this by trying again. Do what the message above says, or re-add {p} from Add a source if its sign-in changed: Postern can’t tell which sign-in this source used, so it can’t reconnect it for you." | `pages/sources/ConnectionDetail.tsx:448` | 39 | "Do what the message says. If the sign-in changed, re-add {p} from Add a source." + "Why?" → "Postern cannot tell which sign-in this source used, so it cannot start one." | 15 (+13 folded) | "can’t clear this by trying again": the cause "needs you" and the reason line ("Retrying will not clear this"). The sign-in mechanism: behind "Why?". | P3, P2, P5 | yes — the person must act |
| "The last sync failed, and Postern does not know why. It tries again on its own. It has not synced since {t}. A password changed or a consent withdrawn at the source can cause this; if so, connect {p} again from Add a source." (not retrying: "Postern does not know why. It has not synced since {t}. …"; Plaid: "…; if so, re-approve the bank with Reconnect at Plaid below.") | `pages/sources/ConnectionDetail.tsx:1083-1099` | 44 (retrying) / 33 | "Last synced {t}. Postern does not know why and tries again. A changed password or withdrawn consent can cause this. If so, connect {p} again from Add a source." (not retrying: drop "and tries again"; Plaid: "If so, re-approve the bank with Reconnect at Plaid below.") | 29 / 27 | "The last sync failed": the Error pill says it. "since {t}": the canonical clock "Last synced {t}" (it reads "since 3h ago" today); "It has not synced yet." stays for a source never synced. | P2, P12 | yes — the grammar's four facts (freshness-grammar.md:32): not syncing, since when, unknown cause and retry, the possible cause with connect-again as a sentence, never the action |
| "{p} · {s} was removed — its credential is gone from the vault." · "Nothing will sync here again. Re-add {p} from Add a source to start a new connection." | `pages/sources/ConnectionDetail.tsx:1122`, `:435` | 10 + 16 | "{p} · {s} was removed." · "Its credential is gone. Re-add {p} from Add a source to start a new connection." | 4 + 14 | "Nothing will sync here again": implied by "gone". | P2 | yes |
| "This connection was removed — its credential is gone from the vault. Syncing will not resume on its own; re-add the source to start a new connection." (reason line) | `pages/sources/ConnectionDetail.tsx:1009-1010` | 26 | deleted | 0 | The banner says all of it. | P2 | |
| "Postern tries again at the next sync, but this does not clear until it is fixed as the message above says. Then Sync now tries once, right away." | `pages/sources/ConnectionDetail.tsx:1014-1015` | 28 | "Retrying will not clear this. After you fix it, Sync now tries right away." | 13 | — | P2 | yes |
| "If the source refused the sign-in, Postern tries again on its own only once a day. Once it is fixed at the source, Sync now tries once, right away." | `pages/sources/ConnectionDetail.tsx:1019-1020` | 29 | "A refused sign-in is retried once a day. After you fix it, Sync now tries right away." | 15 | — | P1 | yes — waiting can cost a day |
| "Postern tries again at the next sync, on its own. Sync now tries once, right away." | `pages/sources/ConnectionDetail.tsx:1024` | 16 | "Sync now tries once, right away." | 6 | "tries again": the caption and the banner note. | P2 | |
| "Its scheduled syncs are late. Postern runs it again on its own schedule; Sync now tries once, right away." | `pages/sources/ConnectionDetail.tsx:1028-1029` | 19 | "Sync now tries once, right away." | 6 | "late": the caption "— next check is late" or the served complaint. "runs it again": the banner note. | P2, P3 | |


#### The freshness captions (every screen that shows a sync state)


| As it is | file:line | words | Cut version | Note |
|---|---|---|---|---|
| "Last synced {t}" | `api/freshness.ts:153` | 3 | keep | Rule 1 |
| "syncing now" / "first sync in progress" | `api/freshness.ts:159` | 2 / 4 | keep | |
| "{msg} · {t}" + " — trying again" | `api/freshness.ts:138-139` | 2 + 2 (+ served message) | keep | Drift: the code omits "— trying again" when `needs_person` is true even if `retrying` is (deliberate, `:131-133`); the grammar table says "when retrying". The doc is behind the code. |
| "last heard from your device {t}" | `api/freshness.ts:162` | 6 | keep | advisory, calm |
| "last synced {t} — next check is late" | `api/freshness.ts:190` | 7 | keep | |
| "last synced {t}" (non-poll stale) | `api/freshness.ts:191` | 3 | keep | unreachable today, kept on purpose (`:179-187`) |
| "can’t reach source — since {t}, retrying" / "— since {t}" / "— retrying" / "can’t reach source" | `api/freshness.ts:198-199` | 7 / 6 / 4 / 3 | keep | "since {t}" with `ago()` renders "since 3h ago": a grammar-level wording issue, raise it there, not here. |
| "syncing stopped — cached data still serves" | `api/freshness.ts:204` | 6 | keep | |
| Labels: "Retrying", "Syncing…", "Syncing… ({n})", "Stale", "Unreachable", "Error", "Paused", "Disconnected", "Awaiting first push", "Awaiting first sync" | `api/freshness.ts:221-238` | 1–3 | keep | |
| "Next check ~{t}" · "Instant — connected" · "Device controlled" | `api/freshness.ts:116`, `:123`, `:122` | 3 · 2 · 2 | keep | Not rendered on either Sources screen: the detail strip says "Next poll" instead (see 2b), and a connected stream never shows "Instant — connected". |
| "sync failed" (fallback message) | `api/freshness.ts:331` | 2 | keep | |

Kit text that renders on other groups' screens (`kit/ConfirmBar.tsx`): "Exported. Keep that file safe — it is the only copy; there is no undo and no import." (`:79`, 16) and "Export a copy first — there is no undo and no import." (`:80`, 10). Both protect; keep. "Type {token} to confirm" (`:98`), "Working…" (`:119`), "Cancel" (`:122`): keep.

### 4.3 Connect

#### Add a source — `/connect`

- Numbers: first load 153 (+1 "connected" per connected card; common state +3) · worst +3 · sentences over 14 words 1 → 0 · all copy 156 → 134 · first load after 131. Common: nine cards, three connected. Worst: the same; this page has no error or empty state.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Connect a sector of your life once. Postern uses a credential you already hold — link the account at its source, then hand over the token or the consent. It is the gate that uses the key, never the locksmith." | AddASource.tsx:95 | 39 | "Connect a sector of your life once. It is the gate that uses the key, never the locksmith." | 18 | deleted: the group glosses say it ("link it at the source, then paste what it gives you", catalog.ts:529; "register your own app once, then click through consent", catalog.ts:534). The wink stays (soul §8). | P2, P7 | |
| "public client · PKCE, no secret" | catalog.ts:306 | 5 | "client ID only, no secret" | 5 | protocol words go; the connect screen's ghost text keeps "public client (PKCE)" (catalog.ts:333) | P3 | |
| "confidential · client id + secret" | catalog.ts:353 | 5 | "client ID + secret" | 3 | "confidential" is protocol mechanism; deleted | P3 | |
| "confidential · offline scope" | catalog.ts:408 | 3 | "client ID + secret" | 3 | "offline scope" stays in the Whoop step 2 (catalog.ts:416) | P3 | |


#### iCloud — `/connect/icloud`

- Numbers: first load 81 · worst +54 → +23 · sentences over 14 words 2 → 0 · all copy 173 → 137 · first load after 81 (no gain; one long sentence split). Common: nothing connected yet. Worst: already connected, intent box, and the empty-password seal.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Postern never sees your Apple ID password — only this scoped, revocable app-password, sealed in the local vault." | catalog.ts:151 | 17 | "Postern never sees your Apple ID password. This revocable app-specific password is sealed in the local vault." | 17 | "scoped" deleted (an app password has no scopes, the same correction catalog.ts:197 made for Google); same length, two short sentences | P1 | protects (custody) |
| "iCloud is already connected — Mail, Calendar and Contacts run from one credential. Connecting again replaces the stored app-specific password; it won’t create a second copy." | ConnectProvider.tsx:697 | 25 | "iCloud is already connected." | 4 | the consequence is the intent box below it ("Yes — replace the stored app-specific password.", ConnectProvider.tsx:713); the fan-out is the creates line "— from this one credential." | P2, P4, P7 | |
| "Paste the app-specific password you generated — four groups of four. Postern never sees your Apple ID password, only this one." | connectApi.ts:145 | 20 | "Paste the app-specific password you generated: four groups of four." | 10 | the custody sentence is the footnote on the same screen | P2 | |
| "That doesn’t look like an Apple ID — it should be an email like you@icloud.com." | connectApi.ts:133 | 15 | "An Apple ID is an email address, like you@icloud.com." | 10 | deleted | P10 | |


#### Gmail (Google by one app password) — `/connect/gmail`

- Numbers: first load 309 · worst +231 → +162 · sentences over 14 words 11 → 0 · all copy 603 → 391 · first load after 166. Common: nothing connected, no Google sign-in. Worst: a Gmail connection from before ADR 0043 (offer to add calendar and contacts), Google sign-in already reads them (the same-account question), the person pastes a wrong password (seal). This is the longest screen of the group.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Turn on 2-Step Verification in your Google Account, at myaccount.google.com. It only makes the app-passwords page appear. It does not make a password." | catalog.ts:186 | 23 | "Turn on 2-Step Verification at myaccount.google.com. You make the password in step 2." | 13 | the negative becomes a positive with the same truth | P4, P3 | protects (the plan's first-user defect: people thought 2SV makes the password) |
| "Open myaccount.google.com/apppasswords and make an app password yourself. Name it Postern. Google shows the password once, as four groups of four letters, so copy it before you close that window." | catalog.ts:192 | 31 | "Open myaccount.google.com/apppasswords and make one named Postern. Copy it now: Google shows it once." | 15 | the format is in the ghost text "xxxx xxxx xxxx xxxx" (catalog.ts:207) | P2, P10 | protects (shown once) |
| "Go to that address directly: searching the Security page does not find it. A work or school account may not allow app passwords. Then use Google sign-in, below the form." | catalog.ts:193 | 30 | "Go to that address directly: the Security page’s search does not find it." | 13 | the work-or-school caveat is said once, at the other-path line where it changes the decision | P2, P1 | |
| "Paste your Google address and that app password here." | catalog.ts:195 | 9 | keep | 9 | — | P7 (mild) | |
| "One app password opens your mail, calendar and contacts, and it can do more than read. Postern only reads, every calendar the account lists included, and keeps the password sealed in the local vault. An app password opened calendar and contacts on a personal Google account when this was written. Google documents only Google sign-in for calendar and contacts, and does not promise that an app password keeps working for them." | catalog.ts:200 | 71 | "The app password can do more than read. Postern only reads, every calendar included, and seals it in the local vault." | 21 | "when this was written" history: field guide (docs.getpostern.com/connect/gmail). "Google does not promise": moved to the other-path line, where it decides (R6). | P1, P2, P9 | protects (the password is powerful) |
| "This is not a Google sign-in. Never enter your normal Google password here, only the app password you made." | catalog.ts:202 | 19 | "This is not a Google sign-in. Never enter your Google password here." | 12 | "only the app password you made" is the field label (catalog.ts:206) | P2 | protects |
| "App password (not your Google password)" | catalog.ts:206 | 5 | keep | 5 | — | | protects |
| "Paste it as Google shows it. The spaces are removed before it is sent." | catalog.ts:211 | 14 | "Spaces are fine." | 3 | the mechanism (removed before send) deleted | P3, P10 | |
| "— from one app password. Postern only reads them." | catalog.ts:215 | 8 | "— from one app password." | 4 | "only reads" is in the footnote | P2 | |
| "Use Google sign-in instead if your account cannot make app passwords (a work or school administrator turned them off, or Advanced Protection is on), for a second Google account, or if Google stops accepting the app password for calendar and contacts. Google sign-in reads calendar and contacts, and only your main calendar." | catalog.ts:217 | 52 | "Google does not promise app passwords for calendar and contacts. If it stops working there, or your account cannot make one, use Google sign-in." | 24 | the reasons a school account cannot (admin, Advanced Protection): field guide. "for a second Google account": the already-connected notice says it, the only state where it applies. "main calendar only": the Google screen's own creates line (R8). | P5, P2, P6 | protects (Google does not promise) |
| "Postern already holds the app password of your Gmail connection. It can read {missing} with the same password, so you do not need a new one." | GoogleAppPasswordForm.tsx:203 | 26 | "Your Gmail connection’s app password can also read {missing}. No new one needed." | 13 | deleted | P3 | |
| "Is this app password for the same Google account? If it is, and both read {list}, an agent gets every item in {list} twice." | GoogleAppPasswordForm.tsx:306 | 24 | "Is this app password for the same Google account? If both read {list}, an agent gets every item twice." | 19 | deleted (the second {list}) | P2 | protects (duplicate reads) |
| "To read {list} with the app password instead, disconnect {them} from Google sign-in first." | GoogleAppPasswordForm.tsx:328 | 14 | keep | 14 | — | | |
| "Postern did not keep the app password. Answer, then paste it again." | GoogleAppPasswordForm.tsx:336 | 12 | keep | 12 | — | | protects (password not kept) |
| "Postern holds an app password for one Google account, and connects one Google account by app password at a time. A new app password for the same account replaces the stored one. For another Google account, disconnect this one first, or connect the other account with Google sign-in." | GoogleAppPasswordForm.tsx:236 | 48 | "One Google account at a time connects by app password. For another account, disconnect this one first, or use Google sign-in." | 21 | "replaces the stored one" is the intent box "Yes, replace the stored app password." (:256) | P2, P7 | |
| "That is not a Google app password. An app password is 16 lowercase letters, shown as four groups of four; the spaces are fine. Make one at myaccount.google.com/apppasswords (2-Step Verification must be on). Never enter your normal Google password here." | connectApi.ts:161 | 41 | "That is not a Google app password: those are 16 lowercase letters. Make one at myaccount.google.com/apppasswords." | 17 | "spaces are fine" is the hint; 2SV is step 1; "never enter" is the form lead — all on the same screen | P2 | protects (the password is also cleared, GoogleAppPasswordForm.tsx:168; keep that behaviour) |
| "That is not an email address. It should look like you@gmail.com." | connectApi.ts:152 | 12 | keep | 12 | — | | |
| "Google sign-in already reads {missing}, so there is nothing to add." | GoogleAppPasswordForm.tsx:220 | 11 | keep | 11 | — | | |


#### SimpleFIN — `/connect/simplefin`

- Numbers: first load 100 · worst +42 → +30 · sentences over 14 words 0 → 0 · all copy 188 → 160 · first load after 84. Worst: already connected, intent box, bridge-address seal.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Create an account at bridge.simplefin.org. The Bridge charges a small fee, by the month or by the year." | catalog.ts:236 | 18 | "Create an account at bridge.simplefin.org (a small monthly or yearly fee)." | 11 | deleted | P10 | |
| "Postern never sees your bank logins — SimpleFIN's Bridge holds those. Postern gets a read-only access URL, sealed in the local vault." | catalog.ts:241 | 21 | keep | 21 | — | | protects (custody) |
| "— read-only. Your banks are linked at SimpleFIN Bridge, not here." | catalog.ts:247 | 10 | "— read-only." | 1 | the footnote and step 2 say where banks are linked | P2 | |
| "{name} is already connected. Connecting again replaces the stored credential — it won’t create a second copy." | ConnectProvider.tsx:709 | 16 | "{name} is already connected." | 4 | the intent box "Yes — replace the stored credential." (:716) | P2, P4 | |
| "That’s the bridge address, not your access URL. Yours starts with https:// and carries a token after the //." | connectApi.ts:193 | 18 | keep | 18 | — (the code marks it as the design's drawn copy, "do not paraphrase or extend it", connectApi.ts:188) | | |
| "Paste your SimpleFIN access URL, or the setup token from the Bridge." | connectApi.ts:182 | 12 | keep | 12 | — | | |


#### Home Assistant — `/connect/home-assistant`

- Numbers: first load 136 · worst +52 → +32 · sentences over 14 words 1 → 0 · all copy 221 → 181 · first load after 116. Worst: already connected, URL seal, then first sync failed.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Open the Security tab, then scroll to Long-lived access tokens → Create token." | catalog.ts:267 | 13 | keep | 13 | — | | |
| "The token carries only what your Home Assistant user can do. Postern reads AND acts on Home, and state changes stream in live. Sealed in the local vault." | catalog.ts:273 | 28 | "The token can do only what your Home Assistant user can do. It is sealed in the local vault." | 19 | "reads AND acts": the creates line says it (catalog.ts:292); "stream in live": deleted (Sources says "Instant — connected", the grammar's one phrasing) | P2, P3 | protects (bound on power) |
| "Home Assistant lists several addresses under Settings → System → Network. Use the IPv4 address of the connected adapter, with its port (usually 8123). A .local (mDNS) address won't resolve from inside Postern's container." | catalog.ts:287 | 32 | "Use the connected adapter’s IPv4 address and port, from Settings → System → Network. A .local name does not resolve inside the container." | 21 | "usually 8123" is in the ghost text "http://192.168.1.50:8123" | P10, P2 | keeps the container condition: outside Docker a .local name works (catalog.ts:279) |
| "— the only sector that can act, not just read." | catalog.ts:292 | 9 | keep | 9 | — (verified: every other connector has `actions: []`) | | |
| "{name} is already connected. Connecting again replaces the stored credential — it won’t create a second copy." | ConnectProvider.tsx:709 | 16 | "{name} is already connected." | 4 | the intent box | P2, P4 | |
| "That isn’t a URL — your Home Assistant address starts with http:// or https://, e.g. http://192.168.1.50:8123." | connectApi.ts:171 | 17 | "Start with http:// or https://, e.g. http://192.168.1.50:8123." | 9 | deleted | P7 | |


#### Microsoft — `/connect/microsoft`

- Numbers: first load 154 · worst +43 → +27 · sentences over 14 words 4 → 0 · all copy 218 → 171 · first load after 123. Worst: back from a failed consent, already connected, client-ID seal.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| 'Sign in at entra.microsoft.com → App registrations → New registration. Supported account types: "Any Entra ID Tenant + Personal Microsoft accounts".' | catalog.ts:316 | 21 | keep (exact option names the person clicks) | 21 | — | | |
| 'Add the redirect URI under the platform "Public client/native (mobile & desktop)" — the platform page calls the same thing "Mobile and desktop applications":' | catalog.ts:319 | 23 | 'Add this redirect URI under the platform "Public client/native (mobile & desktop)":' | 12 | the alias moves into the step's warn, below | P3 | |
| "Not Single-page application (SPA) — that platform caps sign-ins at 24 hours, so you'd re-consent daily." | catalog.ts:321 | 15 | 'Also listed as "Mobile and desktop applications". Not Single-page application (SPA): it caps sign-ins at 24 hours.' | 17 | step 2 + warn together: 38 → 29 | | protects (silent daily re-consent) |
| "Register, then copy the Application (client) ID from Overview. Skip API permissions entirely — unlike Google there is no API-enabling step; the consent screen at sign-in is where you grant the scopes." | catalog.ts:325 | 31 | "Register, then copy the Application (client) ID from Overview. Skip API permissions: you grant scopes at sign-in." | 17 | the Google comparison deleted | P3, P9 | |
| "Microsoft is a public client — no secret is stored. Postern receives only a scoped, revocable token, and can refresh it silently." | catalog.ts:329 | 20 | "Postern holds only a scoped, revocable token, and refreshes it on its own." | 13 | "no secret" is the disabled field's ghost text "not required — public client (PKCE)" (catalog.ts:333) | P2, P3 | |
| "{name} is already connected. Signing in again replaces the stored app and re-runs consent — it won’t create a second connection." | ConnectProvider.tsx:700 | 20 | "{name} is already connected." | 4 | the intent box "Yes — replace the stored app and re-run consent." (:714) | P2, P4 | |


#### Google (sign-in with your own app) — `/connect/google`

- Numbers: first load 326 · worst +96 → +52 · sentences over 14 words 13 → 0 · all copy 443 → 283 · first load after 210. Common: nothing connected. Worst: back from a failed consent, already connected, an app password already reads calendar and contacts (held paused), secret seal. The second-longest screen in the Console's connect flow.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| 'Sign in at console.cloud.google.com, pick (or create) a project, and under APIs & Services → Library enable "Google Calendar API" and "People API" — in the same project as everything below.' | catalog.ts:367 | 28 | 'At console.cloud.google.com, pick or create one project for every step here. Under APIs & Services → Library, enable "Google Calendar API" and "People API".' | 22 | — | | |
| 'Searching "contacts" surfaces the deprecated legacy Contacts API first; enabling it does nothing. Contacts come through the People API. A 403 right after a good consent means one of these APIs isn't enabled yet.' | catalog.ts:368 | 34 | 'Not the legacy "Contacts API": contacts come through the People API.' | 11 | the 403 diagnosis: field guide (docs.getpostern.com/connect/google), and ideally the connection's own error (see finding) | P6 | protects (the decoy) |
| "Set up the OAuth consent screen before any client: audience External, then under Test users add your own address — while the app is in Testing, Google refuses every account not listed, including yours." | catalog.ts:372 | 33 | "Set up the OAuth consent screen first, with audience External. Under Test users, add your own address: Google refuses anyone not listed." | 22 | — | | protects (the creator is refused) |
| "Create an OAuth client, type Web application — add this redirect URI, pasted exactly:" | catalog.ts:375 | 13 | "Create an OAuth client, type Web application, and paste this redirect URI:" | 12 | the Copy button carries "exactly" | P7 | |
| "Copy the client ID and client secret into the card here, then sign in." | catalog.ts:379 | 14 | keep | 14 | — | | |
| 'Two Google screens follow: on "Google hasn't verified this app", Continue is the small link — the prominent button aborts. On the scopes screen the checkboxes start EMPTY: tick them, or consent "succeeds" granting nothing.' | catalog.ts:380 | 34 | 'On "Google hasn’t verified this app", click the small Continue link. On the scopes screen, tick every box: they start empty.' | 21 | the consequences ("aborts", "granting nothing"): field guide | P3 | protects (a consent that grants nothing) |
| "Google is a confidential client — the secret is sealed in the local vault and sent only to refresh. While the app's publishing status is Testing, Google expires access every 7 days; when weekly re-consents get old, set it to In production — a form, not a review, for a personal app." | catalog.ts:384 | 50 | "The client secret is sealed in the local vault. In Testing, Google ends access every 7 days. For a personal app, In production stops that: a form, not a review." | 30 | "confidential client", "sent only to refresh": deleted | P3, P1 | |
| "— from this one consent. Mail connects only by app password." | catalog.ts:391 | 10 | "— from this one consent, main calendar only. Mail connects only by app password." | 13 | receives "main calendar only" from the other-path line (this screen's own fact) | | |
| "You can try one app password for mail, calendar and contacts instead, with no Google Cloud project. It worked on a personal Google account when this was written, but Google does not promise it for calendar and contacts, and a work or school account may not be allowed to make app passwords. The app password reads every calendar the account lists; Google sign-in reads only your main calendar." | catalog.ts:393 | 68 | "Or use one app password: mail, contacts and every calendar, with no Cloud project. Google does not promise it for calendar and contacts." | 23 | "when this was written": deleted (history). Work-or-school: the Gmail screen's other-path line. Main calendar: this screen's creates line. | P5, P1, P9, P2 | protects (not promised) |
| "A Google app password already reads {list} here. Signing in starts {list} paused, so an agent does not get every item twice. Afterwards, resume {them} if this sign-in is another Google account; if it is the same account, disconnect one of the two." | ConnectProvider.tsx:367 | 43 | "An app password already reads {list} here, so sign-in starts {list} paused. Another account? Resume {them} after. Same account? Disconnect one." | 21 | "so an agent does not get every item twice": the why; deleted here, it is on the Gmail question (GoogleAppPasswordForm.tsx:306) | P3 | protects (duplicates) |
| "{name} is already connected. Signing in again replaces the stored app and re-runs consent — it won’t create a second connection." | ConnectProvider.tsx:700 | 20 | "{name} is already connected." | 4 | the intent box | P2, P4 | |
| "{name} is a confidential client — paste the client secret too, or the sign-in will be refused." | connectApi.ts:210 | 16 | "Paste the client secret too. {name} refuses sign-in without it." | 10 | "confidential client" deleted | P3 | |


#### Whoop — `/connect/whoop`

- Numbers: first load 96 · worst +53 → +31 · sentences over 14 words 3 → 0 · all copy 170 → 132 · first load after 80.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Whoop is a confidential client with offline access — the secret is sealed in the vault, sent only to refresh. Read-only recovery, strain & sleep." | catalog.ts:420 | 23 | "The client secret is sealed in the local vault." | 9 | what it reads: the creates line | P2, P3 | |
| "— recovery, sleep and day-strain, alongside Apple Health." | catalog.ts:427 | 7 | "— recovery, sleep and day-strain, read-only." | 5 | "alongside Apple Health" deleted | P9 | |
| alreadyText (oauth) and the confidential seal | ConnectProvider.tsx:700, connectApi.ts:210 | 20, 16 | as on the Google screen | 4, 10 | as above | P2, P4, P3 | |


#### Plaid — `/connect/plaid`

- Numbers: first load 116 · worst +73 → +39 · sentences over 14 words 4 → 0 · all copy 234 → 181 · first load after 103. Worst: the linking state (the card is replaced; the steps column stays), with banks already connected.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "A new US or Canada team starts on Plaid’s free Trial, which needs no Production request. An older team without Production access requests it first." | catalog.ts:448 | 25 | "New US and Canada teams start on the free Trial, no Production request. An older team requests Production access first." | 20 | — | | |
| "Plaid is the paid coverage-upgrade. The secret is sealed in the vault. Banks link through Plaid's hosted flow — Postern never sees your bank login. Console defaults to Production." | catalog.ts:451 | 28 | "The secret is sealed in the local vault. Banks link in Plaid’s own window: Postern never sees your bank login." | 20 | "paid coverage-upgrade" is the card's "Finance · paid coverage" (catalog.ts:442); "defaults to Production" deleted (the Console always sends production, connectApi.ts:320, so "defaults" also overstates a choice) | P9, P3 | protects (custody) |
| "— read-only, and each bank you link becomes its own connection." | catalog.ts:458 | 11 | keep | 11 | — | | |
| "Plaid Link opened in a new tab — choose your bank(s) and authorise there. Each bank appears here as its own connection when you finish; Postern never sees your bank login." | ConnectProvider.tsx:457 | 31 | "Plaid Link opened in a new tab. Choose your banks there; each appears below when done." | 16 | "own connection" is the creates line; "never sees your bank login" is the footnote, visible in the same state | P2 | |
| "You already have {n} {banks} connected through Plaid. Adding another links a new bank as its own connection — it won’t touch the ones you have." | ConnectProvider.tsx:704 | 25 | "{n} {banks} already connected through Plaid." | 6 | the creates line says each bank is its own connection | P2, P4, P10 | |
| "{name} is a confidential client — paste the client secret too, or the sign-in will be refused." | connectApi.ts:210 | 16 | "Paste the client secret too. {name} refuses sign-in without it." | 10 | deleted | P3 | |


#### Apple Health — `/connect/apple-health`

- Numbers: first load 325 · worst (minted) +100 → +45 · sentences over 14 words 12 → 0 · all copy 479 → 297 (the folded contract, 45 words, still counts) · first load after 159. Common: no endpoint yet; the full payload contract renders on first load. Worst: just minted: path, secret, two notes, the contract.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Create your ingest endpoint on the right — Postern mints the URL and secret your phone will POST to." | catalog.ts:483 | 18 | "Create your ingest endpoint on the right: its URL and secret." | 11 | deleted | P3 | |
| "On your iPhone, get the Health Auto Export app and add a REST API automation pointed at that endpoint, with the secret in the header." | catalog.ts:487 | 25 | "In the Health Auto Export app, add a REST API automation to that endpoint." | 14 | the header is said in the payload block and the secret note | P2 | |
| "The settings that work: format JSON · export version v2 · file length day · Aggregate Data on. Its REST automations may need the app's paid tier." | catalog.ts:488 | 24 | "Settings that work: JSON · export version v2 · file length day · Aggregate Data on. REST automations may need its paid tier." | 20 | — | | |
| "Pick your metrics, set the schedule, then run it once — samples stream in from then on. Prefer to build it yourself? A Shortcut that POSTs the template below works too." | catalog.ts:492 | 30 | "Pick your metrics and schedule, then run it once." | 9 | the Shortcut path is said once, in the payload block. "stream in" deleted: it breaks the grammar (device controlled) | P5, P2 | |
| "Your Health data never goes to a third party — the shortcut posts straight to your own gateway. Nothing can read Apple Health from off your phone, so what you push here is what an agent can see." | catalog.ts:499 | 37 | "Your phone posts straight to your own gateway, with no third party between. An agent sees only what it pushes." | 20 | "Nothing can read Apple Health from off your phone": the why; field guide | P3 | protects (no third party) |
| "Postern mints a private ingest endpoint and a one-time secret for this device. Nothing is created until you ask." | ConnectProvider.tsx:609 | 19 | delete | 0 | step 1 and the button say it | P2, P7 | |
| "Two ways to send it. Postern’s connector is written for the REST export of the Health Auto Export iOS app, so that app already produces this shape — point its REST API automation at your ingest endpoint and add the X-PCI-Webhook-Secret header. Or build the request yourself in Shortcuts." | ConnectProvider.tsx:667 | 48 | "Health Auto Export already sends this shape. Or send it from Shortcuts with “Get Contents of URL” and the X-PCI-Webhook-Secret header." | 21 | absorbs the build-by-hand note (:596) | P3, P5 | |
| "The keys are what matter, not the values. Each metrics[].name becomes a metric type; the metric named sleep_analysis becomes a sleep session; every workouts[] entry needs its own id. Dates are yyyy-MM-dd HH:mm:ss ±hhmm, not ISO — a point Postern can’t date is skipped rather than stored wrong. Send Min/Avg/Max instead of qty and you get three daily statistics. Re-posting an overlapping window updates the same rows; it never duplicates them." | ConnectProvider.tsx:679 | 76 | visible: "Dates are yyyy-MM-dd HH:mm:ss ±hhmm, not ISO. Postern skips a point it cannot date." · folded under "How Postern reads this body": "Each metrics[].name becomes a metric type. The metric sleep_analysis becomes a sleep session. Each workouts[] entry needs its own id. Send Min/Avg/Max instead of qty for three daily statistics. Re-posting an overlapping window updates the same rows and never duplicates them." | 16 + 45 folded | a disclosure (R5); the field guide carries it too | P6 | the date rule protects (silent skip), so it stays visible |
| "This is the path your gateway serves. Point your device at it on your gateway’s remote-access host — the tailnet or public address you configured, e.g. https://your-mac.tailnet.ts.net:8443{path}. That host isn’t the Console’s localhost, and Postern isn’t told it, so you have to add it yourself." | ConnectProvider.tsx:574 | 46 | "Put your remote-access host in front of it, e.g. https://your-mac.tailnet.ts.net:8443{path}. Not localhost: your phone cannot reach that." + a link to the remote-access guide | 19 | "Postern isn’t told it": deleted (mechanism); the guide (docs.getpostern.com/start/remote-access) explains the host | P3 | protects (a localhost endpoint fails silently) |
| "Device secret — shown once" | ConnectProvider.tsx:582 | 4 | keep | 4 | — | | protects |
| "One secret for this device — treat it like a key. Send it on every push as the X-PCI-Webhook-Secret header. You can rotate it any time from the connection." | ConnectProvider.tsx:584 | 28 | "Treat it like a key. Send it on every push as the X-PCI-Webhook-Secret header. Rotate it from the connection." | 19 | deleted | P10 | protects |
| "To build it by hand: in the iPhone Shortcuts app, add a “Get Contents of URL” step that POSTs the body below to the endpoint above, with that header. Or use Health Auto Export, described under the template." | ConnectProvider.tsx:596 | 38 | delete | 0 | the payload block says the Shortcut path; step 2 says Health Auto Export | P5, P2 | |
| "— your device pushes on its own schedule; Postern cannot pull." | catalog.ts:503 | 10 | keep | 10 | — (the grammar's "device controlled") | | protects (stale is not broken) |
| "A device is already pushing Health data here. Create another endpoint only if you’re adding a second device." | ConnectProvider.tsx:707 | 18 | "An endpoint already exists here. Create another only for a second device." | 12 | — | truth fix: the code checks only for a non-revoked connection (ConnectProvider.tsx:85-88), never for a push | |


#### No such source — `/connect/<unknown>`

- Numbers: first load 24 · worst +0 · sentences over 14 words 0 · all copy 24 → 17.

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| "Postern doesn’t have a connector called {provider}. Pick one from Add a source." | ConnectProvider.tsx:67 | 13 | "Postern has no connector called {provider}." | 6 | the button "Back to Add a source" says the rest | P7 | |




### 4.4 Agents & keys

#### Agents & keys — `/agents`

- Numbers: first load 690 · worst +80 · sentences over 14 words 30 → 0 · all copy 1,235 → 790 · first load after 255. Common: two keys, one delivering wake-up request. Worst: the request failing, an open stream listed, the Revoke confirm open.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| Who holds a key to your gate, and which sectors it opens. Granting a sector grants read and act across every provider in it — there is nothing narrower to grant. Revoke kills a key and everything derived from it, at once. | AgentsPage.tsx:251 | 41 | Who holds a key to your gate, and which sectors it opens. | 12 | "read and act" is already the register gloss (AgentsPage.tsx:265); "nothing narrower" to the Mint form sub; what Revoke kills to the Revoke confirm (helpers.ts:225) | P2, P7 |  |
| Passage is what the ledger wrote down. Entries are written after the answer has already gone out, so a busy moment can lose one — a key can read quieter here than it really was, never busier. | helpers.ts:190 | 36 | Passage is a floor: a busy moment can drop an entry, never add one. | 14 | the cause to a "Why?" fold on the Passage header | P3, P1 |  |
| (new fold text) | helpers.ts:190 | 0 | The ledger writes an entry after the answer has gone out. | 11 | behind a "Why?" / "How it works" fold |  |  |
| An agent reaches your gate with a key you mint here. Nothing is granted until you pick it: choose whole sectors, then paste the key into your agent. | AgentsPage.tsx:287 | 28 | An agent reaches your gate with a key. Mint one, grant it sectors, and paste it into your agent. | 19 | "nothing is granted until you pick it" is the register gloss and the Mint form note | P2 |  |
| The key stops working immediately, and every token a hosted client (claude.ai, ChatGPT) holds through it dies with it. Its entries in the ledger are kept. A session already under way has resolved its grants and may finish; the next one is denied. | helpers.ts:225 | 43 | The key and every token claude.ai or ChatGPT holds through it stop now. A session under way may finish; the next is denied. Its ledger entries stay. | 27 | "has resolved its grants" (the mechanism) deleted; every fact kept | P3 | protects |
| This deletes the grant row. It is already revoked, so no access changes — its entries in the ledger survive the delete. | helpers.ts:229 | 21 | It is already revoked, so no access changes. Its ledger entries stay. | 12 | "grant row" (an internal word) deleted | P3 |  |
| An agent can ask your gate to tell it when something it reads has changed. Your gate then calls an address the agent named, or tells it on a stream the agent holds open. | wakeUpModel.ts:26 | 34 | Agents can ask to be told when their data or a source’s health changes. A wake-up carries counts and a position to read from. How wake-ups work → | 27 | the two delivery paths to the "How wake-ups work" fold | P3 |  |
| (new fold text) | wakeUpModel.ts:26 | 0 | Your gate calls an address the agent named, or tells it on its stream. | 14 | behind a "Why?" / "How it works" fold |  |  |
| A wake-up says how many changes there are, of which kinds, in which sectors and record types, and when, with a position to read from. It never carries their content. The agent reads the changes with its own key, and sees only what you allow. Your gate tells; it does not act. | wakeUpModel.ts:27 | 52 | (merged into the line above; "never the content" stays the section gloss, WakeUps.tsx:288) | 0 | the list of what a wake-up says is shown per row (kinds, sectors, interval); "own key, only what you allow" to the fold; "tells; does not act" and the full list to SETUP.md §6, which already says both | P2, P3 |  |
| (new fold text) | wakeUpModel.ts:27 | 0 | The agent reads with its own key, only what you allow. | 11 | behind a "Why?" / "How it works" fold |  |  |
| Your gate sees a change when it syncs a source, then tells at the pace the agent chose, from every ten seconds to once a day, and later while the agent’s address fails. It is not real time. | wakeUpModel.ts:28 | 38 | (to the fold) | 0 | the pace to the fold; each row shows its own pace (wakeUpModel.ts:97); "later while the address fails" is the row's failing line "tried again later" (wakeUpModel.ts:235) | P3, P1 |  |
| (new fold text) | wakeUpModel.ts:28 | 0 | It tells after each sync, at the agent’s pace: 10 s to a day. | 14 | behind a "Why?" / "How it works" fold |  |  |
| An agent can also ask to be told when one of your sources stops delivering, needs you, or delivers again. That wake-up names the connection and one word for its state. It never carries the source’s name, the account or the error. | wakeUpModel.ts:29 | 42 | (to the docs) | 0 | the fold (below); SETUP.md §6 already says it; the health case is named in the visible line | P3 |  |
| (new fold text) | wakeUpModel.ts:29 | 0 | A health wake-up names the connection and one state word. It never carries the source’s name, the account or the error. | 21 | behind a "Why?" / "How it works" fold |  |  |
| every kind of change · at most one wake-up every {unit} | wakeUpModel.ts:97,191 | 10 | every kind of change · every {unit} at most | 8 | nothing moves; shortened in place | P10 |  |
| a call to this origin | wakeUpModel.ts:259 | 5 |  | 0 | deleted: the column header "Delivered by" and the origin above it say it; the sign-in variant keeps "saved through a sign-in" | P7 |  |
| Delivering calls are accepted | wakeUpModel.ts:220,237 | 4 | Delivering | 1 | deleted: "delivered {t}" in the Last column says the same (wakeUpModel.ts:254) | P2 |  |
| ends {t} unless the agent renews it | wakeUpModel.ts:246 | 7 | ends {t} unless renewed | 4 | nothing moves; shortened in place | P10 |  |
| Pause stops the calls and keeps the request. When you resume, the agent is told about what matched in the meantime, at the pace it chose (about the health of its connections: from where it stopped, what it has not been told yet); a suspended request stays suspended until the agent renews it. Remove ends the request now, and your gate tries to tell the agent that it ended. End closes a stream and tells the agent why. An agent can ask again: to stop it for good, revoke its key or take the sector away. | wakeUpModel.ts:34 | 96 | An agent can ask again after Remove or End. To stop it for good, revoke its key or take the sector away. | 22 | resume behaviour to the resume toasts (wakeUpModel.ts:77-80) and SETUP.md §6; suspended to the row's state line (wakeUpModel.ts:233); Remove and End to their confirms (wakeUpModel.ts:71, 46-47) | P2, P3 |  |
| Open streams are shown only when this gateway process holds them. A stream that another Postern process holds is not shown here: one an agent started over stdio, or one held by a second server. Revoking the agent’s key ends such a stream within five seconds. A stream over stdio has no key: it ends when the agent closes it, when that process stops, or after an hour. | wakeUpModel.ts:41 | 68 | Lists only streams this gateway process holds. Revoking an agent’s key ends its other streams within 5 s. | 18 | which streams are missing, and how a keyless stdio stream ends, to a "Why?" fold; SETUP.md §6 has it but lacks "after an hour": add it there | P3, P10 |  |
| (new fold text) | wakeUpModel.ts:41 | 0 | Streams another process holds are not listed: stdio ones, or a second server’s. A stdio stream has no key. It ends when the agent closes it, its process stops, or after an hour. | 33 | behind a "Why?" / "How it works" fold |  |  |
| No agent has asked to be told about a change or about a source’s health. | wakeUpModel.ts:66 | 15 | No agent has asked for a wake-up. | 7 | nothing moves; shortened in place | P7 |  |
| a call to this origin · saved through a sign-in | wakeUpModel.ts:259 | 9 | saved through a sign-in | 4 | nothing moves; shortened in place | P7 |  |
| Suspended {failure}, since {t} · it resumes when the agent renews it | wakeUpModel.ts:233 | 11 | Suspended {failure}, since {t} · until the agent renews it | 9 | nothing moves; shortened in place | P10 |  |
| ends {t} at the latest; the agent may open it again | wakeUpModel.ts:62 | 11 | ends {t} at the latest | 5 | deleted: the End confirm and toast say the agent can open a new one | P2 |  |
| The request ends now, and a wake-up that waits is not sent. Your gate tries to tell the agent’s address that it ended, and deletes its secrets once that is done. The agent can ask again. | wakeUpModel.ts:71 | 36 | It ends now; a waiting wake-up is not sent. Your gate tries to tell the agent, then deletes its secrets. The agent can ask again. | 25 | nothing moves; "tries" is kept | P3 | protects |
| Removed. {agentId} gets no more wake-ups from this request; your gate tries to tell it that the request ended. | wakeUpModel.ts:73 | 19 | Removed. {agentId} gets no more wake-ups from this request. | 9 | "tries to tell" is in the confirm just read (wakeUpModel.ts:71) | P2 |  |
| Paused. {agentId} gets no wake-up from this request until you resume it. | WakeUps.tsx:191 | 12 | keep | 12 | kept as it is |  |  |
| Resumed. {agentId} is told, from where it stopped, the health it has not been told yet. | wakeUpModel.ts:79 | 16 | Resumed. {agentId} is told the health changes it missed. | 9 | nothing moves; shortened in place | P3 |  |
| Resumed. {agentId} is told about what matched while it was paused. | wakeUpModel.ts:80 | 11 | Resumed. {agentId} is told what matched while paused. | 8 | nothing moves; shortened in place | P10 |  |
| The stream ends now, and the agent is told why. It can open a new one: over stdio there is no key to revoke, so close the agent to stop it for good. | wakeUpModel.ts:46 | 33 | It ends now; the agent is told why and can open another. To stop it for good, close the agent. | 20 | "no key" is on the row (wakeUpModel.ts:53) | P2 |  |
| The stream ends now, and the agent is told why. It can open a new one: to stop it for good, revoke its key or take the sector away. | wakeUpModel.ts:47 | 29 | It ends now; the agent is told why and can open another. To stop it for good, revoke its key or take the sector away. | 25 | nothing moves; shortened in place | P10 |  |
| Ended. {agentId}’s stream is closed; the agent can open a new one. | wakeUpModel.ts:49 | 12 | Ended {agentId}’s stream. | 3 | the confirm said it can open another | P2 |  |
| stdio only works when your agent launches Postern itself, as its own child process. The gateway serving this Console is already running and already owns its stdin — nothing can attach to it, and under the Docker quickstart there is no stdin to reach at all. | ConnectRecipes.tsx:68 | 45 |  | 0 | a "Why?" fold (below); the Docker detail deleted | P3 |  |
| (new fold text) | ConnectRecipes.tsx:68 | 0 | stdio works only when your agent launches Postern itself. This gateway already runs and owns its stdin. | 17 | behind a "Why?" / "How it works" fold |  |  |
| Use Remote · bearer instead — same gateway, same tools, one pasted key. | ConnectRecipes.tsx:140 | 11 | Use Remote · bearer instead. | 4 | nothing moves; shortened in place | P5 |  |
| Paste a minted key into your agent's config. It opens exactly that key's grants, nothing else. | ConnectRecipes.tsx:149 | 16 | Paste a minted key into your agent's config. | 8 | deleted: the grant rule is the register gloss | P2, P4 |  |
| Paste the whole object into your agent's MCP config file, put your key where marked, then restart the agent. With the key in it, that file must stay on this machine: never one you commit or push. For Claude Code, use claude mcp add, not a project's .mcp.json. | ConnectRecipes.tsx:170 | 48 | Put your key where marked, then restart the agent. Never commit or push that file. For Claude Code, use claude mcp add, not .mcp.json. | 24 | nothing moves; "paste the whole object" is the Copy button's job | P2 | protects |
| Strict clients connect through the built-in OAuth bridge — add the URL, sign in, paste your key once. Revoke kills the derived tokens too. | ConnectRecipes.tsx:188 | 23 | claude.ai and ChatGPT sign in through the built-in bridge, with your key, once. | 13 | what Revoke kills is in the Revoke confirm (helpers.ts:225) | P2 |  |
| Needs a public https address on port 443 — hosted clients reach you from their own cloud, and they egress on 443 only. | ConnectRecipes.tsx:192 | 22 | Needs a public https address on port 443. | 8 | the why to the hosted page (its wrong-port reason) and the remote-access guide | P3, P2 |  |
| This gateway isn’t serving MCP, so it has no address to point an agent at. Set MCP_HTTP_PORT on the box and restart it. | ConnectRecipes.tsx:79 | 23 | This gateway serves no MCP address. Set MCP_HTTP_PORT on the box and restart it. | 14 | it renders twice (ConnectRecipes.tsx:118 and :179); say it once, under the endpoint | P3 |  |
| This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again. | api/exposure.ts:31 (shown at ConnectRecipes.tsx:118, :179) | 24 | The gateway did not answer, so its address is unknown. Reload to try again. | 14 | shared constant, owned outside this group; the cut still claims nothing about the configuration | P4 |  |


#### Mint a key — `/agents/new` (the form, and Rotate or Re-mint)

- Numbers: first load 116 · worst +14 · sentences over 14 words 5 → 0 · all copy 229 → 150 · first load after 65. Common: a new key, nothing toggled, gate not published. Worst: the gate is published, so the expiry hint shows.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| Name a key, choose which sectors it opens, and set when it lapses. Granting a sector grants read and act across every provider in it — there is nothing narrower to grant. You will see the key once. | MintKeyPage.tsx:259 | 37 | Each sector grants read and act across all its providers, nothing narrower. You see the key once. | 17 | "name, choose, set" deleted: the three field labels say it | P7 |  |
| Nothing is granted until you pick it. Tap a sector to toggle it. | MintKeyPage.tsx:304 | 13 |  | 0 | deleted: the submit note says the empty grant (MintKeyPage.tsx:343), the toggles show how they work | P2, P7 |  |
| A grant covers read and act, but only Home has a catalogue to act on today; {allReadOnly} are read-only. | ReadActNote.tsx:75 | 23 | Only Home can act today; the other five sectors are read-only. | 11 | "read and act" is in the sub | P2 |  |
| No sectors granted yet — this key would be denied everything until you edit its grants. | MintKeyPage.tsx:343 | 15 | No sectors yet: this key would be denied everything. | 9 | nothing moves; shortened in place | P10 |  |
| Revoke later kills the key and every token derived from it, at once. | MintKeyPage.tsx:344 | 13 | You can revoke it at any time. | 7 | what Revoke kills is in the Revoke confirm | P2 |  |
| This gate is published. A key you paste into a hosted client should expire. | MintKeyPage.tsx:331 | 14 | This gate is published: give a hosted client’s key an expiry. | 11 | nothing moves; shortened in place | P10 |  |
| This grant can act on Home ({n} actions) and read {readOnlyNames} (read-only today). | ReadActNote.tsx:87-90 | 13 | keep | 13 | kept as it is |  |  |
| This grant is read-only today — {readOnlyNames} have no action catalogue; only Home can act, and it isn’t granted here. | ReadActNote.tsx:94 | 19 | Read-only today: only Home can act, and it is not granted here. | 12 | nothing moves; shortened in place | P2 |  |
| Minting replaces this key's secret with a fresh one — the old key (and every token derived from it) stops working at once. Its grants and name carry over. You will see the new key once. | MintKeyPage.tsx:258 | 35 | The old key, and every token from it, stops working at once. Grants and name carry over. You see the new key once. | 23 | nothing moves | P3 | protects |


#### Reveal-once — `/agents/new` after minting (a state, never a route)

- Numbers: first load 211 · worst +27 · sentences over 14 words 6 → 0 · all copy 285 → 174 · first load after 119. Common: the endpoint is served, so the config card renders. Worst: both copy toasts shown.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| Copy the key now and keep it somewhere safe — it is shown once, and claude.ai or ChatGPT will ask for it later, in the middle of signing in. Postern keeps only a hash of it; lose it and you simply mint another. | MintKeyPage.tsx:122 | 42 | Copy the key now. claude.ai or ChatGPT asks for it later, at sign-in. | 13 | "shown once" is the card label (MintKeyPage.tsx:129); "only a hash" is the agent page's key row (AgentDetailPage.tsx:303); "lose it, mint another" deleted: Rotate is on every row | P2, P3 | protects |
| read and act, across every provider in each | MintKeyPage.tsx:150 | 8 | read and act | 3 | "across every provider" was said on the form one step before | P2 |  |
| Paste the whole object into your agent's MCP config file, then restart the agent. That file must stay on this machine: never one you commit or push. For Claude Code, use claude mcp add, not a project's .mcp.json. Never paste it into a chat, even a chat with your agent, or into a committed file, a repository, an issue, a support request or a feedback report: anyone who reads it holds this key. | MintKeyPage.tsx:222 | 73 | Paste it into your agent's MCP config file, then restart the agent. For Claude Code, use claude mcp add, not .mcp.json. Never commit or push that file. Never paste it into a chat, even with your agent, or an issue. Whoever reads it holds this key. | 46 | nothing moves; the list of places shrinks to the rule ("whoever reads it holds this key") | P2 | protects |
| This is one config shape, the mcpServers block that Cursor reads. Some agents name these fields differently or use another format. Pasted into one of those, it may not work, and it may fail without a clear error. For any other agent, check its MCP docs and enter the endpoint and the key above by hand. | MintKeyPage.tsx:229 | 56 | This is the mcpServers block Cursor reads. Other agents may fail on it without a clear error. There, enter the endpoint and key by hand. | 25 | "check its MCP docs" deleted | P1 |  |
| This gateway isn’t serving MCP yet, so it has no address to pair with this key. | MintKeyPage.tsx:187 | 16 | This gateway serves no MCP address yet. | 7 | nothing moves; shortened in place | P3 |  |
| This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again. | api/exposure.ts:31 (shown at MintKeyPage.tsx:184) | 24 | The gateway did not answer, so its address is unknown. Reload to try again. | 14 | nothing moves; shortened in place | P4 |  |


#### Connect claude.ai or ChatGPT — `/agents/connect/hosted`

- Numbers: first load 298 · worst +22 · sentences over 14 words 14 → 0 · all copy 650 → 350 · first load after 133. Common: published, usable https address on 443, bridge on. Worst: bridge on and the exposure setting unreadable (the extra hint).

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| Connect a hosted agent | ConnectHostedPage.tsx:267 | 4 | The gate | 2 | the verdict below says the same; the other Agents sub-pages use "The gate" | P7 |  |
| Strict hosted clients sign in through the built-in OAuth bridge instead of holding a pasted key. Three steps. | ConnectHostedPage.tsx:269 | 18 | They sign in through the built-in OAuth bridge, with your agent key. | 12 | "Three steps" deleted: the numbered list shows it | P7 |  |
| Publish your gate — Settings → Remote access → {PUBLIC_ADDRESS_ROW_TITLE}. Off by default; stdio and pasted keys need no exposure at all. | ConnectHostedPage.tsx:74 | 25 | Publish your gate: Settings → Remote access → {PUBLIC_ADDRESS_ROW_TITLE}. | 13 | "off by default; pasted keys need none" deleted: the card's Bridge-is-off line says it, and the pasted-key path is on /agents | P5, P4 |  |
| The full remote-access field guide, at docs.getpostern.com → | ConnectHostedPage.tsx:87 | 7 | Remote-access guide → | 2 | nothing moves; shortened in place | P7 |  |
| In claude.ai, open Settings → Connectors → Add custom connector. In ChatGPT, turn on Settings → Plugins → Developer mode, then use “+” on the Plugins page → New Plugin (ChatGPT also calls these Apps, and its URL still says Connectors — same place). | ConnectHostedPage.tsx:91 | 37 | In claude.ai: Settings → Connectors → Add custom connector. In ChatGPT: turn on Settings → Plugins → Developer mode, then “+” → New Plugin. | 18 | ChatGPT's naming drift (Apps, Connectors) to the remote-access guide, which can change when ChatGPT does | P6, P9 |  |
| Paste the endpoint shown here — your public address plus /mcp — pick OAuth if the client asks how to authenticate, then sign in and paste an agent key once. The client holds a rotating token from then on. Save that key somewhere safe before you copy the endpoint: copying here replaces it on your clipboard, and a key is shown only once. | ConnectHostedPage.tsx:92 | 61 | Paste the endpoint shown here. Pick OAuth if asked, then sign in with your agent key. Save the key first: Copy here replaces it on your clipboard. | 27 | "public address plus /mcp" to the card's fold; "rotating token" to the note's fold; "shown only once" is on the key's own screen | P2, P3 | protects |
| The bridge mints short-lived tokens that open the same grants as the key you pasted. Revoke the key and every one of them dies at once. Stop publishing and the sign-in disappears — nothing else about this gate changes. | ConnectHostedPage.tsx:283 | 38 | Revoking the key ends every token the client holds. | 9 | the token mechanism and "stop publishing" to a "Why?" fold | P3 |  |
| (new fold text) | ConnectHostedPage.tsx:92,283 | 0 | The client then holds a rotating token. The bridge mints short-lived tokens with the same grants as your key. Stop publishing and the sign-in disappears; nothing else about this gate changes. | 31 | behind a "Why?" / "How it works" fold |  |  |
| Your gate's public address plus /mcp — the endpoint a hosted client actually connects to. It's an https address on 443, so a hosted client can reach it — Postern can't confirm it is actually served publicly. If claude.ai or ChatGPT says it can't connect, fix the address, wait five minutes, and try once: a hosted client remembers a failed check for a few minutes. | ConnectHostedPage.tsx:141 | 63 | Postern cannot confirm this is served publicly. If a client cannot connect, fix the address, wait five minutes, and try once. | 21 | what the address is, and why only one retry, to a "Why?" fold | P3, P2 | protects |
| (new fold text) | ConnectHostedPage.tsx:141 | 0 | This is your public address plus /mcp, on https and port 443. A hosted client remembers a failed check for a few minutes. | 23 | behind a "Why?" / "How it works" fold |  |  |
| Hosted clients reach this from their own cloud, so it must be publicly served (port 443). Your tailnet and stdio paths stay private. | ConnectHostedPage.tsx:345 | 23 | Your tailnet and stdio paths stay private. | 7 | 443 is said in the failing reasons, where it changes something | P2 | protects |
| This gateway didn’t answer with its bridge status | ConnectHostedPage.tsx:189 | 8 | Bridge status unknown: the gateway did not answer | 8 | nothing moves; shortened in place | P4 |  |
| This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again. | ConnectHostedPage.tsx:190 (api/exposure.ts:31) | 24 | Reload to try again. | 4 | the status line above already says the gateway did not answer | P2, P4 |  |
| This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again. | ConnectHostedPage.tsx:312 (api/exposure.ts:31) | 24 | Unknown until the gateway answers. | 5 | the same sentence rendered twice in one card | P2 |  |
| This gateway can't read its own exposure setting, so it can't be changed right now — the address above is still being served. | ConnectHostedPage.tsx:203 | 22 | The exposure setting is unreadable, so it cannot change now. The address above is still served. | 16 | nothing moves; shortened in place | P3 | protects |
| You've stopped publishing, and this gateway keeps serving that address until it restarts. | ConnectHostedPage.tsx:205 | 13 | Publishing stopped. The address stays served until the gateway restarts. | 10 | nothing moves; shortened in place | P10 | protects |
| A different address is saved; it takes effect the next time this gateway restarts. | ConnectHostedPage.tsx:207 | 14 | A new address is saved; it applies after a restart. | 10 | nothing moves; shortened in place | P10 |  |
| Bridge is off — this gateway couldn't read its own exposure setting | ConnectHostedPage.tsx:215 | 11 | Bridge is off — the exposure setting is unreadable | 8 | nothing moves; shortened in place | P3 |  |
| Nothing is published. Settings → Remote access says why. | ConnectHostedPage.tsx:216 | 8 | Settings → Remote access says why. | 5 | "Bridge is off" above says nothing is published | P2 |  |
| Bridge is off — an address is saved but not published yet | ConnectHostedPage.tsx:222 | 11 | Bridge is off — saved, not published yet | 7 | nothing moves; shortened in place | P10 |  |
| Restart the gateway to start publishing at that address. | ConnectHostedPage.tsx:223 | 9 | Restart the gateway to publish it. | 6 | nothing moves; shortened in place | P10 |  |
| Bridge is off — agents can only reach this gate with a pasted key | ConnectHostedPage.tsx:228 | 13 | Bridge is off — nothing is published | 6 | "pasted keys still work" is the /agents Remote · bearer column | P5 |  |
| Publish your gate in Settings → Remote access to turn it on. | ConnectHostedPage.tsx:229 | 11 | Step 1 turns it on. | 5 | step 1 says where | P2 |  |
| This gateway isn’t serving MCP and has published nothing, so it has no address at all yet. {NOT_FILLED_IN} | ConnectHostedPage.tsx:319 | 30 | This gateway serves no MCP and publishes nothing yet. | 9 | nothing moves; shortened in place | P3, P2 |  |
| Postern is configured with {target.url} — an address only this machine can use. A hosted client connects from its own cloud and can never reach it. {NOT_FILLED_IN} | ConnectHostedPage.tsx:150 | 38 | {url} works only on this machine. A hosted client can never reach it. | 13 | NOT_FILLED_IN (ConnectHostedPage.tsx:138) deleted from all five reasons: the pattern above shows what to supply | P2, P3 |  |
| Postern is configured with {target.url} — plain http. Hosted clients require https. {NOT_FILLED_IN} | ConnectHostedPage.tsx:152 | 24 | {url} is plain http. Hosted clients require https. | 8 | nothing moves; shortened in place | P2 |  |
| Postern is configured with {target.url} — port {target.port}. Hosted clients egress on port 443 only; on any other port the connection is reset with nothing you'll see. {NOT_FILLED_IN} | ConnectHostedPage.tsx:154 | 39 | {url} uses port {port}. Hosted clients connect on 443 only; other ports fail silently. | 14 | nothing moves; shortened in place | P2 | protects |
| Postern is configured with {target.url}, which isn't an address it can read — so it can't tell whether a hosted client could reach it. {NOT_FILLED_IN} | ConnectHostedPage.tsx:156 | 36 | Postern cannot read {url} as an address, so it cannot judge it. | 12 | nothing moves; shortened in place | P2 |  |


#### An agent — `/agents/:agentId`

- Numbers: first load 437 · worst +188 · sentences over 14 words 22 → 0 · all copy 912 → 490 · first load after 151. Common: an active key with a preset deadline, two sectors granted (not Home), passage recorded, no wake-up request. Worst: a custom deadline, one wake-up request with its actions note, the Revoke confirm open. The wake-up row, its column heads and the actions note are the same strings as on `/agents` and are counted there; they are not repeated in this table.

| As it is (exact quote) | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| Each granted sector covers read and act across every provider in it. Tap to toggle; the change applies from the agent's next call. | AgentDetailPage.tsx:288,293 | 23 | Each sector covers read and act across all its providers. Changes apply from the agent's next call. | 17 | "tap to toggle" deleted | P7 |  |
| This grant is read-only today — {readOnlyNames} have no action catalogue; only Home can act, and it isn’t granted here. | ReadActNote.tsx:94 | 19 | Read-only today: only Home can act, and it is not granted here. | 12 | nothing moves; shortened in place | P2 |  |
| stored as sha-256 — the key itself is shown only once | AgentDetailPage.tsx:303 | 10 | hash only · cannot be shown again | 6 | nothing moves; shortened in place | P10 | protects |
| Passage is what the ledger wrote down. Entries are written after the answer has already gone out, so a busy moment can lose one — a key can read quieter here than it really was, never busier. | helpers.ts:190 (AgentDetailPage.tsx:338) | 36 | Passage is a floor: a busy moment can drop an entry, never add one. | 14 | nothing moves; shortened in place | P3, P1 |  |
| (new fold text) | helpers.ts:190 | 0 | The ledger writes an entry after the answer has gone out. | 11 | behind a "Why?" / "How it works" fold |  |  |
| Set when this key lapses. The key itself doesn’t change, so nothing has to be re-pasted — but any open session of the agent ends, and the next one uses the same key. | AgentDetailPage.tsx:391 | 32 | Same key, nothing to re-paste. A change ends the agent's open sessions. | 12 | "Set when this key lapses" deleted: the label Expiry says it | P7, P3 |  |
| An agent can ask your gate to tell it when something it reads has changed. Your gate then calls an address the agent named, or tells it on a stream the agent holds open. A wake-up says how many changes there are, of which kinds, in which sectors and record types, and when, with a position to read from. It never carries their content. The agent reads the changes with its own key, and sees only what you allow. Your gate tells; it does not act. Your gate sees a change when it syncs a source, then tells at the pace the agent chose, from every ten seconds to once a day, and later while the agent’s address fails. It is not real time. An agent can also ask to be told when one of your sources stops delivering, needs you, or delivers again. That wake-up names the connection and one word for its state. It never carries the source’s name, the account or the error. | wakeUpModel.ts:26-29 | 166 | How wake-ups work → | 3 | the whole help is already on /agents (one screen up); here only a link to it, per the UX finding | P2 |  |
| {agentId} has not asked to be told about a change or about a source’s health. | wakeUpModel.ts:67 | 15 | {agentId} has not asked for a wake-up. | 7 | nothing moves; shortened in place | P7 |  |
| Open streams are shown only when this gateway process holds them. A stream that another Postern process holds is not shown here: one an agent started over stdio, or one held by a second server. Revoking the agent’s key ends such a stream within five seconds. A stream over stdio has no key: it ends when the agent closes it, when that process stops, or after an hour. | wakeUpModel.ts:41 | 68 | Lists only streams this gateway process holds. Revoking an agent’s key ends its other streams within 5 s. | 18 | nothing moves; shortened in place | P3, P10 |  |
| (new fold text) | wakeUpModel.ts:41 | 0 | Streams another process holds are not listed: stdio ones, or a second server’s. A stdio stream has no key. It ends when the agent closes it, its process stops, or after an hour. | 33 | behind a "Why?" / "How it works" fold |  |  |
| See what every agent asked to be told → | WakeUps.tsx:318 | 8 | All wake-ups → | 2 | nothing moves; shortened in place | P10 |  |
| This key is revoked; its grants can no longer change. | AgentDetailPage.tsx:290 | 10 | Revoked: its grants can no longer change. | 7 | nothing moves; shortened in place | P10 |  |
| Tap to toggle — but this key has lapsed, so nothing reaches your gate with it until you rotate it. | AgentDetailPage.tsx:292 | 19 | Lapsed: nothing gets through with this key until you rotate it. | 11 | nothing moves; shortened in place | P7 |  |
| This grant can act on Home ({n} actions) and read {readOnlyNames} (read-only today). | ReadActNote.tsx:87-90 | 13 | keep | 13 | kept as it is |  |  |
| This key is revoked, so its deadline is fixed where it stopped — moving it would let the old key back in. Rotate to mint a fresh key with a new deadline. | AgentDetailPage.tsx:386 | 31 | Fixed: moving it would let the revoked key back in. Re-mint for a new key. | 15 | nothing moves. Also fixes a defect: a revoked key shows a Re-mint button, not Rotate (AgentDetailPage.tsx:306-310) | P3 | protects |
| This key has already lapsed, and moving the deadline would let the old key back in — so Postern refuses it. Rotate to mint a fresh key with a new deadline. | AgentDetailPage.tsx:388 | 30 | Fixed: moving it would let the lapsed key back in. Rotate for a new key. | 15 | nothing moves; shortened in place | P3 | protects |
| This key lapses in {days} days, which isn’t one of the presets. Picking one replaces that deadline. The key itself doesn’t change, so nothing has to be re-pasted — but any open session of the agent ends, and the next one uses the same key. | AgentDetailPage.tsx:390 | 44 | {days} days left, not a preset; picking one replaces it. Same key, nothing to re-paste. A change ends the agent's open sessions. | 22 | nothing moves; shortened in place | P3 |  |
| No key named "{agentId}" is on the register. It may have been removed. | AgentDetailPage.tsx:231 | 13 | keep | 13 | kept as it is |  |  |
| No calls recorded for {agentId} in the reachable ledger window. | AgentDetailPage.tsx:405 | 10 | No recent calls recorded for {agentId}. | 6 | nothing moves; shortened in place | P3 |  |
| The key stops working immediately, and every token a hosted client (claude.ai, ChatGPT) holds through it dies with it. Its entries in the ledger are kept. A session already under way has resolved its grants and may finish; the next one is denied. | helpers.ts:225 | 43 | The key and every token claude.ai or ChatGPT holds through it stop now. A session under way may finish; the next is denied. Its ledger entries stay. | 27 | nothing moves; shortened in place | P3 | protects |
| This deletes the grant row. It is already revoked, so no access changes — its entries in the ledger survive the delete. | helpers.ts:229 | 21 | It is already revoked, so no access changes. Its ledger entries stay. | 12 | nothing moves; shortened in place | P3 |  |


### 4.5 The ledger, Settings, Erase

#### The ledger — `/ledger`

- Numbers: first load 77 words · worst state +109 (186) · sentences over 14 words 7 → 0 · all copy about 290 → 140 · first load after the cut 57 · worst after +38 (95).

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| Every read and action, recorded off the hot path. The only oversight — detective, never preventive. Nothing here blocked anything at the door; everything here is remembered. | `pages/records/LedgerPage.tsx:272` (always) | 26 | Every read and action, recorded after the answer goes out. Nothing here blocked anything at the door; everything here is remembered. | 21 | "off the hot path" and "detective, never preventive" deleted: the kept wink says the same thing | P2 P3 |  |
| No entries match these filters. The trail has no total to quote — say what you searched, not what you assume. | `pages/records/LedgerPage.tsx:262` (empty, filters on) | 20 | No entries match these filters. | 5 | second sentence deleted (a note to the author, not the reader); add a Clear filters action instead | P9 P13 |  |
| Nothing has come through the gate yet. Every read and action will be recorded here. | `pages/records/LedgerPage.tsx:263` (empty, no filters) | 15 | Nothing has come through the gate yet. | 7 | second sentence deleted: the masthead says it | P7 P2 |  |
| One sector at a time also leaves out every call that belonged to no sector — an agent asking what the gate holds, or a handshake the gate refused. Those are still recorded; they just cannot match a sector. | `pages/records/ledger.ts:79` (a sector filter is chosen) | 38 | This filter hides calls outside any sector. They are still recorded. | 11 | the two examples deleted | P3 |  |
| Older entries cannot be asked for here: this gate hands over the ledger without a place to carry on from, so there is nowhere to continue. That is not the same as having reached the end — nothing on this page can tell you whether there are older entries or not. | `pages/records/ledger.ts:241` (gate sends no has-more header) | 50 | Older entries can’t be loaded here. This gate does not say if any exist. | 14 | mechanism (no cursor) deleted; "not the end" kept by "does not say if any exist" | P1 P3 |  |
| This gate says there are older entries but did not say where to carry on from, so they cannot be asked for here. | `pages/records/ledger.ts:246` (has-more but no cursor) | 23 | Older entries exist, but this gate gave no way to load them. | 12 | deleted (same fact, fewer words) | P3 |  |
| The file is this view exactly — {n}, and nothing beyond what is loaded. Load more first to take more of the trail with you. | `pages/records/ledger.ts:403` (more to load) | 24 | Exports this view. Load more to include older entries. | 9 | {n} deleted: the count line beside it shows it | P2 P10 |  |
| The file is this view exactly — {n}. This gate did not say whether anything older exists, so the file cannot claim to be all of them. | `pages/records/ledger.ts:407` (reach unknown) | 26 | Exports this view. | 3 | the unknown is already said in the reason line above it (ledger.ts:241) | P2 |  |
| The file is this view exactly — {n}, every one these filters match as of this read. | `pages/records/ledger.ts:409` (end of trail) | 16 | Exports every match, as of now. | 6 | {n} deleted: the count line says "showing {n} · the end of the trail" | P2 P10 |  |
| Agent | `pages/records/LedgerDetail.tsx:58` (a row is opened) | 1 | Who | 1 | same word as the table header (LedgerPage.tsx:218), which #106 changed because the person's own calls carry no agent | consistency |  |


#### Settings — `/settings`

- Numbers: first load 402 words · worst state +517 (919) · sentences over 14 words 38 → 0 · all copy about 1,550 → about 930 (611 in the cut rows, plus 46 words of new folded footnotes) · first load after the cut 268 · worst after +261 (529).

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| The gate itself — its address, the apps it speaks through, and the levers over your own data. All of it operator-only, over loopback. | `pages/records/SettingsPage.tsx:719` (always) | 23 | (deleted) | 0 | deleted: the section rules below name the parts; "loopback-only" is the This gate gloss (SettingsPage.tsx:724) | P7 P2 |  |
| This gateway isn’t running an MCP edge, so it has no address to hand an agent. Set MCP_HTTP_PORT on the box and restart it. | `pages/records/settings.ts:123` (no MCP edge) | 24 | No MCP edge is running. Set MCP_HTTP_PORT on the box and restart. | 12 | deleted (the card label "MCP endpoint" carries the rest) | P3 P7 |  |
| This gateway didn’t answer with its exposure state — the request failed, which says nothing about how the gate is configured. Reload to try again. | `api/exposure.ts:31` (exposure read failed; up to 3 slots at once) | 24 | The gateway did not answer. Reload to try again. | 9 | deleted; shared constant, so the cut also lands on the Gatehouse, Mint, recipes and Connect-hosted screens. Show it once per section, not in three slots | P4 P13 P2 |  |
| Managed on the Apple Health connection — minting it here would rotate the secret. | `pages/records/settings.ts:48` (always) | 13 | Lives on its Apple Health connection. | 6 | mechanism deleted; better, delete the whole card (UX finding) | P3 P9 |  |
| Backup runs on the box — its status isn’t served to the Console. — only the master key and Apple Health are irreplaceable; everything else re-syncs from the providers. | `pages/records/settings.ts:50 + SettingsPage.tsx:741` (always) | 27 | (deleted) | 0 | deleted here; said once in the Back up row (below), which renders the same backupStatus string a second time today | P2 | protects |
| Your own devices reach the gate privately. The admin surface is never on the tailnet. | `pages/records/SettingsPage.tsx:321` (always) | 15 | keep | 15 |  |  | protects |
| Set on the box — the Console isn’t told the live state. | `pages/records/settings.ts:57` (always) | 11 | Set on the box — not visible here. | 7 | deleted | P3 |  |
| Where hosted clients (claude.ai, ChatGPT) reach this gate, on port 443 — the one path that leaves your tailnet. Postern records the address and answers on it. | `pages/records/SettingsPage.tsx:337` (always) | 26 | Where hosted clients such as claude.ai reach this gate, on 443. It is the only path off your tailnet. | 19 | "Postern records the address and answers on it" deleted: the row title says it | P7 | protects |
| Reaching that address from the internet is arranged outside Postern — Tailscale Funnel, on the box. Postern runs no Tailscale command, so it cannot tell you whether Funnel is open. | `pages/records/settings.ts:72` (always) | 29 | Tailscale Funnel opens it to the internet. Postern can’t see whether Funnel is open. | 14 | kept here as the ONE statement of the boundary; the copies in TAILSCALE_NOTE are deleted | P4 P2 | protects |
| This gateway is answering on this address right now — it mounted it when it started, and it keeps answering until it restarts. | `pages/records/settings.ts:184` (published) | 22 | This gateway is answering on this address. | 7 | restart rule said once, in the Stop confirm and the toasts | P3 P2 |  |
| Saved, and not published yet. This gateway starts serving this address the next time it restarts — until then nothing of yours is on the internet. | `pages/records/settings.ts:332` (saved, not live) | 25 | Saved, not live yet. Until a restart, nothing of yours is on the internet. | 14 | deleted (status word beside it says "restart to apply") | P2 | protects |
| Stopped — and not private yet. This gateway is still serving this address to the internet, and will keep answering strangers until you restart it. | `pages/records/settings.ts:346` (stopped, still live) | 24 | Stopped, not private yet. It keeps answering strangers here until you restart the gateway. | 14 | nothing moved; same warning |  | protects |
| Still serving this address. The one you saved — {configured} — takes effect the next time this gateway restarts. | `pages/records/settings.ts:360` (changed, not live) | 17 | Still serving this address. {configured} takes over at the next restart. | 11 | deleted | P10 |  |
| This gateway is still answering strangers on this address right now — it mounted it when it started, and it keeps answering until it restarts. | `pages/records/settings.ts:165` (store problem while serving) | 24 | Still answering strangers on this address until the gateway restarts. | 10 | mechanism (mounted at start) deleted | P3 | protects |
| Nothing of yours is on the internet — this gateway mounted no public edge when it started. | `pages/records/settings.ts:151` (store problem, not serving) | 16 | Nothing of yours is on the internet. | 7 | mechanism deleted | P3 | protects |
| This setting can’t be changed until this gateway can read its own store again — it isn’t answering. | `pages/records/settings.ts:141` (problem db_unreadable) | 17 | Can’t change this until the database answers again. | 8 | deleted | P3 |  |
| The address stored for this gate isn’t one this build can use, so this setting can’t be applied. Stop publishing to clear it, then save a new one. | `pages/records/settings.ts:143` (problem db_invalid) | 28 | This build can’t use the saved address. Stop publishing to clear it, then save a new one. | 17 | deleted | P3 |  |
| MCP_PUBLIC_URL is set on the box to an address this gateway refuses, so this setting can’t be applied. Unset it there and this setting takes over. | `pages/records/settings.ts:145` (problem env_invalid) | 26 | The box sets MCP_PUBLIC_URL to an address this gateway refuses. Unset it there to use this setting. | 17 | deleted | P3 |  |
| The box publishes this gateway: MCP_PUBLIC_URL is set in its environment, and the box wins over anything saved here. This setting can’t change that — unset MCP_PUBLIC_URL on the box and restart it to hand control to the Console. | `pages/records/settings.ts:197` (published by the box) | 38 | MCP_PUBLIC_URL on the box publishes this gateway and overrides this setting. To control it here, unset it and restart. | 19 | deleted; also rendered a second time as the disabled Stop button's tooltip (next row) | P2 P3 |  |
| {EXPOSURE_ENV_SOURCED} (the same 38 words, as the title= tooltip of the disabled Stop publishing button) | `pages/records/SettingsPage.tsx:381` (published by the box, hover) | 38 | Set by MCP_PUBLIC_URL on the box. | 6 | the full reason stays in the sentence beside the button | P2 |  |
| Traffic has reached this gateway at this address since it started, so the way in is open. This is a record of the current run — it starts empty again after a restart. | `pages/records/settings.ts:415` (published, traffic seen) | 32 | Requests have arrived here since the last start. The way in is open. | 13 | "starts empty after a restart" is carried by "since the last start" | P1 |  |
| This gateway has been reached since it started, but never at this address — something is arriving under a different name. Check that what is saved here is the hostname your Funnel actually publishes. | `pages/records/settings.ts:417` (published, traffic under another name) | 33 | Requests have arrived since the last start, but never at this address. Check that this is the hostname your Funnel publishes. | 21 | deleted | P3 |  |
| Nothing has reached this gateway at this address since it started. If a hosted client says it cannot connect, the break is upstream of here — the Funnel, the hostname or the port — because nothing arrived for this gate to refuse. A gateway that has only just restarted has had nothing to record yet. | `pages/records/settings.ts:419` (published, nothing arrived) | 53 | Nothing has arrived here since the last start. If a client can’t connect, check the Funnel, hostname and port. | 19 | "Why?" footnote (19 words): "Nothing arrived for this gate to refuse, so the break is before it. The record starts empty after each restart." | P1 P3 |  |
| Consent for this address was recorded {ago}. | `pages/records/SettingsPage.tsx:431` (address configured) | 7 | Consent recorded {ago}. | 3 | deleted | P10 |  |
| The origin only — the scheme and the hostname, with nothing after it. Not the /mcp address you hand an agent: this gateway builds that one itself, and it refuses an address carrying a path. | `pages/records/settings.ts:450` (Set the address… open) | 34 | Scheme and hostname only, no path. Not the /mcp address; the gateway adds /mcp itself. | 15 | "it refuses an address carrying a path" deleted: the refusal itself says so when it happens | P3 |  |
| Anyone on the internet will be able to reach this address. That is the point of publishing it, and it is also the whole of the risk. | `pages/records/SettingsPage.tsx:463` (Set the address… open) | 27 | Anyone on the internet will be able to reach this address. That is the point, and the whole risk. | 19 | nothing moved; this is the screen's one wink |  | protects |
| Your machine’s name goes into a public certificate ledger the moment tailnet HTTPS issues its certificate. Assume strangers find this address within hours — hiding the name protects nothing. | `pages/records/SettingsPage.tsx:467` (Set the address… open) | 28 | Its certificate puts your machine’s name in a public log. Assume strangers find it within hours. | 16 | "hiding the name protects nothing" deleted: the second sentence implies it |  | protects |
| An agent key is then the only thing between a stranger and your data. Give a hosted client a key that expires. | `pages/records/SettingsPage.tsx:472` (Set the address… open) | 22 | keep | 22 |  |  | protects |
| Postern cannot do these for you: create a Tailscale account, sign this machine into it, turn on MagicDNS and HTTPS certificates in Tailscale's own admin console, and publish this port with Funnel on 443. MagicDNS and the certificates are tailnet-wide settings only you can change, and Funnel is what actually carries the internet to your gate. Postern records the address and serves the bridge on it; it runs no Tailscale command and has no tailnet identity of its own. | `pages/records/SettingsPage.tsx:95` (Set the address… open) | 79 | (deleted) | 0 | deleted: the setup block renders in the same open panel (SettingsPage.tsx:491) with the same five steps, and the row caption (settings.ts:72) says Postern runs no Tailscale command | P2 P4 |  |
| The funnel node attribute for this machine, scoped to its own tag in your tailnet policy. | `pages/records/settings.ts:487` (setup block) | 16 | The funnel attribute in your tailnet policy, scoped to this machine’s tag. | 12 | deleted |  |  |
| The two marked switches are tailnet-wide, and Funnel does not work without both. Neither failure announces itself: the port simply never answers, and nothing in this gateway’s log will say why — which is what the mark is for. Step five is the kind one; the command below refuses out loud and hands you the link. | `pages/records/settings.ts:495` (setup block) | 55 | Marked steps fail silently: the port never answers and no log says why. | 13 | "tailnet-wide" and "step five is the kind one" go to the remote-access guide (docs.getpostern.com/start/remote-access) | P9 P6 |  |
| Run that on the box, or read the name in Tailscale’s admin console. It looks like your-mac.tailnet.ts.net — and your gate’s address is https:// and that name, with nothing after it. | `pages/records/settings.ts:499` (setup block) | 30 | Run it on the box, or look in Tailscale’s admin console. Your address looks like https://your-mac.tailnet.ts.net, nothing after. | 18 | deleted | P10 |  |
| Run it on the box, once. Keep the --bg: without it the command holds the configuration in the foreground and never gives you a prompt back, and a Ctrl-C is then the only thing between you and a configuration you never read. | `pages/records/settings.ts:517` (setup block) | 42 | Run it once on the box. Keep --bg, or the command holds your terminal. | 14 | the Ctrl-C consequence goes to the remote-access guide | P6 P3 |  |
| Why 443, and not another port: Funnel opens exactly three — 443, 8443 and 10000 — and hosted clients reach out on 443 only. One number satisfies both. A Funnel on either of the others is reset before a request ever leaves the vendor’s network, so the client reports that it could not connect and your logs show nothing at all, because nothing arrived. | `pages/records/settings.ts:524` (setup block) | 62 | Why 443? | 2 | folded footnote (18 words): "Hosted clients connect on 443 only. On 8443 or 10000 they fail, and your logs show nothing." The full story to the remote-access guide | P5 P6 |  |
| (no link today) | `pages/records/SettingsPage.tsx:168 (RemoteAccessSetup)` (setup block) | 0 | The full remote-access field guide, at docs.getpostern.com → | 7 | NEW line, reusing the exact label of ConnectHostedPage.tsx:87 and REMOTE_ACCESS_GUIDE_URL (catalog.ts:601); the comment at settings.ts:428-430 says the Console cannot open a document, which the Console's own docs links have made false | P6 |  |
| The address is removed from this gateway’s settings, and any hosted client connected through it stops working. | `pages/records/SettingsPage.tsx:505` (Stop publishing… open) | 17 | The address is removed, and hosted clients that use it stop working. | 12 | deleted |  | protects |
| It stays reachable on the internet until you restart the gateway — stopping is not instant. After that restart every bridge path answers 404 and the edge is bearer-only again. | `pages/records/SettingsPage.tsx:509` (Stop publishing… open) | 29 | It stays reachable until you restart the gateway. Then every bridge path answers 404. | 14 | "stopping is not instant" (same fact) and "bearer-only again" (the bridge row says it) deleted | P2 | protects |
| Your Console, your connections and your keys are on a different port and are never published. | `pages/records/SettingsPage.tsx:221` (published or about to be) | 16 | Your Console, connections and keys are on another port and never published. | 12 | deleted |  | protects |
| Anyone can fetch it. It carries no data about you — it only says where to sign in. | `api/exposure.ts:192` (route list) | 17 | Anyone can fetch it. It holds no data about you, only where to sign in. | 15 | deleted |  | protects |
| Anyone can call it, and it writes a row: it is how a hosted client introduces itself before it has any credential. | `api/exposure.ts:194` (route list) | 22 | Anyone can call it, and it writes a row. Hosted clients register here before sign-in. | 15 | deleted | P3 | protects |
| Needs a valid one-time code from a sign-in you just completed. No code, no answer. | `api/exposure.ts:196` (route list) | 15 | keep | 15 |  |  | protects |
| The sign-in itself. It only accepts an agent key you minted here. | `api/exposure.ts:198` (route list) | 12 | keep | 12 |  |  | protects |
| Wraps agent keys for strict hosted clients. It is on exactly when this gate is published, and off otherwise — there is no separate switch. | `pages/records/SettingsPage.tsx:535` (always) | 24 | Wraps agent keys for strict hosted clients. On exactly when this gate is published. | 14 | "there is no separate switch" deleted: the row draws no switch | P4 P7 |  |
| Your gate calls only public https addresses when it wakes an agent. An origin you list here may also be on your own network, for an agent at home that has its own https name. The list never allows plain http, loopback, this gateway’s own addresses (in a container, the container’s own), or a link-local or cloud metadata address. | `pages/records/settings.ts:534` (always) | 59 | Let your gate wake an agent at home: list its https origin. Never allowed: plain http, loopback, this gateway’s own address, link-local or cloud metadata. | 25 | first sentence: the empty state (settings.ts:536) says it; "(in a container, the container’s own)" to a "Why?" footnote; the gateway's own refusal names the class when it happens | P2 P3 | protects |
| your own OAuth clients · secrets sealed in the vault | `pages/records/SettingsPage.tsx:755` (always) | 9 | your own clients · secrets sealed in the vault | 8 | "OAuth" deleted: Plaid in this list is not an OAuth client | accuracy |  |
| Removes the client id and the sealed secret. Connections that use {clearingName} stop refreshing until you configure the app again. | `pages/records/SettingsPage.tsx:798` (Clear open) | 20 | keep | 20 |  |  | protects |
| One JSON bundle of every sector, raw included. Loopback only — there is no import; restore is the backup. | `pages/records/SettingsPage.tsx:815` (always) | 18 | One JSON file of every sector, raw included. There is no import; restore uses the backup. | 16 | "Loopback only" deleted: the This gate gloss says it | P2 | protects |
| The master key plus a pg_dump tarball. Backup runs on the box — its status isn’t served to the Console. | `pages/records/SettingsPage.tsx:827` (always) | 19 | The master key plus a pg_dump tarball, run on the box. The key and Apple Health data cannot be re-synced. In Docker, the master key lives in the volume; `docker compose down -v` destroys it. | 20 + 15 | absorbs the gate note (deleted above); "status isn't served" deleted: the disabled button says it. ADDED (coordinator check): the volume sentence, the only place in the Console that would say it (`SECURITY.md:90`, `docs/SETUP.md:40`) | P2 | protects |
| Hard-delete by scope — one connection, a sector, or everything. Export-first, typed confirmation. | `pages/records/SettingsPage.tsx:838` (always) | 12 | Hard-delete one connection, a sector, or everything. | 7 | "Export-first, typed confirmation" deleted: the erase page shows both | P3 | protects |

New folded footnotes the cut creates (counted in "all copy after", not in first load): `settings.ts:419` "Why?" (19 words), `settings.ts:524` "Why 443?" (17), `settings.ts:534` "In a container, that includes the container’s own addresses." (9).

#### Erase data — `/settings/erase`

- Numbers: first load 50 words · worst state +57 (107) · sentences over 14 words 3 → 0 · all copy about 248 → about 191 · first load after the cut 43 · worst after +38 (81).

| As it is | file:line | words | Cut version | words | Removed part goes to | Tags | protects? |
|---|---|---|---|---|---|---|---|
| This erases every sector and every connection. | `pages/records/erase.ts:52` (scope Everything, title) | 7 | This erases the cached data of every sector. | 8 | ADDED (coordinator check): the title reads as a disconnect; the server deletes domain rows only and keeps the connections (`src/core/erase.ts:183-190`) | P14 | protects |
| Hard-delete by scope. Export a bundle first — there is no undo and no import. | `pages/records/EraseConfirmPage.tsx:134` (always) | 14 | Hard-delete by scope. There is no undo. | 7 | "export first" and "no import" stay at the export gate (ConfirmBar.tsx:80) | P2 | protects |
| All cached rows across finance, mail, calendar, contacts, health, and home are hard-deleted. The gate keeps its identity and your agent keys — but the data is gone, and there is no undo. | `pages/records/erase.ts:54` (scope Everything) | 32 | All cached rows in every sector are hard-deleted. Connections, agent keys and the gate’s identity stay. Plaid banks are unlinked at Plaid; link them again from Add a source. There is no undo. | 34 | the six sector names deleted: the card says "Every sector". ADDED (coordinator check): the Plaid sentence. Every erase that reaches a Plaid bank removes the Item at Plaid and marks the credential dead (`src/core/erase.ts:44-75`, `:187`); today's text is silent about it | P7, P14 | protects |
| All cached rows in {s}, across every provider, are hard-deleted. The connections stay connected and a re-sync repopulates them — but what is here now is gone, and there is no undo. | `pages/records/erase.ts:62` (scope A sector, picked) | 31 | All cached rows in {s} are hard-deleted. Its connections stay, and a re-sync refills it. There is no undo. For finance only, add: Plaid banks are unlinked at Plaid; link them again from Add a source. | 19 (+14 for finance) | "across every provider" deleted: the card says "all providers". ADDED (coordinator check): the finance sentence, because a finance erase unlinks every Plaid bank (`src/core/erase.ts:172-176`), so "a re-sync refills it" is false for those banks today | P7, P14 | protects |
| Only {c}'s cached rows are hard-deleted. It stays connected and a re-sync repopulates it — but what is here now is gone, and there is no undo. | `pages/records/erase.ts:69` (scope One connection, picked) | 26 | Only {c}'s cached rows are hard-deleted. It stays connected, and a re-sync refills it. There is no undo. For a Plaid bank, in place of the middle sentence: Plaid unlinks this bank; link it again from Add a source. | 18 | ADDED (coordinator check): the Plaid variant (`src/core/erase.ts:152`) | P14 | protects |
| Export a copy first — there is no undo and no import. | `kit/ConfirmBar.tsx:80` (target picked) | 11 | Export a copy first. There is no import. | 8 | "no undo" is in the blast line just above | P2 | protects |
| Exported. Keep that file safe — it is the only copy; there is no undo and no import. | `kit/ConfirmBar.tsx:79` (after Export first) | 17 | Exported. Keep the file safe; it is the only copy. | 10 | deleted (said above) | P2 | protects |
| Erased. The data is gone; there is no undo. | `pages/records/EraseConfirmPage.tsx:117` (toast after erase) | 9 | Erased. | 1 | deleted: said before the act, where it can still change the decision | P2 |  |


## 5. Truths that must survive

Each item gives the statement, where it lives now, and where it lives after the cut. The cut keeps every one of them true. Items marked ⚑ were hard to keep short (see the end of this section).

1. **A wake-up never carries content.** Now: `pages/agents/wakeUpModel.ts:27` and the section gloss "never the content" (`pages/agents/WakeUps.tsx:288`). After: the gloss, plus the visible line "A wake-up carries counts and a position to read from." (cut of `wakeUpModel.ts:26`).
2. **A health wake-up names the connection and one state word, never the source's name, the account or the error.** Now: `pages/agents/wakeUpModel.ts:29`. After: the "How wake-ups work" fold, word for word.
3. **Postern tries to tell the agent and does not promise that the agent heard.** Now: the Remove confirm (`pages/agents/wakeUpModel.ts:71`), the toast (`:73`) and the actions note (`:34`). After: the Remove confirm keeps "Your gate tries to tell the agent". The toast no longer mentions telling, so it cannot claim too much.
4. ⚑ **Pause keeps the request. Resume tells the agent what matched meanwhile (for health: what it missed). A suspended request stays suspended until the agent renews it. After Remove or End, an agent can ask again; to stop it for good, revoke its key or take the sector away.** Now: one 96-word note (`pages/agents/wakeUpModel.ts:34`). After: the resume toasts (`:79-80`), the row's suspended line (`:233`), one 22-word line under the list, and the two End confirms (`:46-47`). SETUP.md §6 already covers pause and resume.
5. ⚑ **An open stream that another Postern process holds (stdio, a second server) is not listed. Revoking the key ends it within five seconds. A stdio stream has no key and ends when the agent closes it, when its process stops, or after an hour.** Now: `pages/agents/wakeUpModel.ts:41` (68 words). After: a visible line ("Lists only streams this gateway process holds. Revoking an agent’s key ends its other streams within 5 s.") and a 33-word fold. Gap: SETUP.md §6 does not say "after an hour". Add it there before the docs become its home.
6. **Wake-ups are not real time: the gate tells after a sync, at the agent's pace (10 s to a day), and later while the agent's address fails.** Now: `pages/agents/wakeUpModel.ts:28`. After: the fold for the pace, each row's own pace (`:97`), and the failing row's "tried again later" (`:235`). Gap: SETUP.md §6 does not say "later while its address fails".
7. **"Needs you" only when the person must act. Every other loud connection is "not syncing".** Now: `pages/lenses/lensmeta.ts:195-196`, `pages/sources/model.ts:533-546`, `pages/sources/SourcesPage.tsx:161`, `:169-171`. After: the same places. The cut also removes three places that break the rule today (false statements 4 to 6 below).
8. ⚑ **When `needs_person` is false, a loud connection says four things: it is not syncing; since when; Postern does not know why and tries again; a changed password or withdrawn consent can cause it. Connecting again is a sentence, never the button.** Now: `pages/sources/ConnectionDetail.tsx:1083-1099` (44 words). After: the same banner, 29 words in short sentences.
9. **A refused sign-in is retried only once a day; Sync now tries at once.** Now: `pages/sources/ConnectionDetail.tsx:1019-1020`. After: same place, 15 words.
10. ⚑ **A Google app password for calendar and contacts is not promised by Google. A work or school account may not be able to make one. The app password reads every calendar; Google sign-in reads only the main calendar.** Now: `pages/connect/catalog.ts:200`, `:217`, `:393` (71, 52 and 68 words). After: the Gmail screen's other-path line ("Google does not promise app passwords for calendar and contacts. If it stops working there, or your account cannot make one, use Google sign-in."), the Google screen's other-path line, the Gmail footnote ("every calendar included") and the Google creates line ("main calendar only"). Only the history ("when this was written") and the list of reasons a school account cannot go to the field guide.
11. **The app password can do more than read; Postern only reads. Never enter the Google password itself.** Now: `pages/connect/catalog.ts:200`, `:202`, `:206`, `pages/connect/connectApi.ts:161`. After: the footnote, the form lead and the field label. The error no longer repeats them.
12. **The same Google account by both paths gives every item twice, so Postern starts the second path paused and asks.** Now: `pages/connect/ConnectProvider.tsx:367`, `pages/connect/GoogleAppPasswordForm.tsx:306`, `pages/sources/ConnectionDetail.tsx:468-471`, `pages/sources/oauthReturn.ts:68-72`. After: the same four places, at 19 to 21 words each.
13. **The vault master key lives in the Docker volume, and `docker compose down -v` destroys it.** Now: **on no Console screen**. Only `SECURITY.md:90` and `docs/SETUP.md:40` say it. After: one added sentence in the Back up row (4.5, `pages/records/SettingsPage.tsx:827`). This is the only place where the cut adds words.
14. **Only the master key and Apple Health data cannot be re-synced. Export has no import; restore is the backup.** Now: `pages/records/SettingsPage.tsx:741`, `:815`. After: once in the Back up row, and the export row.
15. ⚑ **Publishing: anyone on the internet can reach the address; the certificate puts the machine's name in a public log, so expect strangers within hours; an agent key is then the only barrier, so give a hosted client a key that expires.** Now: `pages/records/SettingsPage.tsx:463-473` (77 words). After: the same place, 57 words.
16. **Stopped is not private: the gate keeps answering on the address until it restarts. After that restart every bridge path answers 404.** Now: `pages/records/settings.ts:346`, `:165`, `pages/records/SettingsPage.tsx:509`, `pages/agents/ConnectHostedPage.tsx:205`. After: the same places, 10 to 14 words each.
17. **Postern runs no Tailscale command and cannot see whether Funnel is open. Postern cannot confirm that the address is served publicly.** Now: `pages/records/settings.ts:72`, `pages/records/SettingsPage.tsx:95`, `pages/agents/ConnectHostedPage.tsx:141`. After: once on the Settings row (14 words) and once on the hosted card (21 words).
18. **Hosted clients connect on port 443 only; on another port they fail with nothing in your logs.** Now: `pages/agents/ConnectHostedPage.tsx:154`, `:345`, `pages/agents/ConnectRecipes.tsx:192`, `pages/records/settings.ts:524`. After: the wrong-port reason on the hosted page, and a "Why 443?" fold in Settings.
19. **The Console, the connections and the keys are on another port and are never published.** Now: `pages/records/SettingsPage.tsx:221`. After: same place, 12 words.
20. **A failed read is not data loss, and not a verdict on the configuration.** Now: `pages/inspector/InspectorError.tsx:33`, `api/exposure.ts:31`. After: "The read failed. Nothing was removed from your cache." and the shared text in 4.0.
21. **The key is shown once; Postern keeps only a hash; claude.ai or ChatGPT asks for it later, at sign-in.** Now: `pages/agents/MintKeyPage.tsx:122`, `:129`, `pages/agents/AgentDetailPage.tsx:303`. After: the card label "Agent key — shown once", the reveal sub, and "hash only · cannot be shown again".
22. **Whoever reads a key holds it: never commit or push the config file, never paste the key into a chat, even with your agent.** Now: `pages/agents/MintKeyPage.tsx:222`, `pages/agents/ConnectRecipes.tsx:170`. After: the same place, 46 and 24 words.
23. **Revoke ends the key and every token a hosted client holds through it, at once. A session under way may finish; the next is denied; ledger entries stay.** Now: `pages/agents/helpers.ts:225`, and in six other places. After: the Revoke confirm only, every clause kept.
24. **Permission is domain-level: a sector grants read and act across every provider in it, and there is nothing narrower. Only Home can act today.** Now: six places across three screens (section 2, P2). After: the register gloss (`pages/agents/AgentsPage.tsx:265`), the Mint sub, `pages/lenses/AgentsBand.tsx:83` and `ReadActNote`.
25. **Moving a revoked or lapsed key's deadline would let the old key back in, so it is refused. A deadline change keeps the same key and ends open sessions.** Now: `pages/agents/AgentDetailPage.tsx:386-391`. After: the same place, 12 to 22 words.
26. **Erase has no undo. Erase is not disconnect: connections, agent keys and the gate's identity stay, except that a Plaid bank is unlinked at Plaid.** Now: `pages/records/erase.ts:52-69`, `pages/records/EraseConfirmPage.tsx:134`. After: the top line and the blast line, plus the Plaid sentence added in 4.5.
27. **The audit is detective, never preventive. The ledger can drop an entry and never adds one (passage is a floor).** Now: `pages/records/LedgerPage.tsx:272`, `pages/agents/helpers.ts:190`. After: "Every read and action, recorded after the answer goes out. Nothing here blocked anything at the door…" and "Passage is a floor: a busy moment can drop an entry, never add one."
28. **No has-more header is not the end of the ledger.** Now: `pages/records/ledger.ts:241`. After: "Older entries can’t be loaded here. This gate does not say if any exist."
29. **Postern never sees a bank login or the Apple ID password. The Home Assistant token can do only what its user can do.** Now: `pages/connect/catalog.ts:151`, `:241`, `:273`, `:451`. After: each provider's footnote, once per screen.
30. **Apple Health is device controlled: Postern cannot pull, and it never predicts a time. A localhost ingest address does not work from the phone.** Now: `pages/connect/catalog.ts:503`, `pages/connect/ConnectProvider.tsx:574`, `pages/sources/ConnectionDetail.tsx:883-903`. After: the creates line (kept) and the two shortened notes, each with the remote-access guide link.
31. **Mail caches envelopes only; bodies and attachments stay at the source; older mail is fetched live.** Now: four places (`pages/lenses/SectorLens.tsx:58`, `pages/lenses/lensmeta.ts:61`, `:79`, `pages/inspector/registry.ts:319`) and `pages/sources/ConnectionDetail.tsx:694`. After: once on the lens, once in the inspector, once on the detail.
32. **A live fetch never replaces the cached copy and is not stored. When the gate falls back to a sector sync, nothing shown is live.** Now: `pages/inspector/RecordDrillPage.tsx:209`, `:217`, `:63`. After: the same places, shorter.
33. **Postern never merges two accounts without a last-4 that proves it; the person decides.** Now: `pages/lenses/MergeQuestion.tsx:56`. After: the same place, 19 words.
34. **Every freshness caption, verbatim.** Now and after: `api/freshness.ts:116-238`.

**The truths I had trouble keeping short.** Items 4 and 5 (wake-up pause and resume, and streams of another process) can be cut on screen only because a fold and SETUP.md §6 take the rest, and §6 still lacks two facts. Item 8 cannot go under about 27 words without dropping one of the grammar's four facts. Item 10 needs two lines, one on each Google path, because the main-calendar limit and the "not promised" caveat each decide a different path. Item 15 stays at 57 words because each of its three sentences is a separate risk. Item 26 *grows*, because the cut showed that the present text is false for Plaid.

### Statements that are false or unreachable today

The cut exposed these. Each one must be fixed whatever happens to the length, because a short version of a false text is still false.

1. "Either answer is reversible, from the account’s own page." (`pages/lenses/MergeQuestion.tsx:77`). The Console has no reversal: the client has only `confirmDedupMerge` (`api/client.ts:551`), and the server's `DELETE /api/finance/dedup-confirmations/:id` (`src/rest/index.ts:320`) has no caller.
2. "Answer once and it stays answered." (`pages/lenses/MergeQuestion.tsx:56`). "Keep them separate" only navigates away (`pages/lenses/SectorLens.tsx:299`) and stores nothing, so the question comes back. Proposed button name: "Decide later".
3. The Gatehouse register gloss "nothing stale" (`pages/gatehouse/GatehousePage.tsx:116`) shows while a calm Stale connection is on the page, because the attention count leaves calm Stale out (`pages/gatehouse/helpers.ts:106-110`).
4. The same gloss says "{n} need you" (`pages/gatehouse/GatehousePage.tsx:117`) for connections that are merely loud (tone attention or error, `pages/gatehouse/helpers.ts:108`). The grammar allows "needs you" only on `needs_person` (`freshness-grammar.md:30`).
5. The Plaid group header counts every unhealthy bank as "lapsed" (`pages/sources/SourcesPage.tsx:281`), but a failing bank asks the person for nothing.
6. "Reconnect" sits on every fan-out group header, healthy ones too (`pages/sources/SourcesPage.tsx:190-196`), and "Reconnect at Plaid" on healthy banks (`pages/sources/ConnectionDetail.tsx:770-774`).
7. "Stream · live" prints for every Home Assistant connection, a down one too (`pages/sources/ConnectionDetail.tsx:1204`). This is the #39/#40 shape that grammar hard ban 2 was written against.
8. "Change it on the Plaid group →" (`pages/sources/ConnectionDetail.tsx:751`) leads to a page with no cadence control.
9. "A device is already pushing Health data here." (`pages/connect/ConnectProvider.tsx:707`). The code checks only that a connection exists (`:85-88`).
10. "the shortcut posts straight to your own gateway" (`pages/connect/catalog.ts:499`), while the steps now lead with Health Auto Export. Also "samples stream in" (`:492`) and "state changes stream in live" (`:273`) break the grammar's "Device controlled" and "Instant — connected".
11. "Rotate to mint a fresh key" on a revoked key (`pages/agents/AgentDetailPage.tsx:386`), which shows a Re-mint button (`:306-310`).
12. "Exported. Keep that file safe — it is the only copy…" (`kit/ConfirmBar.tsx:79`) shows the moment Export is clicked (`:84-88`), before the download has worked, and it unlocks the erase seal. A failed export shows only a toast (`pages/records/EraseConfirmPage.tsx:207-211`).
13. "It stays connected and a re-sync repopulates it" and "The connections stay connected and a re-sync repopulates them" (`pages/records/erase.ts:62`, `:69`) are false for Plaid. An erase that reaches a Plaid bank removes the Item at Plaid and marks the credential dead, so it needs a new Link (`src/core/erase.ts:44-75`, `:152`, `:175`, `:187`). The "Everything" title "This erases every sector and every connection." (`pages/records/erase.ts:52`) reads as a disconnect, which it is not.
14. "This page is being ported." (`pages/_placeholder/PlaceholderBody.tsx:12`) shows to anyone who mistypes a URL (`App.tsx:233`).
15. Unreachable copy: "Checking which other connections share this credential before naming what a revoke removes…" (`pages/sources/ConnectionDetail.tsx:569`; `pages/sources/credentials.ts:44` always resolves) and the "Idle" fallback (`pages/sources/ConnectionDetail.tsx:87`).

## 6. Beyond copy: structural findings

1. **The Console has no footnote or disclosure part** (one `aria-expanded` in the app, `pages/inspector/InspectorPage.tsx:187`), so every proof is inline prose. Change: add one kit part, a footnote mark with a folded note in the soul's §5 style, and use it for every mechanism in section 4.
2. **`/agents` does three jobs on one page**: the key register, wake-ups with about 330 words of help, and three connect recipes (`pages/agents/AgentsPage.tsx:264-303`, 690 words on load). Change: register first; Wake-ups only when a request or a stream exists (else one line and a link); "Connect an agent" as the endpoint with Copy and a "Show recipes" toggle.
3. **The wake-up help is drawn in full on every agent page** (`pages/agents/WakeUps.tsx:289-295` ignores `agentId`; 38% of that page's first load). Change: on `/agents/:agentId`, only the list and "How wake-ups work →".
4. **Settings shows every person a setting few need**: Private callback origins, 59 words and an input box (`pages/records/SettingsPage.tsx:603-658`). Change: the section rule with "off until you list one" and an "Add an origin" toggle.
5. **Settings copies the runbook into the page** because, per `pages/records/settings.ts:428-430`, "the Console has no way to open a repository document". That premise is now false (the Console links docs.getpostern.com), and `TAILSCALE_NOTE` lists the same prerequisites as the setup steps in the same open panel (`pages/records/SettingsPage.tsx:484`, `:491-495`). Change: keep the five steps and the two commands, delete `TAILSCALE_NOTE`, add the remote-access guide link.
6. **Controls that cannot act, each with a paragraph to excuse it**: Home Assistant's disabled "Reconnect" with 27 words (`pages/sources/ConnectionDetail.tsx:832-850`); the empty lens's disabled "Sync now" with its reason (`pages/lenses/SectorLens.tsx:191-217`); a per-connection "Export this connection" that exports the whole gate (`pages/sources/ConnectionDetail.tsx:529-549`); the chips of a revoked key's expiry (`pages/agents/AgentDetailPage.tsx:354-393`); a stdio recipe column that says stdio is not there (`pages/agents/ConnectRecipes.tsx:135-142`). Change: show a control only when it can act, and delete its excuse with it.
7. **Apple Health connect renders the full payload contract on first load** (`pages/connect/ConnectProvider.tsx:629`, `:654-688`), though the lead path, Health Auto Export, never needs it. Change: fold it under "Build the request yourself".
8. **The field guide is placed after the last step** (`pages/connect/parts.tsx:92-94`), past the step where a person gets stuck, and the connection detail has no guide link at all (`pages/sources/ConnectionDetail.tsx:402-418`). Change: put it on the steps header and in the detail masthead. Then the inline help can shrink safely.
9. **Counts are said three or four times on one screen**: the Gatehouse attention count four times (`pages/gatehouse/helpers.ts:164`, `pages/gatehouse/GatehousePage.tsx:104`, `:117`, `pages/gatehouse/AttentionBand.tsx:31-32`); on Sources, the masthead sentence and the mono count line beside it (`pages/sources/model.ts:504`, `pages/sources/SourcesPage.tsx:568`). Change: the mono line is the instrument (soul §2), and the sentence carries only the exceptions.
10. **Not found reuses the build-time placeholder** (`App.tsx:233`). Change: its own body, "No page at this address." and one link home.

## 7. The size of the result

Before and after, per screen ("all copy" includes the new folded footnotes; "first load" does not, because a fold is closed on load):

| Screen | All copy before → after | First load before → after |
|---|---|---|
| Shell | 37 → 37 | 23 → 23 |
| Gatehouse `/` | 341 → 253 | 177 → 153 |
| Sector lens (six sectors) | 530 → 368 | calendar 107 → 82 · mail 130 → 91 · finance 146 → 115 |
| Confirm a merge (question block) | 102 → 57 | 225 → 162 |
| Inspector (six sectors) | 404 → 283 | finance 68 → 40 |
| Record drill | 202 → 120 | 61 → 34 |
| Not found · page failed | 48 → 28 | 25 → 11 · 23 → 17 |
| Sources | 354 → 274 | 177 → 142 |
| Connection detail (all variants) | 972 → about 535 | poll shared 176 → 101 · single poll 108 → 50 · Plaid 180 → 68 · Home Assistant 150 → 57 · Apple Health 161 → 69 |
| Freshness captions (shared) | 71 → 71 | — |
| Add a source | 156 → 134 | 153 → 131 |
| Connect, nine providers + unknown | 2,753 → 1,950 | 1,667 → 1,139 (Gmail 309 → 166 · Google 326 → 210 · Apple Health 325 → 159) |
| Agents & keys | 1,235 → 790 | 690 → 255 |
| Mint a key: form · reveal once | 514 → 324 | 116 → 65 · 211 → 119 |
| Connect claude.ai or ChatGPT | 650 → 350 | 298 → 133 |
| One agent | 912 → 490 | 437 → 151 |
| The ledger | 290 → 140 | 77 → 57 |
| Settings | about 1,550 → about 945 (worst state 919 → 529) | 402 → 268 |
| Erase data | 248 → about 220 (the Plaid sentences add about 30) | 50 → 43 |
| **All screens** | **about 11,400 → about 7,400 (−35%)**; about 10,700 → about 7,100 counting a shared text once | **5,762 → 3,370 (−42%)** |

Sentences over 14 words: **210 → 0** summed per screen (**191 → 0** counting a shared text once), the folded notes included. The banner in truth 8 is the one place where a rule bends: it is three short sentences, not one.

**The three screens where the cut changes the most**, by words removed from all copy plus first load:

1. **Agents & keys (`/agents`)**: 1,235 → 790 in all, 690 → 255 on first load. Most of it is wake-up help moved to one fold and to SETUP.md §6, and the connect recipes behind a toggle.
2. **Settings (`/settings`)**: about 1,550 → about 945 in all, 402 → 268 on first load, and its worst state 919 → 529. The setup panel stops repeating the runbook, the reach notes lose their mechanism, and Private callback origins folds.
3. **One agent (`/agents/:agentId`)**: 912 → 490 in all, 437 → 151 on first load. The second copy of the wake-up help goes, and the expiry hints shrink.

Close behind: the connection detail (972 → about 535), and the Apple Health and Gmail connect screens, which lose about half of their first load.

## Appendix: what the present Console already breaks

**soul.md**

- §3 "never hovers, never hedges": "when this was written" (`pages/connect/catalog.ts:200`, `:393`); "That is not the same as having reached the end…" (`pages/records/ledger.ts:241`); "it may already be merged, or the flag cleared on its own" (`pages/lenses/MergeQuestion.tsx:40`); "it may not work, and it may fail without a clear error" (`pages/agents/MintKeyPage.tsx:231`).
- §5 "claims carry footnote markers; footnotes point at the source": the Console has no footnote at all. A hard claim such as "Revoking the agent’s key ends such a stream within five seconds." (`pages/agents/wakeUpModel.ts:41`) carries no mark.
- §5 and §12, "every claim traceable to code" and "a technical reader trusts it more": the 15 false or unreachable statements in section 5.
- §8 "exactly one wink" per surface: Settings has three (`pages/records/SettingsPage.tsx:463`, `pages/records/settings.ts:495`, `api/exposure.ts:196`). The ledger has two (`pages/records/LedgerPage.tsx:272`, `:262`). Home adds a slogan to a caption (`pages/gatehouse/GateAddress.tsx:67`), and the record drill adds a creed (`pages/inspector/RecordDrillPage.tsx:188`).
- §2 and §11, "instruments, not dashboards": `/agents` stacks three tables and three recipe columns (`pages/agents/AgentsPage.tsx:264-303`), and the Gatehouse says one count four times.
- §11 "claims without footnotes": the custody sentences ("Postern never sees your bank login", `pages/connect/catalog.ts:451`, and its siblings at `:151`, `:241`) are absolutes with no pointer to their proof.
- §1, the feeling within three seconds: a mistyped URL lands on "The Console · in progress / This page is being ported." (`App.tsx:233`, `pages/_placeholder/PlaceholderBody.tsx:11-14`).

**freshness-grammar.md**

- Rule 1 and "one phrasing per state": "Last heard" (`pages/sources/SourcesPage.tsx:111`), "last heard {t}" (`pages/gatehouse/GatehousePage.tsx:95`), "streaming" in the clock slot (`pages/sources/model.ts:235`), "last event {t}" (`pages/sources/ConnectionDetail.tsx:821`), "Next poll" (`:1222`), and "flowing" as a healthy word (`pages/sources/model.ts:522`, `:556`).
- Hard ban 2, no healthy badge and especially "Live": "Stream · live" (`pages/sources/ConnectionDetail.tsx:1204`), "push · live" (`pages/sources/model.ts:218`), and, by the same reason, "Delivering" on a healthy wake-up (`pages/agents/wakeUpModel.ts:220`).
- Hard ban 5, the sync lexicon reused for another meaning: "nothing stale" as an attention rollup (`pages/gatehouse/GatehousePage.tsx:116`), and the wake-up state "Paused" (`pages/agents/wakeUpModel.ts:223`).
- Line 30, "needs you" only on `needs_person`: "{n} need you" (`pages/gatehouse/GatehousePage.tsx:117`), "lapsed" (`pages/sources/SourcesPage.tsx:281`), "Reconnect" on healthy groups and healthy banks (`pages/sources/SourcesPage.tsx:190-196`, `pages/sources/ConnectionDetail.tsx:770-774`).
- Push-webhook "Device controlled — never predict it": "samples stream in from then on" (`pages/connect/catalog.ts:492`).
- Verbs: the grammar says "Check now" and "Streaming — nothing to pull". The Console says "Sync now", "Re-sync snapshot" (`pages/sources/ConnectionDetail.tsx:838`) and "{Sector} is event-driven — these sources push to Postern; there is nothing to pull." (`pages/lenses/lensmeta.ts:293`). Section 3 picks "Sync now" and a change to the doc.
- The doc is behind the code in one place: it says "— trying again" whenever `retrying`, while the code rightly drops it when `needs_person` (`api/freshness.ts:131-139`). Change the doc.

**Outside the copy, for the onboarding guide.** There is no app-password path for Outlook or Microsoft in the code. Microsoft connects only by OAuth with the person's own Entra app (`pages/connect/catalog.ts:297-337`). App-password paths exist only for Google (the `gmail` card: IMAP, CalDAV, CardDAV) and for iCloud (an app-specific password).
