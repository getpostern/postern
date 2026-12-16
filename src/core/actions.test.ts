// actions.ts wiring tests: listActions/invokeAction resolve the active connection for the sector,
// resolve the token, and delegate to the connector — with grant gating done FIRST. Audit is NOT
// wired here (that's the edge). DB + vault are mocked.

import { describe, it, expect, beforeEach, vi } from "vitest";
import type { AuthContext } from "../auth/index.js";
import type { Connector, ActionSpec, ActionContext, ActionResult } from "../connectors/types.js";

const query = vi.fn();
vi.mock("../db.js", () => ({ pool: { query: (...a: unknown[]) => (query as (...x: unknown[]) => unknown)(...a) } }));

const open = vi.fn(async () => Buffer.from("the-token", "utf8"));
vi.mock("../secrets/index.js", () => ({ open: (...a: unknown[]) => (open as (...x: unknown[]) => unknown)(...a) }));

const { invokeAction, listActions, ACTION_DISPATCH_WAIT_MS } = await import("./actions.js");
const { registerConnector } = await import("../sync/index.js");
const { QueryValidationError } = await import("./query.js");

const USER = "00000000-0000-0000-0000-000000000001";
const CONN = "11111111-1111-1111-1111-111111111111";

function ctx(sectors: string[]): AuthContext {
  return { userId: USER, agentId: "test", grantedSectors: new Set(sectors) };
}

/** A spy HA-like connector that records execute/listActions calls. */
function spyConnector(
  specs: ActionSpec[] = [{ id: "home.light.turn_on", description: "x", params: [] }],
): Connector & {
  executeCalls: { actionId: string; params: Record<string, unknown>; ctx: ActionContext }[];
  listCalls: ActionContext[];
  listFilters: unknown[];
} {
  const executeCalls: { actionId: string; params: Record<string, unknown>; ctx: ActionContext }[] = [];
  const listCalls: ActionContext[] = [];
  const listFilters: unknown[] = [];
  return {
    provider: "home_assistant",
    sector: "home",
    objectType: "home_entity",
    policy: { mode: "push", supportsIncremental: false },
    actions: [],
    executeCalls,
    listCalls,
    listFilters,
    async *sync() {},
    normalize() {
      return {};
    },
    strongKeys() {
      return {};
    },
    async execute(actionId: string, params: Record<string, unknown>, c: ActionContext): Promise<ActionResult> {
      executeCalls.push({ actionId, params, ctx: c });
      return { ok: true, detail: { dispatched: true } };
    },
    async listActions(c: ActionContext, filter?: unknown): Promise<ActionSpec[]> {
      listCalls.push(c);
      listFilters.push(filter);
      return specs;
    },
  };
}

/**
 * A connector whose execute is held open by the TEST — the only way to exercise the bound for real.
 * `signals` mirrors a connector that calls ctx.signalDispatched (HA does) vs one that never does.
 */
function deferredConnector(opts: { signals?: boolean } = {}) {
  let resolveExecute!: (r: ActionResult) => void;
  let rejectExecute!: (e: unknown) => void;
  const calls: ActionContext[] = [];
  const connector: Connector = {
    provider: "home_assistant",
    sector: "home",
    objectType: "home_entity",
    policy: { mode: "push", supportsIncremental: false },
    actions: [],
    async *sync() {},
    normalize() {
      return {};
    },
    strongKeys() {
      return {};
    },
    async execute(_actionId: string, _params: Record<string, unknown>, c: ActionContext) {
      calls.push(c);
      if (opts.signals !== false) c.signalDispatched?.();
      return new Promise<ActionResult>((res, rej) => {
        resolveExecute = res;
        rejectExecute = rej;
      });
    },
  };
  return {
    connector,
    calls,
    resolve: (r: ActionResult) => resolveExecute(r),
    reject: (e: unknown) => rejectExecute(e),
  };
}

/**
 * A connector whose execute THROWS — the shape every read-only connector ships (plaid.ts, google.ts,
 * whoop.ts, apple.ts, icloud-*.ts …), reachable by any agent with that sector granted.
 * `sync: true` throws synchronously instead of returning a rejected promise.
 */
