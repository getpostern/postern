// The timers a started Home Assistant connection arms (plan know-what-changed, "Home Assistant (pull
// request 3a)"): the first-load check that reads an owed first full list (after an erase in any
// process) without waiting for a reconnect, and the scheduled re-read (a list taken while Home
// Assistant starts is read again). start() is driven over a replaced socket module; the pool and the
// first-load fact are mocked, so this is about WHEN a full read runs, not what it writes (that is in
// homeassistant.order.db.test.ts). All data is invented.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const query = vi.fn(async () => ({ rows: [] as unknown[], rowCount: 0 }));
vi.mock("../db.js", () => ({ pool: { query: (...a: unknown[]) => (query as (...x: unknown[]) => unknown)(...a) } }));

const firstLoadDone = vi.fn(async () => true);
vi.mock("../changes/first-load.js", () => ({
  startFullRead: async (_q: unknown, connectionId: string) => ({ connectionId, epoch: "0", loaded: true, startedAt: new Date(0) }),
  finishFullRead: async () => {},
  firstLoadDone: (...a: unknown[]) => (firstLoadDone as (...x: unknown[]) => unknown)(...a),
}));

const ha = { coreState: "RUNNING", lists: 0 };
vi.mock("./homeassistant-ws.js", () => ({
  HaWsClient: class {
    async connect(): Promise<void> {}
    async command(t: string): Promise<unknown> {
      if (t === "get_states") {
        ha.lists++;
        return [{ entity_id: "light.study", state: "on", attributes: {} }];
      }
      if (t === "get_config") return { state: ha.coreState };
      if (t === "get_services") return {};
      return [];
    }
    async subscribe(): Promise<number> {
      return 1;
    }
    onEvent(): void {}
    onReconnect(): void {}
    onUp(): void {}
    onDown(): void {}
    close(): void {}
  },
}));

const { HomeAssistantConnector } = await import("./homeassistant.js");
const CTX = { userId: "u1", connectionId: "c-timers", secretRef: null, secret: "invented-token", haUrl: "http://ha.invalid:8123" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  ha.coreState = "RUNNING";
  ha.lists = 0;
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
});
