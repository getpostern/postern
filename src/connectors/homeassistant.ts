// Home Assistant connector — the action-rich, push-mode source.
//
// It is self-managed (policy: push, NOT poll-scheduled). On start() it opens one authenticated
// WebSocket, fetches the entity states + the capability surface (the service registry + the three
// registries), upserts entities into home_entities, and keeps both fresh via state_changed +
// registry-update events. The capability cache (services + the area/device/entity graph) is
// IN-MEMORY per connection — rebuilt on connect.
//
// listActions() serves the DYNAMIC catalog from that cache (the entity×service join, gated by
// supported_features, with admin/system services dropped) — no live HA call. execute() performs a
// SINGLE call_service dispatch (NO retry), then fires an async targeted re-sync of the affected
// entities. Scenes/scripts/automations/buttons/helpers are just services — first-class.
//
// Source removals tombstone (ADR 0004): a state_changed→null and a registry 'remove' stamp
// deleted_at; every (re)connect snapshot reconciles against get_states ∪ the (enabled) registry (with
// a zero-state guard, a not-yet-running guard and a fence: only rows written before the list began);
// every live write resurrects. Tombstoned entities are neither catalog entries nor action targets.
//
// Every write follows Home Assistant's own order of an entity's versions (the order section below):
// the full list and the live stream of every Postern process write one entity, and the older value
// never replaces the newer one — in the row, and so in the record of changes. A list from a RUNNING
// Home Assistant is the authority over every row written before it began. Home Assistant's "not set
// up" placeholder replaces no stored row while it starts, and is the truth once it runs. A first full
// list that an erase made owed again is read within FULL_READ_CHECK_MS, in whatever process the erase
// ran.

import type {
  Connector,
  RawRecord,
  SyncContext,
  SyncPolicy,
  ActionSpec,
  ActionContext,
  ActionResult,
} from "./types.js";
import { HaWsClient } from "./homeassistant-ws.js";
import { markError, markStreamState } from "../sync/index.js";
// The shared batched writer, imported from the runner itself the way every other connector imports
// reconcileObjectSnapshot — the sync barrel is the stable cross-unit surface and stays untouched.
import { IngestBatcher, DEFAULT_INGEST_BATCH_ROWS } from "../sync/runner.js";
import { pool } from "../db.js";
import { finishFullRead, firstLoadDone, startFullRead } from "../changes/first-load.js";
import { resolveSelector, type Selector, type ResolvedTarget } from "../core/selector.js";

/** Normalized home entity row (matches home_entities). */
export interface HomeEntityRow {
  source_object_id: string; // HA entity_id, e.g. 'light.kitchen'
  entity_id: string;
  domain: string;
  area: string | null;
  state: string | null;
  unit: string | null;
  availability: string | null;
  state_timestamp: string | null;
  attributes: Record<string, unknown> | null;
}

// ── HA raw shapes (the subset we read) ──────────────────────────────────────────
interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}
interface HaServiceField {
  required?: boolean;
  description?: string;
  selector?: unknown;
  filter?: { supported_features?: number[]; attribute?: Record<string, unknown> };
}
interface HaService {
  name?: string;
  description?: string;
  fields?: Record<string, HaServiceField>;
  target?: unknown;
}
/** get_services result: { [domain]: { [service]: HaService } }. */
type HaServiceRegistry = Record<string, Record<string, HaService>>;
interface HaAreaEntry {
  area_id: string;
  name: string;
  aliases?: string[];
}
interface HaDeviceEntry {
  id: string;
  area_id: string | null;
}
interface HaEntityEntry {
  entity_id: string;
  device_id: string | null;
  area_id: string | null;
  /** Set when the entity is disabled. Home Assistant: a disabled entity "doesn't run, doesn't write
   *  states", and disabling one "removes it right away" — so it does not count as live. */
  disabled_by?: string | null;
}

/** The in-memory capability cache, rebuilt on every WS connect. */
export interface CapabilityCache {
  services: HaServiceRegistry;
  areas: Map<string, HaAreaEntry>; // area_id → entry
  devices: Map<string, HaDeviceEntry>; // device_id → entry
  /** entity_id → its registry entry (device/area linkage). */
  entities: Map<string, HaEntityEntry>;
}

// ── Admin/system service denylist (ADR 0003) ───────────────────────────────────
// These are excluded from the dynamic catalog: not entity control, and out of V0 scope.
const DENY_DOMAINS = new Set(["hassio", "update", "backup"]);
const DENY_EXACT = new Set([
  "homeassistant.restart",
  "homeassistant.stop",
  "homeassistant.reload_all",
  "homeassistant.reload_core_config",
  "homeassistant.reload_config_entry",
  "homeassistant.reload_custom_templates",
]);

/** True when `<domain>.<service>` is an admin/system service that must NOT appear in the catalog. */
export function isAdminService(domain: string, service: string): boolean {
  if (DENY_DOMAINS.has(domain)) return true;
  const full = `${domain}.${service}`;
  if (DENY_EXACT.has(full)) return true;
  if (service === "reload" || service.startsWith("reload_")) return true; // *.reload, *.reload_*
  if (service.startsWith("set_location")) return true; // homeassistant.set_location (admin)
  return false;
}

/** Parse "home.<domain>.<service>" → { domain, service }. Throws on a malformed id. */
export function parseActionId(actionId: string): { domain: string; service: string } {
  const parts = actionId.split(".");
  if (parts.length !== 3 || parts[0] !== "home" || !parts[1] || !parts[2]) {
    throw new Error(`invalid actionId '${actionId}': expected home.<domain>.<service>`);
  }
  return { domain: parts[1], service: parts[2] };
}

/** The selector keys the agent may pass in params (everything else is service_data). */
const SELECTOR_KEYS = ["area", "domain", "name", "entityId", "entity_id"] as const;

/**
 * Raw HA targeting keys that must NEVER reach service_data. The resolved selector is the ONLY thing
 * allowed to set the call_service target — these would smuggle a target past it, so they are dropped.
 */
const RAW_TARGET_KEYS = new Set(["target", "area_id", "device_id", "label_id"]);

/**
 * #5 freshness: throttle the per-event `last_synced_at` stamp to at most once per this window, per
 * connection, so a high-frequency state_changed stream doesn't amplify into a write per event.
 * (The issue's `freshnessToleranceSec` = 5s; no config knob in V0.)
 */
const MARK_SYNCED_THROTTLE_MS = 5_000;

/**
 * Trailing window that collapses a burst of registry/service events into ONE capability rebuild
 * (findings sync-5 / act-3). Home Assistant fires `service_registered` once per service as
 * integrations load, so an integration reload used to launch dozens of concurrent four-command
 * refetches — one of them the whole service registry — queued on the same socket that carries
 * `call_service`. The window is a coalescing device, not a correctness one: the cache is a
 * naming/area lookup for stateToRow and the action catalog, so a sub-second staleness is invisible,
 * while the socket contention it removes is not. Overridable per instance (a test seam).
 */
const CAPABILITY_REFRESH_DEBOUNCE_MS = 1_000;

