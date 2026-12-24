// Erase's pure logic — the scope → { body, copy } mapping, kept testable so the #17 data-loss
// lesson (right scope, right blast radius, enforced export-first, typed guard) is provable without a
// DOM. The token is a FAT-FINGER GUARD, not auth: loopback is the only authz (build-notes §4).

import type { ConnectorStatus, EraseBody, EraseScope, PlaidUnlinkOutcome } from "../../api/types";

/** The literal token the operator types. A mismatch just disables the seal button; it is not a
 *  password (a loopback caller is already the operator). */
export const ERASE_TOKEN = "ERASE";

export interface EraseTarget {
  /** Required when scope === "connection". */
  connectionId?: string;
  /** Required when scope === "sector". */
  sector?: string;
}

/** The three scope cards (`640-0`). The Everything card names rows, not connections: an erase keeps
 *  every connection, and "every connection" on the card read as a disconnect. */
export const ERASE_SCOPES: { scope: EraseScope; title: string; blurb: string }[] = [
  { scope: "connection", title: "One connection", blurb: "Drop one source's cached rows." },
  { scope: "sector", title: "A sector", blurb: "Everything in one sector, all providers." },
  { scope: "all", title: "Everything", blurb: "Every sector's cached rows." },
];

/** True once the chosen scope has the target it needs (a connection / a sector picked). "all" is
 *  always ready. Gates the whole confirm — you cannot type ERASE against an unchosen target. */
export function eraseTargetReady(scope: EraseScope, t: EraseTarget): boolean {
  if (scope === "connection") return Boolean(t.connectionId);
  if (scope === "sector") return Boolean(t.sector);
  return true;
}

/** The server's own fat-finger token for the "all" scope (`src/rest/erase-routes.ts`). */
export const ERASE_ALL_CONFIRM = "ERASE-ALL";

/** The wire body for the chosen scope. `confirm` is the token the SERVER checks, which echoes the target:
 *  the connection id, the sector, or ERASE-ALL (`src/rest/erase-routes.ts`). It is not the word the person
 *  types: ERASE_TOKEN is the Console's guard, checked by ConfirmBar before this body is built. Sending
 *  ERASE_TOKEN here was refused by the server with a 400, so no erase from the Console ever ran
 *  (after-an-erase-a-bank-is-told-truly.design.md). Scope-irrelevant target fields are omitted, not sent null. */
export function eraseBodyFrom(scope: EraseScope, t: EraseTarget): EraseBody {
  const confirm = scope === "connection" ? (t.connectionId ?? "") : scope === "sector" ? (t.sector ?? "") : ERASE_ALL_CONFIRM;
  const body: EraseBody = { scope, confirm };
  if (scope === "connection" && t.connectionId) body.connectionId = t.connectionId;
  if (scope === "sector" && t.sector) body.sector = t.sector;
  return body;
}

/**
 * What an erase does BEYOND deleting rows, for the scope chosen — the two cases where "it stays
 * connected and its next sync reads the source again" is false.
 *
 *  · `plaid` — the scope reaches a Plaid bank. The server asks Plaid to remove every Plaid Item in
 *    scope before it deletes a row (`src/core/erase.ts` `stopPlaidItems`: the connection when it is a
 *    Plaid bank, every Plaid bank for the finance sector and for everything). A removed Item cannot
 *    sync again; the bank needs a NEW link, never the update-mode Reconnect. Before the act, the copy
 *    says what Postern ASKS; after it, the server's answer says, bank by bank, whether Plaid confirmed
 *    (`eraseOutcomeLines` below).
 *  · `pushed` — the scope reaches a source whose data only its device can send (Apple Health). Postern
 *    cannot pull it, so nothing reads it back (docs/SETUP.md §3.4: a faithful cache of a push, not a
 *    backup of the Health store).
 *
 * Read off the connections list, the same list the page draws the connection picker from. When that
 * list is not in hand, a flag is ON wherever the server could act: the sentence it adds stays true
 * when no such source exists, and leaving it out would be the false one.
 */
export interface EraseReach {
  plaid: boolean;
  pushed: boolean;
}

const NO_REACH: EraseReach = { plaid: false, pushed: false };

function isPlaid(c: ConnectorStatus): boolean {
  return c.provider === "plaid";
}

/** A device sends this source's data and Postern cannot ask for it (`push_kind` webhook; Apple Health
 *  on a gateway that predates the field). */
function isDevicePushed(c: ConnectorStatus): boolean {
  return c.push_kind === "webhook" || c.provider === "apple_health";
}

export function eraseReach(
  scope: EraseScope,
  t: EraseTarget,
  connectors: readonly ConnectorStatus[] | undefined,
): EraseReach {
  if (scope === "connection") {
    const c = connectors?.find((x) => x.connectionId === t.connectionId);
    return c ? { plaid: isPlaid(c), pushed: isDevicePushed(c) } : NO_REACH;
  }
  if (scope === "sector") {
    // The server stops Plaid Items on a sector erase only when the sector is finance.
    const finance = t.sector === "finance";
    if (connectors == null) return { plaid: finance, pushed: true };
    return {
      plaid: finance && connectors.some(isPlaid),
      pushed: connectors.some((c) => c.sector === t.sector && isDevicePushed(c)),
    };
  }
  if (connectors == null) return { plaid: true, pushed: true };
  return { plaid: connectors.some(isPlaid), pushed: connectors.some(isDevicePushed) };
}

