// erase — the operator's data-destruction verb (wave 10, ADR 0012).
//
// HARD-DELETE (a real DELETE), NOT a tombstone. The tombstone (ADR 0004, last-writer-RESURRECTS) is
// the fidelity mechanism for a source-removed object; a soft "erase" would be silently undone by the
// next sync while the connector is live and would leave `raw` on disk. Operator erase is custody /
// destruction — the bytes actually leave (modulo VACUUM/backup-WAL, a runbook concern). Erase touches
// ONLY domain-row data: it KEEPS the connector/credential rows (so the operator can re-sync, or revoke
// separately — the three lifecycle verbs are orthogonal) and KEEPS the audit log (decision 4 — audit
// records the act, never the row values).
//
// Always user_id-scoped (ctx.userId) — an operator can only destroy their OWN rows; a foreign/unknown
// connectionId is a NotFoundError (404), never a cross-user delete. Only REGISTRY table names ever
// reach SQL (derived from the frozen allDomainTables()/tablesForSector() — never a hard-coded or
// caller-supplied identifier); all values are parameterized.
//
// Not atomic across tables by design: the per-table DELETEs run as independent statements (the
// codebase's no-explicit-transaction style). A DELETE is idempotent, so a mid-run failure is fully
// recovered by simply re-running the erase — re-deleting already-gone rows is a no-op.
//
// The record of changes (ADR 0042): the erase records nothing, and the entries about the erased data go
// with it — in that order (src/changes/forget.ts): delete the rows with the record silenced, resetting
// the first load of every connection in scope in each delete's own transaction (its next reload is
// history until a full read that started after the delete has finished), re-reconcile finance with the
// record silenced, then forget the scope's entries. Each step is idempotent, so an erase that stops half
// way and runs again leaves no entry behind.

import { pool } from "../db.js";
import { allDomainTables, tablesForSector, UNION_SOID_PREFIX, type DomainTableRef } from "./schema.js";
import { institutionsLabel } from "./context.js";
import { ITEM_REMOVED } from "./freshness.js";
import { reconcileFinance } from "./finance-dedup.js";
import { forgetChanges, type ForgetScope } from "../changes/forget.js";
import { resetFirstLoad } from "../changes/first-load.js";
import { withQuietTransaction } from "../changes/quiet.js";
// Reuse context.ts's NotFoundError so the REST edge's errorToStatus (which checks `instanceof
// NotFoundError` against THAT class) maps a foreign/unknown connectionId to 404.
import { NotFoundError } from "./context.js";
// Reuse query.ts's QueryValidationError so a bad scope / missing-required-field / unknown-sector maps
// to a typed 400 at the edge.
import { QueryValidationError } from "./query.js";
import { removePlaidItem } from "../connectors/plaid.js";
import type { AuthContext } from "../auth/index.js";

export type EraseScope = "connection" | "sector" | "all";

/** What happened at Plaid to one bank in an erase's scope. Carries no token and no account detail. */
export interface PlaidUnlinkOutcome {
  /** connectors.id of the bank. */
  connectionId: string;
  /** The bank's name, read before its rows went (describe_context's label rule); null when none was cached. */
  institution: string | null;
  /**
   * True only when Plaid confirmed that the bank link is gone: now (removePlaidItem), or at an earlier erase
   * (the credential already reads ITEM_REMOVED, and Plaid is not asked again). False: Plaid did not confirm,
   * so the link may still be live and billed; the bank keeps its link and fills again at its next sync.
   */
  unlinked: boolean;
  /** True when the link was already gone before this erase (ITEM_REMOVED): Plaid was not asked again. */
  alreadyUnlinked: boolean;
}

/**
 * Ask Plaid to remove (/item/remove) every Plaid Item matched by `where` BEFORE its rows are wiped — billing
 * safety (wave 13): an erase that leaves the Item live keeps the paid Production subscription running.
 * `where`/values select connectors⋈credentials.
 *
 * Plaid is SPECIAL among providers here: /item/remove INVALIDATES the access_token upstream, so a removed
 * Item can never sync again — it needs a brand-new (NOT update-mode) Link. (Every other provider's
 * credential survives an erase and re-syncs as-is.) So each credential whose removal Plaid CONFIRMED is
 * stamped ITEM_REMOVED, the cue the one freshness derivation turns into "the link is gone" for the Console
 * and describe_context alike. A removal Plaid did not confirm stamps nothing: the bank keeps its link, its
 * token and its status, and the answer says so, bank by bank (after-an-erase-a-bank-is-told-truly.md).
 *
 * A failure AT PLAID never blocks the erase (removePlaidItem never throws). A failure of this database is
 * not caught: it stops the erase before any row goes, and running it again finishes, since an Item that is
 * already gone answers ITEM_NOT_FOUND, which counts as confirmed. A revoked connection, or a credential with
 * no token, is left out: Postern can never unlink it, so it is never offered a retry that cannot work.
 */
