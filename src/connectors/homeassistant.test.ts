// Home Assistant connector tests.
//   * catalog join (pure): cached entities × the service registry, supported_features gating,
//     admin/system exclusion, area/domain/entity filtering.
//   * dispatch (mocked WS + mocked selector): the correct call_service is built, ok:true from a
//     stubbed response, EXACTLY ONE dispatch (no retry on failure), and an async re-sync is fired.
//   * state→row mapping and area inheritance.
//   * removals (ADR 0004, mocked pool): state_changed→null issues the dedicated tombstone UPDATE
//     (a registry 'remove' writes no row); live writes carry the resurrect; the reconnect path
//     re-fetches the cache, re-lists, and sweeps with the states ∪ registry union + zero-state guard.
//     (Real-SQL behavior is verified in homeassistant.db.test.ts and homeassistant.order.db.test.ts.)
//   * every write goes through the connection's single writer, on its own session: here a stand-in
//     that takes the writer lock and sends every statement to the same observed mock.

import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the shared pool so upserts/queries are inert and observable.
const query = vi.fn(async () => ({ rows: [] as unknown[] }));
vi.mock("../db.js", () => ({ pool: { query: (...a: unknown[]) => (query as (...x: unknown[]) => unknown)(...a) } }));

// The record of changes' first-load bookkeeping: kept out of the observed pool calls (it has its own
// Postgres-backed tests in src/changes/first-load.db.test.ts).
vi.mock("../changes/first-load.js", () => ({
  startFullRead: async (_q: unknown, connectionId: string) => ({ connectionId, epoch: "0", loaded: true, startedAt: new Date(0), startedAtExact: "1970-01-01T00:00:00.000000Z", watchingSince: null }),
  finishFullRead: async () => {},
}));

// Mock the selector so the dispatch test controls the resolved target deterministically.
const resolveSelector = vi.fn();
vi.mock("../core/selector.js", () => ({
  resolveSelector: (...a: unknown[]) => (resolveSelector as (...x: unknown[]) => unknown)(...a),
}));

const {
  HomeAssistantConnector: Connector,
  buildCatalog,
  buildCapabilityCache,
  stateToRow,
  resolveArea,
  isAdminService,
  parseActionId,
  splitParams,
} = await import("./homeassistant.js");

import type { HomeEntityRow, CapabilityCache } from "./homeassistant.js";

/** The writer's own session, as a stand-in: it takes the writer lock, and every statement it is sent
 *  reaches the observed `query` mock (one writer per connection, src/connectors/homeassistant.ts). */
const session = () => ({
  on() {},
  async connect() {},
  async end() {},
  query: (sql: unknown, values?: unknown) =>
    /pg_try_advisory_lock/.test(String(sql))
      ? Promise.resolve({ rows: [{ ok: true }] })
      : (query as (...x: unknown[]) => Promise<unknown>)(sql, values),
});
const HomeAssistantConnector = class extends Connector {
  constructor(opts?: { capabilityRefreshDebounceMs?: number }) {
    super({ ...opts, openSession: () => session() as never });
  }
};
/** Register a connection (it claims the writer lock and lists once), then forget what that took. */
async function register(
  c: InstanceType<typeof HomeAssistantConnector>,
  id: string,
  ws: { calls?: unknown[]; command?: { mockClear(): void } },
  cache: CapabilityCache,
): Promise<void> {
  c.registerConnection(id, ws as never, cache, "u1");
  await (c as unknown as { idle(id: string): Promise<void> }).idle(id);
  query.mockClear();
  if (ws.calls) ws.calls.length = 0;
  ws.command?.mockClear();
}
/** Every write handed to the writer's queue so far is applied. */
const idle = (c: unknown, id = "c1") => (c as { idle(id: string): Promise<void> }).idle(id);

// ── A representative service registry (the shape get_services returns) ──────────
const SERVICES = {
  light: {
    turn_on: {
      description: "Turn on a light",
      fields: {
        brightness: { description: "0-255", selector: { number: {} }, filter: { supported_features: [1] } },
        rgb_color: { description: "color", selector: { object: {} }, filter: { supported_features: [16] } },
        transition: { description: "fade", selector: { number: {} } },
      },
    },
    turn_off: { description: "Turn off a light", fields: {} },
  },
  lock: {
    lock: { description: "Lock", fields: {} },
    unlock: { description: "Unlock", fields: {} },
  },
  scene: {
    turn_on: { description: "Activate a scene", fields: {} },
    reload: { description: "Reload scenes (admin)", fields: {} },
  },
  homeassistant: {
    restart: { description: "Restart HA (admin)", fields: {} },
    stop: { description: "Stop HA (admin)", fields: {} },
    turn_on: { description: "Generic turn_on", fields: {} },
  },
  hassio: {
    host_reboot: { description: "Reboot host (admin)", fields: {} },
  },
};

// ── Cached entities: a feature-rich light, a lock, a scene ──────────────────────
const ENTITIES: HomeEntityRow[] = [
  {
    source_object_id: "light.kitchen",
    entity_id: "light.kitchen",
    domain: "light",
    area: "Kitchen",
    state: "on",
    unit: null,
    availability: "online",
    state_timestamp: null,
    // supported_features 1|16 = 17 (brightness + color).
    attributes: { supported_features: 17, friendly_name: "Kitchen Light" },
  },
  {
    source_object_id: "lock.front",
    entity_id: "lock.front",
    domain: "lock",
    area: "Entry",
    state: "locked",
    unit: null,
    availability: "online",
    state_timestamp: null,
    attributes: { supported_features: 0 },
  },
  {
    source_object_id: "scene.movie_night",
    entity_id: "scene.movie_night",
    domain: "scene",
    area: null,
    state: "scening",
    unit: null,
    availability: "online",
    state_timestamp: null,
    attributes: {},
  },
];

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [] });
  resolveSelector.mockReset();
});

