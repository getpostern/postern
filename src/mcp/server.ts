import { McpServer, ProtocolError, ProtocolErrorCode, type ServerCapabilities, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { packageVersion } from "../local/version.js";
import { getSchema } from "../core/schema.js";
import { query } from "../core/query.js";
import { describeContext, getRecord, fetchLive } from "../core/context.js";
import { listActions, invokeAction, ACTION_DISPATCH_WAIT_MS } from "../core/actions.js";
import { getChanges, changesAuditSector, CHANGE_KINDS } from "../core/changes.js";
import { CHANGE_BOUNDS } from "../changes/bounds.js";
import { AccessDenied, sectorOf, type AuthContext } from "../auth/index.js";
import { errorDetail, InternalCallError, isCallerError, logInternalError } from "../core/errors.js";
import { eventsExtension, SILENCE_SENTENCE, type EventsDeps } from "./events.js";

/**
 * Resolve *who is asking* for a given tool call. The package hands the handler its context
 * (`ServerContext`: `sessionId` on an HTTP session, `mcpReq.id` = the JSON-RPC id); the resolver maps
 * it to the session's cached AuthContext. stdio injects `() => resolveLocal()` (the operator); HTTP
 * injects the bearer-session resolver.
 *
 * TYPED, on purpose. The 1.x package handed over an `extra` object that this file read through a cast
 * from `unknown`, so when the 2.x package moved its fields (`requestId` became `mcpReq.id`) the compiler
 * said nothing and the failure would have surfaced at run time as "access denied" or a missing audit
 * id. Against the package's own type, a field that moves again fails `npm run typecheck`.
 */
export type CtxResolver = (ctx: ServerContext) => Promise<AuthContext>;

/** One audit line, fired at the edge for every tool call (allow + outcome, or deny). Fire-and-forget. */
export type EdgeAudit = (e: {
  userId: string | null;
  agentId: string | null;
  tool:
    | "describe_context"
    | "get_schema"
    | "query"
    | "get_record"
    | "get_changes"
    | "fetch_live"
    | "list_actions"
    | "invoke_action"
    | "initialize" // session-init denials at the HTTP edge (mcp-auth-bridge; throttled there)
    | "mcp_request" // stateless-edge (2026-07-28) bearer denials: no initialize exists there (throttled)
    | "events_poll" // an Events poll (events.ts): audited like a get_changes call
    | "events_stream" // an Events stream: its open and its end (events.ts)
    | "events_subscribe" // a webhook subscription saved or refreshed (events.ts, src/wake/)
    | "events_unsubscribe";
  sector?: string | null;
  decision: "allow" | "deny";
  denyReason?: string | null;
  /** The (raw) tool params for forensic attribution — redacted + size-capped centrally in audit(). */
  args?: unknown;
  resultCount?: number | null;
  /**
   * Actions record how the dispatch concluded; reads record 'ok'. `unconfirmed` (ADR 0038) is the
   * bounded wait firing while the source was still working — NOT a failure, and deliberately not
   * folded into 'ok' either: an audit that cannot tell "confirmed done" from "still running when we
   * answered" is blind to exactly the case the operator would go looking for.
   */
  outcome?: "ok" | "error" | "unconfirmed" | null;
  requestId?: string | null;
}) => void;

type EdgeTool = Parameters<EdgeAudit>[0]["tool"];

interface ServerDeps {
  resolveCtx: CtxResolver;
  audit: EdgeAudit;
}

/**
 * Wrap a tool result as the MCP text block every tool returns.
 *
 * Serialized COMPACT, deliberately. The reader is a model that parses JSON, so indentation buys it
 * nothing and costs twice over: the whitespace is re-escaped into the JSON-RPC envelope, so every
 * indent byte crosses the Funnel WAN hop carried inside a string, and it lands in the agent's
 * context window as tokens the model then has to pay for on every turn that quotes the result.
 * Measured on a 500-row finance.transaction page: 22% of the payload was indentation
 * (docs/specs/notes/perf-audit-2026-08-14.md, findings hot-2 / live-3).
 *
 * This is a serialization choice, not a contract change — the PARSED shape is identical, and format
 * is invisible to a JSON parser. Nothing on the agent side may depend on the whitespace.
 */
function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** The JSON-RPC id of the call: chosen by the client, so it is a correlation token, never unique. */
function requestIdOf(ctx: ServerContext): string | null {
  const id = ctx.mcpReq.id;
  return id == null ? null : String(id);
}

/**
 * The audit-at-the-edge wrapper. Resolve the session's ctx (once-per-session is enforced by the
 * resolver), run the core fn with that ctx, then fire ONE audit line — never awaited, off the
 * response path. On AccessDenied: audit `deny` (denyReason = error message) then rethrow so the SDK
 * returns the error to the agent; the bearer is never part of any audit field. Any other throw: audit
 * `error` with the detail, then rethrow a caller's error as it is and everything else as the fixed
 * internal sentence (src/core/errors.ts, the closed list).
 *
 * `meta` carries the dims known UP FRONT (before `fn` runs): the call's `sector` and raw `args`. A
 * throw skips `fn`'s return, so these must come from `meta` for the error/deny branches to record
 * them — that's what closes #10 (an errored read used to log sector=NULL) and feeds #9 (`args` on
 * every branch, including deny). `fn` still returns `{ result, sector?, resultCount?, outcome? }` for
 * the success line: `outcome` threads a connector-reported failure (ActionResult.ok:false); reads
 * omit it and keep recording 'ok'. `args` is passed RAW — redaction is central in audit().
 *
 * `fn` also receives the requestId — THE SAME value this wrapper writes to the audit row, computed
 * once here so the two can never disagree. Only invoke_action reads it: it threads the token into
 * core, so the action's stderr evidence (including a `.late` line that lands hours after the row)
 * reconciles against that row instead of being one of N indistinguishable lines. Reads ignore it.
 */
async function withEdge<T>(
  deps: ServerDeps,
  tool: EdgeTool,
  extra: ServerContext,
  meta: { sector?: string | null; args?: unknown },
  fn: (
    ctx: AuthContext,
    requestId: string | null,
  ) => Promise<{
    result: T;
    sector?: string | null;
    resultCount?: number | null;
    outcome?: "ok" | "error" | "unconfirmed";
  }>,
): Promise<T> {
  const requestId = requestIdOf(extra);
  let ctx: AuthContext | undefined;
  try {
    ctx = await deps.resolveCtx(extra);
    const { result, sector, resultCount, outcome } = await fn(ctx, requestId);
    deps.audit({
      userId: ctx.userId,
      agentId: ctx.agentId,
      tool,
      sector: sector ?? null,
      decision: "allow",
      args: meta.args,
      resultCount: resultCount ?? null,
      outcome: outcome ?? "ok",
      requestId,
    });
    return result;
  } catch (e) {
    if (e instanceof AccessDenied) {
      // `reason` (credential vocabulary: unknown agent/revoked/expired) feeds denyReason and is
      // NEVER written into the sector column — sector stays a sector (mcp-auth-bridge deconflation).
      deps.audit({
        userId: ctx?.userId ?? null,
        agentId: ctx?.agentId ?? null,
        tool,
        sector: e.sector ?? meta.sector ?? null,
        decision: "deny",
        denyReason: e.reason ?? e.message,
        args: meta.args,
        requestId,
      });
    } else {
      // #10: record the up-front sector (the core fn never returned it) so an errored read is
      // attributable instead of sector=NULL; #9: carry the raw args here too. The error's detail rides
      // in denyReason (as the REST mirror records it): the audit row is where an operator looks for it.
      deps.audit({
        userId: ctx?.userId ?? null,
        agentId: ctx?.agentId ?? null,
        tool,
        sector: meta.sector ?? null,
        decision: "allow",
        outcome: "error",
        denyReason: errorDetail(e),
        args: meta.args,
        requestId,
      });
    }
    // The closed list (src/core/errors.ts): a caller's error reaches the agent with its text, as the
    // package answers a thrown handler error (a tool result marked isError). Anything else reaches it as
    // one fixed sentence; its detail goes to stderr, tied to the call by the audit row's request id.
    if (isCallerError(e)) throw e;
    logInternalError("mcp", tool, requestId, e);
    throw new InternalCallError(e);
  }
}

/**
 * The server's self-introduction, delivered once in the `initialize` result and resident in the
 * agent's context for the whole session. Everything universal belongs HERE or in a tool description,
 * never repeated per object: static text costs zero response tokens, a repeated per-row fact costs
 * them on every call. Exported ONLY so a test can assert its content.
 */
export const POSTERN_INSTRUCTIONS =
  "Postern is this person's personal context gateway: one authenticated surface over the sectors of their life " +
  "(finance, health, mail, contacts, calendar, home). Reads are served from a local cache in milliseconds; " +
  "`fetch_live` is the only path that touches a source at read time. Start with `describe_context` (what you are " +
  "granted, and each connection's freshness), then `get_schema` for the object you want — read its `notes` and " +
  "`fieldDocs` before composing any filter or aggregate; they carry sign conventions and unit traps that the types " +
  "do not. `query` reads ONE sector: there are no cross-sector joins, so fan out and correlate yourself. Responses " +
  "are capped — `has_more: true` means you are looking at a page, not an answer. `get_changes` answers \"what changed " +
  "since I last looked\": keep its `cursor` between calls. `list_actions` / `invoke_action` " +
  "act on a source; a granted sector covers both reading and acting. Never assume a field's meaning from its name.";

/**
 * get_changes' description: what makes an agent use the read well. Exported ONLY so a test can assert it.
 * The numbers come from CHANGE_BOUNDS, never restated.
 */
export const GET_CHANGES_DESCRIPTION =
  "What changed in the data Postern holds, since a position you keep. A change is one record that `appeared`, " +
  "`changed` (`fields` holds {field: [before, after]}), was `removed` at the source, `returned` after a removal, or " +
  "was `replaced` (now served under another id; `fields.id` is [old, new]). A `replaced` whose `fields` hold only " +
  "`id` is a change of id only (two banks' copies of one charge were joined), not news from the bank. Each carries a `change_id` that never changes and is never reused, " +
  "and `object` + `record_id` to use with get_record. Postern keeps no state for you: call with no cursor to start " +
  "from now (no changes yet, and a `cursor`), or with `since` (an ISO time with a zone, in the past) to start from a " +
  "time; then pass the `cursor` of each answer to the next call (a start can repeat changes from just before it). " +
  "A cursor follows the `sectors` and `kinds` it was made with. Under a cursor, leave them out to keep them, or name " +
  "fewer to narrow it (the next cursor follows what you asked); naming more is refused, because it would skip " +
  "changes: start another cursor for a wider question. If a sector is taken away, the cursor goes on with the " +
  "sectors still granted. " +
  "`has_more: true` = call again now: a full page came, or, with `kinds`, a stretch with few matches was looked at " +
  "and the cursor moved past it. Under a filter, an empty page with `has_more: true` is normal: call again with " +
  "the new cursor. `held_back: true` = newer changes wait behind a write that is still running: wait " +
  "some seconds, do not call again at once; `held_since` says since when, and a `message` says when that is too long " +
  "to be a sync. While changes are held back, a start from now begins before the open write, so it can repeat " +
  "changes from before the start. " +
  "`status: too_old` = for the sectors in `too_old` some changes after your cursor are no longer held (the record " +
  `keeps ${CHANGE_BOUNDS.maxAgeDays} days and at most ${CHANGE_BOUNDS.maxEntriesPerSector} changes per sector): ` +
  "read their current state with query, then keep following the cursor (it is said once per cursor). " +
  "`status: reset` = the cursor is not one this store gave you (the store was restored from a backup, or the " +
  "cursor was changed): read the current state, then continue from the new cursor. A cursor is opaque: pass it " +
  "back exactly as you got it. " +
  "`object` (one key, such as finance.transaction) with `where` in query's grammar gives only the changes of records " +
  "that satisfy it as they are now (a removed one as it was last served; a removal that can no longer be checked is " +
  "told); a cursor made so binds them: pass the same. Conditions take exact values: a JSON number, a JSON boolean, " +
  "an ISO 8601 time with a zone, text with no NUL. A record that leaves the condition is not told, so a condition on " +
  "a state misses the change back: to hear both directions, name the record (such as `entity_id`), not its state. " +
  "`appeared` and `removed` carry identity only; `includeCurrent: true` adds each record's current values as query " +
  "serves them (null = query no longer serves it). In mail, `removed` means no longer in the folders Postern syncs: " +
  "archived and deleted look the same. In finance, a bank that gives old transactions new ids looks like removals " +
  "and appearances. Changes to Gmail labels and stars are not recorded. Postern sees a change " +
  "when it syncs, so a change undone between two syncs is never seen. " +
  SILENCE_SENTENCE;

/**
 * Tool inputs are published to agents as JSON Schema, and that document is part of the product: it is
 * all a harness knows about a call before it makes one. zod 4 changed what it prints, so both helpers
 * pin the published form. Neither changes what is accepted.
 *
 * `closed` keeps `additionalProperties: false`. An unknown argument is dropped, not refused, so this
 * line is the agent's only warning that `filter` is not `where`.
 * `freeform` is an open map. `z.record` would also print `propertyNames`, which some harnesses do not
 * accept in a tool schema.
 */
const closed = <S extends z.ZodRawShape>(shape: S) => z.object(shape).meta({ additionalProperties: false });
const freeform = () => z.looseObject({});

/**
 * The eight tools' input schemas, built ONCE for the process and shared by every server instance — the
 * stateless edge builds one instance per request, and rebuilding these zod objects was most of its
 * per-request cost. Sharing is safe because nothing per caller ever rides on them: a zod schema is an
 * immutable value that the package only reads (to validate a call's arguments, which it returns as a new
 * value, and to convert to the published JSON Schema); a caller's arguments, identity or results are never
 * written to it. The keys are also the tool names, in their published order.
 */
const INPUT_SCHEMAS = {
  describe_context: closed({}),
  get_schema: closed({ sector: z.string().optional() }),
  query: closed({
    sector: z.string(),
    where: freeform().optional(),
    select: z.array(z.string()).optional(),
    limit: z.number().int().positive().optional(),
    offset: z.number().int().min(0).optional(),
    orderBy: z
      .array(closed({ field: z.string(), dir: z.enum(["asc", "desc"]).optional() }))
      .optional(),
    aggregate: closed({
      fn: z.enum(["count", "sum", "avg", "min", "max"]),
      field: z.string().optional(),
      groupBy: z.array(z.string()).optional(),
    }).optional(),
    includeShadowed: z.boolean().optional(),
  }),
  get_record: closed({ sector: z.string(), id: z.string() }),
  get_changes: closed({
    cursor: z.string().nullable().optional(),
    since: z.string().optional(),
    sectors: z.array(z.string()).optional(),
    kinds: z.array(z.enum(CHANGE_KINDS)).optional(),
    limit: z.number().int().positive().optional(),
    includeCurrent: z.boolean().optional(),
    object: z.string().optional(),
    where: freeform().optional(),
  }),
  fetch_live: closed({ sector: z.string(), id: z.string().optional() }),
  list_actions: closed({
    sector: z.string().optional(),
    area: z.string().optional(),
    domain: z.string().optional(),
    entity_id: z.string().optional(),
    limit: z.number().int().positive().optional(),
  }),
  invoke_action: closed({ action_id: z.string(), params: freeform().optional() }),
};
const TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(INPUT_SCHEMAS));