// ── The order of an entity's versions (plan know-what-changed, "Home Assistant (pull request 3a)") ──
//
// Four writers write one entity: the full list (start, every reconnect, a scheduled read), the live
// event stream, the re-sync after an action, and fetch_live. Every Postern process (the server, and
// one per agent on stdio) runs its own stream. Written without a condition, the writer that commits
// last wins, and that can be the older value: a stale row, and a false change in the record. Two facts
// order the writes, and neither compares a reading of one clock with a reading of another:
//
//   * HOME ASSISTANT'S TIME of each version (`last_updated`: "when the state or the attributes last
//     changed"; a removal's `time_fired`), kept in the infra column `source_updated_at`. A LIVE write
//     older than the stored version is refused. The compare runs in the conflict arm, on the latest
//     committed row, so two writers on two connections cannot both pass it.
//   * WHEN A WRITE BEGAN, as a draw from one database sequence, kept in `written_seq`. A list of states
//     taken from a RUNNING Home Assistant is its state at that moment, so it replaces every row written
//     before the list began (a lower draw: the list draws before it asks for the states), whatever the
//     times say. A row drawn after the list began was written DURING it, by a live event that can be
//     newer than the list; there the times decide, as for any live write. An event newer than the list
//     cannot have been written before the list began: it fired after Home Assistant assembled the list,
//     and that is after the list's draw. So the list's authority never reopens the race.
//
// Home Assistant's clock can move back (an NTP step, a host that booted with a wrong clock, a restore),
// and so can the gateway's. A version stored before such a step claims a time the clock will not reach
// again, and would refuse every later live write. Three rules bound that:
//   * a live write is refused only against a version written less than SOURCE_ORDER_WINDOW_SEC ago on
//     the DATABASE clock (`ingested_at`, always stamped by the database). A stored `ingested_at` ahead
//     of that clock means it stepped back since, and such a row is not protected at all;
//   * a time that goes back on one stream (one stream delivers in Home Assistant's own order, so a
//     `time_fired` below the stream's highest is its clock going back) asks for a full list now;
//   * every refused live write asks for a full list after the window.
// So a value Home Assistant holds reaches the row, and the record, within SOURCE_ORDER_REREAD_MS plus
// one full list from a RUNNING Home Assistant, whichever clock moved. Two processes' streams that lag
// each other by less than the window are ordered; a longer lag lets the older value through (the
// behaviour before this rule), and the next newer version, or that full list, corrects it.
const SOURCE_ORDER_WINDOW_SEC = 120;
/** A refused live write asks for a full list this long after it (the window, plus a margin). */
const SOURCE_ORDER_REREAD_MS = (SOURCE_ORDER_WINDOW_SEC + 5) * 1_000;

/**
 * How often a live connection asks the database whether its first full list is still owed (after an
 * erase in any process, a zero-state first read, an upgrade). One indexed one-row read per connection
 * per process; a full read runs only when the answer is yes and no full read is already pending.
 */
const FULL_READ_CHECK_MS = 30_000;

/**
 * While Home Assistant starts, its list is read again after STARTING_REREAD_MS, doubling each time it
 * still starts, up to STARTING_REREAD_MAX_MS: one reader, never one per timer. Home Assistant's own
 * `core_config_updated` event (fired when it reaches RUNNING) reads it at once; this backoff only
 * bounds the cost when that event is missed.
 */
const STARTING_REREAD_MS = 30_000;
const STARTING_REREAD_MAX_MS = 300_000;

/** The infra columns every Home Assistant write stamps on the database: its clock, and the draw. */
const WRITE_SEQ = "nextval('home_entities_write_seq')";
const STAMPS = { ingested_at: "now()", written_seq: WRITE_SEQ } as const;

/**
 * The conditions on the conflict arm of every Home Assistant upsert. CONSTANTS: they name only
 * home_entities' own and infra columns, `excluded`, and (listWins) one bound parameter.
 *
 * NEWER_WINS, a live write (an event, a list taken while Home Assistant starts): a version with no
 * time, a stored row with no time (written by an older build: the upgrade never refuses anything), a
 * strictly newer time, or the same time on a live row (the same version again, from a second process)
 * replaces the row. The same time does NOT bring back a removed row: that is an old version delivered
 * late, not a return. And the window: a row written more than SOURCE_ORDER_WINDOW_SEC ago, or "in the
 * future" of the database clock, is replaced whatever the times say.
 */
const NEWER_WINS =
  `(excluded.source_updated_at is null or home_entities.source_updated_at is null ` +
  `or excluded.source_updated_at > home_entities.source_updated_at ` +
  `or (excluded.source_updated_at = home_entities.source_updated_at and home_entities.deleted_at is null) ` +
  `or home_entities.ingested_at < now() - interval '${SOURCE_ORDER_WINDOW_SEC} seconds' ` +
  `or home_entities.ingested_at > clock_timestamp())`;

/**
 * HELD_WINS, any write while Home Assistant is STARTING: as NEWER_WINS, and its "not set up"
 * placeholder never replaces a stored row. Home Assistant writes `unavailable` with `restored: true`
 * for an entity whose integration "has not set it up" (its state-object documentation), with the other
 * attributes "taken from the entity registry": at its start, for every registered entity not loaded
 * yet. While it starts that is bookkeeping, not a reading; with no stored row it is inserted (there is
 * nothing real to keep). Once Home Assistant is RUNNING a placeholder is the truth (the integration did
 * not load) and is written like any real `unavailable`.
 */
const HELD_WINS =
  `not (excluded.state = 'unavailable' and coalesce(excluded.attributes @> '{"restored": true}'::jsonb, false)) ` +
  `and ${NEWER_WINS}`;

/** A list from a RUNNING Home Assistant whose draw is `param`: it wins over every row written before it. */
const listWins = (param: string): string =>
  `(coalesce(home_entities.written_seq, 0) < ${param}::bigint or ${NEWER_WINS})`;

/** The read again after the `n`th consecutive list taken while Home Assistant starts. */
const startingRereadMs = (n: number): number => Math.min(STARTING_REREAD_MS * 2 ** n, STARTING_REREAD_MAX_MS);

/**
 * Home Assistant's instant (ISO 8601 with an offset, up to microseconds) → the same string when it is a
 * real calendar instant, else null. Checked strictly because it is bound into a timestamptz: a string
 * Postgres refuses would fail the whole write, every time — the entity would freeze. The string itself
 * is what is bound (a JS Date would cut Home Assistant's microseconds, and two versions inside one
 * millisecond would compare equal).
 */
export function haInstant(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-](\d{2}):(\d{2}))$/.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  const same =
    t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d &&
    t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === sec;
  if (!same) return null;
  if (m[8] !== "Z" && (Number(m[9]) > 15 || Number(m[10]) > 59)) return null;
  return v;
}

/** True for Home Assistant's "not set up" placeholder (see NEWER_WINS). */
export function isPlaceholder(state: { state?: unknown; attributes?: Record<string, unknown> | null }): boolean {
  return state.state === "unavailable" && state.attributes?.["restored"] === true;
}

/** Split invoke params into the selector and the residual service_data. */
export function splitParams(params: Record<string, unknown>): {
  selector: Selector;
  serviceData: Record<string, unknown>;
} {
  const selector: Selector = {};
  const serviceData: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    switch (k) {
      case "area":
        selector.area = v as string;
        break;
      case "name":
        selector.name = v as string;
        break;
      case "entityId":
      case "entity_id":
        selector.entityId = v as string;
        break;
      case "domain":
        // `domain` scopes the selector; it is not service_data.
        selector.domain = v as string;
        break;
      default:
        // Drop raw HA targeting keys: only the resolved selector may set the target (no smuggling).
        if (RAW_TARGET_KEYS.has(k)) break;
        serviceData[k] = v;
    }
  }
  return { selector, serviceData };
}

/**
 * The catalog JOIN (pure, testable): the user's cached entities × the cached service registry,
 * gated by supported_features. Produces ActionSpec[] with ids `home.<domain>.<service>`.
 * Admin/system services are dropped. Filterable by area/domain/entity.
 */
