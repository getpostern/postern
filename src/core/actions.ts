/**
 * The write surface — parallel to the read primitives, and the reason this is a *gateway*, not a
 * store: whatever the connected credential can do, an agent can do through us (no regression vs a
 * direct connection), plus portability and an audit trail.
 *
 * Permission is DOMAIN-LEVEL: the same `agent_grants.sectors` grant that gates reads gates actions —
 * a granted sector covers read AND act, with no finer per-action/tier/confirmation gating. The grant
 * is resolved once per session into an in-memory set, so the check adds no latency. Audit is ASYNC
 * (off the response hot path); it is detective, not preventive — and is wired at the EDGE, not here.
 *
 * Action speed (the mantra): discovery is served from the cache + static catalog (ms), never a live
 * poll — only the single dispatch is live. invoke_action accepts a deterministic structured selector
 * (area/domain/name) resolved against the cache server-side — "the kitchen light" is one call, no LLM.
 */

import { performance } from "node:perf_hooks";
import type { AuthContext } from "../auth/index.js";
import { assertSector, ALL_SECTORS } from "../auth/index.js";
import type { ActionSpec, ActionResult, ActionStatus, ActionContext } from "../connectors/types.js";
import { getConnector, maskError } from "../sync/index.js";
import { QueryValidationError } from "./query.js";
import { pool } from "../db.js";
import { open } from "../secrets/index.js";
import { timed, emitDuration } from "../obs/duration.js";

/**
 * Narrowing for the dynamic catalog. area/domain/entityId are passed through VERBATIM to
 * connector.listActions (src/connectors/types.ts) — the connector owns their meaning (HA joins them
 * against the cached entity×service catalog). `limit` is a CORE concern and never reaches a
 * connector: a real HA install yields 75-200 specs with full param lists, and shipping the whole
 * catalog to turn on one light is the defect this closes.
 */
export interface ActionFilter {
  area?: string;
  domain?: string;
  entityId?: string;
  /** Cap on returned specs. Default ACTION_LIMIT_DEFAULT, hard cap ACTION_LIMIT_MAX. */
  limit?: number;
}

/**
 * The action catalog. NOT a bare array: an array that was silently trimmed is the same lie as a
 * capped query page reporting itself complete — `truncated` is the honest signal, and the answer to
 * it is a narrower filter, not a bigger limit.
 */
export interface ActionCatalog {
  actions: ActionSpec[];
  /** actions.length — items in THIS response, never a total. */
  count: number;
  /** true when the cap trimmed the catalog: narrow with area/domain/entityId. */
  truncated: boolean;
}

/** Mirrors query()'s default/max so the whole agent surface has ONE cap rule to remember. */
export const ACTION_LIMIT_DEFAULT = 100;
export const ACTION_LIMIT_MAX = 500;

/**
 * The bound on ONE dispatch: how long invoke_action may hold a request open waiting for the source
 * to answer (ADR 0038). A WAIT, never a cancellation — nothing here stops the dispatched action.
 *
 * Where the number comes from, so a future change argues with the evidence rather than taste:
 *   - FLOOR — the slowest witnessed LEGITIMATE action is 19.2s (a `button.press` on a
 *     cloud-connected device, August 2026). Clipping a real result into "unconfirmed" is the regression this must not cause,
 *     so the bound sits well clear of it, not just above it.
 *   - CEILING — the MCP SDK's own per-request default is 60s
 *     (`DEFAULT_REQUEST_TIMEOUT_MSEC`: 60s in the 1.x package and in the 2.x client and server); an answer after the CLIENT has
 *     given up is the same silence as no answer. The witnessed caller gave up somewhere ≤88s.
 *   - So: 19.2s ≪ 45s < 60s. Falsifier: witness a real client cutting a tool call below 45s, or a
 *     legitimate action landing between 45s and 60s, and this number is wrong — move it, with the
 *     new evidence written down here.
 *
 * One global constant, deliberately: no per-action, per-connector or per-user timeout knob exists
 * (ADR 0038 non-goal) — a configurable deadline is how the unbounded hang comes back.
 */
export const ACTION_DISPATCH_WAIT_MS = 45_000;

/** Race token for the bound. A symbol can never collide with a connector's ActionResult. */
const DISPATCH_BOUND = Symbol("action dispatch bound");

/**
 * Cap for an AGENT-SUPPLIED string on a duration line. Both fields that carry one — the action id
 * and the JSON-RPC request id — are unvalidated up to the edge's body cap, so an untruncated line
 * lets one call write megabytes into the container log (ADR 0037's norm: no unbounded
 * attacker-influenced bytes on stderr). Real ids are ~20 chars; 120 keeps every honest one whole.
 */
