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
 * What happens to each kind of connection in scope once its rows are gone. "It stays connected and
 * its next sync reads the source again" is true only for a `polled` one; each other kind has its own
 * sentence, because the promise is false for it.
 *
 *  · `plaid` — a LIVE Plaid bank. The server asks Plaid to remove every Plaid Item in scope before it
 *    deletes a row (`src/core/erase.ts` `stopPlaidItems`: the connection when it is a Plaid bank, every
 *    Plaid bank for the finance sector and for everything). A removed Item cannot sync again; the bank
 *    needs a NEW link, never the update-mode Reconnect. Before the act, the copy says what Postern ASKS;
 *    after it, the server's answer says, bank by bank, whether Plaid confirmed (`bankOutcomeLine` below).
 *  · `pushed` — a live source whose data only its device can send (Apple Health). Postern cannot pull
 *    it, so nothing reads it back (docs/SETUP.md §3.4: a faithful cache of a push, not a backup).
 *  · `stream` — a live push stream (Home Assistant). It has no sync: after an erase its connector reads
 *    the whole source again once its stream is open (`src/connectors/homeassistant.ts`, the first-load
 *    check, and every start or reconnect).
 *  · `removed` — a revoked connection. The revoke nulled its credential's secrets
 *    (`src/core/lifecycle.ts` `revokeCredential`), so nothing syncs it again, and the Plaid step leaves it
 *    out (it has no token to send): what remains is deleted and that is all. A Plaid bank whose link is
 *    already gone (served `link_gone`) is the same: Plaid is not asked again, and nothing reads it again.
 *  · `polled` — any other live connection. Its next sync reads the source again.
 *
 * Read off the connections list, the same list the page draws the connection picker from. When the
 * page cannot see what is in scope (the list is not in hand, or the chosen connection is not on it), a
 * flag is ON wherever the server could act: each added sentence stays true when no such source exists,
 * and leaving one out is the false direction.
 */
export interface EraseReach {
  plaid: boolean;
  pushed: boolean;
  stream: boolean;
  removed: boolean;
  polled: boolean;
}

/** The page cannot see what is in scope: every kind could be there. */
const ANY_REACH: EraseReach = { plaid: true, pushed: true, stream: true, removed: true, polled: true };

/** An ordinary live connection, and nothing else. */
const POLLED_ONLY: EraseReach = { plaid: false, pushed: false, stream: false, removed: false, polled: true };

/** Revoked, or a bank whose link is already gone at Plaid (the served `link_gone`): Postern sends Plaid nothing
 *  for either, and nothing reads either source again (after-an-erase-a-bank-is-told-truly.md). */
function isRemoved(c: ConnectorStatus): boolean {
  return c.status === "revoked" || c.freshness?.error?.link_gone === true;
}

function isPlaid(c: ConnectorStatus): boolean {
  return c.provider === "plaid";
}

/** A device sends this source's data and Postern cannot ask for it (`push_kind` webhook; Apple Health
 *  on a gateway that predates the field). */
function isDevicePushed(c: ConnectorStatus): boolean {
  return c.push_kind === "webhook" || c.provider === "apple_health";
}

/** A socket Postern holds open to the source (`push_kind` stream; Home Assistant on a gateway that
 *  predates the field). */
function isStream(c: ConnectorStatus): boolean {
  return c.push_kind === "stream" || c.provider === "home_assistant";
}

/** The one kind a connection is, in the order the server's own steps decide it: a removed connection
 *  is only removed (no token for Plaid, no sync, no push). */
function kindOf(c: ConnectorStatus): keyof EraseReach {
  if (isRemoved(c)) return "removed";
  if (isPlaid(c)) return "plaid";
  if (isDevicePushed(c)) return "pushed";
  if (isStream(c)) return "stream";
  return "polled";
}

function reachOf(cs: readonly ConnectorStatus[]): EraseReach {
  const r: EraseReach = { plaid: false, pushed: false, stream: false, removed: false, polled: false };
  for (const c of cs) r[kindOf(c)] = true;
  return r;
}

export function eraseReach(
  scope: EraseScope,
  t: EraseTarget,
  connectors: readonly ConnectorStatus[] | undefined,
): EraseReach {
  if (scope === "connection") {
    const c = connectors?.find((x) => x.connectionId === t.connectionId);
    return c ? reachOf([c]) : ANY_REACH;
  }
  if (scope === "sector") {
    // The server stops Plaid Items on a sector erase only when the sector is finance.
    const finance = t.sector === "finance";
    if (connectors == null) return { ...ANY_REACH, plaid: finance };
    const r = reachOf(connectors.filter((c) => c.sector === t.sector));
    // Every Plaid bank is a finance connection; the server reaches them all for finance, whatever
    // sector a gateway files them under.
    return { ...r, plaid: finance && connectors.some((c) => kindOf(c) === "plaid") };
  }
  if (connectors == null) return ANY_REACH;
  return reachOf(connectors);
}