export function buildCatalog(
  entities: HomeEntityRow[],
  services: HaServiceRegistry,
  filter?: { area?: string; domain?: string; entityId?: string },
): ActionSpec[] {
  // Which (domain) appear among the (filtered) cached entities, and the union of features per domain.
  const filtered = entities.filter((e) => {
    if (filter?.entityId && e.entity_id !== filter.entityId) return false;
    if (filter?.domain && e.domain !== filter.domain) return false;
    if (filter?.area && (e.area ?? "") !== filter.area) return false;
    return true;
  });

  // Per domain: the set of supported_features bits seen across its entities (so a service whose
  // field requires a feature is offered when ANY entity in that domain supports it).
  const featuresByDomain = new Map<string, number>();
  const presentDomains = new Set<string>();
  for (const e of filtered) {
    presentDomains.add(e.domain);
    const sf = Number((e.attributes?.supported_features as number | undefined) ?? 0);
    featuresByDomain.set(e.domain, (featuresByDomain.get(e.domain) ?? 0) | sf);
  }

  const specs: ActionSpec[] = [];
  for (const domain of presentDomains) {
    const domainServices = services[domain];
    if (!domainServices) continue;
    const domainFeatures = featuresByDomain.get(domain) ?? 0;
    for (const [service, def] of Object.entries(domainServices)) {
      if (isAdminService(domain, service)) continue;
      const params = serviceFields(def, domainFeatures);
      specs.push({
        id: `home.${domain}.${service}`,
        description: def.description ?? `${domain}.${service}`,
        params,
        domain,
        service,
        target: { area: true, entity: true, domain },
      });
    }
  }
  // Stable order so the catalog is deterministic.
  specs.sort((a, b) => a.id.localeCompare(b.id));
  return specs;
}

/** Map an HA service's fields → ActionParams, dropping fields gated by an unsupported feature. */
function serviceFields(def: HaService, domainFeatures: number): ActionSpec["params"] {
  const out: ActionSpec["params"] = [];
  for (const [name, f] of Object.entries(def.fields ?? {})) {
    // supported_features gate: if the field is feature-gated and NONE of its features are present, skip it.
    const need = f.filter?.supported_features;
    if (Array.isArray(need) && need.length > 0) {
      const anySupported = need.some((bit) => (domainFeatures & bit) === bit && bit !== 0);
      if (!anySupported) continue;
    }
    out.push({
      name,
      type: paramType(f),
      required: f.required === true,
      description: f.description,
    });
  }
  return out;
}

/** Coarse type from an HA field selector (we only model string/number/boolean). */
function paramType(f: HaServiceField): "string" | "number" | "boolean" {
  const sel = f.selector as Record<string, unknown> | undefined;
  if (sel) {
    if ("number" in sel) return "number";
    if ("boolean" in sel) return "boolean";
  }
  return "string";
}

/**
 * Map an HA state + the capability cache → a HomeEntityRow.
 * domain = entity_id prefix; area resolved via entity→device→area inheritance; supported_features
 * and attributes preserved in attributes; state + availability.
 */
export function stateToRow(state: HaState, cache?: CapabilityCache): HomeEntityRow {
  const entityId = state.entity_id;
  const domain = entityId.includes(".") ? entityId.slice(0, entityId.indexOf(".")) : entityId;
  const attrs = state.attributes ?? {};
  const raw = state.state;
  const availability =
    raw === "unavailable" || raw === "unknown" ? raw : "online";
  return {
    source_object_id: entityId,
    entity_id: entityId,
    domain,
    area: cache ? resolveArea(entityId, cache) : null,
    state: raw ?? null,
    unit: (attrs["unit_of_measurement"] as string | undefined) ?? null,
    availability,
    state_timestamp: state.last_changed ?? state.last_updated ?? null,
    attributes: attrs,
  };
}

/** Resolve an entity's area via entity→(area_id | device→area_id) inheritance → the area NAME. */
export function resolveArea(entityId: string, cache: CapabilityCache): string | null {
  const ent = cache.entities.get(entityId);
  let areaId: string | null = ent?.area_id ?? null;
  if (!areaId && ent?.device_id) {
    areaId = cache.devices.get(ent.device_id)?.area_id ?? null;
  }
  if (!areaId) return null;
  return cache.areas.get(areaId)?.name ?? areaId;
}

/** Build the capability cache from get_services + the three registry lists. */
export function buildCapabilityCache(
  services: HaServiceRegistry,
  areas: HaAreaEntry[],
  devices: HaDeviceEntry[],
  entities: HaEntityEntry[],
): CapabilityCache {
  return {
    services,
    areas: new Map(areas.map((a) => [a.area_id, a])),
    devices: new Map(devices.map((d) => [d.id, d])),
    entities: new Map(entities.map((e) => [e.entity_id, e])),
  };
}

/** Resolve an area NAME (selector input) back to its area_id for an HA target. */
export function areaNameToId(cache: CapabilityCache, areaName: string): string | undefined {
  const want = areaName.trim().toLowerCase();
  for (const a of cache.areas.values()) {
    if (a.name.trim().toLowerCase() === want) return a.area_id;
    if (a.aliases?.some((al) => al.trim().toLowerCase() === want)) return a.area_id;
  }
  return undefined;
}

/** A live connection's runtime state (WS client + the in-memory capability cache). */
interface Connection {
  ws: HaWsClient;
  cache: CapabilityCache;
  userId: string;
  /**
   * The sequence number of the fetch whose result is CURRENTLY installed in `cache`. Every install
   * is versioned against it, so a slow (staler) fetch that resolves late can never overwrite a
   * fresher one — the stale-overwrite race the old `conn.cache = await fetch()` had once bursts
   * stacked concurrent rebuilds (finding act-3, verifier's correction).
   */
  capSeq: number;
  /** A registry/service event arrived and the cache has not been rebuilt for it yet. */
  capDirty: boolean;
  /** The armed debounce window: the timer to clear AND the waiter to release, so stop() can end it
   *  without leaving a promise that never settles. */
  capWindow: { timer: ReturnType<typeof setTimeout>; release: () => void } | null;
  /** The in-flight coalesced rebuild — the single-flight. Null when none is armed or running. */
  capPending: Promise<void> | null;
  /** The full read in flight (single-flight) and whether another was asked for while it ran. */
  reading: Promise<void> | null;
  readAgain: boolean;
  /**
   * The one pending scheduled full read (the earliest asked for wins). `due` is epoch ms. Recorded
   * even when `timers` is off, so a test can see that one was asked for and run it itself.
   */
  readDue: number | null;
  readTimer: ReturnType<typeof setTimeout> | null;
  /** Every request for a full read is numbered; `pendingAsk` is the latest one the pending read holds,
   *  so a whole list that began after it can drop it (it answers that request already). */
  askSeq: number;
  pendingAsk: number;
  /** Consecutive lists taken while Home Assistant starts (the backoff of its one reader). */
  startingReads: number;
  /**
   * Home Assistant's run state as last seen on THIS socket session: null until asked (a new session,
   * after every re-auth), true once it said RUNNING (within one session it never starts again: a
   * restart closes the socket). `session` is bumped by every re-auth, so a late answer from an older
   * session is dropped.
   */
  running: boolean | null;
  runningAsk: Promise<boolean> | null;
  session: number;
  /** The first-load check interval (armed by start()). */
  checkTimer: ReturnType<typeof setInterval> | null;
  /** Real timers are armed only for a connection start() opened; registerConnection (tests) records. */
  timers: boolean;
  /** The highest `time_fired` (epoch ms) this stream has delivered: one stream is in Home Assistant's
   *  own order, so an event below it is Home Assistant's clock going back. */
  streamMax: number;
}

/** Home Assistant connector (Phase 1). Long-lived token + WebSocket, local-reaching. Action-rich. */
export class HomeAssistantConnector implements Connector<HomeEntityRow> {
  readonly provider = "home_assistant";
  readonly sector = "home";
  readonly objectType = "home_entity";

  // Push source: self-managed WebSocket; NOT driven by the poll scheduler.
  readonly policy: SyncPolicy = {
    mode: "push",
    pushKind: "stream", // a live WS we hold open — the Console's stream caption vocabulary (#41)
    freshnessToleranceSec: 5,
    supportsIncremental: false,
  };

  // The static array is empty: the action surface is DYNAMIC (served by listActions from the cache).
  readonly actions: ActionSpec[] = [];

  /** Live connections, keyed by connectionId. The capability cache lives here (in-memory). */
  private readonly connections = new Map<string, Connection>();

  /** #5: per-connection last `markSynced` wall-clock (Date.now() ms) — the live-event throttle. */
  private readonly lastMarkMs = new Map<string, number>();

  /** Monotonic across every connection: the version stamped on each capability fetch. */
  private capSeqCounter = 0;