/** Said once, in the blast line — the confirm is where it changes the decision. */
export const ERASE_NO_UNDO = "There is no undo.";

/** One Plaid bank chosen. What Postern does, what follows if Plaid did it, and how to tell if not. */
export const ERASE_PLAID_ONE = [
  "Postern also asks Plaid to unlink this bank.",
  "Once unlinked, the bank must be added again from Add a source.",
  "If the bank still syncs afterwards, Plaid did not unlink it.",
].join(" ");

/** A scope that reaches every Plaid bank (finance, everything). */
export const ERASE_PLAID_ALL = [
  "Postern also asks Plaid to unlink every Plaid bank.",
  "An unlinked bank must be added again from Add a source.",
  "A bank that still syncs afterwards was not unlinked.",
].join(" ");

export const ERASE_PUSHED_ONE = "What your device pushed cannot be fetched again; only new pushes arrive.";
export const ERASE_PUSHED_ALL = "What a device pushed cannot be fetched again; only new pushes arrive.";

/** The sources an exception leaves alone, when there is an exception. */
const ERASE_THE_REST = "The rest read their source again at their next sync.";

/** The consequence copy ConfirmBar shows for the chosen scope: a title (what happens) + a blast line
 *  (the exact reach) + the seal-button verb. Erase drops CACHED ROWS — it is not disconnect: the
 *  connection rows, the agent keys and the gate's identity stay. Only a Plaid bank loses its link (at
 *  Plaid), and only a device-pushed source cannot be read back; `reach` says whether either is in
 *  scope, and each sentence below is true whichever way Plaid answered. */
export function eraseConsequence(
  scope: EraseScope,
  labels: { sectorLabel?: string; connectionLabel?: string } = {},
  reach: EraseReach = NO_REACH,
): { title: string; blast: string; verb: string } {
  const exception = reach.plaid || reach.pushed;
  const join = (...parts: (string | false)[]) => parts.filter(Boolean).join(" ");

  if (scope === "all") {
    return {
      title: "This erases the cached rows of every sector.",
      blast: join(
        "All cached rows in every sector are hard-deleted.",
        "Connections, agent keys and the gate’s identity stay.",
        reach.plaid && ERASE_PLAID_ALL,
        reach.pushed && ERASE_PUSHED_ALL,
        exception ? ERASE_THE_REST : "Each connection’s next sync reads its source again.",
        ERASE_NO_UNDO,
      ),
      verb: "Erase everything",
    };
  }
  if (scope === "sector") {
    const s = labels.sectorLabel ?? "this sector";
    return {
      title: `This erases the cached rows in ${s}.`,
      blast: join(
        `All cached rows in ${s} are hard-deleted.`,
        exception ? "Its connections stay." : "Its connections stay, and their next sync reads each source again.",
        reach.plaid && ERASE_PLAID_ALL,
        reach.pushed && ERASE_PUSHED_ALL,
        exception && ERASE_THE_REST,
        ERASE_NO_UNDO,
      ),
      verb: "Erase this sector",
    };
  }
  const c = labels.connectionLabel ?? "this connection";
  return {
    title: `This erases the cached rows for ${c}.`,
    blast: join(
      `Only ${c}’s cached rows are hard-deleted.`,
      reach.plaid
        ? ERASE_PLAID_ONE
        : reach.pushed
          ? `It stays connected. ${ERASE_PUSHED_ONE}`
          : "It stays connected, and its next sync reads the source again.",
      ERASE_NO_UNDO,
    ),
    verb: "Erase this connection",
  };
}

// ── After the act: what Plaid answered, bank by bank (after-an-erase-a-bank-is-told-truly.md, Acceptance 6) ──

/** The result's first line: that the erase ran, and how many cached rows it deleted. */
export function erasedLine(total: number): string {
  return total === 1 ? "Erased. 1 cached row is gone." : `Erased. ${total.toLocaleString("en-US")} cached rows are gone.`;
}

/** A bank's name in the result: its served name, else the connection's short id (the picker's own form). */
export function bankName(o: PlaidUnlinkOutcome): string {
  return o.institution ?? `Plaid bank · ${o.connectionId.slice(0, 8)}`;
}

/** What one bank's line says. Plaid confirmed: unlinked. Not confirmed: said so, and the cost stays in view. */
export function bankOutcomeLine(o: PlaidUnlinkOutcome): string {
  return o.unlinked ? `${bankName(o)}: unlinked at Plaid.` : `${bankName(o)}: Plaid did not confirm the unlink.`;
}

/** Under a bank Plaid did not unlink. It protects the person (a live link is billed), so it is never folded.
 *  True either way: the erase cleared its cursor, so a link that is still live reads it all again. */
export const ERASE_STILL_LINKED = "It may still be linked and billed. If so, it fills again at its next sync.";

/** The fold under it: the two other ways to finish later, each of which asks Plaid again. */
export const ERASE_FINISH_LATER = "Later, erase this bank again here, or disconnect it from its page. Each asks Plaid again.";