async function stopPlaidItems(where: string, values: unknown[], userId: string): Promise<PlaidUnlinkOutcome[]> {
  const res = await pool.query(
    `select c.id, pc.id as credential_id, pc.secret_ref, pc.item_status,
            (select array_agg(distinct btrim(fa.institution_name))
               from finance_accounts fa
              where fa.connection_id = c.id and fa.user_id = c.user_id and fa.deleted_at is null
                and fa.source_object_id not like $${values.length + 1} and btrim(fa.institution_name) <> '') as names
       from connectors c join provider_credentials pc on pc.id = c.credential_id
      where c.provider = 'plaid' and c.status <> 'revoked' and pc.secret_ref is not null and ${where}
      order by c.created_at, c.id`,
    [...values, `${UNION_SOID_PREFIX}%`],
  );
  const out: PlaidUnlinkOutcome[] = [];
  for (const r of res.rows) {
    const institution = institutionsLabel((r.names as string[] | null) ?? []);
    const already = r.item_status === ITEM_REMOVED;
    const unlinked = already || (await removePlaidItem(r.secret_ref as string, userId));
    if (unlinked && !already) {
      await pool.query(
        `update provider_credentials set item_status = $1, item_error_code = null where id = $2 and user_id = $3`,
        [ITEM_REMOVED, r.credential_id, userId],
      );
    }
    out.push({ connectionId: r.id as string, institution, unlinked, alreadyUnlinked: already });
  }
  return out;
}

export interface EraseResult {
  scope: EraseScope;
  /** Per-table deleted row count — keyed by the backing table name; ZERO-count tables are omitted. */
  deleted: Record<string, number>;
  /** Sum of all per-table counts (the authoritative "how many rows left"). */
  total: number;
  /** One entry per Plaid bank in scope: whether Plaid confirmed that its link is gone. Empty when none. */
  plaid: PlaidUnlinkOutcome[];
}

/** A v4-shaped uuid (the connectors.id form). A non-uuid id is "unknown" (404), never a bad-uuid 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Hard-delete cached domain rows for a scope, always scoped to ctx.userId:
 *   - `connection`: requires `connectionId` (must belong to ctx.userId, else NotFoundError). DELETEs
 *     from EVERY domain table where connection_id = $1 and user_id = $2 — live AND tombstoned rows.
 *   - `sector`: requires `sector` (validated against the REGISTRY). DELETEs from each of the sector's
 *     tables where user_id = $1.
 *   - `all`: DELETEs from every domain table where user_id = $1.
 *
 * Returns per-table counts (non-zero only) + the total. KEEPS the connector/credential rows and the
 * audit log. The route validates a confirmation token BEFORE calling this (the fat-finger guard).
 */
