// Home Assistant connector — the action-rich, push-mode source.
//
// It is self-managed (policy: push, NOT poll-scheduled). On start() it opens one authenticated
// WebSocket, fetches the capability surface (the service registry + the three registries), subscribes
// to state_changed + registry-update events, and lists the entity states into home_entities. The
// capability cache (services + the area/device/entity graph) is IN-MEMORY per connection — rebuilt on
// connect.
//
// listActions() serves the DYNAMIC catalog from that cache (the entity×service join, gated by
// supported_features, with admin/system services dropped) — no live HA call. execute() performs a
// SINGLE call_service dispatch (NO retry), then fires an async targeted re-sync of the affected
// entities. Scenes/scripts/automations/buttons/helpers are just services — first-class.
//
// Source removals tombstone (ADR 0004): a state_changed→null stamps deleted_at; a full list taken while
// Home Assistant RUNS sweeps the rows it no longer holds (get_states ∪ the enabled registry, with a
// zero-state guard); every live write resurrects. Tombstoned entities are neither catalog entries nor
// action targets.
//
// ONE WRITER PER CONNECTION (plan know-what-changed, "After two reviews of the Home Assistant build";
// design note know-what-changed.windows.design.md, section 9). Every Postern process opens its own
// socket, but only the process whose own Postgres session holds the connection's advisory lock writes
// its rows: on that session, one write at a time, in the order of the frames on its socket. The others
// keep their sockets for actions, fetch_live and the capability cache, write nothing, and ask for the
// lock every OWNER_RETRY_MS. No clock and no counter orders anything.

import { createHash } from "node:crypto";
import pg from "pg";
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
import { finishFullRead, firstLoadDone, startFullRead, type FullRead } from "../changes/first-load.js";
import { resolveSelector, type Selector, type ResolvedTarget } from "../core/selector.js";
import { compareText } from "../core/text-order.js";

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

// ── One writer (see the header) ───────────────────────────────────────────────────────────────────────

/** A process that is not the writer asks for the lock this often: the takeover bound, plus one list. */
const OWNER_RETRY_MS = 5_000;

/**
 * The writer's session settings (all user-settable). No idle timeout: the session that holds the lock
 * is idle between writes. The keepalives make the server notice a client host that vanished without
 * closing its socket in about 25 s, and free the lock (a process that dies closes it at once). The zone is
 * UTC, as in every session of the gateway (src/db.ts, SESSION_ON_UTC): this session is not the pool's, and
 * its writes fill the record of changes, which stores a time as text in the session's offset.
 */
export const WRITER_SESSION_SETTINGS =
  "select set_config('idle_session_timeout', '0', false), set_config('tcp_keepalives_idle', '10', false), " +
  "set_config('tcp_keepalives_interval', '5', false), set_config('tcp_keepalives_count', '3', false), " +
  "set_config('TimeZone', 'UTC', false)";

/**
 * The two int4 keys of a connection's writer lock: 8 bytes of a sha256 of its id. No other advisory
 * lock here uses the two-key form, so only two Home Assistant connections could collide (about 2^-64).
 */
export function writerLockKeys(connectionId: string): [number, number] {
  const h = createHash("sha256").update(`postern.home.writer:${connectionId}`).digest();
  return [h.readInt32BE(0), h.readInt32BE(4)];
}

/**
 * How often a started connection asks the database whether its first full list is still owed (after an
 * erase in any process, a zero-state first read, an upgrade). One indexed one-row read.
 */
const FULL_READ_CHECK_MS = 30_000;

/**
 * While Home Assistant starts, its list is read again after STARTING_REREAD_MS, doubling, up to
 * STARTING_REREAD_MAX_MS: one reader. `core_config_updated` reads it at once when it reaches RUNNING;
 * the backoff only bounds the cost when that event is missed.
 */
const STARTING_REREAD_MS = 30_000;
const STARTING_REREAD_MAX_MS = 300_000;

