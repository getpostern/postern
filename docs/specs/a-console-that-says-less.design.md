<!-- SPDX-License-Identifier: Apache-2.0 -->

# A Console that says less: Unit 0 design note

This note is the contract that Units 1 to 4 build on. It records the folded-note part, the shared texts and their final words, how Unit 0 makes its false statements true, and what Unit 4 must pass to the export seal. The plan is `a-console-that-says-less.md`; the cut list is its annex.

## 1. The folded-note part: `FoldedNote`

`apps/web/src/kit/FoldedNote.tsx`, exported from `apps/web/src/kit/index.ts`.

### Props

| Prop | Type | Meaning |
|---|---|---|
| `children` | `ReactNode` | The proof. Phrasing content only: text, `<a>`, `<Link>`, `<code>`, `<em>`. At most 60 words (annex rule 4). |
| `about` | `string` | Required with the default mark. A few words that name the claim, for a screen reader. The button's accessible name is `Why? {about}`. |
| `label` | `string` | A mark that names itself ("How wake-ups work", "Why 443?"). With a `label`, leave out `about`; the name is the label. |

The type is a union: you give `about` or `label`, never neither. `<FoldedNote>proof</FoldedNote>` does not compile.

### Markup and behaviour

```html
<span class="fold">␠<button type="button" aria-expanded="false" aria-controls="ID" aria-label="Why? {about}">Why?</button><span id="ID" class="note" hidden>{proof}</span></span>
```

- **Closed on load.** Nothing opens it but the person. A remount closes it again.
- **A native `<button>`.** Tab reaches it; Enter and Space toggle it; the global focus ring applies. Focus stays on the button when it opens (the disclosure pattern of the ARIA practices). No Escape handler, no hover, no tooltip: a tooltip hides from touch and from a keyboard (plan, traps).
- **`aria-expanded` and `aria-controls`.** The note is always in the DOM, `hidden` while closed, so `aria-controls` never points at nothing. Open, the note follows the button in reading order, so a screen reader reaches it next.
- **Only `<span>` and `<button>`.** So the part can sit inside a `<p>`, a `<td>`, a `<li>` or a heading-free caption, at the end of the claim's own line. Open, the note shows as a block under that line.
- **The claim stays on its line; only the proof folds** (plan, Acceptance 2).

### Why this shape