function throwingConnector(message: string, opts: { sync?: boolean } = {}): Connector {
  const execute = opts.sync
    ? () => {
        throw new Error(message);
      }
    : async () => {
        throw new Error(message);
      };
  return {
    provider: "home_assistant",
    sector: "home",
    objectType: "home_entity",
    policy: { mode: "push", supportsIncremental: false },
    actions: [],
    async *sync() {},
    normalize() {
      return {};
    },
    strongKeys() {
      return {};
    },
    execute: execute as Connector["execute"],
  };
}

/** The stderr instrumentation lines a test captured, parsed. */
function lines(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0])) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((l): l is Record<string, unknown> => l !== null);
}

/** N distinct specs — the cap/truncation boundary cases. */
function manySpecs(n: number): ActionSpec[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `home.light.turn_on_${String(i).padStart(3, "0")}`,
    description: "x",
    params: [],
  }));
}

/** pool returns the home connection row for the activeConnection lookup. */
function mockHomeConn() {
  query.mockReset();
  query.mockImplementation((sql: string) => {
    if (typeof sql === "string" && sql.includes("from connectors c")) {
      return Promise.resolve({ rows: [{ id: CONN, provider: "home_assistant", secret_ref: "sec_1" }] });
    }
    return Promise.resolve({ rows: [] });
  });
}

beforeEach(() => {
  query.mockReset();
  open.mockClear();
});

describe("invokeAction — wiring + gating", () => {
  it("denies an ungranted sector BEFORE any DB/connector work", async () => {
    await expect(invokeAction(ctx([]), "home.light.turn_on", {})).rejects.toMatchObject({ sector: "home" });
    expect(query).not.toHaveBeenCalled();
  });

  it("resolves the active connection, the token, and delegates to connector.execute", async () => {
    const c = spyConnector();
    registerConnector(c);
    mockHomeConn();

    const res = await invokeAction(ctx(["home"]), "home.light.turn_on", { area: "kitchen", brightness: 128 });

    expect(res.ok).toBe(true);
    expect(c.executeCalls).toHaveLength(1);
    const call = c.executeCalls[0];
    expect(call.actionId).toBe("home.light.turn_on");
    expect(call.params).toEqual({ area: "kitchen", brightness: 128 });
    expect(call.ctx.connectionId).toBe(CONN);
    expect(call.ctx.secret).toBe("the-token"); // token resolved + threaded (never logged)
    expect(open).toHaveBeenCalledWith("sec_1", { userId: USER, provider: "home_assistant", purpose: "access" });
  });

  it("no active connection → ok:false (never throws)", async () => {
    registerConnector(spyConnector());
    query.mockResolvedValue({ rows: [] }); // no connection row
    const res = await invokeAction(ctx(["home"]), "home.light.turn_on", {});
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/no active connection/);
  });
});