  /** The coalescing window for capability rebuilds. Constructor-injectable as a test seam. */
  private readonly capabilityDebounceMs: number;

  constructor(opts?: { capabilityRefreshDebounceMs?: number }) {
    this.capabilityDebounceMs = Math.max(0, opts?.capabilityRefreshDebounceMs ?? CAPABILITY_REFRESH_DEBOUNCE_MS);
  }

  /**
   * Start the self-managed connection: open the WS, fetch the registries + services → capability
   * cache, get_states → upsert home_entities, then subscribe to state_changed + registry events.
   * Idempotent per connectionId. The token comes from ctx.secret (never logged).
   */
  async start(ctx: SyncContext & { haUrl?: string }): Promise<void> {
    if (this.connections.has(ctx.connectionId)) return;
    const token = ctx.secret;
    if (!token) throw new Error("home assistant: missing token");
    const haUrl = ctx.haUrl ?? process.env.HA_URL;
    if (!haUrl) throw new Error("home assistant: missing haUrl");

    const ws = new HaWsClient({ haUrl, token });
    await ws.connect();

    const capSeq = ++this.capSeqCounter;
    const cache = await this.fetchCapabilityCache(ws);
    const conn = newConnection(ws, cache, ctx.userId, capSeq, true);
    this.connections.set(ctx.connectionId, conn);

    // After a drop + re-auth: re-fetch the capability cache, re-snapshot, reconcile. Failures are
    // swallowed (the next event/reconnect self-heals); never crash the process.
    ws.onReconnect(() => void this.onWsReconnect(ctx.connectionId).catch(() => {}));

    // #39 stream-state honesty: persist every mid-run transition (drop → 'retrying', re-auth →
    // 'connected', terminal auth death → 'down' + status='error'). Wired AFTER connect() resolved,
    // so the INITIAL attempt's outcome stays the bootstrap starter's to report; from here on the
    // client's own reconnect loop — previously invisible (#39, the 2-week outage) — self-reports.
    ws.onUp(() => void this.handleStreamUp(ctx.connectionId).catch(() => {}));
    ws.onDown((reason) => void this.handleStreamDown(ctx.connectionId, reason).catch(() => {}));

    // Stay fresh: state changes + registry updates. Subscribed BEFORE the first full list, so no
    // change can fall between the list and the stream; the two writers that this makes concurrent are
    // ordered by Home Assistant's own time (NEWER_WINS), exactly as on every reconnect.
    ws.onEvent((ev) => void this.onEvent(ctx.connectionId, ev).catch(() => {}));
    await ws.subscribe({ event_type: "state_changed" });
    for (const et of [
      "core_config_updated", // fired when Home Assistant's run state moves (STARTING, then RUNNING)
      "area_registry_updated",
      "device_registry_updated",
      "entity_registry_updated",
      "service_registered",
      "service_removed",
    ]) {
      await ws.subscribe({ event_type: et }).catch(() => {});
    }

    // Initial full list → upsert, then reconcile source removals (ADR 0004).
    await this.fullRead(ctx.connectionId, conn);

    // A first full list that is still owed (an erase in any process, a zero-state or mid-start read)
    // is read within one check, never only at the next reconnect.
    if (this.connections.get(ctx.connectionId) !== conn) return; // stopped while the list was read
    const check = setInterval(() => void this.checkFullRead(ctx.connectionId).catch(() => {}), FULL_READ_CHECK_MS);
    if (typeof check.unref === "function") check.unref();
    conn.checkTimer = check;
  }

  /** Fetch get_services + the three registries and assemble the capability cache. */
  private async fetchCapabilityCache(ws: HaWsClient): Promise<CapabilityCache> {
    const [services, areas, devices, entities] = await Promise.all([
      ws.command("get_services") as Promise<HaServiceRegistry>,
      ws.command("config/area_registry/list") as Promise<HaAreaEntry[]>,
      ws.command("config/device_registry/list") as Promise<HaDeviceEntry[]>,
      ws.command("config/entity_registry/list") as Promise<HaEntityEntry[]>,
    ]);
    return buildCapabilityCache(services, areas, devices, entities);
  }

  /**
   * Fetch the capability cache and install it under a VERSIONED assignment: the version is taken
   * before the fetch starts, and the result is dropped if a fresher fetch already landed. That is
   * what makes an overlapping rebuild safe — `conn.cache = await this.fetchCapabilityCache(...)`
   * installs whichever fetch finishes LAST, which is whichever was slowest, i.e. the stalest.
   * A connection that was stopped or re-registered meanwhile is never written to.
   */
  private async installCapabilityCache(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    const seq = ++this.capSeqCounter;
    const cache = await this.fetchCapabilityCache(conn.ws);
    if (this.connections.get(connectionId) !== conn) return; // stopped / replaced while we were away
    if (seq <= conn.capSeq) return; // a FRESHER fetch already installed — never overwrite it
    conn.cache = cache;
    conn.capSeq = seq;
  }

  /**
   * Coalesced capability rebuild — SINGLE-FLIGHT first, debounce second (findings sync-5 / act-3).
   * At most one rebuild is armed or in flight per connection: concurrent events ride the same
   * promise, and events that arrive DURING a rebuild are covered by exactly one follow-up round
   * rather than one round each. The returned promise settles when the rebuild covering THIS call
   * has completed, so a caller that wants the fresh cache can simply await it.
   */
  private scheduleCapabilityRefresh(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return Promise.resolve();
    conn.capDirty = true;
    if (!conn.capPending) conn.capPending = this.drainCapabilityRefresh(connectionId, conn);
    return conn.capPending;
  }

  /** The single-flight loop: window → rebuild → repeat only if more events arrived meanwhile. */
  private async drainCapabilityRefresh(connectionId: string, conn: Connection): Promise<void> {
    try {
      // The liveness test is part of the loop condition, not just of the install: stop() can land
      // while the rebuild is mid-FETCH, where there is no window to release — without this the loop
      // would arm one more window on a connection that no longer exists.
      while (conn.capDirty && this.connections.get(connectionId) === conn) {
        // The window comes FIRST and the flag is cleared after it: every event that arrives while
        // the window is open is COVERED by the fetch that follows, so a burst is one rebuild. Only
        // events that arrive during the fetch itself dirty it again — and they get exactly one
        // follow-up round, however many of them there were.
        await this.capabilityDebounceWindow(conn);
        conn.capDirty = false;
        await this.installCapabilityCache(connectionId);
      }
    } finally {
      conn.capPending = null; // a failed rebuild must not wedge the connection: the next event re-arms
    }
  }