/**
 * The requests this server answers on the legacy session edge. A request among them that asks for
 * task-augmented execution (the 2025-11-25 `params.task`) is refused, and nothing runs.
 *
 * Why refuse: the protocol makes task augmentation "subject to capability negotiation — receivers MUST
 * declare support" (the 2025-11-25 schema in the 1.x package, `spec.types.d.ts:44-45`), and Postern
 * declares no `tasks` capability; it says nothing about what an undeclared receiver does with one. The
 * 1.x package refused every such request with -32603 and the text below; the 2.x package ignores the
 * field and runs the call — which for `invoke_action` would ACT while the client waits for a task it
 * will never get. So the 1.x answer is kept, byte for byte, through the package's documented request
 * middleware (`server.use`), which wraps the package's handler and never replaces it.
 */
const TASK_REFUSED_METHODS = ["initialize", "ping", "tools/list", "tools/call"] as const;

/**
 * The MCP adapter: tools map 1:1 onto the core functions. No business logic lives here — the only
 * additions are (1) the injected ctx-resolver, so `ctx` comes from the session (operator over stdio,
 * bearer→grants over HTTP) instead of a hardcoded resolveLocal(), and (2) the audit-at-the-edge
 * wrapper, so every tool call is logged (allow/deny/outcome).
 */