describe("policy declaration (#41)", () => {
  it("declares a push-STREAM policy — the served push_kind / caption vocabulary word", () => {
    const conn = new HomeAssistantConnector();
    expect(conn.policy.mode).toBe("push");
    expect(conn.policy.pushKind).toBe("stream"); // a live WS we hold open — never "Device controlled"
  });
});

describe("buildCatalog — the dynamic join", () => {
  it("offers light.turn_on (with brightness+color), lock.lock/unlock, scene.turn_on", () => {
    const catalog = buildCatalog(ENTITIES, SERVICES as never);
    const ids = catalog.map((a) => a.id);

    expect(ids).toContain("home.light.turn_on");
    expect(ids).toContain("home.light.turn_off");
    expect(ids).toContain("home.lock.lock");
    expect(ids).toContain("home.lock.unlock");
    expect(ids).toContain("home.scene.turn_on");

    const turnOn = catalog.find((a) => a.id === "home.light.turn_on")!;
    const paramNames = turnOn.params.map((p) => p.name);
    // feature 1 (brightness) + feature 16 (color) are present → both fields offered; transition is ungated.
    expect(paramNames).toContain("brightness");
    expect(paramNames).toContain("rgb_color");
    expect(paramNames).toContain("transition");
    expect(turnOn.domain).toBe("light");
    expect(turnOn.service).toBe("turn_on");
  });

  it("EXCLUDES admin/system services (homeassistant.restart/stop, hassio.*, *.reload)", () => {
    const ids = buildCatalog(ENTITIES, SERVICES as never).map((a) => a.id);
    expect(ids).not.toContain("home.homeassistant.restart");
    expect(ids).not.toContain("home.homeassistant.stop");
    expect(ids).not.toContain("home.hassio.host_reboot");
    expect(ids).not.toContain("home.scene.reload");
  });

  it("gates a feature-only field out when no entity supports it", () => {
    // A light with supported_features 1 (brightness only, no color bit 16).
    const dimOnly: HomeEntityRow[] = [{ ...ENTITIES[0], attributes: { supported_features: 1 } }];
    const turnOn = buildCatalog(dimOnly, SERVICES as never).find((a) => a.id === "home.light.turn_on")!;
    const names = turnOn.params.map((p) => p.name);
    expect(names).toContain("brightness");
    expect(names).not.toContain("rgb_color"); // color feature absent
    expect(names).toContain("transition"); // ungated field stays
  });

  it("filters by domain", () => {
    const ids = buildCatalog(ENTITIES, SERVICES as never, { domain: "lock" }).map((a) => a.id);
    expect(ids).toEqual(["home.lock.lock", "home.lock.unlock"]);
  });

  it("filters by entityId", () => {
    const ids = buildCatalog(ENTITIES, SERVICES as never, { entityId: "scene.movie_night" }).map((a) => a.id);
    expect(ids).toEqual(["home.scene.turn_on"]);
  });

  it("filters by area", () => {
    const ids = buildCatalog(ENTITIES, SERVICES as never, { area: "Entry" }).map((a) => a.id);
    expect(ids).toEqual(["home.lock.lock", "home.lock.unlock"]);
  });
});

describe("isAdminService", () => {
  it("denies the admin set, allows real control services", () => {
    expect(isAdminService("homeassistant", "restart")).toBe(true);
    expect(isAdminService("homeassistant", "stop")).toBe(true);
    expect(isAdminService("hassio", "host_reboot")).toBe(true);
    expect(isAdminService("scene", "reload")).toBe(true);
    expect(isAdminService("automation", "reload")).toBe(true);
    expect(isAdminService("light", "turn_on")).toBe(false);
    expect(isAdminService("scene", "turn_on")).toBe(false);
    expect(isAdminService("automation", "trigger")).toBe(false);
  });
});

describe("parseActionId / splitParams", () => {
  it("parses home.<domain>.<service>", () => {
    expect(parseActionId("home.light.turn_on")).toEqual({ domain: "light", service: "turn_on" });
    expect(() => parseActionId("light.turn_on")).toThrow();
    expect(() => parseActionId("home.light")).toThrow();
  });

  it("splits selector keys from service_data", () => {
    const { selector, serviceData } = splitParams({
      area: "kitchen",
      domain: "light",
      brightness: 128,
      transition: 2,
    });
    expect(selector).toEqual({ area: "kitchen", domain: "light" });
    expect(serviceData).toEqual({ brightness: 128, transition: 2 });
  });
});

describe("stateToRow / resolveArea", () => {
  it("maps an HA state → a HomeEntityRow (domain from prefix, attributes preserved)", () => {
    const row = stateToRow({
      entity_id: "light.kitchen",
      state: "on",
      attributes: { brightness: 200, unit_of_measurement: "%", supported_features: 17 },
      last_changed: "2026-06-06T00:00:00Z",
    });
    expect(row.domain).toBe("light");
    expect(row.state).toBe("on");
    expect(row.unit).toBe("%");
    expect(row.availability).toBe("online");
    expect(row.attributes?.supported_features).toBe(17);
    expect(row.state_timestamp).toBe("2026-06-06T00:00:00Z");
  });

  it("maps unavailable/unknown to availability", () => {
    expect(stateToRow({ entity_id: "x.y", state: "unavailable", attributes: {} }).availability).toBe("unavailable");
    expect(stateToRow({ entity_id: "x.y", state: "unknown", attributes: {} }).availability).toBe("unknown");
  });

  it("resolves area via entity→device→area inheritance", () => {
    const cache: CapabilityCache = buildCapabilityCache(
      {},
      [{ area_id: "kitchen", name: "Kitchen" }],
      [{ id: "dev1", area_id: "kitchen" }],
      [{ entity_id: "light.k", device_id: "dev1", area_id: null }],
    );
    expect(resolveArea("light.k", cache)).toBe("Kitchen");
    // direct entity area_id wins over the device's
    const cache2: CapabilityCache = buildCapabilityCache(
      {},
      [{ area_id: "den", name: "Den" }],
      [{ id: "dev1", area_id: "kitchen" }],
      [{ entity_id: "light.k", device_id: "dev1", area_id: "den" }],
    );
    expect(resolveArea("light.k", cache2)).toBe("Den");
  });
});