  /** The trailing window. `unref` matters: a pending timer must never hold the process open. */
  private capabilityDebounceWindow(conn: Connection): Promise<void> {
    if (this.capabilityDebounceMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const release = (): void => {
        conn.capWindow = null;
        resolve();
      };
      const timer = setTimeout(release, this.capabilityDebounceMs);
      if (typeof timer.unref === "function") timer.unref();
      conn.capWindow = { timer, release };
    });
  }

  /**
   * Fenced snapshot: draw from the write sequence → get_states → upsert every state → reconcile
   * tombstones against get_states ∪ the entity registry (the registry — loaded from storage early
   * in HA boot — protects slow-loading integrations whose states miss an early snapshot). Both the
   * upsert's authority and the reconcile's fence are "written before the list began" by that draw, so
   * a row a live event wrote during the list keeps its own order, and no time is compared. Runs only
   * through fullRead (start, every WS re-auth, a scheduled re-read). A zero-state snapshot SKIPS the
   * reconcile entirely (a fault, never mass-tombstone), and so does one taken while Home Assistant
   * says it is still starting (the list is not whole: an unload is not a removal).
   *
   * The record of changes (ADR 0042): this snapshot is HA's full read, and HA's first load is over
   * only when a non-empty one, taken while HA runs, that started after the connection (or after its
   * last erase) has landed (src/changes/first-load.ts). A zero-state or mid-start snapshot ends
   * nothing; a live event never ends it either (it stamps freshness, which is a different fact).
   */
  private async snapshotAndReconcile(connectionId: string, conn: Connection): Promise<void> {
    const read = await startFullRead(pool, connectionId);
    // Home Assistant's own run state, asked BEFORE the list (so a list read after it is at least as
    // late). While it starts, entities that are not loaded yet are absent from the list or hold the
    // placeholder, so the list is not whole: it is written (placeholders held), but it removes nothing,
    // ends no first load, and is read again (one reader, with backoff). A Home Assistant that does not
    // say is taken as running (the behaviour before this check).
    const running = await this.askRunning(conn);
    const asked = conn.askSeq; // every full read asked for until here is answered by this list, if whole
    const drawn = await drawWriteSeq(); // BEFORE get_states: a row drawn lower was written before the list
    const states = (await conn.ws.command("get_states")) as HaState[];
    await this.upsertSnapshot(connectionId, conn, states, running ? drawn : null);
    if (states.length === 0) return; // zero states = a fault — never mass-tombstone
    if (!running) {
      await this.markSynced(connectionId);
      this.scheduleFullRead(connectionId, startingRereadMs(conn.startingReads++));
      return;
    }
    conn.startingReads = 0;
    const liveIds = new Set<string>(states.map((s) => s.entity_id));
    // A registered entity counts as live even when its state is not in the list yet (it loads
    // slowly) — except a disabled one, which Home Assistant does not run and removed at once.
    for (const [id, e] of conn.cache.entities) if (!e.disabled_by) liveIds.add(id);
    await this.reconcileSnapshot(connectionId, liveIds, drawn);
    // #5: the first-sync freshness signal (covers start() AND onWsReconnect()) — flips the badge to
    // "Live" and makes describe_context's last_synced_at honest for this push connector.
    await this.markSynced(connectionId);
    // The full list is in: the first load is over (a no-op once it is, or if an erase overtook it).
    await finishFullRead(pool, read);
    this.dropAnsweredRead(conn, asked);
  }

  /** get_config's `state` (Home Assistant's CoreState): false only for an explicit not-RUNNING. */
  private async isRunning(conn: Connection): Promise<boolean> {
    try {
      const cfg = (await conn.ws.command("get_config")) as { state?: unknown } | null;
      const state = cfg && typeof cfg === "object" ? cfg.state : undefined;
      return typeof state !== "string" || state === "RUNNING";
    } catch {
      return true;
    }
  }

  /** Ask Home Assistant's run state now, and keep the answer for this socket session. */
  private async askRunning(conn: Connection): Promise<boolean> {
    const session = conn.session;
    const running = await this.isRunning(conn);
    if (conn.session === session && conn.running !== true) conn.running = running;
    return running;
  }

  /** The run state for a single write: the session's known answer, else one shared ask. */
  private runningNow(conn: Connection): Promise<boolean> {
    if (conn.running !== null) return Promise.resolve(conn.running);
    if (!conn.runningAsk) {
      const ask = this.askRunning(conn).finally(() => {
        if (conn.runningAsk === ask) conn.runningAsk = null;
      });
      conn.runningAsk = ask;
    }
    return conn.runningAsk;
  }

  /**
   * The ONE way a full list is read (start, every reconnect, a scheduled re-read): single-flight per
   * connection. A request while one runs is not dropped and not run beside it: the running read goes
   * once more when it ends, so the last request is always followed by a whole read.
   */
  private fullRead(connectionId: string, conn: Connection): Promise<void> {
    if (conn.reading) {
      conn.readAgain = true;
      return conn.reading;
    }
    conn.reading = (async () => {
      try {
        do {
          conn.readAgain = false;
          await this.snapshotAndReconcile(connectionId, conn);
        } while (conn.readAgain && this.connections.get(connectionId) === conn);
      } finally {
        conn.reading = null;
      }
    })();
    return conn.reading;
  }

  /**
   * Ask for a full read in `delayMs`. Coalesced: one is pending per connection, and the earliest asked
   * for wins. Only a connection start() opened arms a real timer; an injected one (registerConnection)
   * records `readDue` and runs nothing by itself.
   */
  private scheduleFullRead(connectionId: string, delayMs: number): void {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    conn.pendingAsk = ++conn.askSeq;
    const due = Date.now() + delayMs;
    if (conn.readDue !== null && conn.readDue <= due) return;
    if (conn.readTimer) clearTimeout(conn.readTimer);
    conn.readDue = due;
    conn.readTimer = null;
    if (!conn.timers) return;
    const timer = setTimeout(() => {
      conn.readDue = null;
      conn.readTimer = null;
      if (this.connections.get(connectionId) !== conn) return;
      void this.fullRead(connectionId, conn).catch(() => {});
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    conn.readTimer = timer;
  }

  /** A whole list that began after every request the pending read holds answers them: drop it. */
  private dropAnsweredRead(conn: Connection, asked: number): void {
    if (conn.readDue === null || conn.pendingAsk > asked) return;
    if (conn.readTimer) clearTimeout(conn.readTimer);
    conn.readDue = null;
    conn.readTimer = null;
  }

  /**
   * The first-load check (every FULL_READ_CHECK_MS on a started connection): when the database says the
   * first full list is still owed — an erase ran (in this process or any other), the first read found
   * nothing, or the connection predates the record — read it now. A connection that is gone does
   * nothing, and so does one with a full read already pending or running (while Home Assistant starts,
   * that is its one reader, with its backoff): this check never adds a second reader.
   */
  private async checkFullRead(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn || conn.reading || conn.readDue !== null) return;
    if ((await firstLoadDone(pool, connectionId)) === false) await this.fullRead(connectionId, conn);
  }

  /** #39: a (re)established stream → stream_state='connected' (stream_error cleared, status untouched). */
  private async handleStreamUp(connectionId: string): Promise<void> {
    await markStreamState(connectionId, "connected");
  }

  /**
   * #39: the stream went down mid-run. A normal drop enters the client's own reconnect loop →
   * 'retrying' (status untouched — the loop probes every backoff tick). 'auth invalid' is the
   * terminal RE-auth death: the client stays closed forever, so persist 'down' AND flip
   * status='error' via the runner helper — that is what makes the Console offer Reconnect.
   */
  private async handleStreamDown(connectionId: string, reason: string): Promise<void> {
    if (reason === "auth invalid") {
      await markStreamState(connectionId, "down", reason);
      await markError(connectionId, "auth invalid: token revoked mid-run");
      return;
    }
    await markStreamState(connectionId, "retrying", reason);
  }

  /** Re-sync after a WS re-auth: rebuild the capability cache, re-snapshot, reconcile. */
  private async onWsReconnect(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    // A new socket session: Home Assistant may have restarted, so its run state is not known. This runs
    // synchronously in the client's re-auth, before any event of the new session is handled.
    conn.session++;
    conn.running = null;
    conn.runningAsk = null;
    // Immediate (a reconnect must not wait on a coalescing window) but still versioned, so a slow
    // event-driven rebuild that resolves afterwards cannot put the stale cache back.
    await this.installCapabilityCache(connectionId);
    await this.fullRead(connectionId, conn);
  }

  /**
   * One stream delivers its events in Home Assistant's order, and `time_fired` is Home Assistant's
   * clock at each. An event below the highest this stream has delivered means that clock went back: a
   * version stored before the step may now look newer than every new one, so the full list is read at
   * once (from a RUNNING Home Assistant it replaces every row written before it, so it needs no window
   * to pass). A lagging stream is still in order on itself, so a lag never triggers this. The stream
   * then follows the new clock, so one step asks for one list.
   */
  private followStreamClock(connectionId: string, conn: Connection, timeFired: string | undefined): void {
    const iso = haInstant(timeFired);
    if (iso === null) return;
    const t = Date.parse(iso);
    if (t < conn.streamMax) this.scheduleFullRead(connectionId, 0);
    conn.streamMax = t;
  }

  /**
   * Handle a live event: a state_changed upserts the entity (or tombstones it when new_state is
   * null — the removal signal for non-registry entities like template/MQTT); a registry event
   * refreshes the capability cache, with an entity 'remove' also tombstoning the entity row.
   */
  private async onEvent(
    connectionId: string,
    ev: { event_type: string; data: unknown; time_fired?: string },
  ): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    this.followStreamClock(connectionId, conn, ev.time_fired);
    if (ev.event_type === "core_config_updated") {
      // Home Assistant's run state may have moved. When it has just reached RUNNING, its list is whole
      // now: read it at once (it ends a first load, sweeps what is gone, and makes placeholders true).
      const was = conn.running;
      const running = await this.askRunning(conn);
      if (running && was === false) await this.fullRead(connectionId, conn);
      return;
    }
    if (ev.event_type === "state_changed") {
      const data = ev.data as { entity_id?: string; new_state?: HaState | null };
      if (data?.new_state) {
        await this.upsertEntity(connectionId, conn, stateToRow(data.new_state, conn.cache), data.new_state);
        // #5: stamp freshness from the live stream, throttled so high-frequency sensors don't
        // amplify into a connectors write per event.
        await this.markSyncedThrottled(connectionId);
      } else if (data?.entity_id) {
        // new_state:null = Home Assistant removed this entity's state → tombstone (ADR 0004). Not an
        // unload: an integration that unloads a REGISTERED, enabled entity writes the `restored`
        // placeholder instead (Home Assistant core, Entity.async_remove), held off the row only while
        // Home Assistant starts (HELD_WINS). A null comes for a registry removal, a rename (the old id), a disable, and an entity
        // with no registry entry — and for that last one an unload (its integration reloads) and a
        // removal send the same null: they cannot be told apart, so a reload reads as removed, then
        // returned.
        await this.tombstoneEntity(connectionId, data.entity_id, { at: ev.time_fired });
      }
      return;
    }
    if (ev.event_type === "entity_registry_updated") {
      const data = ev.data as { action?: string; entity_id?: string };
      if (data?.action === "remove" && data.entity_id) {
        // Tombstone IN ADDITION to the capability-cache rebuild below — and IMMEDIATELY: a removal
        // is a data fact (ADR 0004), never something to coalesce behind a window.
        await this.tombstoneEntity(connectionId, data.entity_id, { at: ev.time_fired });
      }
    }
    // Any registry/service change → rebuild the in-memory capability cache, COALESCED. HA fires
    // service_registered once per service as integrations load, and handlers are dispatched
    // fire-and-forget, so the old unconditional `await fetchCapabilityCache()` here meant a reload
    // burst launched dozens of concurrent four-command refetches (one of them the entire service
    // registry) onto the same socket that carries call_service — and let the slowest one install
    // last (findings sync-5 / act-3).
    await this.scheduleCapabilityRefresh(connectionId);
  }

  /**
   * The SNAPSHOT writer (finding sync-4): the whole get_states result in batched multi-row upserts
   * instead of one awaited round trip — and one implicit transaction — per entity. A typical install
   * reports several hundred to a couple of thousand entities and re-snapshots on every WS reconnect,
   * so this is the difference between hundreds of serialized statements and a handful.
   *
   * Snapshot-only on purpose: the live `state_changed` path stays single-row (upsertEntity) because
   * it is one event at a time and latency-sensitive — batching there would only add delay.
   *
   * Everything else is preserved: the reserved 'union:' namespace is filtered PER ROW with the same
   * skip-with-warn (never a throw — one poisoned entity must not abort a whole snapshot), the column
   * set and their values are identical, and every row still clears deleted_at (ADR 0004 #3
   * resurrection). `ingested_at` and `written_seq` are stamped by the database in the statement
   * itself (never a time carried through this process), so every write to home_entities is on one
   * clock and one sequence.
   *
   * `drawn` is the list's draw when Home Assistant is RUNNING (the list wins over every row written
   * before it, see listWins); null while it starts (HELD_WINS: ordered by time, placeholders held).
   */
  private async upsertSnapshot(
    connectionId: string,
    conn: Connection,
    states: HaState[],
    drawn: string | null,
  ): Promise<void> {
    // The runner's batched writer, not a twin of it (spec: reuse rather than grow a second one), with
    // the order rule on its conflict arm. No cursor: HA is self-managed and holds none, so nothing is
    // ever written to `connectors` here.
    const batch = new IngestBatcher(
      connectionId,
      DEFAULT_INGEST_BATCH_ROWS,
      drawn !== null
        ? { updateWhere: listWins("$1"), updateWhereValues: [drawn], stamps: STAMPS }
        : { updateWhere: HELD_WINS, stamps: STAMPS },
    );
    for (const s of states) {
      const row = stateToRow(s, conn.cache);
      if (row.source_object_id.startsWith("union:")) {
        console.warn(`homeassistant: skipping upsert of reserved 'union:'-prefixed entity '${row.source_object_id}'`);
        continue;
      }
      await batch.addUpsert(
        "home_entities",
        {
          connection_id: connectionId,
          user_id: conn.userId,
          source_object_id: row.source_object_id,
          entity_id: row.entity_id,
          domain: row.domain,
          area: row.area,
          state: row.state,
          unit: row.unit,
          availability: row.availability,
          state_timestamp: row.state_timestamp,
          attributes: row.attributes ? JSON.stringify(row.attributes) : null,
          raw: JSON.stringify(s),
          deleted_at: null,
          source_updated_at: haInstant(s.last_updated),
        },
        null,
      );
    }
    await batch.flush();
  }

  /**
   * Idempotent upsert of one entity into home_entities (the live event, the post-action re-sync, and
   * fetch_live). Every live write clears deleted_at — "last writer of a live record resurrects" (ADR
   * 0004 #3) — as long as the order allows it:
   *   * from a list of states (`listed`, the re-sync and fetch_live, taken while Home Assistant runs):
   *     listWins, as for the full list;
   *   * a live event: NEWER_WINS; and a placeholder while Home Assistant starts: HELD_WINS.
   * A refused live write is a race (the row holds a newer version) or a clock that went back; the two
   * cannot be told apart here, so it asks for a full list after the window, which holds Home
   * Assistant's value in both cases. A refused placeholder, and a list's refusal (a race by
   * construction), ask for nothing.
   */
  private async upsertEntity(
    connectionId: string,
    conn: Connection,
    row: HomeEntityRow,
    raw: HaState,
    opts?: { listed?: string },
  ): Promise<void> {
    // 'union:' is the finance-dedup engine's reserved soid namespace (#37) — this self-managed write
    // path must never plant a row there. Skip-with-warn, NEVER throw: a throw would abort a whole
    // snapshot/stream handler for one poisoned entity (no legit HA entity_id starts with 'union:',
    // and reconcileSnapshot has no 'union:%' exemption, so a planted row is swept regardless).
    if (row.source_object_id.startsWith("union:")) {
      console.warn(`homeassistant: skipping upsert of reserved 'union:'-prefixed entity '${row.source_object_id}'`);
      return;
    }
    const held = isPlaceholder(raw) && !(await this.runningNow(conn));
    const params: unknown[] = [
      connectionId,
      conn.userId,
      row.source_object_id,
      row.entity_id,
      row.domain,
      row.area,
      row.state,
      row.unit,
      row.availability,
      row.state_timestamp,
      row.attributes ? JSON.stringify(row.attributes) : null,
      JSON.stringify(raw),
      haInstant(raw?.last_updated),
    ];
    let where = held ? HELD_WINS : NEWER_WINS;
    if (opts?.listed !== undefined && !held) {
      params.push(opts.listed);
      where = listWins(`$${params.length}`);
    }
    const res = await pool.query(
      `insert into home_entities
         (connection_id, user_id, source_object_id, entity_id, domain, area, state, unit,
          availability, state_timestamp, attributes, raw, ingested_at, deleted_at, source_updated_at,
          written_seq)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), null, $13, ${WRITE_SEQ})
       on conflict (connection_id, source_object_id) do update set
         entity_id = excluded.entity_id, domain = excluded.domain, area = excluded.area,
         state = excluded.state, unit = excluded.unit, availability = excluded.availability,
         state_timestamp = excluded.state_timestamp, attributes = excluded.attributes,
         raw = excluded.raw, ingested_at = excluded.ingested_at, deleted_at = null,
         source_updated_at = excluded.source_updated_at, written_seq = excluded.written_seq
       where ${where}`,
      params,
    );
    if (res?.rowCount === 0 && !held && opts?.listed === undefined) {
      this.scheduleFullRead(connectionId, SOURCE_ORDER_REREAD_MS);
    }
  }

  /**
   * Tombstone one entity from a provider removal signal. A dedicated UPDATE, never the upsert
   * (ADR 0004 #4): a deletion stub must not overwrite normalized columns/raw, and an unknown id
   * must not insert a ghost row. `deleted_at is null` preserves an existing tombstone's timestamp.
   *
   * A removal is a version too, so it follows the same order: `at` is Home Assistant's time of the
   * removal (the event's `time_fired`), stored as the row's source time so that a state older than the
   * removal cannot bring the row back; a removal older than the stored version (a lagging stream) is
   * refused, within the same window as a live write, and asks for a full list like one. `listed` is
   * the draw of a list that says "absent" (fetch_live): it removes only a row written before that list
   * began, never one a live event wrote after. The tombstone is a write: it stamps ingested_at (the
   * window counts from the removal) and draws from the write sequence.
   */
  private async tombstoneEntity(
    connectionId: string,
    entityId: string,
    opts?: { at?: string | null; listed?: string },
  ): Promise<void> {
    // Reserved 'union:' namespace (#37): a removal signal must never tombstone an engine-owned
    // synthetic. Skip-with-warn, NEVER throw (same rationale as upsertEntity above).
    if (entityId.startsWith("union:")) {
      console.warn(`homeassistant: skipping tombstone of reserved 'union:'-prefixed entity '${entityId}'`);
      return;
    }
    const at = haInstant(opts?.at);
    const res = await pool.query(
      `update home_entities
          set deleted_at = now(), ingested_at = now(), written_seq = ${WRITE_SEQ},
              source_updated_at = coalesce($3::timestamptz, source_updated_at)
        where connection_id = $1 and source_object_id = $2 and deleted_at is null
          and ($4::bigint is null or coalesce(written_seq, 0) < $4::bigint)
          and ($3::timestamptz is null or source_updated_at is null or $3::timestamptz >= source_updated_at
               or ingested_at < now() - interval '${SOURCE_ORDER_WINDOW_SEC} seconds'
               or ingested_at > clock_timestamp())`,
      [connectionId, entityId, at, opts?.listed ?? null],
    );
    // Nothing stamped: already removed or unknown (nothing to do), or a removal refused for a newer
    // stored version. Only the last one asks for a list, and only a live removal with a time can be it.
    if (res?.rowCount === 0 && at !== null && opts?.listed === undefined) {
      const live = await pool.query(
        `select 1 from home_entities where connection_id = $1 and source_object_id = $2 and deleted_at is null`,
        [connectionId, entityId],
      );
      if ((live?.rows?.length ?? 0) > 0) this.scheduleFullRead(connectionId, SOURCE_ORDER_REREAD_MS);
    }
  }

  /**
   * #5 freshness: stamp connectors.last_synced_at = now() for this push connection (and assert the
   * healthy lifecycle — status='active', last_error/last_error_at cleared). HA reaches NEITHER the
   * poll runner NOR the push-ingest webhook (the only other writers of last_synced_at/status), so
   * without this its live cache sits behind a permanently-NULL last_synced_at and describe_context /
   * the Console lie about freshness. Idempotent; on a good snapshot this also subsumes the bootstrap
   * clear-to-active recovery for HA. Mirrors the poll path's runner.ts write-back.
   */
  private async markSynced(connectionId: string): Promise<void> {
    await pool.query(
      `update connectors set last_synced_at = now(), status = 'active', last_error = null,
              last_error_at = null where id = $1 and status in ('active', 'error')`,
      [connectionId],
    );
  }

  /**
   * The live-event variant of markSynced: stamp freshness from a state_changed upsert, THROTTLED to
   * at most once per MARK_SYNCED_THROTTLE_MS per connection (an in-memory last-mark timestamp). The
   * timestamp is recorded BEFORE the await so overlapping events inside the window can't all slip
   * through. Date.now() is fine here — this is product code, not a workflow script.
   */
  private async markSyncedThrottled(connectionId: string): Promise<void> {
    const now = Date.now();
    if (now - (this.lastMarkMs.get(connectionId) ?? 0) < MARK_SYNCED_THROTTLE_MS) return;
    this.lastMarkMs.set(connectionId, now);
    await this.markSynced(connectionId);
  }

  /**
   * Tombstone every row the snapshot no longer sees: not in liveIds (get_states ∪ the entity
   * registry) AND written before the list began (`drawn`: the fence protects rows upserted by events
   * racing the snapshot, by the order writes began, not by a time). Callers skip this entirely on a
   * zero-state snapshot.
   */
  private async reconcileSnapshot(connectionId: string, liveIds: Set<string>, drawn: string): Promise<void> {
    // Stamped like every tombstone, so the order window counts from the removal.
    await pool.query(
      `update home_entities set deleted_at = now(), ingested_at = now(), written_seq = ${WRITE_SEQ}
        where connection_id = $1 and deleted_at is null and coalesce(written_seq, 0) < $2::bigint
          and not (source_object_id = any($3))`,
      [connectionId, drawn, [...liveIds]],
    );
  }

  // ── Connector contract: sync()/normalize() are unused (push connector, self-managed). ──
  // eslint-disable-next-line require-yield
  async *sync(_ctx: SyncContext): AsyncIterable<RawRecord> {
    // HA is push-mode and self-managed via start(); the poll runner never drives it.
    return;
  }

  normalize(raw: RawRecord): HomeEntityRow {
    return stateToRow(raw.raw as HaState);
  }

  /**
   * The fetch_live {id} drill: ONE get_states over the existing live WS (the WS API has no
   * per-entity read; the client-side filter is intentional — no REST call path). Entity FOUND →
   * upsert (live truth; resurrects per ADR 0004) and return the raw state. Entity ABSENT from the
   * snapshot → tombstone via the dedicated UPDATE (a provider-snapshot deletion signal) and return
   * null — "the source says gone". No live connection → throw (names the condition, never the token).
   */
  async fetchRecordLive(ctx: SyncContext, sourceObjectId: string): Promise<unknown> {
    const conn = this.connections.get(ctx.connectionId);
    if (!conn) {
      throw new Error("home assistant: no live connection for this connection id — cannot fetch live");
    }
    // A list of states, like the full read's: drawn before it is asked for, so a row written before
    // it gives way to it, and a row a live event wrote after it keeps its own order.
    const running = await this.runningNow(conn);
    const drawn = await drawWriteSeq();
    const states = (await conn.ws.command("get_states")) as HaState[];
    const found = states.find((s) => s.entity_id === sourceObjectId);
    if (found) {
      const listed = running ? drawn : undefined;
      await this.upsertEntity(ctx.connectionId, conn, stateToRow(found, conn.cache), found, { listed });
      return found;
    }
    await this.tombstoneEntity(ctx.connectionId, sourceObjectId, { listed: drawn });
    return null;
  }

  strongKeys(raw: RawRecord): Record<string, string> {
    return { entity_id: raw.externalId };
  }

  /**
   * The DYNAMIC catalog: the user's cached entities × the cached service registry, gated by
   * supported_features, admin/system services dropped. Served from CACHE only — no live HA call.
   */
  async listActions(
    ctx: ActionContext,
    filter?: { area?: string; domain?: string; entityId?: string },
  ): Promise<ActionSpec[]> {
    const conn = this.connections.get(ctx.connectionId);
    const services = conn?.cache.services;
    if (!services) {
      // No live connection / cache yet — nothing to offer (don't reach out to HA on the read path).
      return [];
    }
    const entities = await this.loadCachedEntities(ctx.connectionId, ctx.userId);
    return buildCatalog(entities, services, filter);
  }

  /** Load this user+connection's LIVE cached entities (tombstoned rows are not catalog material). */
  private async loadCachedEntities(connectionId: string, userId: string): Promise<HomeEntityRow[]> {
    const res = await pool.query(
      `select source_object_id, entity_id, domain, area, state, unit, availability,
              state_timestamp, attributes
         from home_entities
        where connection_id = $1 and user_id = $2 and deleted_at is null`,
      [connectionId, userId],
    );
    return res.rows.map((r) => ({
      source_object_id: r.source_object_id,
      entity_id: r.entity_id,
      domain: r.domain,
      area: r.area,
      state: r.state,
      unit: r.unit,
      availability: r.availability,
      state_timestamp: r.state_timestamp,
      attributes: (r.attributes as Record<string, unknown> | null) ?? null,
    }));
  }

  /**
   * SINGLE dispatch, NO retry. Parse the actionId → {domain, service}; resolve the selector from
   * params → target; call_service(domain, service, target, service_data). Then fire an ASYNC
   * targeted re-sync of the affected entities (non-blocking — the agent already has its
   * confirmation).
   *
   * Two kinds of failure, and the detail distinguishes them because the agent's next move differs:
   * a PRE-dispatch failure names its condition (nothing reached HA, so nothing happened), while a
   * throw from the one call_service is genuinely 'unknown — not retried' — we cannot tell whether HA
   * acted before the wire broke, and re-sending could double-act a device (#105 item 2 / #98 item 9).
   */
  async execute(
    actionId: string,
    params: Record<string, unknown>,
    ctx: ActionContext,
  ): Promise<ActionResult> {
    const conn = this.connections.get(ctx.connectionId);
    // PRE-dispatch: no live WS for this connection (never started — no instance URL / boot has not
    // reached it yet, in start()-retry backoff, terminal auth death, or paused/revoked/deleted).
    // Nothing was sent, so the outcome is NOT unknown — say so, matching every other pre-dispatch
    // condition here and `fetchRecordLive`'s wording. Never names the token or the URL.
    if (!conn) {
      return {
        ok: false,
        detail: "home assistant: no live connection for this connection id — nothing was dispatched",
      };
    }

    let domain: string;
    let service: string;
    try {
      ({ domain, service } = parseActionId(actionId));
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : "invalid action" };
    }

    // Admin/system services are excluded from the catalog AND from dispatch (ADR 0003 — device/entity
    // control only). Enforce the denylist here so a "home"-granted agent cannot invoke them directly.
    if (isAdminService(domain, service)) {
      return { ok: false, detail: "admin/system service not permitted (device/entity control only)" };
    }

    // Resolve the selector against the cache → an HA target (area_id preferred where applicable).
    const { selector, serviceData } = splitParams(params);
    let target: ResolvedTarget;
    try {
      target = await resolveSelector(ctx.userId, ctx.connectionId, selector);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : "selector did not resolve" };
    }
    // Map the area NAME the selector returns back to an HA area_id.
    const haTarget = this.toHaTarget(conn.cache, target);

    // ONE dispatch. No auto-retry: any throw → "unknown — not retried".
    //
    // The signal fires on the line before the send, and only here — everything above this point is
    // pre-dispatch (nothing has left for HA). It is what lets the bounded wait in core say "sent and
    // still running" instead of the weaker "could not confirm it was sent" when a service that only
    // answers on COMPLETION (a script) outlives the bound. Never throws (core owns the callback).
    ctx.signalDispatched?.();
    let result: unknown;
    try {
      result = await conn.ws.command("call_service", {
        domain,
        service,
        target: haTarget,
        service_data: serviceData,
        return_response: serviceReturnsData(conn.cache, domain, service),
      });
    } catch {
      // Never include the token; never retry.
      return { ok: false, detail: "unknown — not retried" };
    }

    // Async targeted re-sync of the affected entities — non-blocking.
    void this.resyncTargets(ctx.connectionId, conn, haTarget).catch(() => {});

    return { ok: true, detail: result ?? null };
  }

  /** Translate the selector's ResolvedTarget (area NAME) into an HA target (area_id). */
  private toHaTarget(cache: CapabilityCache, target: ResolvedTarget): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (target.area_id) {
      const id = areaNameToId(cache, target.area_id) ?? target.area_id;
      out.area_id = id;
    }
    if (target.entity_id && target.entity_id.length > 0) out.entity_id = target.entity_id;
    return out;
  }

  /** Re-fetch the affected entities' state → upsert (post-action reconciliation). A list of states,
   *  ordered like fetch_live's (drawn before it is asked for). */
  private async resyncTargets(
    connectionId: string,
    conn: Connection,
    haTarget: Record<string, unknown>,
  ): Promise<void> {
    const listed = (await this.runningNow(conn)) ? await drawWriteSeq() : undefined;
    const states = (await conn.ws.command("get_states")) as HaState[];
    const wantEntities = new Set((haTarget.entity_id as string[] | undefined) ?? []);
    const wantArea = haTarget.area_id as string | undefined;
    for (const s of states) {
      const row = stateToRow(s, conn.cache);
      const matchEntity = wantEntities.has(s.entity_id);
      const matchArea =
        wantArea != null && row.area != null &&
        (conn.cache.areas.get(wantArea)?.name === row.area || wantArea === row.area);
      if (matchEntity || matchArea) {
        await this.upsertEntity(connectionId, conn, row, s, { listed });
      }
    }
  }

  /** Inject a live connection (tests / a bootstrap that already opened a WS). */
  registerConnection(connectionId: string, ws: HaWsClient, cache: CapabilityCache, userId: string): void {
    this.connections.set(connectionId, newConnection(ws, cache, userId, ++this.capSeqCounter, false));
  }

  /** Close + drop a connection (and stop its WS), disarming any pending capability rebuild. */
  stop(connectionId: string): void {
    const conn = this.connections.get(connectionId);
    this.connections.delete(connectionId);
    // Disarm the window AND release its waiter: clearing the timer alone would leave the coalesced
    // rebuild (and every event handler awaiting it) pending forever. Released, the drain resumes,
    // finds the connection gone, and installs nothing.
    if (conn?.capWindow) {
      clearTimeout(conn.capWindow.timer);
      conn.capWindow.release();
    }
    if (conn?.readTimer) clearTimeout(conn.readTimer);
    if (conn?.checkTimer) clearInterval(conn.checkTimer);
    conn?.ws.close();
  }
}