// ── bounded-action-dispatch (ADR 0038): the wait is bounded, the answer is a tri-state, the action
//    keeps running, and the late result is benign. The witnessed defect was a Home Assistant script
//    holding ONE MCP request open for over two hours — under the old code every test below hangs forever.
describe("invokeAction — the bounded wait and the honest tri-state", () => {
  it("the bound sits inside its evidence window: above every witnessed-legit action, below the client's own timeout", () => {
    // The property the spec binds, not the number the implementer picked. 19.2s = the slowest
    // witnessed legitimate action (a button press on a cloud-connected device); 60s = the MCP SDK's default
    // per-request timeout, past which the client has already given up and our answer is silence.
    expect(ACTION_DISPATCH_WAIT_MS).toBeGreaterThan(19_200);
    expect(ACTION_DISPATCH_WAIT_MS).toBeLessThan(60_000);
  });

  it("an execute that does not resolve answers AT the bound, unconfirmed — not ok, not an error", async () => {
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.light.turn_on", { entityId: "light.kitchen" });
      let settled = false;
      void p.then(() => {
        settled = true;
      });

      // One millisecond BEFORE the bound the call is still open: a timer that fired early would
      // clip real results, which is the regression this half guards.
      await vi.advanceTimersByTimeAsync(ACTION_DISPATCH_WAIT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(2);
      const res = await p;

      expect(res.status).toBe("unconfirmed");
      // Distinguishable from success: `ok` carries no confirmation…
      expect(res.ok).toBe(false);
      // …and from failure: it says what happened, and how to find out the rest.
      const detail = String(res.detail);
      expect(detail).toMatch(/dispatched but unconfirmed/i);
      expect(detail).toMatch(/NOT cancelled and NOT retried/);
      expect(detail).toMatch(/no result or response data was captured/i);
      expect(detail).toMatch(/query or fetch_live/);
      // The wire-break vocabulary means something else entirely and must not be reused.
      expect(detail).not.toContain("unknown — not retried");
      // ONE dispatch, and it was never re-sent while we waited.
      expect(d.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a connector that never signals dispatch gets the WEAKER wording — absence of evidence never strengthens the claim", async () => {
    vi.useFakeTimers();
    try {
      const d = deferredConnector({ signals: false });
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.light.turn_on", {});
      await vi.advanceTimersByTimeAsync(ACTION_DISPATCH_WAIT_MS + 1);
      const res = await p;

      expect(res.status).toBe("unconfirmed");
      const detail = String(res.detail);
      expect(detail).toMatch(/could not be confirmed/i);
      expect(detail).not.toMatch(/sent to home_assistant/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a slow-but-legitimate action UNDER the bound returns the source's REAL result, never the unconfirmed state", async () => {
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.button.press", {});
      // 20s — past the slowest witnessed legitimate action (19.2s, a button press on a cloud-connected device).
      await vi.advanceTimersByTimeAsync(20_000);
      d.resolve({ ok: true, detail: { context: { id: "ctx-9" } } });
      const res = await p;

      expect(res.status).toBe("completed");
      expect(res.ok).toBe(true);
      expect(res.detail).toEqual({ context: { id: "ctx-9" } }); // the source's own payload, untouched
    } finally {
      vi.useRealTimers();
    }
  });

  it("a slow action that FAILS under the bound reports its real failure, not 'unconfirmed'", async () => {
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.button.press", {});
      await vi.advanceTimersByTimeAsync(19_200);
      d.resolve({ ok: false, detail: "unknown — not retried" });
      const res = await p;

      expect(res).toEqual({ ok: false, status: "failed", detail: "unknown — not retried" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a fast action is untouched: the real result, and no timer left holding the event loop", async () => {
    vi.useFakeTimers();
    try {
      const c = spyConnector();
      registerConnector(c);
      mockHomeConn();

      const res = await invokeAction(ctx(["home"]), "home.light.turn_on", {});
      expect(res).toEqual({ ok: true, status: "completed", detail: { dispatched: true } });
      // The bound's timer is cleared when the source wins the race — a leaked 45s timer would keep
      // the process alive after every single action.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the dispatch KEEPS RUNNING: a late completion is logged, benign, and never re-delivered", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.script.long_routine", {}, { requestId: "req-7" });
      await vi.advanceTimersByTimeAsync(ACTION_DISPATCH_WAIT_MS + 1);
      const res = await p;
      expect(res.status).toBe("unconfirmed");

      // …and two hours later Home Assistant finally answers (the witnessed case), successfully.
      await vi.advanceTimersByTimeAsync(7_200_000);
      d.resolve({ ok: true, detail: { context: { id: "ctx-late" } } });
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));

      // The answer the agent already holds is untouched — no second delivery, no mutation.
      expect(res.status).toBe("unconfirmed");
      // The evidence the old code could not produce: how long the source really took, and WHICH
      // call it belongs to. Two concurrent slow unlocks are otherwise byte-identical lines.
      const late = lines(err).find((l) => l.label === "invokeAction.late");
      expect(late).toMatchObject({
        provider: "home_assistant",
        action: "home.script.long_routine",
        request_id: "req-7",
        conclusion: "late_completed",
      });
      expect(typeof late?.duration_ms).toBe("number");
      // The FIELD SET is pinned: the sibling invokeAction line has a secrets guard, and this one
      // must not become the hole — a params/secret spread into the late meta fails here.
      expect(Object.keys(late!).sort()).toEqual(
        ["action", "conclusion", "duration_ms", "label", "provider", "request_id", "sector"].sort(),
      );
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
      err.mockRestore();
    }
  });

  it("a late resolution that is not an ActionResult is logged late_failed, never thrown", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.light.turn_on", {});
      await vi.advanceTimersByTimeAsync(ACTION_DISPATCH_WAIT_MS + 1);
      await p;

      // A broken connector resolving with junk must not blow up the one function whose job is
      // absorbing late-path surprises — and junk is not a confirmed success.
      d.resolve(undefined as unknown as ActionResult);
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));

      expect(lines(err).find((l) => l.label === "invokeAction.late")).toMatchObject({
        conclusion: "late_failed",
      });
    } finally {
      vi.useRealTimers();
      err.mockRestore();
    }
  });

  it("a late REJECTION after the bound raises no unhandled rejection and is logged as late_failed", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.light.turn_on", {});
      await vi.advanceTimersByTimeAsync(ACTION_DISPATCH_WAIT_MS + 1);
      await p;

      // The socket drops an hour after we answered — the classic late rejection.
      await vi.advanceTimersByTimeAsync(3_600_000);
      d.reject(new Error("home assistant websocket closed"));
      vi.useRealTimers();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      expect(unhandled).toEqual([]);
      const late = lines(err).find((l) => l.label === "invokeAction.late");
      expect(late).toMatchObject({ conclusion: "late_failed" });
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
      err.mockRestore();
    }
  });
});