- A `<details>` cannot sit inside a `<p>`, and its summary goes on a line of its own, so the mark could not stay on the claim's line.
- A visible "Why?" alone is the same name ten times on one screen. `about` makes each name different, and the visible word stays at the start of the name (the "label in name" rule of WCAG 2.5.3).
- Every value comes from the Console's present CSS. The mark is the Console's text-button voice (`--color-seal`, the same as the inspector's schema button and the zero-state action) and takes the font of its line. The note is the inspector's `schemaNote` caption (`--font-body`, 13px, 19px, `--color-faded`, max 520px) with the 1px `--color-ink-a25` left rule and 9px padding of the Settings step mark. No new colour, mark, icon or size.

### How a unit uses it

```tsx
import { FoldedNote } from "../../kit";

<p className={styles.line}>
  Lists only streams this gateway process holds.
  <FoldedNote about="which streams are listed">A stdio stream has no key. It ends when the agent closes it, when its process stops, or after an hour.</FoldedNote>
</p>
```

Rules for the units that use it:

- One fold per claim. Put it at the end of the claim, inside the claim's element.
- At most 60 words in the note, sentences of at most 14 words (annex rules 2 and 4).
- The proof only. Never put a control, a form, a list or a second claim in a note.
- A section that opens and closes ("Show recipes", "Add an origin", the payload contract under "Build the request yourself") is a layout toggle, not a note. This part is not for it, because a section holds block content. Use a plain `<button aria-expanded>` there, as the inspector's schema button does.
- Unit 0's own screens need no fold: in annex 4.1 every removed part goes to "deleted" or to a place that already says it.

## 2. The shared texts Unit 0 owns

| Text | Final words | File | Who else must act |
|---|---|---|---|
| `EXPOSURE_UNANSWERED` | "The gate’s address could not be read. Reload to try again." | `api/exposure.ts` | Units 3 and 4 render it **once per view** and show "—" in the other slots: Settings (three slots), the recipes (two), the hosted page (two). The constant changes for everyone at once. |
| `NO_MCP_ENDPOINT` (new, shared) | "This gate serves no MCP endpoint." | `api/exposure.ts` | Units 3 and 4 delete their own copies (`pages/records/settings.ts` `NO_MCP_ENDPOINT`, `pages/agents/ConnectRecipes.tsx` `NO_ENDPOINT`, the texts at `MintKeyPage.tsx` and `ConnectHostedPage.tsx`) and import this one. |
| `NO_MCP_ENDPOINT_FIX` (new, shared) | "Set MCP_HTTP_PORT on the box and restart it." | `api/exposure.ts` | Only where the person can act on it: Settings and the recipes. Not on Home, which is a verdict. |
| The route sentences (Settings, "what a stranger can reach") | "Anyone can fetch it. It holds no data about you, only where to sign in." · "Anyone can call it, and it writes a row. Hosted clients register here before sign-in." · "Needs a valid one-time code from a sign-in you just completed." · "The sign-in itself. It only accepts an agent key you minted here." · "Your data. Nothing gets through without a live agent key." | `api/exposure.ts` `routeSentence` | None. Unit 4's screen shows them. |
| The export lines | before: "Export a copy first. There is no import." · during: "Exporting…" · after: "Exported. Keep the file safe; it is the only copy." · failed: "The export failed. Try again." | `kit/ConfirmBar.tsx` | Unit 4, see section 4. |
| The merge word | "merged" · "behind a merge" · "merged (served)" · "not merged" · "merged account" | lens, inspector, record drill | Unit 1, if a Sources text says "deduped", "union" or "shadowed". |
| The clock and the verb | "Last synced {t}" · "Next check ~{t}" · "Sync now" | Gatehouse, lens | Unit 1: "Last heard" (`SourcesPage.tsx`), "streaming" (`sources/model.ts`), "last event {t}" and "Next poll" (`ConnectionDetail.tsx`). |

Two choices that differ from the annex, and why:

- **`EXPOSURE_UNANSWERED` does not say "The gate did not answer".** The text shows for any failed read, and a 403 from the Host guard or a 500 is an answer. That is the same false verdict the annex removes from the Gatehouse error state ("The gate is unreachable" for any failed read). "could not be read" is true for every failure and says nothing about the configuration (truth 20).
- **"No code, no answer." is cut from the route sentence for the one-time code.** It is the second wink on Settings (annex appendix, soul §8), and 4.0 keeps "That is the point, and the whole risk." as Settings' one wink. The sentence before it says the same fact.

## 3. The false statements in Unit 0's files

Each was confirmed in the code on this branch before the change.

| # | Statement | What the code does | Made true by |
|---|---|---|---|
| 1 | "Either answer is reversible, from the account’s own page." | The client has only `confirmDedupMerge`. No account page exists. The server's `DELETE /api/finance/dedup-confirmations/:id` has no caller. | Text: the line is deleted. Using the DELETE route would need a new page and a new API call, which the plan forbids (Acceptance 10). |
| 2 | "Answer once and it stays answered." | "Keep them separate" only navigates away. No route stores a "keep separate" answer, so the question comes back. | Text: the sentence is deleted, and the button is "Decide later", which is what it does. |
| 3 | "nothing stale" (Home, the sectors gloss) | The attention count leaves out a calm `stale` connection (tone `idle`). | Text: the gloss is "{four} of six connected", a count with no state word. |
| 4 | "{n} need you" (same gloss) | It counts loud connections too, not only `needs_person`. | Text: the same gloss. The headline and the band header keep the count. |
| 14 | "This page is being ported." | The `*` route renders the build-time placeholder. | Behaviour: an own Not-found page, "No page at this address." and one link home. The placeholder part is deleted. |
| 12 | "Exported." before the download has worked | The bar sets its flag the moment the button is clicked, and that flag unlocks the seal. | Behaviour: see section 4. |

## 4. The export seal: what Unit 4 must pass

`ConfirmBar`'s `exportFirst.onExport` now has the type `() => void | Promise<unknown>`.

- **Return the promise of the download** (`onExport: () => downloadExport()`). The bar then shows "Exporting…", keeps the seal locked, and says "Exported. Keep the file safe; it is the only copy." and unlocks the seal only when the promise resolves. If it rejects, the bar says "The export failed. Try again.", shows the error's own message under it, and keeps the seal locked.
- **Then drop the two export toasts** in `EraseConfirmPage.tsx`. The bar says both outcomes, and a fact is said once per screen.
- **Until Unit 4 changes the caller**, the present caller returns nothing. The bar keeps the old gate for it (the seal unlocks at once), but it no longer claims success: it says "Export started. Erase only once the file has arrived."
- **The wait is bounded** (fix round, F4). A request has no time limit of its own, so an export that never answered left the erase locked with no way forward. The bar waits at most 60 seconds (`EXPORT_WAIT_MS`: the longest one-request bound the code already sets, the Google request timeout in `src/connectors/dav-core.ts`; the gateway's own waits for a sync or an action stop sooner, at 30 and 45 seconds). Then it ends the request through the signal it passes to `onExport`, says "The export failed. Try again." with "It did not finish within 60 seconds.", offers the button again, and ignores any late answer from that attempt, so the seal never unlocks on it.
- **Accepted limit:** an export that always fails, or always takes longer than the bound, keeps the erase locked from the Console; that is intended, because an erase without a copy is the loss this gate exists to prevent.

## 5. The freshness grammar

Its verbs section names the sync button "Check now". The Console ships "Sync now" (the lens masthead and the connection detail; no screen ships "Check now"). The grammar's line becomes "Sync now". The clock is "Last synced", so the verb matches it (annex section 3, rule 1). Nothing else in the grammar changes in this unit.

## 6. What Unit 0 does not do

- It does not touch `pages/sources`, `pages/connect`, `pages/agents`, `pages/records`, the server, or any other doc.
- It does not change a route, an API call, a data shape, a colour or a mark.
- It does not give the merged record a link to its provider rows (annex 4.1, "see UX"): no URL carries the inspector's "show provider rows" toggle, and adding one is a new route parameter.
- It does not change the Home headline "and everything is flowing" or the lens's "all flowing". The annex keeps both. They are healthy words over a rollup that leaves calm `stale` and `paused` out; this is reported, not decided here.