// ── Dispatch: a fake WS injected via registerConnection ─────────────────────────
function fakeWs(opts: { onCall?: (fields: Record<string, unknown>) => unknown; throwOnCall?: boolean }) {
  const calls: { type: string; fields: Record<string, unknown> }[] = [];
  return {
    calls,
    command: vi.fn(async (type: string, fields: Record<string, unknown> = {}) => {
      calls.push({ type, fields });
      if (type === "call_service") {
        if (opts.throwOnCall) throw new Error("ws boom");
        return opts.onCall ? opts.onCall(fields) : { context: { id: "ctx-1" } };
      }
      if (type === "get_states") return []; // re-sync fetch
      return [];
    }),
    close: vi.fn(),
  };
}

function cacheWith(areas: { area_id: string; name: string }[] = [{ area_id: "kitchen", name: "Kitchen" }]): CapabilityCache {
  return buildCapabilityCache(SERVICES as never, areas, [], []);
}

const CTX = { userId: "u1", connectionId: "c1", secretRef: null as string | null };

describe("execute — single dispatch, no retry, async re-sync", () => {
  it("builds the correct call_service from a selector + service_data and returns ok:true", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({ onCall: () => ({ context: { id: "ctx-9" } }) });
    await register(conn, "c1", ws, cacheWith());

    resolveSelector.mockResolvedValue({ area_id: "Kitchen", entity_id: ["light.kitchen"] });

    const res = await conn.execute("home.light.turn_on", { area: "kitchen", brightness: 128 }, CTX);

    expect(res.ok).toBe(true);
    const call = ws.calls.find((c) => c.type === "call_service")!;
    expect(call.fields.domain).toBe("light");
    expect(call.fields.service).toBe("turn_on");
    // area name → area_id; entity list preserved.
    expect((call.fields.target as Record<string, unknown>).area_id).toBe("kitchen");
    expect((call.fields.target as Record<string, unknown>).entity_id).toEqual(["light.kitchen"]);
    // selector keys stripped from service_data; the real data passed through.
    expect(call.fields.service_data).toEqual({ brightness: 128 });
  });

  it("dispatches EXACTLY ONCE and does NOT retry on failure → ok:false 'unknown — not retried'", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({ throwOnCall: true });
    await register(conn, "c1", ws, cacheWith());
    resolveSelector.mockResolvedValue({ entity_id: ["light.kitchen"] });

    const res = await conn.execute("home.light.turn_on", { entityId: "light.kitchen" }, CTX);

    expect(res.ok).toBe(false);
    expect(res.detail).toBe("unknown — not retried");
    const callServiceCount = ws.calls.filter((c) => c.type === "call_service").length;
    expect(callServiceCount).toBe(1); // exactly one dispatch, no retry
  });

  it("a selector that does not resolve → ok:false, never dispatches", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({});
    await register(conn, "c1", ws, cacheWith());
    resolveSelector.mockRejectedValue(new Error("selector: no entity matches"));

    const res = await conn.execute("home.light.turn_on", { area: "garage" }, CTX);
    expect(res.ok).toBe(false);
    expect(ws.calls.filter((c) => c.type === "call_service").length).toBe(0);
  });

  it("fires an async targeted re-sync (a get_states) after a successful dispatch", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({ onCall: () => ({ ok: true }) });
    await register(conn, "c1", ws, cacheWith());
    resolveSelector.mockResolvedValue({ entity_id: ["light.kitchen"] });

    await conn.execute("home.light.turn_on", { entityId: "light.kitchen" }, CTX);
    // let the non-blocking re-sync microtask run
    await new Promise((r) => setTimeout(r, 0));

    const getStates = ws.calls.filter((c) => c.type === "get_states").length;
    expect(getStates).toBeGreaterThanOrEqual(1);
  });

  // #105 item 2 / #98 item 9: this pre-dispatch failure used to answer 'unknown — not retried',
  // which tells an agent "the gateway does not know what happened" when it actually means "nothing
  // was sent". Nothing keys off the string (core/actions.ts names its own conditions the same way),
  // so this is a display change — the ok:false contract and the no-dispatch behaviour are unchanged.
  it("no live connection → ok:false (never throws), NAMING the condition instead of 'unknown'", async () => {
    const conn = new HomeAssistantConnector();
    const res = await conn.execute("home.light.turn_on", { entityId: "light.kitchen" }, CTX);
    expect(res.ok).toBe(false);
    expect(res.detail).toBe(
      "home assistant: no live connection for this connection id — nothing was dispatched",
    );
    // The whole point: it must NOT claim the outcome is unknown, because nothing reached HA. That
    // wording is reserved for a throw from the one call_service, where the outcome really is unknown.
    expect(String(res.detail)).not.toContain("unknown");
    // …and it still leaks nothing: no token, no HA address.
    expect(String(res.detail)).not.toMatch(/tok|http/i);
  });
});