/** True when the reach names exactly one kind: the one-connection scope then has its own line. */
function singleKind(r: EraseReach): keyof EraseReach | null {
  const on = (Object.keys(r) as (keyof EraseReach)[]).filter((k) => r[k]);
  return on.length === 1 ? on[0] : null;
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

/** A push stream has no sync: its connector reads the source again over the stream. */
export const ERASE_STREAM_ONE = "Postern reads the source again once its stream is open.";
export const ERASE_STREAM_ALL = "A stream source is read again once its stream is open.";

/** A removed (revoked) connection: its rows go, and nothing ever reads its source again. */
export const ERASE_REMOVED_ONE = "It was removed, so nothing reads its source again.";
export const ERASE_REMOVED_ALL = "Nothing reads a removed connection again.";

/** One connection the page cannot see: only what is true of any connection. */
export const ERASE_UNSEEN_ONE = [
  "This page cannot see that connection now.",
  "If it is a Plaid bank, Postern may also ask Plaid to unlink it.",
].join(" ");

/** The polled sources, when another kind is also in scope. */
const ERASE_THE_REST = "The rest read their source again at their next sync.";

/** The consequence copy ConfirmBar shows for the chosen scope: a title (what happens) + a blast line
 *  (the exact reach) + the seal-button verb. Erase drops CACHED ROWS — it is not disconnect: the
 *  connection rows, the agent keys and the gate's identity stay. `reach` says which kinds of
 *  connection are in scope; "next sync" is said only of the polled ones, each other kind gets its own
 *  sentence, and each sentence is true whichever way Plaid answered. */
export function eraseConsequence(
  scope: EraseScope,
  labels: { sectorLabel?: string; connectionLabel?: string } = {},
  reach: EraseReach = POLLED_ONLY,
): { title: string; blast: string; verb: string } {
  const exception = reach.plaid || reach.pushed || reach.stream || reach.removed;
  const join = (...parts: (string | false)[]) => parts.filter(Boolean).join(" ");
  /** The sentences for every kind but the polled one, in one order for both wide scopes. */
  const kinds = [
    reach.plaid && ERASE_PLAID_ALL,
    reach.pushed && ERASE_PUSHED_ALL,
    reach.stream && ERASE_STREAM_ALL,
    reach.removed && ERASE_REMOVED_ALL,
  ];

  if (scope === "all") {
    return {
      title: "This erases the cached rows of every sector.",
      blast: join(
        "All cached rows in every sector are hard-deleted.",
        "Connections, agent keys and the gate’s identity stay.",
        ...kinds,
        reach.polled && (exception ? ERASE_THE_REST : "Each connection’s next sync reads its source again."),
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
        reach.polled && !exception
          ? "Its connections stay, and their next sync reads each source again."
          : "Its connections stay.",
        ...kinds,
        reach.polled && exception && ERASE_THE_REST,
        ERASE_NO_UNDO,
      ),
      verb: "Erase this sector",
    };
  }
  const c = labels.connectionLabel ?? "this connection";
  const one: Record<keyof EraseReach, string> = {
    plaid: ERASE_PLAID_ONE,
    pushed: `It stays connected. ${ERASE_PUSHED_ONE}`,
    stream: `It stays connected. ${ERASE_STREAM_ONE}`,
    removed: ERASE_REMOVED_ONE,
    polled: "It stays connected, and its next sync reads the source again.",
  };
  const kind = singleKind(reach);
  return {
    title: `This erases the cached rows for ${c}.`,
    blast: join(`Only ${c}’s cached rows are hard-deleted.`, kind ? one[kind] : ERASE_UNSEEN_ONE, ERASE_NO_UNDO),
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

/** The same, for a bank the person paused: nothing syncs it until they resume it. */
export const ERASE_STILL_LINKED_PAUSED = "It may still be linked and billed. If so, it fills again once you resume it.";

/** The fold under it: the two other ways to finish later, each of which asks Plaid again. */
export const ERASE_FINISH_LATER = "Later, erase this bank again here, or disconnect it from its page. Each asks Plaid again.";