/**
 * One draw from home_entities' write sequence, as decimal text (only ever compared by Postgres). A list
 * of states draws it BEFORE it asks Home Assistant, so every write that drew lower began before the
 * list. A mocked pool that returns no row gets "0", which outranks no row (the safe direction).
 */
async function drawWriteSeq(): Promise<string> {
  const r = await pool.query<{ seq: string }>(`select ${WRITE_SEQ}::text as seq`);
  return r?.rows?.[0]?.seq ?? "0";
}

/** A connection's runtime state, fresh. `timers`: arm real timers (start()), or only record (tests). */
function newConnection(ws: HaWsClient, cache: CapabilityCache, userId: string, capSeq: number, timers: boolean): Connection {
  return {
    ws,
    cache,
    userId,
    capSeq,
    capDirty: false,
    capWindow: null,
    capPending: null,
    reading: null,
    readAgain: false,
    readDue: null,
    readTimer: null,
    checkTimer: null,
    timers,
    streamMax: Number.NEGATIVE_INFINITY,
    askSeq: 0,
    pendingAsk: 0,
    startingReads: 0,
    running: null,
    runningAsk: null,
    session: 0,
  };
}

/** True when the service declares a response (so call_service should set return_response). */
function serviceReturnsData(cache: CapabilityCache, domain: string, service: string): boolean {
  const def = cache.services[domain]?.[service] as (HaService & { response?: unknown }) | undefined;
  return def != null && (def as { response?: unknown }).response != null;
}