export function buildServer(deps: {
  resolveCtx: CtxResolver;
  audit: EdgeAudit;
  /**
   * Which protocol era this instance serves. `modern` (2026-07-28) instances advertise
   * `tools.listChanged: false`: Postern's tool list never changes, so they offer no standing
   * notification stream, and a `subscriptions/listen` is acknowledged and closed at once (ADR 0045,
   * decision 7) — an open stream would be state per client, and would outlive a revoke. Legacy
   * instances keep exactly what they advertised before (`listChanged: true`). Default: legacy.
   */
  era?: "legacy" | "modern";
  /**
   * The edge that serves this instance, for the Events streams it holds: the edge's shutdown ends them
   * (events.ts `endStreams`). Absent: a stream ends with its client, its key or the process.
   */
  streamOwner?: object;
  /** The flow of a held answer, for the Events streams' check that their client still reads (http.ts). */
  flowOf?: EventsDeps["flowOf"];
}): McpServer {
  // `name` is the wire identity an MCP client displays (serverInfo in the initialize result). It is
  // display-only — clients key their config by a user-chosen alias — so this is the ONE place the
  // pre-Postern codename had to go; package.json, the export manifest and the log prefixes stay.
  const server = new McpServer(
    { name: "postern", version: packageVersion() },
    deps.era === "modern"
      ? {
          instructions: POSTERN_INSTRUCTIONS,
          // Events (ADR 0046) on the modern era only. The extension is advertised under `extensions` by the
          // package; the top-level `events` key is for deployed clients that read only that one (design note
          // section 7). Neither may appear on a legacy `initialize`: the extension does not exist there.
          capabilities: { tools: { listChanged: false }, events: {} } as ServerCapabilities,
          extensions: [eventsExtension({ resolveCtx: deps.resolveCtx, audit: deps.audit, streamOwner: deps.streamOwner, flowOf: deps.flowOf })],
        }
      : { instructions: POSTERN_INSTRUCTIONS },
  );
  // A tool name that is not one of the eight — `__proto__` and `constructor` included, which the package
  // looks up on a plain object and would answer "disabled" — gets the package's own unknown-tool answer.
  server.server.use("tools/call", (request, ctx, next) => {
    const name = request.params?.name;
    if (typeof name === "string" && !TOOL_NAMES.has(name)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found`);
    }
    return next(request, ctx);
  });
  for (const method of TASK_REFUSED_METHODS) {
    server.server.use(method, (request, ctx, next) => {
      if (request.params !== undefined && "task" in request.params) {
        throw new ProtocolError(ProtocolErrorCode.InternalError, `Server does not support task creation (required for ${method})`);
      }
      return next(request, ctx);
    });
  }

  server.registerTool(
    "describe_context",
    {
      description:
        "What you can reach. `sectors` is the list of sectors you are GRANTED — a granted sector may have NO connection at all, so always check `connections` before concluding a source exists. Each connection carries `connection_id` (use it to name the source to the user), a best-effort `label` naming what it reaches (the institution, or the account email; null when unknown — a finance connection whose accounts span several institutions lists EVERY one, count first, e.g. '3 institutions: Alpha Bank; Beta Brokerage; Gamma Card', so read the whole label before concluding an institution is not connected), its sync mode (push|poll|on_demand) and a server-derived freshness tuple {state, last_heard_at, next_expected_at, stream_state, error, unreadable}. state is ok|syncing|stale|unreachable|error|paused|disconnected|never_synced — trust it over raw timestamps: 'syncing' with no error is a first load in progress, and with an error it is a run that failed in passing or did not finish, which Postern tries again by itself; 'unreachable' means a push stream is down/retrying (the cache is aging even though the connection looks active); 'stale' means past the mode's expectation, and with an error it has gone too long without a complete run; 'error' means the last run failed and Postern could not tell it was passing. alarm is true when the connection is loud (state error or unreachable, or stale with an error: it has stopped delivering) and false when it is calm. error is null, or {message, since, retrying, needs_person, link_gone?}: message says why, since is when it began (for failed runs, the first failure in a row); retrying is true when an attempt failed and Postern tries again by itself; needs_person is true when Postern knows that only the person can fix it (the source refused the sign-in, the failure is one the person must fix, such as an API to enable or an app to set up, or nothing in Postern retries the connection); link_gone is present, and true, only when the source no longer holds the connection's link (a bank link removed at Plaid when its data was erased): nothing renews it, so never suggest reconnecting it; the person adds the source again, as a new connection. THE RULE for asking the person, stated once for every Postern text: ask them to act only when health_word is 'needs_person'. On a connection the person has not paused, it is so whenever error.needs_person is true or health.status is 'action_required', 'dead' or 'removed', and those fields say what the person must do (reconnect, re-approve, relink, add the source again, or do what message says). When health_word is null, error.needs_person decides. Otherwise Postern does not know that the person must act, so do not tell them they must; if alarm is true, tell them the source has not synced since that time (since, or last_heard_at) and that a new sign-in may be needed. unreadable is null, or {count, message}: that many entries in the source could not be read (each keeps what was read before, or is missing if it was never read); everything else in the connection is read as its state says, so tell the user that count when an answer may depend on a missing entry. Non-active connections (error/syncing/paused) ARE listed so a broken source is visible instead of vanishing; only revoked ones are omitted. Use mode + freshness to decide cache-vs-fetch_live: a push connection with state 'ok' is already live (skip fetch_live); poll/on_demand connections go stale between syncs. Plaid connections also carry health {status: ok|action_required|transient|dead|removed, consentExpiresAt, holdings?}: status='action_required' means the bank link is broken and the cache is stale even though last_synced_at advanced, 'dead' means the link will not recover by itself, and 'removed' means Postern removed the link at Plaid and Plaid confirmed, so the bank must be added again (the rule above applies to all three); holdings is present only when the link lists an investment account: {investment_accounts, read, message}, and read=false means those accounts are listed with their balances but without their positions (Postern does not read holdings through Plaid; message says what reads them) — a fact, not a fault, so never call that source broken for it; non-Plaid connections carry health: null. history_loading: true while the record of changes (get_changes) treats what the connection brings in as history, not news: its first load is not over, or the source said more of its history is coming. health_word sums the connection's health up in one word, decided by one rule from the freshness tuple and the bank's standing: delivering (its data arrives; also a first load, a run in progress, a fault that has not yet lasted), quiet (a source that sends when it wants has sent nothing for two days, which is not a fault), stopped (no new data arrives, and Postern keeps trying), needs_person (the person must act: sign in again, renew a bank's consent, relink), or paused (the person paused it); null only when the freshness could not be derived; where your client can, ask for the event connections.health to be told when this word changes.",
      inputSchema: INPUT_SCHEMAS.describe_context,
    },
    async (_args, extra) =>
      // describe_context takes no params → no args to record (#9).
      withEdge(deps, "describe_context", extra, {}, async (ctx) => {
        const result = await describeContext(ctx);
        return { result: text(result), resultCount: result.sectors.length };
      }),
  );

  server.registerTool(
    "get_schema",
    {
      description:
        "The queryable objects and fields per sector — the contract query() validates against. " +
        "Each object carries `notes` and each field may carry a `fieldDocs` entry: authored semantics you MUST read before filtering or aggregating, because they state the sign conventions, enums and unit traps the types cannot. " +
        "Rules that hold everywhere, so they are stated once here instead of per field: `id` is the Postern row uuid (use it with get_record / fetch_live) while `source_object_id` is the provider's own id; timestamps are ISO-8601 UTC; sum/avg/min/max return precision-safe decimal STRINGS and count returns a number; rows the source deleted are excluded from query but still readable via get_record; `raw` is the untouched provider payload and may use different names, units and SIGNS than the normalized columns.",
      inputSchema: INPUT_SCHEMAS.get_schema,
    },
    async ({ sector }, extra) =>
      withEdge(deps, "get_schema", extra, { sector: sector ?? null, args: { sector } }, async (ctx) => {
        // An agent's view = its grants: keep only REGISTRY keys whose sector is granted.
        const full = getSchema(sector);
        const filtered = Object.fromEntries(
          Object.entries(full).filter(([key]) => ctx.grantedSectors.has(sectorOf(key))),
        );
        return { result: text(filtered), sector: sector ?? null, resultCount: Object.keys(filtered).length };
      }),
  );

  server.registerTool(
    "query",
    {
      description:
        "Structured read over ONE sector, served from the cache. Fields are validated against the published schema and results are capped at 500. No cross-sector joins — fan out and correlate on the agent side. " +
        "select narrows the projected columns (default = all flat fields). It MAY also include a sector's jsonb columns — `raw` on every sector, plus `attendees` (calendar) / `attributes` (home) — to read a row AND its raw detail in ONE call instead of a get_record follow-up. Projection only: jsonb stays non-filterable, so where/orderBy/aggregate/groupBy accept flat fields only. raw is opt-in (omitted by default to keep payloads lean). " +
        "where: {field: value} matches equality; {field: null} (or {eq: null}) matches IS NULL; per-field operators are eq, neq, gt, gte, lt, lte, in, contains. " +
        "neq is null-INCLUSIVE (rows where the field is null DO match neq: 'X'); {neq: null} = IS NOT NULL. in takes up to 200 scalars ([] matches nothing). contains is case-insensitive substring match, text fields only. " +
        "Rows are ordered primaryTime desc with id asc as the tiebreak by default; override with orderBy ([{field, dir: 'asc'|'desc'}]). Ordering is deterministic within a snapshot, but offset pages may shift as sync lands rows — deep paging is unsupported (offset caps at 5000), narrow with where instead. " +
        "aggregate ({fn: count|sum|avg|min|max, field?, groupBy?}) computes server-side over the filtered rows and returns {aggregate, count, groups: [{group, value}]} — groups ordered by value desc, limit caps the group count (default 100). count needs no field and returns a JSON number; sum/avg/min/max need a numeric field and return precision-safe decimal STRINGS. aggregate cannot be combined with select, orderBy, or offset. " +
        "Money is SIGNED and negative means money OUT: to total spending filter amount < 0 and negate the sum — a plain sum(amount) nets income against spending and is the most common wrong answer here; get_schema's fieldDocs carry the per-field rule. " +
        "has_more: true means the cap trimmed this result — narrow with where or page with offset; count is what THIS response holds, never a total, so prefer aggregate: {fn: 'count'} over counting a returned page. " +
        "includeShadowed (finance sectors only) is the dedup drill-through: cross-provider duplicates are normally served as ONE merged winner row with the underlying provider rows hidden; includeShadowed: true reveals those pristine provider rows too, with read-only linkage columns appended per row (shadowed_by_id — null on served winners, set on hidden duplicates — plus dedup_group_id on accounts/holdings) so winner and members can be tied together. Aggregates with includeShadowed include the shadowed duplicates (totals may double-count — by design, it is a drill). On a non-finance sector the param is a 400.",
      inputSchema: INPUT_SCHEMAS.query,
    },
    async (args, extra) =>
      // #10: sector is known up front (a required param) → recorded even if query() throws. #9: the
      // whole DSL is the args.
      withEdge(deps, "query", extra, { sector: args.sector, args }, async (ctx) => {
        const result = await query(ctx, args);
        return { result: text(result), sector: args.sector, resultCount: result.count ?? null };
      }),
  );

  server.registerTool(
    "get_record",
    {
      description:
        "Fetch one raw source record by id (drill past the normalized view). A non-null `deleted_at` means the source has removed this object; the row is retained for drill-down but excluded from query(). " +
        "Multi-object sectors require the full dotted key — finance.transaction, not finance. `id` is the Postern row uuid: an id that is not one returns null rather than an error.",
      inputSchema: INPUT_SCHEMAS.get_record,
    },
    async ({ sector, id }, extra) =>
      withEdge(deps, "get_record", extra, { sector, args: { sector, id } }, async (ctx) => {
        const result = await getRecord(ctx, sector, id);
        return { result: text(result), sector, resultCount: result == null ? 0 : 1 };
      }),
  );

  server.registerTool(
    "get_changes",
    {
      description: GET_CHANGES_DESCRIPTION,
      inputSchema: INPUT_SCHEMAS.get_changes,
    },
    async (args, extra) =>
      withEdge(deps, "get_changes", extra, { sector: changesAuditSector(args), args }, async (ctx) => {
        const result = await getChanges(ctx, args);
        return { result: text(result), sector: changesAuditSector(args), resultCount: result.count };
      }),
  );

  server.registerTool(
    "fetch_live",
    {
      description:
        "The one read-time upstream path — opt-in and bounded; query/get_record stay cache-only. " +
        "Without id: trigger a sync-now of every active poll/on_demand connection in the sector and wait up to 30s for it to land; the response's connections[] carries each connection's POST-sync freshness tuple. Push connections have no pull to run, but their stream truth is reported honestly: a push stream that is down/retrying appends an attributed entry to errors[] and forces synced:false; fetch_live cannot fix a stream, so do not retry it — read the connection's freshness and follow describe_context's rule for asking the person. timed_out:true means we stopped WAITING, not that the sync was cancelled — it continues in the background; re-check describe_context. Concurrent calls are not deduplicated (syncs are idempotent). " +
        "With id: fetch THAT cached record live from its own source connection and return the raw provider payload — record:null means the source says the object is gone (the cache is tombstoned to match). Multi-object sectors require the dotted key with id (e.g. finance.transaction, not finance). Live fetches for footprint-limited sectors (mail bodies) are returned, never stored.",
      inputSchema: INPUT_SCHEMAS.fetch_live,
    },
    async ({ sector, id }, extra) =>
      withEdge(deps, "fetch_live", extra, { sector, args: { sector, id } }, async (ctx) => {
        const result = await fetchLive(ctx, sector, { id });
        return { result: text(result), sector };
      }),
  );

  server.registerTool(
    "list_actions",
    {
      description:
        "The actions a connector can perform on a source (the write analog of get_schema). Empty for read-only sectors. " +
        "Narrow before you read: `domain` is the cheapest filter (it matches home.domain — light, lock, climate, …), then `area`, then `entity_id` for one device. " +
        "The response is {actions, count, truncated}: count is what THIS response holds and truncated: true means the cap cut the catalog — narrow the filter rather than raising `limit` (default 100, max 500), because the cut is taken off an id-sorted list and can drop a whole trailing domain.",
      inputSchema: INPUT_SCHEMAS.list_actions,
    },
    async ({ sector, area, domain, entity_id, limit }, extra) =>
      withEdge(
        deps,
        "list_actions",
        extra,
        { sector: sector ?? null, args: { sector, area, domain, entity_id, limit } },
        async (ctx) => {
          // entity_id → entityId is the ONE mapping between the wire name and the connector seam;
          // dropping it silently disables filtering instead of failing.
          const result = await listActions(ctx, sector, { area, domain, entityId: entity_id, limit });
          return { result: text(result), sector: sector ?? null, resultCount: result.count };
        },
      ),
  );

  // The ONE action entry point — MCP, REST and CLI alike. Per-action typed MCP tools at connect were
  // considered and dropped (context saturation; ADR 0003): the dynamic cache-served catalog answers
  // list_actions in ms, and the generic invoke_action carries the single live dispatch.
  server.registerTool(
    "invoke_action",
    {
      description:
        "Perform a declared action on a source. Action ids are sector-namespaced and come from list_actions — home.light.turn_on, home.lock.lock — never guess one. " +
        "Params carry the target as an explicit id or a structured selector (area/domain/name) that is resolved against the cache server-side, so 'the kitchen light' is one call. " +
        "Gated by the domain grant (a granted sector covers reading and acting) and logged asynchronously, off the response path. " +
        "Params are passed to the source AS GIVEN — the gateway does not type-check them, so a malformed param surfaces as the source's own error in `detail`. Discover ids and their params with list_actions. " +
        `The call always answers within ${Math.round(ACTION_DISPATCH_WAIT_MS / 1000)}s and the response carries \`status\`, which you MUST read: ` +
        "`completed` = the source confirmed it and `detail` is the source's own result; `failed` = it did not go through, and `detail` says why (it also carries the wire-break case, 'unknown — not retried', where we cannot tell whether the source ever received it); `unconfirmed` = the action was sent and was STILL RUNNING when the wait ended. " +
        "Unconfirmed is neither a failure nor a success: the action was not cancelled and not retried, no result or response data was captured, and it may still finish. Never re-invoke an unconfirmed action (you could act twice) — read the sector with query, or fetch_live, to see what actually happened.",
      inputSchema: INPUT_SCHEMAS.invoke_action,
    },
    async ({ action_id, params }, extra) =>
      // #9: the action target + params are the args (a token in service_data is redacted in audit()).
      withEdge(deps, "invoke_action", extra, { args: { action_id, params } }, async (ctx, requestId) => {
        // The correlation token, threaded from the ONE place it is computed: the action's duration
        // lines carry the same request_id as this call's audit row, so a late conclusion can be
        // tied back to the exact call it belongs to (two concurrent unlocks are otherwise identical).
        const result = await invokeAction(ctx, action_id, params ?? {}, { requestId });
        // Thread the connector-reported conclusion into the audit line. `status` is authoritative
        // when core stamped it (it carries the third state `ok` cannot express); a result without
        // one — only reachable from a stubbed/legacy core — still degrades to the ok:false → 'error'
        // rule this line has always applied.
        const outcome =
          result.status === "unconfirmed"
            ? ("unconfirmed" as const)
            : (result.status ?? (result.ok ? "completed" : "failed")) === "completed"
              ? ("ok" as const)
              : ("error" as const);
        return { result: text(result), outcome };
      }),
  );

  return server;
}