const LOG_FIELD_MAX = 120;

function forLog(value: string): string {
  return value.length <= LOG_FIELD_MAX ? value : `${value.slice(0, LOG_FIELD_MAX)}…[truncated]`;
}

/**
 * Stamp the tri-state on a connector's own verdict and record it for the duration line. A connector
 * that already said `status` is believed (it knows more than `ok` can carry); otherwise the status
 * is derived — ok:true = completed, ok:false = failed. Core NEVER invents `unconfirmed` here: that
 * is minted only by the bound firing, in `unconfirmedResult`.
 */
function concluded(meta: Record<string, unknown>, result: ActionResult): ActionResult {
  const status: ActionStatus = result.status ?? (result.ok ? "completed" : "failed");
  meta.conclusion = status;
  return result.status === status ? result : { ...result, status };
}

/**
 * The third state, in the agent's own vocabulary. It must be readable as "it is still happening",
 * never as a failure and never as a success — and it must name the way to find out, because the
 * one thing an agent must NOT do is re-invoke a physical action it cannot see the result of.
 *
 * `dispatched` is the connector's `signalDispatched` evidence. With it we can say the action was
 * sent; without it we say only that we could not confirm it was — absence of evidence weakens the
 * claim rather than fabricating one. Both wordings avoid the wire-break phrase "unknown — not
 * retried", which means something else entirely (we cannot tell whether the source ever received it
 * and the socket is gone), and both state plainly that no result/response data was captured — a
 * service that declares response data cannot deliver it through a wait that never saw the answer.
 */
function unconfirmedResult(
  meta: Record<string, unknown>,
  provider: string,
  sector: string,
  dispatched: boolean,
): ActionResult {
  meta.conclusion = "unconfirmed";
  const secs = Math.round(ACTION_DISPATCH_WAIT_MS / 1000);
  const head = dispatched
    ? `dispatched but unconfirmed: sent to ${provider} and still running after ${secs}s.`
    : `unconfirmed: did not conclude within ${secs}s, and reaching ${provider} could not be confirmed.`;
  return {
    ok: false, // no confirmation exists — `status` is what tells this apart from a failure
    status: "unconfirmed",
    detail:
      `${head} It was NOT cancelled and NOT retried, and no result or response data was captured. ` +
      `Re-invoking could act twice — verify with query or fetch_live on the '${sector}' sector instead.`,
  };
}

/**
 * Keep watching a dispatch we already answered "unconfirmed" for. Its job is THE EVIDENCE: one
 * `invokeAction.late` line saying how the call really ended and how long the source actually took —
 * a two-hour hang would print 7,200,000ms — carrying the same `request_id` as the audit row
 * that recorded 'unconfirmed', so the durable trail can be reconciled call-by-call. Without that
 * token two concurrent slow unlocks produce two byte-identical lines and nobody can say which door
 * opened.
 *
 * Attaching the handler ALSO settles the promise's rejection path, but that is belt-and-braces:
 * `Promise.race` above has already attached one, so a late rejection was never going to surface as
 * an unhandled rejection. The line is the reason this function exists.
 *
 * It never touches the response: the agent was answered at the bound and has moved on.
 */
function watchLate(
  running: Promise<ActionResult>,
  meta: Record<string, unknown>,
  startedAt: number,
): void {
  const line = (conclusion: string) =>
    emitDuration("invokeAction.late", { ...meta, conclusion }, performance.now() - startedAt);
  running.then(
    // Read defensively: this is the one function whose whole job is absorbing late-path surprises,
    // and a connector that resolves with something that is not an ActionResult must not throw here.
    // Anything that is not a confirmed ok:true reads as late_failed — no confirmation, no claim.
    (late) => line(isConfirmedOk(late) ? "late_completed" : "late_failed"),
    () => line("late_failed"),
  );
}

/** True only for a well-formed result that says the source confirmed success. */
function isConfirmedOk(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as ActionResult).ok === true;
}

/** The active connection backing a sector for this user: which connector + its credential ref. */
interface SectorConnection {
  connectionId: string;
  provider: string;
  secretRef: string | null;
  userId: string;
}

/**
 * Resolve the active connection for a sector, scoped to ctx.userId. Returns null when the user has
 * no active connector in that sector (the caller surfaces "no connection"). Picks the most recently
 * created when several exist.
 */
async function activeConnection(userId: string, sector: string): Promise<SectorConnection | null> {
  const res = await pool.query(
    `select c.id, c.provider, pc.secret_ref
       from connectors c
       join provider_credentials pc on pc.id = c.credential_id
      where c.user_id = $1 and c.sector = $2 and c.status = 'active'
      order by c.created_at desc
      limit 1`,
    [userId, sector],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    connectionId: row.id as string,
    provider: row.provider as string,
    secretRef: (row.secret_ref ?? null) as string | null,
    userId,
  };
}