// ── bounded-action-dispatch (ADR 0038): the dispatch signal. HA answers `call_service` only when the
//    service COMPLETES, so a script can outlive core's bounded wait. The signal is the ONLY evidence
//    core has that the action really left for HA — it must fire exactly once, immediately before the
//    send, and never on a path that dispatches nothing.
describe("execute — signalDispatched marks the moment the dispatch leaves", () => {
  it("fires exactly once, AFTER the selector resolved and BEFORE call_service", async () => {
    const conn = new HomeAssistantConnector();
    const order: string[] = [];
    const ws = fakeWs({
      onCall: () => {
        order.push("call_service");
        return { ok: true };
      },
    });
    await register(conn, "c1", ws, cacheWith());
    resolveSelector.mockImplementation(async () => {
      order.push("selector");
      return { entity_id: ["light.kitchen"] };
    });

    const res = await conn.execute(
      "home.light.turn_on",
      { entityId: "light.kitchen" },
      { ...CTX, signalDispatched: () => order.push("signal") },
    );

    expect(res.ok).toBe(true);
    expect(order).toEqual(["selector", "signal", "call_service"]);
    resolveSelector.mockReset();
  });

  it("NEVER fires on a path that dispatches nothing (no connection / admin denied / bad selector)", async () => {
    const signals: string[] = [];
    const signalCtx = { ...CTX, signalDispatched: () => signals.push("x") };

    // 1. no live WS for this connection
    await new HomeAssistantConnector().execute("home.light.turn_on", {}, signalCtx);

    // 2. an admin/system service, with a perfectly resolvable selector
    const admin = new HomeAssistantConnector();
    await register(admin, "c1", fakeWs({}), cacheWith());
    resolveSelector.mockResolvedValue({ entity_id: ["scene.movie_night"] });
    await admin.execute("home.homeassistant.restart", { entityId: "scene.movie_night" }, signalCtx);

    // 3. a selector that does not resolve
    const bad = new HomeAssistantConnector();
    await register(bad, "c1", fakeWs({}), cacheWith());
    resolveSelector.mockRejectedValue(new Error("selector: no entity matches"));
    await bad.execute("home.light.turn_on", { area: "garage" }, signalCtx);

    // Claiming "it was sent" for any of these would be the lie the tri-state exists to avoid.
    expect(signals).toEqual([]);
  });

  it("a connector context without the callback still dispatches (the signal is optional)", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({ onCall: () => ({ ok: true }) });
    await register(conn, "c1", ws, cacheWith());
    resolveSelector.mockResolvedValue({ entity_id: ["light.kitchen"] });

    const res = await conn.execute("home.light.turn_on", { entityId: "light.kitchen" }, CTX);
    expect(res.ok).toBe(true);
    expect(ws.calls.filter((c) => c.type === "call_service").length).toBe(1);
  });
});

// ── FIX 1 (HIGH): admin/system services must be excluded from DISPATCH, not just the catalog. ──
describe("execute — admin/system denylist enforced on dispatch", () => {
  it.each([
    "home.homeassistant.restart",
    "home.hassio.host_reboot",
    "home.scene.reload",
  ])("denies %s → ok:false and NEVER calls call_service", async (actionId) => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({});
    await register(conn, "c1", ws, cacheWith());
    // A resolvable selector — proving the denial happens BEFORE selector/dispatch, not because of it.
    resolveSelector.mockResolvedValue({ entity_id: ["scene.movie_night"] });

    const res = await conn.execute(actionId, { entityId: "scene.movie_night" }, CTX);

    expect(res.ok).toBe(false);
    expect(res.detail).toBe("admin/system service not permitted (device/entity control only)");
    // The live dispatch must never fire for an admin/system service.
    expect(ws.calls.filter((c) => c.type === "call_service").length).toBe(0);
  });
});

// ── FIX 2 (MEDIUM): raw HA targeting keys must not smuggle a target past the resolved selector. ──
describe("execute — raw targeting keys are stripped from service_data", () => {
  it("drops area_id/device_id/label_id/target; the target comes only from the resolved selector", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({ onCall: () => ({ ok: true }) });
    await register(conn, "c1", ws, cacheWith());
    // The resolved selector is the ONLY source of the target.
    resolveSelector.mockResolvedValue({ entity_id: ["light.kitchen"] });

    const res = await conn.execute(
      "home.light.turn_on",
      {
        entityId: "light.kitchen",
        brightness: 128,
        // Raw HA targeting keys an agent might try to smuggle:
        area_id: "garage",
        device_id: "dev-evil",
        label_id: "label-evil",
        target: { entity_id: ["lock.front"] },
      },
      CTX,
    );

    expect(res.ok).toBe(true);
    const call = ws.calls.find((c) => c.type === "call_service")!;
    // service_data carries ONLY the real service data — none of the raw targeting keys leak through.
    expect(call.fields.service_data).toEqual({ brightness: 128 });
    const sd = call.fields.service_data as Record<string, unknown>;
    expect(sd).not.toHaveProperty("area_id");
    expect(sd).not.toHaveProperty("device_id");
    expect(sd).not.toHaveProperty("label_id");
    expect(sd).not.toHaveProperty("target");
    // The target is exactly what the resolved selector produced (no smuggled garage/lock).
    expect(call.fields.target).toEqual({ entity_id: ["light.kitchen"] });
  });
});

// ── Removals (ADR 0004) — tombstone writes, resurrect, and the reconnect path ───
/** The connector's private write/read paths the removal tests drive directly. */
interface HaPrivate {
  onEvent(connectionId: string, ev: { event_type: string; data: unknown }): Promise<void>;
  onWsReconnect(connectionId: string): Promise<void>;
  installCapabilityCache(connectionId: string): Promise<void>;
  connections: Map<string, { cache: CapabilityCache }>;
}

/** A fake WS rich enough for the reconnect path (capability-cache commands + get_states). */
function fakeWsSnapshot(opts: { states?: unknown[]; registryEntities?: unknown[] }) {
  const calls: { type: string; fields: Record<string, unknown> }[] = [];
  return {
    calls,
    command: vi.fn(async (type: string, fields: Record<string, unknown> = {}) => {
      calls.push({ type, fields });
      if (type === "get_states") return opts.states ?? [];
      if (type === "get_services") return {};
      if (type === "config/area_registry/list") return [];
      if (type === "config/device_registry/list") return [];
      if (type === "config/entity_registry/list") return opts.registryEntities ?? [];
      return [];
    }),
    close: vi.fn(),
  };
}

