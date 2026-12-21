// The timers a started Home Assistant connection arms (plan know-what-changed, "Home Assistant (pull
// request 3a)"): the first-load check that reads an owed first full list (after an erase in any
// process) without waiting for a reconnect, and the scheduled re-read (a list taken while Home
// Assistant starts is read again), and the claim of a process that is not the writer, asked again on
// its timer. start() is driven over a replaced socket module; the pool, the writer's session and the
// first-load fact are mocked, so this is about WHEN a full read runs, not what it writes (that is in
// homeassistant.order.db.test.ts). All data is invented.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const query = vi.fn(async () => ({ rows: [] as unknown[], rowCount: 0 }));
vi.mock("../db.js", () => ({ pool: { query: (...a: unknown[]) => (query as (...x: unknown[]) => unknown)(...a) } }));

const firstLoadDone = vi.fn(async () => true);
vi.mock("../changes/first-load.js", () => ({
  startFullRead: async (_q: unknown, connectionId: string) => ({ connectionId, epoch: "0", loaded: true, startedAt: new Date(0), startedAtExact: "1970-01-01T00:00:00.000000Z", watchingSince: null }),
  finishFullRead: async () => {},
  firstLoadDone: (...a: unknown[]) => (firstLoadDone as (...x: unknown[]) => unknown)(...a),
}));

const ha = {
  coreState: "RUNNING",
  lists: 0,
  /** Home Assistant changes the study light right after it assembles the FIRST list (X6). */
  changeDuringFirstList: false,
};

/** The writer's session: it gets the lock when `lock.free`, and sends every other statement to `query`. */
const lock = { free: true, asks: 0 };
const session = () => ({
  on() {},
  async connect() {},
  async end() {},
  query: (sql: unknown, values?: unknown) => {
    if (!/pg_try_advisory_lock/.test(String(sql))) return (query as (...x: unknown[]) => Promise<unknown>)(sql, values);
    lock.asks++;
    return Promise.resolve({ rows: [{ ok: lock.free }] });
  },
});
vi.mock("./homeassistant-ws.js", () => ({
  HaWsClient: class {
    private handlers: ((ev: unknown) => void)[] = [];
    private subscribed = new Set<string>();
    async connect(): Promise<void> {}
    async command(t: string): Promise<unknown> {
      if (t === "get_states") {
        ha.lists++;
        const list = [{ entity_id: "light.study", state: "on", attributes: {}, last_updated: "2026-04-01T10:00:00.000000+00:00" }];
        if (ha.changeDuringFirstList && ha.lists === 1 && this.subscribed.has("state_changed")) {
          // Home Assistant sends the event only to a socket subscribed to it, to the handlers registered,
          // and after the list it assembled before the change.
          const ev = {
            event_type: "state_changed",
            data: {
              entity_id: "light.study",
              new_state: { entity_id: "light.study", state: "off", attributes: {}, last_updated: "2026-04-01T10:00:05.000000+00:00" },
            },
          };
          setTimeout(() => {
            for (const h of this.handlers) h(ev);
          }, 0);
        }
        return list;
      }
      if (t === "get_config") return { state: ha.coreState };
      if (t === "get_services") return {};
      return [];
    }
    async subscribe(fields: { event_type?: string }): Promise<number> {
      if (fields.event_type) this.subscribed.add(fields.event_type);
      return 1;
    }
    onEvent(h: (ev: unknown) => void): void {
      this.handlers.push(h);
    }
    onReconnect(): void {}
    onUp(): void {}
    onDown(): void {}
    close(): void {}
  },
}));

const { HomeAssistantConnector: Connector } = await import("./homeassistant.js");
const HomeAssistantConnector = class extends Connector {
  constructor() {
    super({ openSession: () => session() as never });
  }
};
const CTX = { userId: "u1", connectionId: "c-timers", secretRef: null, secret: "invented-token", haUrl: "http://ha.invalid:8123" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  ha.coreState = "RUNNING";
  ha.lists = 0;
  ha.changeDuringFirstList = false;
  lock.free = true;
  lock.asks = 0;
  query.mockClear();
  firstLoadDone.mockReset();
  firstLoadDone.mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a started Home Assistant connection's timers", () => {
  // Mutation: start() does not arm the check (the setInterval removed).
  it("the first-load check reads the list when the database says it is owed, and stops with the connection", async () => {
    const c = new HomeAssistantConnector();
    await c.start(CTX);
    expect(ha.lists).toBe(1); // the first full list

    await vi.advanceTimersByTimeAsync(30_000);
    expect(firstLoadDone).toHaveBeenCalledWith(expect.anything(), "c-timers");
    expect(ha.lists).toBe(1); // loaded: the check reads nothing

    firstLoadDone.mockResolvedValue(false); // an erase ran, in this process or another
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ha.lists).toBe(2);

    c.stop("c-timers");
    const calls = firstLoadDone.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(firstLoadDone.mock.calls.length).toBe(calls);
    expect(ha.lists).toBe(2);
  });

  // Mutation: scheduleFullRead records the request but never arms a timer.
  it("a list read while Home Assistant starts is read again by itself", async () => {
    ha.coreState = "STARTING";
    const c = new HomeAssistantConnector();
    await c.start(CTX);
    expect(ha.lists).toBe(1);
    ha.coreState = "RUNNING";
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ha.lists).toBe(2); // the scheduled re-read (the check said "loaded", it read nothing)
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ha.lists).toBe(2); // once whole, nothing more is scheduled
    c.stop("c-timers");
  });

  // Mutation: the starting re-read without backoff, or the first-load check reading beside it.
  it("while Home Assistant starts and the first load is owed, one reader lists it, with backoff", async () => {
    ha.coreState = "STARTING";
    firstLoadDone.mockResolvedValue(false); // a new connection: the first load is owed
    const c = new HomeAssistantConnector();
    await c.start(CTX);
    await vi.advanceTimersByTimeAsync(3_600_000);
    // Lists at 0, 30, 90, 210, 450 s, then every 300 s (the cap) up to 3,450 s: 15 in the hour. Two timers
    // without backoff listed it 241 times.
    expect(ha.lists).toBe(15);
    c.stop("c-timers");
  });

  // Mutations: a reader's claim is not asked again; a reader lists.
  it("a process that is not the writer lists nothing, asks for the lock every 5 s, and lists at once when it wins", async () => {
    lock.free = false;
    const c = new HomeAssistantConnector();
    await c.start(CTX);
    expect(ha.lists).toBe(0);
    expect(lock.asks).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lock.asks).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000); // the first-load check: not this process's to read
    expect(ha.lists).toBe(0);
    lock.free = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ha.lists).toBe(1);
    const asks = lock.asks; // the writer asks no more
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lock.asks).toBe(asks);
    c.stop("c-timers");
  });

  // Mutation: start() reads the list before it subscribes (and before it registers its handler).
  it("start() subscribes before its first list: a change Home Assistant makes while the list travels is written", async () => {
    ha.changeDuringFirstList = true;
    const c = new HomeAssistantConnector();
    await c.start(CTX);
    await vi.advanceTimersByTimeAsync(0);
    const live = query.mock.calls.filter((call: unknown[]) => {
      const [sql, params] = call as [string, unknown[] | undefined];
      return /^\s*insert into home_entities/.test(sql) && params?.[2] === "light.study" && params?.[6] === "off";
    });
    expect(live).toHaveLength(1);
    c.stop("c-timers");
  });
});