export async function eraseData(
  ctx: AuthContext,
  opts: { scope: EraseScope; connectionId?: string; sector?: string },
): Promise<EraseResult> {
  const deleted: Record<string, number> = {};
  let total = 0;
  // What Plaid answered for each bank in scope (stopPlaidItems), carried to the person.
  let plaid: PlaidUnlinkOutcome[] = [];
  // Whether this erase could have touched finance rows → re-reconcile the synthetic-union after (#34b).
  let touchedFinance = false;

  // The scope as the record of changes sees it — set in each case below, before any row goes.
  let forget: ForgetScope | null = null;

  /**
   * Run one DELETE and fold its rowCount into the result. Table is a frozen REGISTRY identifier. In its
   * own short transaction with the record silenced: the delete itself records nothing, and neither does
   * the `shadowed_by_id … on delete set null` it fires on merged finance rows. The same transaction
   * resets the first load of every connection in scope, so the rows and that fact change together.
   */
  const wipe = async (table: string, where: string, values: unknown[]): Promise<void> => {
    const scope = forget;
    if (!scope) throw new Error("erase: the scope must be set before any row is deleted");
    const res = await withQuietTransaction(pool, async (c) => {
      await resetFirstLoad(c, ctx.userId, scope);
      return c.query(`delete from "${table}" where ${where}`, values);
    });
    const n = res.rowCount ?? 0;
    if (n > 0) deleted[table] = n;
    total += n;
  };

  switch (opts.scope) {
    case "connection": {
      const connectionId = opts.connectionId;
      if (!connectionId) {
        throw new QueryValidationError("connectionId is required for scope 'connection'");
      }
      // Validate the uuid shape up front so a malformed id is a typed 404, not a bad-uuid pg 500.
      if (!UUID_RE.test(connectionId)) {
        throw new NotFoundError(`unknown connectionId '${connectionId}'`);
      }
      // Ownership check: the connection must be THIS user's, else 404 (no cross-user reach / no oracle).
      const owns = await pool.query(`select sector from connectors where id = $1 and user_id = $2`, [
        connectionId,
        ctx.userId,
      ]);
      if (!owns.rows[0]) {
        throw new NotFoundError(`unknown connectionId '${connectionId}'`);
      }
      if ((owns.rows[0].sector as string) === "finance") touchedFinance = true;
      forget = { kind: "connection", connectionId, sector: owns.rows[0].sector as string };
      // Plaid billing safety: stop this Item upstream BEFORE dropping its rows (no-op for non-Plaid).
      plaid = await stopPlaidItems("c.id = $1 and c.user_id = $2", [connectionId, ctx.userId], ctx.userId);
      // The connection's rows live only in its sector's table(s); the rest return 0 (omitted).
      for (const t of allDomainTables()) {
        await wipe(t.table, "connection_id = $1 and user_id = $2", [connectionId, ctx.userId]);
      }
      break;
    }

    case "sector": {
      const sector = opts.sector;
      if (!sector) {
        throw new QueryValidationError("sector is required for scope 'sector'");
      }
      let tables: DomainTableRef[];
      try {
        tables = tablesForSector(sector); // a WHOLE sector name only; throws on anything else ("finance.transactions" too)
      } catch {
        throw new QueryValidationError(`unknown sector: ${sector}`);
      }
      forget = { kind: "sector", sector: tables[0].sector };
      // Plaid billing safety: when erasing the WHOLE finance sector, stop every Plaid Item upstream first. Only a
      // whole sector reaches here (tablesForSector refuses a dotted name), so an erase never unlinks a bank whose
      // rows it does not all delete.
      if (tables[0].sector === "finance") {
        touchedFinance = true;
        plaid = await stopPlaidItems("c.user_id = $1", [ctx.userId], ctx.userId);
      }
      for (const t of tables) {
        await wipe(t.table, "user_id = $1", [ctx.userId]);
      }
      break;
    }

    case "all": {
      touchedFinance = true;
      forget = { kind: "all" };
      // Plaid billing safety: stop every Plaid Item upstream BEFORE wiping all of the user's data.
      plaid = await stopPlaidItems("c.user_id = $1", [ctx.userId], ctx.userId);
      for (const t of allDomainTables()) {
        await wipe(t.table, "user_id = $1", [ctx.userId]);
      }
      break;
    }

    default: {
      // Defensive — the route validates scope via zod, but eraseData stays total on its own.
      throw new QueryValidationError(`unknown erase scope: ${String(opts.scope)}`);
    }
  }

  // Cross-provider finance dedup (#34b): a finance-scoped erase changed the live set, so re-reconcile —
  // the synthetic-union recomputes / drops over the remaining rows and never orphans a synthetic or a
  // shadow pointer (a deleted synthetic auto-nulls its shadows via the shadowed_by_id FK). Best-effort.
  if (touchedFinance) {
    try {
      await reconcileFinance(ctx.userId, { quiet: true });
    } catch {
      // best-effort — erase already removed the rows; the dedup state converges on the next sync.
    }
  }

  // Last, so an entry written by a sync that raced the erase goes too. Not best-effort: an erase that
  // leaves entries behind keeps data the person asked to remove, so a failure here fails the erase
  // (and running it again finishes the job).
  if (forget) await forgetChanges(pool, ctx.userId, forget);

  return { scope: opts.scope, deleted, total, plaid };
}