/** The mocked pool's calls as { sql, params } for SQL-level assertions. */
function sqlCalls(): { sql: string; params: unknown[] }[] {
  return query.mock.calls.map((c: unknown[]) => ({
    sql: String(c[0]),
    params: (c[1] as unknown[]) ?? [],
  }));
}

const isTombstone = (c: { sql: string }) =>
  /update home_entities set deleted_at = now\(\)/.test(c.sql) && c.sql.includes("source_object_id = $2");
const isReconcile = (c: { sql: string }) =>
  /update home_entities set deleted_at = now\(\)/.test(c.sql) && c.sql.includes("any($2)");
// The live path writes `insert into home_entities`; the batched snapshot path goes through the
// runner's shared builder, which quotes identifiers (`insert into "home_entities"`). Both are upserts.
const isUpsert = (c: { sql: string }) => /insert into "?home_entities"?/.test(c.sql);
/** How many VALUES tuples one insert statement carries (1 = the single-row live path). */
const tupleCount = (sql: string) => (sql.match(/\(\$\d+(?:, \$\d+)*\)/g) ?? []).length;

describe("onEvent — removal signals tombstone (ADR 0004)", () => {
  it("state_changed with new_state:null issues the dedicated tombstone UPDATE, never the upsert", async () => {
    const conn = new HomeAssistantConnector();
    await register(conn, "c1", fakeWsSnapshot({}), cacheWith());

    await (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "state_changed",
      data: { entity_id: "light.gone", new_state: null },
    });

    const calls = sqlCalls();
    const tombstones = calls.filter(isTombstone);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0].params).toEqual(["c1", "light.gone"]);
    expect(tombstones[0].sql).toContain("deleted_at is null"); // preserves an existing timestamp
    expect(calls.filter(isUpsert)).toHaveLength(0); // a deletion stub never inserts a ghost row
  });

  it("a later state_changed WITH a state writes the resurrecting upsert (deleted_at = null, both arms)", async () => {
    const conn = new HomeAssistantConnector();
    await register(conn, "c1", fakeWsSnapshot({}), cacheWith());

    await (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "state_changed",
      data: { entity_id: "light.gone", new_state: { entity_id: "light.gone", state: "on", attributes: {} } },
    });

    const upserts = sqlCalls().filter(isUpsert);
    expect(upserts).toHaveLength(1);
    // INSERT arm carries the literal null; the conflict arm clears it on every live write.
    expect(upserts[0].sql).toMatch(/now\(\), null/);
    expect(upserts[0].sql).toMatch(/deleted_at = null/);
  });

  // A registry removal is followed by the entity's null state, and that removes the row; removing it
  // here as well gave removed, returned, removed when a list fell between the two.
  it("entity_registry_updated action:'remove' writes no row and still rebuilds the capability cache", async () => {
    // Debounce 0: this asserts the rebuild still HAPPENS, not how it is coalesced (that is the
    // 'capability refresh coalescing' suite below). onEvent awaits the coalesced rebuild either way.
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const ws = fakeWsSnapshot({});
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "entity_registry_updated",
      data: { action: "remove", entity_id: "lock.front" },
    });

    expect(sqlCalls().filter(isTombstone)).toHaveLength(0);
    // The existing registry-event behavior is preserved: the cache is re-fetched.
    expect(ws.calls.map((c) => c.type)).toContain("get_services");
    expect(ws.calls.map((c) => c.type)).toContain("config/entity_registry/list");
  });

  it("entity_registry_updated with a non-remove action rebuilds the cache WITHOUT tombstoning", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const ws = fakeWsSnapshot({});
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "entity_registry_updated",
      data: { action: "update", entity_id: "lock.front" },
    });

    expect(sqlCalls().filter(isTombstone)).toHaveLength(0);
    expect(ws.calls.map((c) => c.type)).toContain("get_services");
  });
});

describe("onWsReconnect — re-fetch the cache, re-snapshot, reconcile", () => {
  it("upserts the snapshot and sweeps against states ∪ registry, with no fence (one writer, in order)", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({
      states: [{ entity_id: "light.kitchen", state: "on", attributes: {} }],
      // In the registry but missing from the state snapshot (a slow-loading integration).
      registryEntities: [{ entity_id: "sensor.slow", device_id: null, area_id: null }],
    });
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onWsReconnect("c1");

    // The capability cache was re-fetched and the snapshot re-pulled.
    const types = ws.calls.map((c) => c.type);
    expect(types).toContain("get_services");
    expect(types).toContain("config/entity_registry/list");
    expect(types).toContain("get_states");

    const calls = sqlCalls();
    expect(calls.filter(isUpsert)).toHaveLength(1); // the one live state
    const reconciles = calls.filter(isReconcile);
    expect(reconciles).toHaveLength(1);
    const [connectionId, liveIds] = reconciles[0].params as [string, string[]];
    expect(connectionId).toBe("c1");
    // The union: the snapshot's states AND the registry's ids both count as live.
    expect(liveIds).toContain("light.kitchen");
    expect(liveIds).toContain("sensor.slow");
    // Never re-stamp a tombstone. No fence: nothing else writes between the list's frame and its sweep.
    expect(reconciles[0].sql).toContain("deleted_at is null");
    expect(reconciles[0].sql).not.toMatch(/ingested_at </);
  });

  it("a zero-state snapshot SKIPS the reconcile entirely (a fault, never mass-tombstone)", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({
      states: [],
      registryEntities: [{ entity_id: "sensor.slow", device_id: null, area_id: null }],
    });
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onWsReconnect("c1");

    expect(sqlCalls().filter(isReconcile)).toHaveLength(0);
    expect(sqlCalls().filter(isUpsert)).toHaveLength(0);
  });

  it("no registered connection → a no-op (never throws)", async () => {
    const conn = new HomeAssistantConnector();
    await (conn as unknown as HaPrivate).onWsReconnect("c-unknown");
    expect(sqlCalls()).toHaveLength(0);
  });
});