/** Build the connector ActionContext for a connection, resolving the token plaintext (never logged). */
async function actionContextFor(conn: SectorConnection): Promise<ActionContext> {
  const secret = conn.secretRef
    ? (await open(conn.secretRef, { userId: conn.userId, provider: conn.provider, purpose: "access" })).toString("utf8")
    : null;
  return { userId: conn.userId, connectionId: conn.connectionId, secretRef: conn.secretRef, secret };
}

/**
 * The dynamic, cache-served catalog across the caller's GRANTED sectors (or one named sector).
 * Delegates to each sector's connector `listActions` (HA: the cached entity×service join); a
 * connector without `listActions` contributes its static `actions`. Served from cache — no live call.
 *
 * `filter` narrows at the connector (area/domain/entityId) and caps in core (limit); the result is an
 * ActionCatalog so a trimmed catalog says so instead of passing itself off as the whole surface.
 */
export async function listActions(
  ctx: AuthContext,
  sector?: string,
  filter?: ActionFilter,
): Promise<ActionCatalog> {
  // Instrumented like the reads (ADR 0018): the catalog build joins the cached entity×service
  // surface, so "list_actions was slow" needs a server-side answer too. `count`/`truncated` are
  // stamped post-build — a truncated catalog is exactly the case an operator wants to see.
  const meta: Record<string, unknown> = { sector: sector ?? null, count: 0, truncated: false };
  return timed("listActions", meta, () => buildActionCatalog(ctx, sector, filter, meta));
}

async function buildActionCatalog(
  ctx: AuthContext,
  sector: string | undefined,
  filter: ActionFilter | undefined,
  meta: Record<string, unknown>,
): Promise<ActionCatalog> {
  // Which sectors to enumerate: the named one (grant-checked) or every granted sector.
  let sectors: string[];
  if (sector) {
    assertSector(ctx, sector); // denies an ungranted sector BEFORE any work
    sectors = [sector];
  } else {
    sectors = ALL_SECTORS.filter((s) => ctx.grantedSectors.has(s));
  }

  // Validated up front (before any connection lookup) and NOT silently coerced: a Math.floor here
  // would answer a different question than the agent asked.
  if (filter?.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 1)) {
    throw new QueryValidationError(`limit must be an integer >= 1 (capped at ${ACTION_LIMIT_MAX})`);
  }
  // Only the connector-meaningful keys cross the seam — `limit` is a core cap and would be ignored
  // by buildCatalog, silently vanishing.
  const connectorFilter =
    filter && (filter.area !== undefined || filter.domain !== undefined || filter.entityId !== undefined)
      ? { area: filter.area, domain: filter.domain, entityId: filter.entityId }
      : undefined;

  const out: ActionSpec[] = [];
  for (const s of sectors) {
    const conn = await activeConnection(ctx.userId, s);
    if (!conn) continue;
    const connector = getConnector(conn.provider);
    if (!connector) continue;
    if (connector.listActions) {
      const actionCtx = await actionContextFor(conn);
      out.push(...(await connector.listActions(actionCtx, connectorFilter)));
    } else {
      // Static-catalog connector: its declared actions (read-only connectors contribute none).
      // Not filtered on HA-shaped keys — those arrays are empty or tiny and carry no area/domain.
      out.push(...connector.actions);
    }
  }

  // The cap lives in CORE, not the adapter ("everything else is an adapter over core"). Truncation
  // cuts an id-sorted list, so it can drop a whole trailing domain — which is why the honest answer
  // is truncated:true plus a description that teaches domain/area, not a bigger default.
  const cap = Math.min(filter?.limit ?? ACTION_LIMIT_DEFAULT, ACTION_LIMIT_MAX);
  const catalog: ActionCatalog = {
    actions: out.slice(0, cap),
    count: Math.min(out.length, cap),
    truncated: out.length > cap,
  };
  meta.count = catalog.count;
  meta.truncated = catalog.truncated;
  return catalog;
}