/** The read again after the `n`th consecutive list taken while Home Assistant starts. */
const startingRereadMs = (n: number): number => Math.min(STARTING_REREAD_MS * 2 ** n, STARTING_REREAD_MAX_MS);

/** The conflict arm of a list taken while Home Assistant does not run (a constant): no placeholder over a row. */
const NOT_A_PLACEHOLDER =
  `not (excluded.state = 'unavailable' and coalesce(excluded.attributes @> '{"restored": true}'::jsonb, false))`;

/**
 * Home Assistant's "not set up" placeholder: `unavailable` with `restored: true`, for a registered entity
 * whose integration "has not set it up" (its state-object documentation). While Home Assistant starts it
 * is bookkeeping and never replaces a stored row (with no row it is inserted). Once it runs it is the
 * truth (the integration did not load), written and recorded like any `unavailable`.
 */
export function isPlaceholder(state: { state?: unknown; attributes?: Record<string, unknown> | null }): boolean {
  return state.state === "unavailable" && state.attributes?.["restored"] === true;
}

/**
 * get_config's `state` (Home Assistant's CoreState): only `RUNNING` runs. One that does not say (no
 * `state` string) is taken as running, as every list was before this check.
 */
export function runningFromConfig(cfg: unknown): boolean {
  const state = cfg && typeof cfg === "object" ? (cfg as { state?: unknown }).state : undefined;
  return typeof state !== "string" || state === "RUNNING";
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
  specs.sort((a, b) => compareText(a.id, b.id));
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

/**
 * One answer to "is this process the connection's writer?". `session` resolves to the session that
 * holds the lock, or to null; `owner` is the same answer at once (null while it is asked). A lost
 * session ends the term; the next claim is a new term. `done`: answered, and the writer's first list in.
 */
interface Term {
  owner: boolean | null;
  session: Promise<pg.Client | null>;
  done: Promise<void>;
}

/** The term of a process that does not write (yet, or any more). */
const NOT_WRITER: Term = { owner: false, session: Promise.resolve(null), done: Promise.resolve() };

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
  /** The one pending starting re-read (epoch ms), recorded even when `timers` is off. */
  readDue: number | null;
  readTimer: ReturnType<typeof setTimeout> | null;
  /** Consecutive lists taken while Home Assistant starts (the backoff of its one reader). */
  startingReads: number;
  /** The last get_config answer, kept at its frame (an event is judged by the answer before it). */
  running: boolean | null;
  /** This process's own Postgres session for the connection (outside the pool), once opened. */
  db: pg.Client | null;
  /** This process's current claim on the connection's writes. */
  term: Term;
  /** The tail of the writer's queue: every write is chained here, one at a time. */
  tail: Promise<void>;
  /** The next claim, for a process that is not the writer (armed by start() only). */
  claimTimer: ReturnType<typeof setTimeout> | null;
  /** The first-load check interval (armed by start()). */
  checkTimer: ReturnType<typeof setInterval> | null;
  /** Real timers are armed only for a connection start() opened; registerConnection (tests) records. */
  timers: boolean;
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

  /** How often a process that is not the writer asks for the lock. A test seam. */
  private readonly ownerRetryMs: number;

  /**
   * Opens the writer's own session: a pg.Client with the POOL's options, so it reaches the pool's
   * database; a pool without options (a test's mock) gives none, so nothing is written. A test seam.
   */
  private readonly openSession: () => pg.Client;

  constructor(opts?: { capabilityRefreshDebounceMs?: number; ownerRetryMs?: number; openSession?: () => pg.Client }) {
    this.capabilityDebounceMs = Math.max(0, opts?.capabilityRefreshDebounceMs ?? CAPABILITY_REFRESH_DEBOUNCE_MS);
    this.ownerRetryMs = Math.max(0, opts?.ownerRetryMs ?? OWNER_RETRY_MS);
    this.openSession =
      opts?.openSession ??
      (() => {
        const options = (pool as { options?: pg.ClientConfig }).options;
        if (!options) throw new Error("home assistant: no database to open a writer session on");
        return new pg.Client(options);
      });
  }

  /**
   * Start the self-managed connection: open the WS, fetch the registries + services → capability
   * cache, subscribe to state_changed + registry events, then claim the connection's writes (the
   * writer lists the states at once). Idempotent per connectionId. The token comes from ctx.secret
   * (never logged).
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

    // After a drop + re-auth: re-fetch the capability cache, re-list. Failures are swallowed (the
    // next event/reconnect self-heals); never crash the process.
    ws.onReconnect(() => void this.onWsReconnect(ctx.connectionId).catch(() => {}));

    // #39 stream-state honesty: persist every mid-run transition (drop → 'retrying', re-auth →
    // 'connected', terminal auth death → 'down' + status='error'). Wired AFTER connect() resolved,
    // so the INITIAL attempt's outcome stays the bootstrap starter's to report; from here on the
    // client's own reconnect loop — previously invisible (#39, the 2-week outage) — self-reports.
    ws.onUp(() => void this.handleStreamUp(ctx.connectionId).catch(() => {}));
    ws.onDown((reason) => void this.handleStreamDown(ctx.connectionId, reason).catch(() => {}));

    // Stay fresh: state changes + registry updates. Subscribed BEFORE the claim and its first list, so
    // no change can fall between the list and the stream (the writer's queue puts each in its place).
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

    // Become the writer unless another process is; the writer reads the full list first.
    await this.claim(ctx.connectionId, conn).done;

    // A first full list that is still owed (an erase in any process, a zero-state or mid-start read)
    // is read within one check, never only at the next reconnect.
    if (this.connections.get(ctx.connectionId) !== conn) return; // stopped while the claim ran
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

  // ── The writer: claim, session, queue ────────────────────────────────────────────────────────────

  /**
   * Ask for the writer lock on this process's own session (opened on first use). The winner reads the
   * full list at once (events that reach it before the list's answer are older and go before it). A
   * loser, or a failure to ask, asks again after ownerRetryMs (real timers only).
   */
  private claim(connectionId: string, conn: Connection): Term {
    if (conn.claimTimer) clearTimeout(conn.claimTimer);
    conn.claimTimer = null;
    let settle!: (db: pg.Client | null) => void;
    const term: Term = { owner: null, session: new Promise((r) => (settle = r)), done: Promise.resolve() };
    conn.term = term;
    term.done = (async () => {
      let won: pg.Client | null = null;
      try {
        const db = conn.db ?? (await this.openWriterSession(connectionId, conn));
        const [k1, k2] = writerLockKeys(connectionId);
        const r = await db.query<{ ok: boolean }>("select pg_try_advisory_lock($1, $2) as ok", [k1, k2]);
        if (r.rows[0]?.ok === true) won = db;
      } catch {
        won = null;
      }
      // Stopped, or the session was lost while asking: this term is over before it began.
      const current = conn.term === term && this.connections.get(connectionId) === conn;
      term.owner = current && won !== null;
      settle(term.owner ? won : null);
      if (!current) return;
      if (term.owner) await this.fullRead(connectionId, conn);
      else this.scheduleClaim(connectionId, conn);
    })().catch(() => {});
    return term;
  }

  /** The next claim, ownerRetryMs from now (one pending at a time; real timers only). */
  private scheduleClaim(connectionId: string, conn: Connection): void {
    if (!conn.timers || conn.claimTimer) return;
    const timer = setTimeout(() => {
      conn.claimTimer = null;
      if (this.connections.get(connectionId) === conn) this.claim(connectionId, conn);
    }, this.ownerRetryMs);
    if (typeof timer.unref === "function") timer.unref();
    conn.claimTimer = timer;
  }

  /** Open this process's own session for the connection, outside the pool. */
  private async openWriterSession(connectionId: string, conn: Connection): Promise<pg.Client> {
    const db = this.openSession();
    db.on("error", () => this.sessionLost(connectionId, conn, db));
    db.on("end", () => this.sessionLost(connectionId, conn, db));
    conn.db = db; // before connect: stop() ends it even while it connects
    try {
      await db.connect();
      await db.query(WRITER_SESSION_SETTINGS);
    } catch (err) {
      if (conn.db === db) conn.db = null;
      void db.end().catch(() => {});
      throw err;
    }
    return db;
  }

  /**
   * The session ended (the server ended it, the database restarted, the network dropped it), and the
   * lock with it: the term ends at once, so every write queued under it is dropped (never sent through
   * another session). It asks again after ownerRetryMs, on a new session.
   */
  private sessionLost(connectionId: string, conn: Connection, db: pg.Client): void {
    if (conn.db !== db) return;
    conn.db = null;
    conn.term = NOT_WRITER;
    this.cancelScheduledRead(conn);
    conn.startingReads = 0;
    if (this.connections.get(connectionId) === conn) this.scheduleClaim(connectionId, conn);
  }

  /**
   * The writer's queue: one write at a time, in the order handed in, which is the socket's frame order
   * (onEvent at an event's frame, takeList at a list answer's frame). A write runs only on the session
   * of the term it was handed in under: not at all in a process that is not the writer, after the
   * answer while the claim is asked, and on a session that ended it fails (the next term's first list
   * repairs it). It is never sent through another session.
   */
  private enqueue(conn: Connection, write: (db: pg.Client) => Promise<void>, term: Term = conn.term): Promise<void> {
    const run = conn.tail.then(async () => {
      const db = await term.session;
      if (db) await write(db);
    });
    conn.tail = run.catch(() => {}); // a failed write never stops the queue
    return run;
  }

  /**
   * Send a command whose answer takes its place among the events: `place` runs at the answer's frame
   * (HaWsClient's `inOrder`); a socket that cannot say where (a test's fake) runs it on resolution.
   */
  private inOrder<T>(ws: HaWsClient, type: string, place: (result: unknown) => T): Promise<T> {
    let placed = false;
    let out!: T;
    return ws
      .command(type, {}, {
        inOrder: (r) => {
          placed = true;
          out = place(r);
        },
      })
      .then((r) => (placed ? out : place(r)));
  }

  /** Ask the run state; the answer is kept at its frame. A failed ask counts as not running. */
  private askRunning(conn: Connection, onAnswer?: (was: boolean | null, now: boolean) => void): Promise<boolean> {
    return this.inOrder(conn.ws, "get_config", (cfg) => {
      const was = conn.running;
      const now = runningFromConfig(cfg);
      conn.running = now;
      onAnswer?.(was, now);
      return now;
    }).catch(() => false);
  }

  /**
   * The states, as three commands sent together: get_config, get_states, get_config. Answered in
   * order, the list was taken while Home Assistant RUNS only when both answers say so (its run state
   * only moves forward within one process; a restart closes the socket). `place` runs at the list's frame.
   */
  private takeList<T>(conn: Connection, place: (states: HaState[], running: Promise<boolean>) => T): Promise<T> {
    const before = this.askRunning(conn);
    let running: Promise<boolean> = before;
    const list = this.inOrder(conn.ws, "get_states", (r) => place(Array.isArray(r) ? (r as HaState[]) : [], running));
    const after = this.askRunning(conn);
    running = Promise.all([before, after]).then(([b, a]) => b && a);
    return list;
  }

  // ── Full lists ───────────────────────────────────────────────────────────────────────────────────

  /**
   * The ONE way a full list is read (start, takeover, reconnect, the first-load check, the starting
   * backoff, RUNNING reached): single-flight; a request while one runs makes it go once more.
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
          await this.readList(connectionId, conn);
        } while (conn.readAgain && this.connections.get(connectionId) === conn);
      } finally {
        conn.reading = null;
      }
    })();
    return conn.reading;
  }

  /**
   * One full list, by the writer only: the first-load epoch first (src/changes/first-load.ts), then the
   * list, whose write is queued at its answer's frame under the term that asked. Its first load (ADR
   * 0042) ends only with a non-empty list taken while Home Assistant runs; a live event never ends it.
   */
  private async readList(connectionId: string, conn: Connection): Promise<void> {
    const term = conn.term;
    if (!(await term.session) || conn.term !== term) return;
    const read = await startFullRead(pool, connectionId);
    await this.takeList(conn, (states, running) =>
      this.enqueue(conn, (db) => this.writeList(db, connectionId, conn, states, running, read), term),
    );
  }

  /**
   * The full list's write. Every state is upserted (placeholders held unless Home Assistant runs). No
   * states is a fault: nothing more. Not running, the list is not whole: it removes nothing, ends
   * nothing, and is read again with backoff. A whole list sweeps what it no longer holds (no fence:
   * nothing else writes between its frame and this write), stamps freshness, ends the first load.
   */
  private async writeList(
    db: pg.Client,
    connectionId: string,
    conn: Connection,
    states: HaState[],
    runningP: Promise<boolean>,
    read: FullRead,
  ): Promise<void> {
    const running = await runningP;
    await this.upsertStates(db, connectionId, conn, states, running);
    if (states.length === 0) return; // zero states = a fault — never mass-tombstone
    if (!running) {
      await this.markSynced(db, connectionId);
      this.scheduleFullRead(connectionId, startingRereadMs(conn.startingReads++));
      return;
    }
    conn.startingReads = 0;
    this.cancelScheduledRead(conn);
    const liveIds = new Set<string>(states.map((s) => s.entity_id));
    // A registered entity counts as live even when its state is not in the list (it loads slowly) —
    // except a disabled one, which Home Assistant does not run and removed at once.
    for (const [id, e] of conn.cache.entities) if (!e.disabled_by) liveIds.add(id);
    await this.sweep(db, connectionId, liveIds);
    // #5: the first-sync freshness signal (covers start() AND onWsReconnect()) — flips the badge to
    // "Live" and makes describe_context's last_synced_at honest for this push connector.
    await this.markSynced(db, connectionId);
    // The full list is in: the first load is over (a no-op once it is, or if an erase overtook it).
    await finishFullRead(db, read);
  }

  /** A full read in `delayMs` (the starting backoff): one pending, the earliest wins; real timers only. */
  private scheduleFullRead(connectionId: string, delayMs: number): void {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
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

  private cancelScheduledRead(conn: Connection): void {
    if (conn.readTimer) clearTimeout(conn.readTimer);
    conn.readTimer = null;
    conn.readDue = null;
  }

  /**
   * The first-load check: when the database says the first full list is owed (an erase in any process,
   * an empty first read), the writer reads it now. Never beside a pending or running read.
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

  /** Re-sync after a WS re-auth: rebuild the capability cache, re-list (the writer only). */
  private async onWsReconnect(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    // A new socket session: Home Assistant may have restarted, so its run state is unknown until it
    // answers. This runs synchronously in the client's re-auth, before any event of the new session.
    conn.running = null;
    // Immediate (a reconnect must not wait on a coalescing window) but still versioned, so a slow
    // event-driven rebuild that resolves afterwards cannot put the stale cache back.
    await this.installCapabilityCache(connectionId);
    await this.fullRead(connectionId, conn);
  }

  /**
   * A live event, handed to the queue SYNCHRONOUSLY (the client calls this in frame order). A
   * state_changed upserts the entity, or tombstones it on a null state; a registry or service event
   * refreshes the capability cache.
   */
  private onEvent(connectionId: string, ev: { event_type: string; data: unknown }): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return Promise.resolve();
    if (ev.event_type === "state_changed") {
      const data = ev.data as { entity_id?: string; new_state?: HaState | null };
      const state = data?.new_state;
      if (state) {
        // Judged by the run state Home Assistant last stated before this frame.
        const held = isPlaceholder(state) && conn.running !== true;
        return this.enqueue(conn, async (db) => {
          await this.upsertEntity(db, connectionId, conn, state, held);
          // #5: stamp freshness from the live stream, throttled so high-frequency sensors don't
          // amplify into a connectors write per event.
          await this.markSyncedThrottled(db, connectionId);
        });
      }
      const entityId = data?.entity_id;
      if (entityId) {
        // Home Assistant removed the state → tombstone (ADR 0004). An unloaded REGISTERED entity gets the
        // placeholder instead (core, Entity.async_remove). A null comes after a registry removal, for a
        // rename's old id, a disable, and an entity with no registry entry, whose unload and removal look
        // the same: its reload reads as removed, then returned.
        return this.enqueue(conn, (db) => this.tombstoneEntity(db, connectionId, entityId));
      }
      return Promise.resolve();
    }
    if (ev.event_type === "core_config_updated") {
      // Home Assistant's run state may have moved. When it has just reached RUNNING its list is whole:
      // read it at once (it ends a first load, sweeps what is gone, and makes placeholders true).
      const follow: { list?: Promise<void> } = {};
      return this.askRunning(conn, (was, now) => {
        if (now && was === false) follow.list = this.fullRead(connectionId, conn);
      }).then(() => follow.list);
    }
    // A registry/service change → the capability cache, rebuilt COALESCED (findings sync-5 / act-3).
    // An entity registry `remove` writes no row: Home Assistant removes the state right after it (the
    // platform's removal; `cleanup_restored_states` for a placeholder), and that null removes the row.
    // Removing it here too gave removed, returned, removed when a list fell between the two.
    return this.scheduleCapabilityRefresh(connectionId);
  }

  // ── Writes: every one of them runs in the queue, on the writer's own session ─────────────────────

  /**
   * The full list's upsert, batched through the runner's batcher on the writer's session (finding
   * sync-4). 'union:' ids are skipped per row with a warning; every row clears deleted_at (ADR 0004 #3).
   */
  private async upsertStates(
    db: pg.Client,
    connectionId: string,
    conn: Connection,
    states: HaState[],
    running: boolean,
  ): Promise<void> {
    // No cursor: HA is self-managed and holds none, so nothing is ever written to `connectors` here.
    // No claim writer: Home Assistant claims nothing (its order is the one writer's, see claim.ts).
    const batch = new IngestBatcher(connectionId, DEFAULT_INGEST_BATCH_ROWS, undefined, {
      db,
      updateWhere: running ? undefined : NOT_A_PLACEHOLDER,
    });
    const ingestedAt = new Date();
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
          ingested_at: ingestedAt,
          deleted_at: null,
        },
        null,
      );
    }
    await batch.flush();
  }

  /**
   * Upsert one entity (an event, an action's re-sync, fetch_live); it clears deleted_at (ADR 0004 #3).
   * `held`: a placeholder while Home Assistant does not run, inserted only where there is no row.
   */
  private async upsertEntity(
    db: pg.Client,
    connectionId: string,
    conn: Connection,
    state: HaState,
    held: boolean,
  ): Promise<void> {
    const row = stateToRow(state, conn.cache);
    // 'union:' is the finance dedup's reserved namespace (#37): skip with a warning, never throw.
    if (row.source_object_id.startsWith("union:")) {
      console.warn(`homeassistant: skipping upsert of reserved 'union:'-prefixed entity '${row.source_object_id}'`);
      return;
    }
    const onConflict = held
      ? "do nothing"
      : `do update set
         entity_id = excluded.entity_id, domain = excluded.domain, area = excluded.area,
         state = excluded.state, unit = excluded.unit, availability = excluded.availability,
         state_timestamp = excluded.state_timestamp, attributes = excluded.attributes,
         raw = excluded.raw, ingested_at = excluded.ingested_at, deleted_at = null`;
    await db.query(
      `insert into home_entities
         (connection_id, user_id, source_object_id, entity_id, domain, area, state, unit,
          availability, state_timestamp, attributes, raw, ingested_at, deleted_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), null)
       on conflict (connection_id, source_object_id) ${onConflict}`,
      [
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
        JSON.stringify(state),
      ],
    );
  }

  /**
   * Tombstone one entity from a provider removal signal. A dedicated UPDATE, never the upsert
   * (ADR 0004 #4): a deletion stub must not overwrite normalized columns/raw, and an unknown id
   * must not insert a ghost row. `deleted_at is null` preserves an existing tombstone's timestamp.
   */
  private async tombstoneEntity(db: pg.Client, connectionId: string, entityId: string): Promise<void> {
    // Reserved 'union:' namespace (#37): a removal signal must never tombstone an engine-owned
    // synthetic. Skip-with-warn, NEVER throw (same rationale as upsertEntity above).
    if (entityId.startsWith("union:")) {
      console.warn(`homeassistant: skipping tombstone of reserved 'union:'-prefixed entity '${entityId}'`);
      return;
    }
    await db.query(
      `update home_entities set deleted_at = now()
        where connection_id = $1 and source_object_id = $2 and deleted_at is null`,
      [connectionId, entityId],
    );
  }

  /** Tombstone every live row a whole list no longer holds (not in liveIds: get_states ∪ the registry). */
  private async sweep(db: pg.Client, connectionId: string, liveIds: Set<string>): Promise<void> {
    await db.query(
      `update home_entities set deleted_at = now()
        where connection_id = $1 and deleted_at is null and not (source_object_id = any($2))`,
      [connectionId, [...liveIds]],
    );
  }

  /**
   * #5 freshness: stamp connectors.last_synced_at = now() (status='active', errors cleared). HA reaches
   * neither the poll runner nor the push-ingest webhook, so without this describe_context and the
   * Console would lie about its freshness. Only the writer stamps it: freshness is the cache's.
   */
  private async markSynced(db: pg.Client, connectionId: string): Promise<void> {
    await db.query(
      `update connectors set last_synced_at = now(), status = 'active', last_error = null,
              last_error_at = null, failing_since = null where id = $1 and status in ('active', 'error')`,
      [connectionId],
    );
  }

  /** markSynced from the live stream, at most once per MARK_SYNCED_THROTTLE_MS per connection. */
  private async markSyncedThrottled(db: pg.Client, connectionId: string): Promise<void> {
    const now = Date.now();
    if (now - (this.lastMarkMs.get(connectionId) ?? 0) < MARK_SYNCED_THROTTLE_MS) return;
    this.lastMarkMs.set(connectionId, now);
    await this.markSynced(db, connectionId);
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
   * The fetch_live {id} drill: ONE get_states over the live WS (there is no per-entity read). It returns
   * the state, or null when absent ("the source says gone"), and never waits for a write. The answer is
   * queued at its frame: the found state upserted, or an absent, unregistered entity tombstoned only
   * when the list was taken while Home Assistant runs. In a process that is not the writer that write
   * does not run. No live connection → throw (names the condition, never the token).
   */
  async fetchRecordLive(ctx: SyncContext, sourceObjectId: string): Promise<unknown> {
    const conn = this.connections.get(ctx.connectionId);
    if (!conn) {
      throw new Error("home assistant: no live connection for this connection id — cannot fetch live");
    }
    const term = conn.term;
    return this.takeList(conn, (states, running) => {
      const found = states.find((s) => s.entity_id === sourceObjectId) ?? null;
      void this.enqueue(
        conn,
        async (db) => {
          const runs = await running;
          if (found) await this.upsertEntity(db, ctx.connectionId, conn, found, isPlaceholder(found) && !runs);
          else if (runs && !isRegistered(conn, sourceObjectId)) await this.tombstoneEntity(db, ctx.connectionId, sourceObjectId);
        },
        term,
      ).catch(() => {});
      return found;
    });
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

  /**
   * Post-action re-sync: the affected entities' states, upserted through the writer's queue, never a
   * removal. Not in another process: the writer's stream carries the effect (and HA is not asked).
   */
  private async resyncTargets(
    connectionId: string,
    conn: Connection,
    haTarget: Record<string, unknown>,
  ): Promise<void> {
    const term = conn.term;
    if (term.owner !== true) return;
    const wantEntities = new Set((haTarget.entity_id as string[] | undefined) ?? []);
    const wantArea = haTarget.area_id as string | undefined;
    await this.takeList(conn, (states, running) => {
      const hits = states.filter((s) => {
        if (wantEntities.has(s.entity_id)) return true;
        const area = stateToRow(s, conn.cache).area;
        return wantArea != null && area != null && (conn.cache.areas.get(wantArea)?.name === area || wantArea === area);
      });
      return this.enqueue(
        conn,
        async (db) => {
          const runs = await running;
          for (const s of hits) await this.upsertEntity(db, connectionId, conn, s, isPlaceholder(s) && !runs);
        },
        term,
      );
    });
  }

  /** Inject a live connection (tests). It claims like start(); `timers` arms the retry and backoff timers. */
  registerConnection(
    connectionId: string,
    ws: HaWsClient,
    cache: CapabilityCache,
    userId: string,
    opts?: { timers?: boolean },
  ): void {
    if (this.connections.has(connectionId)) this.stop(connectionId);
    const conn = newConnection(ws, cache, userId, ++this.capSeqCounter, opts?.timers === true);
    this.connections.set(connectionId, conn);
    this.claim(connectionId, conn);
  }

  /** Test seam: the current claim is answered, and every write handed to the queue so far is applied. */
  private async idle(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) return;
    await conn.term.done;
    await conn.tail;
  }

  /**
   * Close + drop a connection: its WS, any pending rebuild and timer, and its session (which frees the
   * writer lock). The promise never rejects and settles when the session has ended.
   */
  stop(connectionId: string): Promise<void> {
    const conn = this.connections.get(connectionId);
    this.connections.delete(connectionId);
    if (!conn) return Promise.resolve();
    // Disarm the window AND release its waiter: clearing the timer alone would leave the coalesced
    // rebuild (and every event handler awaiting it) pending forever. Released, the drain resumes,
    // finds the connection gone, and installs nothing.
    if (conn.capWindow) {
      clearTimeout(conn.capWindow.timer);
      conn.capWindow.release();
    }
    if (conn.readTimer) clearTimeout(conn.readTimer);
    if (conn.checkTimer) clearInterval(conn.checkTimer);
    if (conn.claimTimer) clearTimeout(conn.claimTimer);
    conn.term = NOT_WRITER;
    const db = conn.db;
    conn.db = null;
    conn.ws.close();
    return db ? db.end().catch(() => {}) : Promise.resolve();
  }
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
    startingReads: 0,
    running: null,
    db: null,
    term: NOT_WRITER,
    tail: Promise.resolve(),
    claimTimer: null,
    checkTimer: null,
    timers,
  };
}

/** A registered, enabled entity: Home Assistant runs it, so its absence from a list is not a removal. */
function isRegistered(conn: Connection, entityId: string): boolean {
  const e = conn.cache.entities.get(entityId);
  return e !== undefined && !e.disabled_by;
}

/** True when the service declares a response (so call_service should set return_response). */
function serviceReturnsData(cache: CapabilityCache, domain: string, service: string): boolean {
  const def = cache.services[domain]?.[service] as (HaService & { response?: unknown }) | undefined;
  return def != null && (def as { response?: unknown }).response != null;
}