// ── #5 freshness: markSynced stamps connectors.last_synced_at on snapshot + throttled on events ──
const isMarkSynced = (c: { sql: string }) =>
  /update connectors set last_synced_at = now\(\)/.test(c.sql);

describe("markSynced — freshness stamping (#5)", () => {
  const stateChanged = {
    event_type: "state_changed",
    data: {
      entity_id: "light.kitchen",
      new_state: { entity_id: "light.kitchen", state: "on", attributes: {} },
    },
  };

  it("stamps connectors.last_synced_at (status='active', errors cleared) on a snapshot", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({ states: [{ entity_id: "light.kitchen", state: "on", attributes: {} }] });
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onWsReconnect("c1");

    const marks = sqlCalls().filter(isMarkSynced);
    expect(marks).toHaveLength(1); // the first-sync signal fired once on the snapshot
    expect(marks[0].params).toEqual(["c1"]);
    expect(marks[0].sql).toContain("status = 'active'");
    expect(marks[0].sql).toContain("last_error = null");
    expect(marks[0].sql).toContain("last_error_at = null");
  });

  it("markSynced is guarded to active/error — cannot resurrect a paused/revoked connection", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({ states: [{ entity_id: "light.kitchen", state: "on", attributes: {} }] });
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onWsReconnect("c1");

    const marks = sqlCalls().filter(isMarkSynced);
    expect(marks).toHaveLength(1);
    // The WHERE carries the status guard: an in-flight onEvent racing a pause/revoke can never
    // flip a 'paused'/'revoked' row back to false-healthy 'active' (mirrors bootstrap.ts).
    expect(marks[0].sql).toMatch(/status in \('active',\s*'error'\)/);
    // …while still doing its job: stamping freshness.
    expect(marks[0].sql).toMatch(/last_synced_at = now\(\)/);
  });

  it("does NOT stamp last_synced_at on a zero-state snapshot (a fault, never claim fresh)", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({ states: [] });
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onWsReconnect("c1");

    expect(sqlCalls().filter(isMarkSynced)).toHaveLength(0);
  });

  it("throttles markSynced to at most once per 5s across rapid state_changed events", async () => {
    const conn = new HomeAssistantConnector();
    await register(conn, "c1", fakeWsSnapshot({}), cacheWith());
    const nowSpy = vi.spyOn(Date, "now");
    const T0 = 1_700_000_000_000; // a realistic epoch ms so the (?? 0) default always fires first

    // t=T0: first live event stamps (T0 - 0 ≫ 5s).
    nowSpy.mockReturnValue(T0);
    await (conn as unknown as HaPrivate).onEvent("c1", stateChanged);
    // t=T0+1000 and t=T0+4999: inside the 5s window → throttled (no extra stamp).
    nowSpy.mockReturnValue(T0 + 1_000);
    await (conn as unknown as HaPrivate).onEvent("c1", stateChanged);
    nowSpy.mockReturnValue(T0 + 4_999);
    await (conn as unknown as HaPrivate).onEvent("c1", stateChanged);
    expect(sqlCalls().filter(isMarkSynced)).toHaveLength(1);

    // t=T0+5000: window elapsed → a second stamp fires.
    nowSpy.mockReturnValue(T0 + 5_000);
    await (conn as unknown as HaPrivate).onEvent("c1", stateChanged);
    expect(sqlCalls().filter(isMarkSynced)).toHaveLength(2);

    // Every state_changed still upserts the entity regardless of the freshness throttle.
    expect(sqlCalls().filter(isUpsert).length).toBe(4);
    nowSpy.mockRestore();
  });

  it("throttles per connection independently", async () => {
    const conn = new HomeAssistantConnector();
    await register(conn, "c1", fakeWsSnapshot({}), cacheWith());
    await register(conn, "c2", fakeWsSnapshot({}), cacheWith());
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    await (conn as unknown as HaPrivate).onEvent("c1", stateChanged);
    await (conn as unknown as HaPrivate).onEvent("c2", stateChanged);

    const marks = sqlCalls().filter(isMarkSynced);
    expect(marks).toHaveLength(2); // c1 and c2 each stamp once — separate throttle windows
    expect(marks.map((m) => m.params[0]).sort()).toEqual(["c1", "c2"]);
    nowSpy.mockRestore();
  });
});

// ── fetchRecordLive — the fetch_live {id} drill (Wave 5) ────────────────────────
describe("fetchRecordLive — one get_states; the writer upserts or tombstones in its queue", () => {
  const SCTX = { userId: "u1", connectionId: "c1", secretRef: null as string | null, secret: "tok-live" };

  it("a live entity returns the raw state AND writes the resurrecting upsert (deleted_at cleared)", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({
      states: [
        { entity_id: "light.kitchen", state: "on", attributes: { brightness: 100 } },
        { entity_id: "lock.front", state: "locked", attributes: {} },
      ],
    });
    await register(conn, "c1", ws, cacheWith());

    const out = await conn.fetchRecordLive(SCTX, "light.kitchen");
    await idle(conn); // the answer does not wait for the write; the write follows in the queue

    // The raw provider payload, client-side filtered from ONE get_states (no per-entity read exists).
    expect(out).toMatchObject({ entity_id: "light.kitchen", state: "on" });
    expect(ws.calls.filter((c) => c.type === "get_states")).toHaveLength(1);

    // Live truth lands in the cache: exactly one upsert (the found entity only), resurrect arms intact.
    const upserts = sqlCalls().filter(isUpsert);
    expect(upserts).toHaveLength(1);
    expect(upserts[0].params).toContain("light.kitchen");
    expect(upserts[0].sql).toMatch(/now\(\), null/); // INSERT arm: deleted_at null
    expect(upserts[0].sql).toMatch(/deleted_at = null/); // conflict arm: every live write resurrects
    expect(sqlCalls().filter(isTombstone)).toHaveLength(0);
  });

  it("an entity ABSENT from the snapshot is tombstoned and null is returned ('the source says gone')", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWsSnapshot({
      states: [{ entity_id: "light.kitchen", state: "on", attributes: {} }],
    });
    await register(conn, "c1", ws, cacheWith());

    const out = await conn.fetchRecordLive(SCTX, "light.gone");
    await idle(conn);

    expect(out).toBeNull();
    const tombstones = sqlCalls().filter(isTombstone);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0].params).toEqual(["c1", "light.gone"]);
    // The dedicated UPDATE, never the upsert — a deletion never inserts a ghost row (ADR 0004 #4).
    expect(sqlCalls().filter(isUpsert)).toHaveLength(0);
  });

  it("no live WS connection -> throws naming the condition, NEVER the token", async () => {
    const conn = new HomeAssistantConnector();
    const err = await conn
      .fetchRecordLive({ ...SCTX, secret: "super-secret-token" }, "light.kitchen")
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("no live connection");
    expect((err as Error).message).not.toContain("super-secret-token");
    expect(sqlCalls()).toHaveLength(0); // no write on the failure path
  });
});