/**
 * Dispatch ONE action. Grant-check the action's sector, resolve the active connector + its token,
 * and delegate to connector.execute(actionId, params, ctx). The connector owns selector resolution,
 * the single live dispatch (no retry), and the async targeted re-sync. Audit is the edge's job.
 *
 * BOUNDED, and honest about it (ADR 0038). `execute` used to be awaited with no deadline anywhere in
 * the chain, so a source that answers only on COMPLETION — Home Assistant answers `call_service`
 * when the service finishes — could hold one MCP request open indefinitely (witnessed: more than two hours). The
 * wait is now raced against ACTION_DISPATCH_WAIT_MS and the answer is a tri-state:
 *   completed   — the source's own result, byte-identical to before, at the source's own speed;
 *   failed      — the connector said no, threw, or nothing was dispatched at all;
 *   unconfirmed — the bound fired first. The action is still running; we stopped WAITING, and the
 *                 late result is watched, logged and discarded (`watchLate`), never re-delivered.
 * Nothing here cancels, retries or re-sends anything: the device keeps working, and the connector's
 * own post-action re-sync still lands whenever the source finally answers.
 *
 * `opts.requestId` is the caller's correlation token — the MCP edge threads the SAME id it records
 * on the audit row, so the stderr evidence (including a late line that lands hours later) can be
 * reconciled against the durable trail call-by-call. Callers that have none omit it.
 */
export async function invokeAction(
  ctx: AuthContext,
  actionId: string,
  params: Record<string, unknown>,
  opts?: { requestId?: string | null },
): Promise<ActionResult> {
  // actionId is sector-namespaced ("home.<domain>.<service>"); its sector gates the call.
  // Denial happens BEFORE the timed() wrapper: a denied call is the audit trail's business (it
  // never reached a connector), and it must not be timed as if it were work.
  assertSector(ctx, actionId);
  const sector = actionId.split(".")[0];

  // `action` is the action id only — never `params`, which can carry a service token (audit()
  // redacts those; this line has no redactor and must not need one). Both agent-supplied fields are
  // length-capped. `conclusion` is stamped by whichever path answers, so the line always says how
  // the call ended.
  const meta: Record<string, unknown> = {
    sector,
    action: forLog(actionId),
    provider: null,
    request_id: opts?.requestId == null ? null : forLog(opts.requestId),
    conclusion: "failed",
  };
  return timed("invokeAction", meta, async () => {
    const conn = await activeConnection(ctx.userId, sector);
    if (!conn) {
      return concluded(meta, { ok: false, detail: `no active connection for sector '${sector}'` });
    }
    meta.provider = conn.provider;

    const connector = getConnector(conn.provider);
    if (!connector) {
      return concluded(meta, { ok: false, detail: `no connector registered for ${conn.provider}` });
    }

    const actionCtx = await actionContextFor(conn);
    // Set ONLY here (not on the listActions context): a dispatch signal is meaningless for a
    // catalog read. The flag is this closure's alone, so a late call cannot cross calls.
    let dispatched = false;
    actionCtx.signalDispatched = () => {
      dispatched = true;
    };

    const startedAt = performance.now();
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<typeof DISPATCH_BOUND>((resolve) => {
      timer = setTimeout(() => resolve(DISPATCH_BOUND), ACTION_DISPATCH_WAIT_MS);
    });
    try {
      // Promise.resolve() so a connector that throws SYNCHRONOUSLY lands in the same catch as one
      // that returns a rejecting promise.
      const running = Promise.resolve(connector.execute(actionId, params, actionCtx));
      // The race bounds the WAIT. `running` is untouched by the outcome — it is neither aborted nor
      // detached: whichever way this settles, the dispatch owns its own lifetime.
      const settled = await Promise.race([running, bound]);
      if (settled !== DISPATCH_BOUND) return concluded(meta, settled);

      // A SNAPSHOT of the identifying fields, not `meta` itself: `meta` is still owned by the
      // in-flight timed() line and is about to be stamped with this call's conclusion.
      watchLate(
        running,
        {
          sector,
          action: meta.action,
          provider: conn.provider,
          request_id: meta.request_id,
        },
        startedAt,
      );
      return unconfirmedResult(meta, conn.provider, sector, dispatched);
    } catch (err) {
      // A THROWING execute is not exotic: every read-only connector throws by design (plaid,
      // google, whoop, apple, icloud-*, …), so any agent with a read-only sector granted reaches
      // this line by asking for an action that sector does not have. Left to propagate it skipped
      // the clearTimeout below — one armed 45s timer per call, on an edge with no rate limit — and
      // answered with neither a `status` nor a duration line, breaking two contracts this unit
      // just made. It is a FAILED conclusion, said in the tri-state's own vocabulary.
      //
      // maskError is the repo's established gate for connector-authored text crossing to an agent
      // (it strips URL userinfo + token-shaped query params and caps the length), because `detail`
      // is agent-visible and a connector's message is only secret-free by convention.
      return concluded(meta, {
        ok: false,
        detail: maskError(err instanceof Error ? err.message : String(err)),
      });
    } finally {
      // ALWAYS: the throw path used to skip this. A live 45s timer is ref'd — it holds the event
      // loop open and, at any call rate, accumulates.
      if (timer) clearTimeout(timer);
    }
  });
}