// ── The REJECT half of the race. Every read-only connector's execute throws by design, so this is
//    the path an agent reaches by asking a read-only sector for an action — not an exotic case.
describe("invokeAction — a connector that THROWS is a failed conclusion, not an escape hatch", () => {
  it("answers with the failed tri-state instead of propagating, and CLEARS the bound's timer", async () => {
    vi.useFakeTimers();
    try {
      registerConnector(throwingConnector("PlaidConnector has no actions (finance is read-only)"));
      mockHomeConn();

      const res = await invokeAction(ctx(["home"]), "home.light.turn_on", {});

      expect(res).toEqual({
        ok: false,
        status: "failed",
        detail: "PlaidConnector has no actions (finance is read-only)",
      });
      // THE fix: an armed 45s timer per throwing call, ref'd, on an edge with no rate limit. The
      // resolve-path timer test cannot see this — only the reject path leaks it.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a SYNCHRONOUS throw from execute lands in the same place (no timer, same tri-state)", async () => {
    vi.useFakeTimers();
    try {
      registerConnector(throwingConnector("boom before any promise", { sync: true }));
      mockHomeConn();

      const res = await invokeAction(ctx(["home"]), "home.light.turn_on", {});
      expect(res.status).toBe("failed");
      expect(res.detail).toBe("boom before any promise");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits the duration line the throw path used to swallow", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(throwingConnector("WhoopConnector has no actions (health is read-only)"));
      mockHomeConn();
      await invokeAction(ctx(["home"]), "home.light.turn_on", {});

      expect(lines(err).find((l) => l.label === "invokeAction")).toMatchObject({
        action: "home.light.turn_on",
        provider: "home_assistant",
        conclusion: "failed",
      });
    } finally {
      err.mockRestore();
    }
  });

  it("the connector's message is MASKED on its way to the agent (detail is agent-visible)", async () => {
    registerConnector(
      throwingConnector("sync failed: https://alice:s3cret-token@simplefin.example/accounts?token=abc123"),
    );
    mockHomeConn();

    const res = await invokeAction(ctx(["home"]), "home.light.turn_on", {});
    const detail = String(res.detail);
    expect(detail).not.toContain("s3cret-token");
    expect(detail).not.toContain("abc123");
    expect(detail).toContain("//***@");
  });
});

describe("invokeAction — every conclusion leaves a duration line", () => {
  it("a completed action logs the connector, the action and conclusion 'completed'", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(spyConnector());
      mockHomeConn();
      // A param that must never reach stderr: audit() has a redactor, this line does not.
      await invokeAction(ctx(["home"]), "home.light.turn_on", { access_token: "SECRET-TOKEN" });

      const line = lines(err).find((l) => l.label === "invokeAction");
      expect(line).toMatchObject({
        sector: "home",
        action: "home.light.turn_on",
        provider: "home_assistant",
        conclusion: "completed",
      });
      expect(typeof line?.duration_ms).toBe("number");
      // The params NEVER reach the line — the action id is the only agent-supplied byte on it.
      expect(JSON.stringify(line)).not.toContain("SECRET-TOKEN");
    } finally {
      err.mockRestore();
    }
  });

  it("a failed action logs conclusion 'failed' (even with no connection to name a provider)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(spyConnector());
      query.mockResolvedValue({ rows: [] });
      const res = await invokeAction(ctx(["home"]), "home.light.turn_on", {});
      expect(res.status).toBe("failed");

      expect(lines(err).find((l) => l.label === "invokeAction")).toMatchObject({
        sector: "home",
        action: "home.light.turn_on",
        provider: null,
        conclusion: "failed",
      });
    } finally {
      err.mockRestore();
    }
  });

  it("carries the caller's request_id, so the line reconciles with its audit row", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(spyConnector());
      mockHomeConn();
      await invokeAction(ctx(["home"]), "home.lock.unlock", {}, { requestId: "42" });

      expect(lines(err).find((l) => l.label === "invokeAction")).toMatchObject({ request_id: "42" });
    } finally {
      err.mockRestore();
    }
  });

  it("a caller with no request id logs request_id: null (the field is always present)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(spyConnector());
      mockHomeConn();
      await invokeAction(ctx(["home"]), "home.lock.unlock", {});

      const line = lines(err).find((l) => l.label === "invokeAction")!;
      expect(line.request_id).toBeNull();
      expect(Object.keys(line)).toContain("request_id");
    } finally {
      err.mockRestore();
    }
  });

  it("agent-supplied fields are LENGTH-CAPPED — one call cannot write megabytes to the log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(spyConnector());
      mockHomeConn();
      // action_id and the JSON-RPC id are both unvalidated up to the edge's body cap.
      const huge = `home.light.${"x".repeat(100_000)}`;
      await invokeAction(ctx(["home"]), huge, {}, { requestId: "y".repeat(100_000) });

      const line = lines(err).find((l) => l.label === "invokeAction")!;
      expect(String(line.action).length).toBeLessThan(200);
      expect(String(line.request_id).length).toBeLessThan(200);
      expect(String(line.action)).toMatch(/truncated/);
      expect(String(line.action).startsWith("home.light.xxx")).toBe(true); // still identifies the call
    } finally {
      err.mockRestore();
    }
  });

  it("an unconfirmed action logs conclusion 'unconfirmed' at the bound", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const d = deferredConnector();
      registerConnector(d.connector);
      mockHomeConn();

      const p = invokeAction(ctx(["home"]), "home.light.turn_on", {});
      await vi.advanceTimersByTimeAsync(ACTION_DISPATCH_WAIT_MS + 1);
      await p;

      expect(lines(err).find((l) => l.label === "invokeAction")).toMatchObject({
        conclusion: "unconfirmed",
        provider: "home_assistant",
      });
    } finally {
      vi.useRealTimers();
      err.mockRestore();
    }
  });
});