describe("listActions — cache-only", () => {
  it("returns [] when no live connection/cache exists (no live HA call)", async () => {
    const conn = new HomeAssistantConnector();
    const out = await conn.listActions(CTX);
    expect(out).toEqual([]);
  });

  it("serves the join from the cache + the DB-loaded entities", async () => {
    const conn = new HomeAssistantConnector();
    const ws = fakeWs({});
    await register(conn, "c1", ws, cacheWith());
    // The connector loads cached entities from the DB (mocked pool).
    query.mockResolvedValueOnce({
      rows: ENTITIES.map((e) => ({ ...e })),
    });
    const out = await conn.listActions(CTX);
    const ids = out.map((a) => a.id);
    expect(ids).toContain("home.light.turn_on");
    expect(ids).toContain("home.lock.lock");
    // it served from cache: no call_service / get_states hit the WS during listActions.
    expect(ws.calls.length).toBe(0);
  });
});

// ── perf-ingest-batching: the snapshot writer and the coalesced capability rebuild ───────────────
describe("snapshot writes are batched (finding sync-4)", () => {
  it("M entities cost M/batch statements, not M — and the rows are the same rows", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const states = Array.from({ length: 450 }, (_, i) => ({
      entity_id: `light.n${String(i).padStart(3, "0")}`,
      state: "on",
      attributes: { friendly_name: `N${i}` },
    }));
    const ws = fakeWsSnapshot({ states });
    await register(conn, "c1", ws, cacheWith());

    await (conn as unknown as HaPrivate).onWsReconnect("c1");

    const upserts = sqlCalls().filter(isUpsert);
    // 450 entities in 3 statements (the shared writer's 200-row batches), not 450 statements.
    expect(upserts).toHaveLength(3);
    expect(upserts.reduce((n, c) => n + tupleCount(c.sql), 0)).toBe(450);
    // Still the resurrecting upsert on the same conflict key, still fully parameterized.
    expect(upserts[0].sql).toContain('on conflict ("connection_id", "source_object_id") do update set');
    expect(upserts[0].sql).toContain('"deleted_at" = excluded."deleted_at"');
    expect(upserts[0].sql).not.toContain("light.n000"); // ids are bound, never interpolated
    expect(upserts[0].params).toContain("light.n000");
  });

  it("a reserved 'union:' entity is skipped per row (warn, no throw) and the rest of the snapshot still lands", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const ws = fakeWsSnapshot({
      states: [
        { entity_id: "light.ok1", state: "on", attributes: {} },
        { entity_id: "union:forged", state: "on", attributes: {} },
        { entity_id: "light.ok2", state: "on", attributes: {} },
      ],
    });
    await register(conn, "c1", ws, cacheWith());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await (conn as unknown as HaPrivate).onWsReconnect("c1");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }

    const upserts = sqlCalls().filter(isUpsert);
    expect(upserts).toHaveLength(1);
    expect(tupleCount(upserts[0].sql)).toBe(2); // the two real entities, never the forged one
    expect(upserts[0].params).not.toContain("union:forged");
  });

  it("the LIVE state_changed path stays single-row (latency, not throughput)", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    await register(conn, "c1", fakeWsSnapshot({}), cacheWith());

    await (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "state_changed",
      data: { entity_id: "light.k", new_state: { entity_id: "light.k", state: "on", attributes: {} } },
    });

    const upserts = sqlCalls().filter(isUpsert);
    expect(upserts).toHaveLength(1);
    // The untouched hand-written single-row writer: unquoted table, SQL now(), one VALUES tuple.
    expect(upserts[0].sql).toMatch(/insert into home_entities/);
    expect(upserts[0].sql).toMatch(/now\(\), null/);
    expect(upserts[0].sql).not.toMatch(/\),\s*\(\$/); // never a second tuple
  });
});

describe("capability refresh coalescing (findings sync-5 / act-3)", () => {
  /** A WS whose get_services can be made slow, and whose registry answers are identifiable. */
  function fakeWsCapability(opts: { delaysMs?: number[]; marks?: string[] } = {}) {
    let n = 0;
    const calls: string[] = [];
    return {
      calls,
      command: vi.fn(async (type: string) => {
        calls.push(type);
        if (type === "get_services") {
          const i = n++;
          const delay = opts.delaysMs?.[i] ?? 0;
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          const mark = opts.marks?.[i] ?? `svc-${i}`;
          return { [mark]: { turn_on: { description: mark, fields: {} } } };
        }
        if (type === "get_states") return [];
        return [];
      }),
      close: vi.fn(),
    };
  }

  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const servicesOf = (conn: InstanceType<typeof HomeAssistantConnector>) =>
    Object.keys(((conn as unknown as HaPrivate).connections.get("c1") as { cache: CapabilityCache }).cache.services);

  it("a BURST of registry/service events collapses into ONE rebuild, not one per event", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 5 });
    const ws = fakeWsCapability();
    await register(conn, "c1", ws, cacheWith());

    // 40 events, dispatched exactly as the WS client does it: fire-and-forget, all at once.
    const burst = Array.from({ length: 40 }, (_, i) =>
      (conn as unknown as HaPrivate).onEvent("c1", {
        event_type: i % 2 === 0 ? "service_registered" : "area_registry_updated",
        data: {},
      }),
    );
    await Promise.all(burst);

    // Before: 40 events → 40 concurrent rebuilds → 160 in-flight WS commands on one socket.
    const rebuilds = ws.calls.filter((t) => t === "get_services").length;
    expect(rebuilds).toBe(1);
    expect(ws.calls).toHaveLength(4); // exactly one four-command refetch
  });

  it("events arriving DURING a rebuild get exactly one more rebuild, not one each", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const ws = fakeWsCapability({ delaysMs: [20] }); // the first rebuild is slow
    await register(conn, "c1", ws, cacheWith());

    const first = (conn as unknown as HaPrivate).onEvent("c1", { event_type: "service_registered", data: {} });
    await new Promise((r) => setTimeout(r, 5)); // land inside the first rebuild
    const during = Array.from({ length: 5 }, () =>
      (conn as unknown as HaPrivate).onEvent("c1", { event_type: "service_removed", data: {} }),
    );
    await Promise.all([first, ...during]);

    expect(ws.calls.filter((t) => t === "get_services")).toHaveLength(2); // the first + one catch-up
  });

  it("a SLOW rebuild that resolves late can never overwrite a FRESHER cache (the stale-overwrite race)", async () => {
    // The falsifier for the race the old `conn.cache = await this.fetchCapabilityCache(ws)` had:
    // two overlapping rebuilds, the OLDER one slower, so it resolves LAST. Version wins, not clock.
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const ws = fakeWsCapability({ delaysMs: [30, 0], marks: ["stale", "fresh"] });
    await register(conn, "c1", ws, cacheWith());

    const slow = (conn as unknown as HaPrivate).installCapabilityCache("c1"); // seq 1, 30ms
    const fast = (conn as unknown as HaPrivate).installCapabilityCache("c1"); // seq 2, immediate
    await Promise.all([slow, fast]);

    expect(servicesOf(conn)).toEqual(["fresh"]); // NOT 'stale', even though it resolved last
  });

  it("a reconnect rebuild is immediate and still wins over an older in-flight event rebuild", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 0 });
    const ws = fakeWsCapability({ delaysMs: [30, 0], marks: ["stale", "fresh"] });
    await register(conn, "c1", ws, cacheWith());

    const evented = (conn as unknown as HaPrivate).onEvent("c1", { event_type: "service_registered", data: {} });
    await (conn as unknown as HaPrivate).onWsReconnect("c1");
    await evented;

    expect(servicesOf(conn)).toEqual(["fresh"]);
  });

  it("stop() releases a rebuild that is still in its window — no hung promise, no late WS traffic", async () => {
    // A cleared timer with nobody releasing the waiter would leave this promise pending forever,
    // retaining the connection and every handler awaiting it.
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 60_000 });
    const ws = fakeWsCapability();
    await register(conn, "c1", ws, cacheWith());

    const pending = (conn as unknown as HaPrivate).onEvent("c1", { event_type: "service_registered", data: {} });
    await Promise.resolve();
    conn.stop("c1");

    await expect(pending).resolves.toBeUndefined(); // settles immediately, not in 60s
    expect(ws.calls.filter((t) => t === "get_services")).toHaveLength(0); // nothing was fetched
    expect(ws.close).toHaveBeenCalled();
  });

  it("stop() during the FETCH phase ends the loop — no fresh window armed on a dead connection", async () => {
    // The other half of stop(): landing mid-window is released by stop() itself, but landing
    // mid-FETCH has no window to release, and an event that arrived during that fetch would
    // otherwise arm one more round against a connection that no longer exists.
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 10 });
    const ws = fakeWsCapability({ delaysMs: [40] });
    await register(conn, "c1", ws, cacheWith());
    // Counting ROUNDS, not fetches: a round on a dead connection returns early, so the WS traffic
    // looks identical either way — the extra armed window is the only thing that differs.
    const rounds = vi.spyOn(
      conn as unknown as { installCapabilityCache: (id: string) => Promise<void> },
      "installCapabilityCache",
    );

    const first = (conn as unknown as HaPrivate).onEvent("c1", { event_type: "service_registered", data: {} });
    await tick(25); // past the window, inside the fetch
    const during = (conn as unknown as HaPrivate).onEvent("c1", { event_type: "service_removed", data: {} });
    conn.stop("c1");

    await expect(Promise.all([first, during])).resolves.toBeTruthy(); // both settle, neither hangs
    expect(rounds).toHaveBeenCalledTimes(1); // the dirty flag does NOT buy another round
    expect(ws.calls.filter((t) => t === "get_services")).toHaveLength(1);
  });

  it("an entity registry removal writes no row, before or after the rebuild: the null state that follows does", async () => {
    const conn = new HomeAssistantConnector({ capabilityRefreshDebounceMs: 50 });
    await register(conn, "c1", fakeWsCapability(), cacheWith());

    const pending = (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "entity_registry_updated",
      data: { action: "remove", entity_id: "lock.front" },
    });
    await pending;
    expect(sqlCalls().filter(isTombstone)).toHaveLength(0);
    await (conn as unknown as HaPrivate).onEvent("c1", {
      event_type: "state_changed",
      data: { entity_id: "lock.front", new_state: null },
    });
    const tombstones = sqlCalls().filter(isTombstone);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0].params).toEqual(["c1", "lock.front"]);
  });
});