describe("listActions — delegation across granted sectors", () => {
  it("emits a duration line carrying the catalog's size and truncation", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerConnector(spyConnector(manySpecs(150)));
      mockHomeConn();
      await listActions(ctx(["home"]), "home");

      expect(lines(err).find((l) => l.label === "listActions")).toMatchObject({
        sector: "home",
        count: 100,
        truncated: true,
      });
    } finally {
      err.mockRestore();
    }
  });

  it("named sector: grant-checks then delegates to connector.listActions", async () => {
    const c = spyConnector();
    registerConnector(c);
    mockHomeConn();

    const out = await listActions(ctx(["home"]), "home");
    expect(out.actions.map((a) => a.id)).toEqual(["home.light.turn_on"]);
    expect(c.listCalls).toHaveLength(1);
    expect(c.listCalls[0].connectionId).toBe(CONN);
  });

  it("a named but ungranted sector throws", async () => {
    await expect(listActions(ctx([]), "home")).rejects.toMatchObject({ sector: "home" });
  });
});

// ── agent-surface-semantics (#98 item 6): the filter reaches the connector, the cap lives in core,
//    and a trimmed catalog says so instead of passing itself off as the whole action surface ──

describe("listActions — filter pass-through and the honest cap", () => {
  it("the area/domain/entityId filter reaches the connector verbatim", async () => {
    const c = spyConnector();
    registerConnector(c);
    mockHomeConn();

    await listActions(ctx(["home"]), "home", { domain: "light", area: "Kitchen", entityId: "light.k" });
    expect(c.listFilters).toHaveLength(1);
    expect(c.listFilters[0]).toEqual({ domain: "light", area: "Kitchen", entityId: "light.k" });
  });

  it("no filter at all leaves the connector's second argument undefined (byte-identical to before)", async () => {
    const c = spyConnector();
    registerConnector(c);
    mockHomeConn();

    await listActions(ctx(["home"]), "home");
    expect(c.listFilters[0]).toBeUndefined();
  });

  it("limit is not forwarded to the connector", async () => {
    const c = spyConnector();
    registerConnector(c);
    mockHomeConn();

    await listActions(ctx(["home"]), "home", { limit: 2 });
    // buildCatalog would ignore a `limit` key, so leaking it here would silently drop the cap.
    expect(c.listFilters[0]).toBeUndefined();

    await listActions(ctx(["home"]), "home", { domain: "light", limit: 2 });
    expect(c.listFilters[1]).toEqual({ domain: "light", area: undefined, entityId: undefined });
    expect(Object.keys(c.listFilters[1] as object)).not.toContain("limit");
  });

  it("a catalog longer than the cap is trimmed and flagged", async () => {
    registerConnector(spyConnector(manySpecs(150)));
    mockHomeConn();

    const out = await listActions(ctx(["home"]), "home");
    expect(out.actions).toHaveLength(100);
    expect(out.count).toBe(100);
    expect(out.truncated).toBe(true);
    expect(out.actions[0].id).toBe("home.light.turn_on_000"); // the head, not a random slice
  });

  it("a catalog exactly at the cap is not flagged", async () => {
    registerConnector(spyConnector(manySpecs(100)));
    mockHomeConn();

    const out = await listActions(ctx(["home"]), "home");
    expect(out.count).toBe(100);
    expect(out.truncated).toBe(false); // `>=` instead of `>` would fail here
  });

  it("limit is clamped to ACTION_LIMIT_MAX and rejects nonsense", async () => {
    registerConnector(spyConnector(manySpecs(600)));
    mockHomeConn();

    const out = await listActions(ctx(["home"]), "home", { limit: 9999 });
    expect(out.count).toBe(500);
    expect(out.actions).toHaveLength(500);
    expect(out.truncated).toBe(true);

    const under = await listActions(ctx(["home"]), "home", { limit: 3 });
    expect(under.count).toBe(3);
    expect(under.truncated).toBe(true);

    for (const bad of [0, -1, 1.5]) {
      await expect(listActions(ctx(["home"]), "home", { limit: bad })).rejects.toBeInstanceOf(
        QueryValidationError,
      );
    }
  });

  it("an ungranted named sector still throws before any connection lookup", async () => {
    await expect(listActions(ctx([]), "home", { domain: "light" })).rejects.toMatchObject({
      sector: "home",
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("no active connection yields an empty catalog, not a truncated one", async () => {
    registerConnector(spyConnector());
    query.mockResolvedValue({ rows: [] });

    const out = await listActions(ctx(["home"]), "home");
    expect(out).toEqual({ actions: [], count: 0, truncated: false });
  });
});
