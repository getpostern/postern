// buildServer(deps) refactor — DB-free. We mock the core functions and drive the server through a real
// in-process MCP client (linked in-memory transports), asserting the two contract points:
//   1) a handler uses the INJECTED resolveCtx (not resolveLocal), and
//   2) every call fires `audit` with the right tool + decision (allow on success, deny on AccessDenied).

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AccessDenied, type AuthContext } from "../auth/index.js";

// Mock the core modules the server adapts (so no Postgres is touched).
const queryMock = vi.fn();
const describeContextMock = vi.fn();
const getRecordMock = vi.fn();
const invokeActionMock = vi.fn();
vi.mock("../core/query.js", () => ({ query: (...a: unknown[]) => queryMock(...a) }));
vi.mock("../core/context.js", () => ({
  describeContext: (...a: unknown[]) => describeContextMock(...a),
  getRecord: (...a: unknown[]) => getRecordMock(...a),
  fetchLive: vi.fn(),
}));
const listActionsMock = vi.fn(async () => ({ actions: [], count: 0, truncated: false }));
vi.mock("../core/actions.js", async (importActual) => {
  // The two functions are stubbed; ACTION_DISPATCH_WAIT_MS comes from the REAL module. Restating it
  // as a literal here made the description's "45s" assertion unfalsifiable — server.ts could hold a
  // hardcoded copy and the test would still pass, which is precisely the drift it exists to catch.
  // (Importing the real module is safe in a DB-free suite: `src/db.ts` builds a pool lazily and a
  // process that never queries never connects.)
  const actual = await importActual<typeof import("../core/actions.js")>();
  return {
    listActions: (...a: unknown[]) => listActionsMock(...(a as [])),
    invokeAction: (...a: unknown[]) => invokeActionMock(...a),
    ACTION_DISPATCH_WAIT_MS: actual.ACTION_DISPATCH_WAIT_MS,
  };
});
const { ACTION_DISPATCH_WAIT_MS } = await import("../core/actions.js");
const getChangesMock = vi.fn();
vi.mock("../core/changes.js", async (importActual) => {
  const actual = await importActual<typeof import("../core/changes.js")>();
  return { ...actual, getChanges: (...a: unknown[]) => getChangesMock(...a) };
});
const { CHANGE_BOUNDS } = await import("../changes/bounds.js");

const { buildServer } = await import("./server.js");
type EdgeAuditEvent = Parameters<import("./server.js").EdgeAudit>[0];

const FAKE_CTX: AuthContext = {
  userId: "u-bearer",
  agentId: "agent-x",
  grantedSectors: new Set(["finance"]),
};

/** Wire a Client to a buildServer(deps) over a linked in-memory pair. */
async function connect(deps: {
  resolveCtx: (extra: unknown) => Promise<AuthContext>;
  audit: (e: EdgeAuditEvent) => void;
}): Promise<Client> {
  const server = buildServer(deps);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

beforeEach(() => {
  queryMock.mockReset();
  describeContextMock.mockReset();
  getRecordMock.mockReset();
  invokeActionMock.mockReset();
  listActionsMock.mockReset();
  listActionsMock.mockResolvedValue({ actions: [], count: 0, truncated: false });
});

describe("buildServer uses the injected resolveCtx (not resolveLocal)", () => {
  it("a query handler runs the core fn with the resolver's ctx and fires audit allow", async () => {
    const resolveCtx = vi.fn(async () => FAKE_CTX);
    const audit = vi.fn();
    queryMock.mockResolvedValueOnce({ sector: "finance.transaction", object: "transaction", count: 2, rows: [{}, {}] });

    const client = await connect({ resolveCtx, audit });
    const res = await client.callTool({ name: "query", arguments: { sector: "finance.transaction" } });

    // The injected resolver was used; the core fn got THAT ctx (not resolveLocal's operator ctx).
    expect(resolveCtx).toHaveBeenCalledTimes(1);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0][0]).toBe(FAKE_CTX);
    expect((res as { isError?: boolean }).isError).toBeFalsy();

    // Audit fired once: tool=query, decision=allow, the bearer's ids, resultCount from the core result.
    expect(audit).toHaveBeenCalledTimes(1);
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("query");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("ok");
    expect(e.userId).toBe("u-bearer");
    expect(e.agentId).toBe("agent-x");
    expect(e.sector).toBe("finance.transaction");
    expect(e.resultCount).toBe(2);
    // #9: the query DSL is carried raw on the audit line (redaction is central in audit()).
    expect(e.args).toMatchObject({ sector: "finance.transaction" });
  });

  it("includeShadowed is declared in the query tool shape and reaches core intact (dedup drill-through)", async () => {
    // The MCP SDK validates arguments against the tool's zod shape; an UNDECLARED key would be
    // stripped/rejected before the handler — so this pins that the drill-through param survives
    // the edge and lands on core query() as-is.
    const audit = vi.fn();
    queryMock.mockResolvedValueOnce({ sector: "finance.account", object: "account", count: 0, rows: [] });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({
      name: "query",
      arguments: { sector: "finance.account", includeShadowed: true },
    });
    expect((res as { isError?: boolean }).isError).toBeFalsy();
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0][1]).toMatchObject({ sector: "finance.account", includeShadowed: true });
  });

  it("describe_context audits allow with the granted-sector count", async () => {
    const audit = vi.fn();
    describeContextMock.mockResolvedValueOnce({ sectors: ["finance"], connections: [] });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    await client.callTool({ name: "describe_context", arguments: {} });
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("describe_context");
    expect(e.decision).toBe("allow");
    expect(e.resultCount).toBe(1);
  });
});

describe("invoke_action threads the connector-reported outcome into the audit line", () => {
  it("{ok:true} → audit outcome 'ok'", async () => {
    const audit = vi.fn();
    invokeActionMock.mockResolvedValueOnce({ ok: true, detail: null });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({
      name: "invoke_action",
      arguments: { action_id: "home.light.turn_on", params: {} },
    });
    expect((res as { isError?: boolean }).isError).toBeFalsy();

    expect(audit).toHaveBeenCalledTimes(1);
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("invoke_action");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("ok");
  });

  it("{ok:false} → audit outcome 'error' (decision stays allow; the result still returns)", async () => {
    const audit = vi.fn();
    invokeActionMock.mockResolvedValueOnce({ ok: false, detail: "unknown — not retried" });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({
      name: "invoke_action",
      arguments: { action_id: "home.light.turn_on" },
    });
    // The ok:false JSON is the tool RESULT (the agent reads it) — not a protocol error.
    expect((res as { isError?: boolean }).isError).toBeFalsy();

    expect(audit).toHaveBeenCalledTimes(1);
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("invoke_action");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("error");
  });

  // ADR 0038: the third state. Folding it into 'ok' would blind the audit trail to exactly the case
  // an operator goes looking for ("did that action ever finish?"), and folding it into 'error' would
  // record a failure that did not happen.
  it("{status:'unconfirmed'} → audit outcome 'unconfirmed', and the agent still gets the JSON result", async () => {
    const audit = vi.fn();
    invokeActionMock.mockResolvedValueOnce({
      ok: false,
      status: "unconfirmed",
      detail: "dispatched but unconfirmed: sent to home_assistant and still running after 45s.",
    });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({
      name: "invoke_action",
      arguments: { action_id: "home.script.long_routine", params: {} },
    });
    // Not a protocol error: the agent must READ this result, not catch it.
    expect((res as { isError?: boolean }).isError).toBeFalsy();
    const body = JSON.parse(((res as { content: { text: string }[] }).content[0]).text);
    expect(body.status).toBe("unconfirmed");
    expect(body.ok).toBe(false);

    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("invoke_action");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("unconfirmed");
  });

  // ADR 0038 / correlation: the token core stamps on the action's duration lines must be the SAME
  // one this row carries, or a late conclusion cannot be tied to the call it belongs to.
  // The source gets the params as the agent gave them. The published schema marks them as an open map, and
  // a closed one would drop every key without an error. MUTATION: `params: closed({}).optional()`.
  it("passes every param through to the action, nested values included", async () => {
    invokeActionMock.mockResolvedValueOnce({ ok: true, status: "completed", detail: null });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const params = { area: "kitchen", service_data: { brightness_pct: 40, rgb: [1, 2, 3], off: null } };
    await client.callTool({ name: "invoke_action", arguments: { action_id: "home.light.turn_on", params } });
    expect(invokeActionMock.mock.calls[0][2]).toEqual(params);
  });

  it("threads the audit row's request_id into invokeAction", async () => {
    const audit = vi.fn();
    invokeActionMock.mockResolvedValueOnce({ ok: true, status: "completed", detail: null });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    await client.callTool({ name: "invoke_action", arguments: { action_id: "home.lock.unlock" } });

    const opts = invokeActionMock.mock.calls[0][3] as { requestId: string | null };
    const row = audit.mock.calls[0][0];
    expect(opts.requestId).toBe(row.requestId);
    expect(opts.requestId).toBeTruthy(); // a null here would silently un-correlate every action
  });

  // The read-only-connector path: core converts a throwing execute into a failed RESULT, so the
  // agent reads a tri-state instead of catching a protocol error — and audit still says 'error'.
  it("a failed result from a read-only connector is a readable result, audited 'error'", async () => {
    const audit = vi.fn();
    invokeActionMock.mockResolvedValueOnce({
      ok: false,
      status: "failed",
      detail: "PlaidConnector has no actions (finance is read-only)",
    });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({ name: "invoke_action", arguments: { action_id: "finance.pay" } });
    expect((res as { isError?: boolean }).isError).toBeFalsy();
    const body = JSON.parse(((res as { content: { text: string }[] }).content[0]).text);
    expect(body.status).toBe("failed");
    expect(body.detail).toMatch(/read-only/);
    expect(audit.mock.calls[0][0].outcome).toBe("error");
  });

  it("{ok:true, status:'completed'} → audit outcome 'ok' (the status wins, and agrees)", async () => {
    const audit = vi.fn();
    invokeActionMock.mockResolvedValueOnce({ ok: true, status: "completed", detail: { context: { id: "c" } } });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    await client.callTool({ name: "invoke_action", arguments: { action_id: "home.light.turn_on" } });
    expect(audit.mock.calls[0][0].outcome).toBe("ok");
  });

  it("a thrown invokeAction still audits outcome 'error' (existing throw path)", async () => {
    const audit = vi.fn();
    invokeActionMock.mockRejectedValueOnce(new Error("dispatch exploded"));
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({
      name: "invoke_action",
      arguments: { action_id: "home.light.turn_on" },
    });
    expect((res as { isError?: boolean }).isError).toBe(true);

    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("invoke_action");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("error");
  });

  it("reads keep recording outcome 'ok' (no row change for reads)", async () => {
    const audit = vi.fn();
    getRecordMock.mockResolvedValueOnce({ id: "r-1" });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    await client.callTool({ name: "get_record", arguments: { sector: "finance.transaction", id: "r-1" } });
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("get_record");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("ok");
  });
});

describe("a thrown (non-AccessDenied) read still attributes the sector + args (#10/#9)", () => {
  it("a query that THROWS audits sector SET (args.sector) + outcome 'error' + args — not NULL", async () => {
    const audit = vi.fn();
    // Stands in for a QueryValidationError (unknown field) — any non-AccessDenied throw takes the
    // generic-error branch, which (before #10) logged sector=NULL + result_count=NULL.
    queryMock.mockRejectedValueOnce(new Error("query validation failed: unknown field 'bogus'"));
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({
      name: "query",
      arguments: { sector: "finance.transaction", where: { bogus: 1 } },
    });
    // The handler throw surfaces to the agent as a tool error.
    expect((res as { isError?: boolean }).isError).toBe(true);

    expect(audit).toHaveBeenCalledTimes(1);
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("query");
    expect(e.decision).toBe("allow");
    expect(e.outcome).toBe("error");
    // #10: the sector is recorded from the up-front args.sector even though query() threw.
    expect(e.sector).toBe("finance.transaction");
    // #9: the DSL is captured on the error row too (forensics), raw (redaction is central).
    expect(e.args).toMatchObject({ sector: "finance.transaction", where: { bogus: 1 } });
  });
});

// ── agent-surface-semantics (#98 items 1,2,5,6,7,10): what the agent READS before it calls anything.
//    These assert the published TEXT, because the text is the only thing a cold agent has to go on ──

describe("the published MCP surface introduces Postern and teaches its traps", () => {
  /** The tool descriptions, keyed by tool name, as a client actually receives them. */
  async function descriptions(client: Client): Promise<Record<string, string>> {
    const list = await client.listTools();
    return Object.fromEntries(list.tools.map((t) => [t.name, t.description ?? ""]));
  }

  // The published JSON Schema is generated by zod, so a zod upgrade can rewrite it with every type and
  // every other test still green. MUTATION: turn any `closed(` in server.ts into `z.object(`, or either
  // `freeform()` into `z.record(z.string(), z.any())`, and this goes red.
  it("every tool tells the agent that unknown arguments do not exist, in a form any harness accepts", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(8);
    for (const t of tools) expect(t.inputSchema.additionalProperties, t.name).toBe(false);

    const props = tools.find((t) => t.name === "query")!.inputSchema.properties as Record<string, never>;
    expect(props.aggregate).toHaveProperty("additionalProperties", false);
    expect(props.orderBy).toHaveProperty("items.additionalProperties", false);
    // `where` is the one argument that takes any key.
    expect(props.where).toHaveProperty("additionalProperties", {});
    expect(JSON.stringify(tools)).not.toContain("propertyNames");
  });

  it("the server introduces itself as postern", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    expect(client.getServerVersion()?.name).toBe("postern");
  });

  it("the server ships instructions that name the sign convention and the discovery order", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("describe_context");
    expect(instructions).toContain("get_schema");
    expect(instructions).toContain("fieldDocs");
    expect(instructions).toMatch(/has_more/);
  });

  it("invoke_action's description advertises no validation and no fictional ids", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).invoke_action;
    // The three negatives are the load-bearing ones: a partial edit that swaps the ids but keeps the
    // validation promise (or vice versa) leaves the live defect in place.
    expect(desc).not.toContain("home.turn_on");
    expect(desc).not.toContain("mail.send");
    expect(desc).not.toMatch(/validated against the action's schema/);
    expect(desc).toContain("home.light.turn_on");
    expect(desc).toMatch(/does not type-check/);
  });

  // ADR 0038: a third state nobody is told about is a third state nobody handles. The description is
  // the ONLY place an agent learns that `unconfirmed` exists and that re-invoking is the wrong move.
  it("invoke_action's description teaches the bounded answer and the unconfirmed state", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).invoke_action;
    expect(desc).toContain("unconfirmed");
    expect(desc).toContain("completed");
    expect(desc).toContain("failed");
    // The bound is stated as a number the agent can plan around, rendered FROM the core constant and
    // never as a second hardcoded copy: this compares the description against the REAL constant, so
    // moving the constant while leaving a literal in the description fails here.
    expect(desc).toContain(`${Math.round(ACTION_DISPATCH_WAIT_MS / 1000)}s`);
    // The one instruction that prevents a double-act.
    expect(desc).toMatch(/never re-invoke an unconfirmed action/i);
    expect(desc).toMatch(/query|fetch_live/);
  });

  it("query's description states the signed-amount rule and the has_more meaning", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).query;
    expect(desc).toMatch(/negative/i);
    expect(desc).toContain("amount < 0");
    expect(desc).toContain("has_more");
  });

  it("describe_context's description distinguishes granted sectors from connections", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).describe_context;
    expect(desc).toMatch(/grant/i);
    expect(desc).not.toContain("connected sectors");
    expect(desc).toContain("connection_id");
  });

  // Mutation: drop either sentence from the description (the unreadable count, the history still loading).
  it("describe_context's description names both per-connection facts: unreadable entries and history still loading", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).describe_context;
    expect(desc).toMatch(/unreadable is null, or \{count, message\}: that many entries in the source could not be read/);
    expect(desc).toMatch(/history_loading: true while the record of changes \(get_changes\) treats what the connection brings in as history, not news/);
  });

  it("describe_context's description says a multi-institution label lists every institution, count first", async () => {
    // An agent read a one-issuer label on an aggregator connection as "no brokerage connected". The
    // description is where it learns the label can be a list, and that the whole list must be read.
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).describe_context;
    expect(desc).toMatch(/lists EVERY one, count first/);
    expect(desc).toContain("'3 institutions: Alpha Bank; Beta Brokerage; Gamma Card'");
    expect(desc).toMatch(/read the whole label before concluding an institution is not connected/);
  });

  it("get_schema's description tells the agent to read fieldDocs before aggregating", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).get_schema;
    expect(desc).toContain("fieldDocs");
    expect(desc).toContain("notes");
  });

  it("get_record's description names the dotted-key and non-uuid-id rules", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).get_record;
    expect(desc).toContain("finance.transaction");
    expect(desc).toMatch(/returns null/);
  });

  it("list_actions' description names the filter keys and the truncated flag", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const desc = (await descriptions(client)).list_actions;
    expect(desc).toContain("domain");
    expect(desc).toContain("truncated");
  });
});

describe("list_actions edge wiring (#98 item 6)", () => {
  it("forwards the filter and limit to core, mapping entity_id → entityId", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    await client.callTool({
      name: "list_actions",
      arguments: { sector: "home", domain: "light", entity_id: "light.k", limit: 5 },
    });
    expect(listActionsMock).toHaveBeenCalledTimes(1);
    const call = listActionsMock.mock.calls[0] as unknown as [unknown, string, unknown];
    expect(call[0]).toBe(FAKE_CTX);
    expect(call[1]).toBe("home");
    expect(call[2]).toEqual({ domain: "light", entityId: "light.k", limit: 5 });
  });

  it("audits the returned count, not the object", async () => {
    const audit = vi.fn();
    listActionsMock.mockResolvedValueOnce({
      actions: [
        { id: "a", description: "", params: [] },
        { id: "b", description: "", params: [] },
        { id: "c", description: "", params: [] },
      ],
      count: 3,
      truncated: false,
    } as never);
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    await client.callTool({ name: "list_actions", arguments: { sector: "home" } });
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("list_actions");
    expect(e.resultCount).toBe(3);
  });
});

// ── wire bytes (findings hot-2 / live-3) ──────────────────────────────────────────────────────
// Tool results are serialized COMPACT. The properties that matter: the agent parses the SAME object
// it always did, and the bytes it pays for — on the Funnel hop and in its context window — drop.

describe("tool results are serialized compact", () => {
  /** A representative full page: the 500-row cap, finance.transaction column set, realistic values. */
  function bigQueryResult() {
    return {
      sector: "finance.transaction",
      object: "transaction",
      count: 500,
      has_more: true,
      rows: Array.from({ length: 500 }, (_, i) => ({
        id: `0f9a1c${String(i).padStart(4, "0")}-4b2e-4f1a-9c3d-8e7a6b5c4d21`,
        source_object_id: `plaid_txn_${i}_QJ8xKd9Mn2LpVw`,
        account_source_id: "plaid_acct_9WkJ4mQ2",
        posted_at: `2026-0${(i % 8) + 1}-${String((i % 27) + 1).padStart(2, "0")}T00:00:00.000Z`,
        amount: `-${(((i * 137) % 9999) / 100).toFixed(2)}`,
        currency: "USD",
        description: `SQ *BLUE BOTTLE COFFEE      OAKLAND CA ${i}`,
        merchant: i % 3 === 0 ? "Blue Bottle Coffee" : null,
        pending: i % 17 === 0,
        category: i % 3 === 0 ? "FOOD_AND_DRINK_COFFEE" : null,
        payment_channel: "in store",
        authorized_at: null,
        location_city: i % 4 === 0 ? "Oakland" : null,
        location_region: i % 4 === 0 ? "CA" : null,
        dedup_status: i % 11 === 0 ? "winner" : null,
      })),
    };
  }

  /** The text block the agent receives for one query call. */
  async function queryText(result: unknown): Promise<string> {
    queryMock.mockResolvedValueOnce(result);
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const res = await client.callTool({ name: "query", arguments: { sector: "finance.transaction" } });
    const content = (res as { content: { type: string; text: string }[] }).content;
    return content[0].text;
  }

  it("parses to exactly the object core returned, and carries no indentation", async () => {
    const payload = bigQueryResult();
    const text = await queryText(payload);

    expect(JSON.parse(text)).toEqual(payload);
    // Compact JSON.stringify emits no newline and no run of spaces anywhere OUTSIDE string values —
    // and this fixture's own strings contain runs of spaces, so the newline check is the load-bearing
    // one: 2-space indentation cannot exist without them.
    expect(text).not.toContain("\n");
    expect(text.startsWith('{"sector"')).toBe(true);
  });

  it("a representative 500-row page is ≥15% smaller than the pretty-printed form it replaced", async () => {
    const payload = bigQueryResult();
    const text = await queryText(payload);

    const compact = Buffer.byteLength(text);
    const pretty = Buffer.byteLength(JSON.stringify(payload, null, 2));
    const saved = (pretty - compact) / pretty;
    // Measured ~22% on this shape; asserted at 15% so a fixture tweak cannot make it flaky, and a
    // reverted `null, 2` (which drives `saved` to 0) still fails loudly.
    expect(saved).toBeGreaterThanOrEqual(0.15);
  });

  it("small results are compact too — the win is per-response, not just on big pages", async () => {
    const text = await queryText({ sector: "finance.transaction", object: "transaction", count: 1, has_more: false, rows: [{ id: "t1", amount: "-4.20" }] });
    expect(text).not.toContain("\n");
    expect(JSON.parse(text)).toMatchObject({ count: 1 });
  });
});

describe("AccessDenied at the edge → audit deny then the error propagates", () => {
  it("a core AccessDenied is audited as deny and surfaces as a tool error", async () => {
    const audit = vi.fn();
    queryMock.mockImplementationOnce(async () => {
      throw new AccessDenied("home"); // an ungranted sector, before any SQL
    });
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });

    const res = await client.callTool({ name: "query", arguments: { sector: "home" } });
    // The SDK reports the handler throw as an error result back to the agent.
    expect((res as { isError?: boolean }).isError).toBe(true);

    expect(audit).toHaveBeenCalledTimes(1);
    const e = audit.mock.calls[0][0];
    expect(e.tool).toBe("query");
    expect(e.decision).toBe("deny");
    expect(e.denyReason).toContain("home");
    expect(e.sector).toBe("home");
  });
});

describe("get_changes at the MCP edge", () => {
  const ANSWER = { status: "ok", truncated: false, count: 0, changes: [], cursor: "c1.x", has_more: false, held_back: false };

  // Mutation: delete any one of the description's sentences (the held-back one, the too-old one, the mail
  // one, the finance ones, the kinds, the cursor's question and how it narrows, labels and stars, a start under a hold) — the matching
  // expectation goes red. The numbers must come from CHANGE_BOUNDS.
  it("the description teaches the kinds, the cursor, now, too old, reset, held back and mail removals", async () => {
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: vi.fn() });
    const { tools } = await client.listTools();
    const d = tools.find((t) => t.name === "get_changes")!.description ?? "";
    for (const kind of ["appeared", "changed", "removed", "returned", "replaced"]) expect(d).toContain(`\`${kind}\``);
    expect(d).toMatch(/keeps no state for you/);
    expect(d).toMatch(/no cursor to start from now/);
    expect(d).toMatch(/held_back: true` = .*wait some seconds, do not call again at once/);
    expect(d).toMatch(/has_more: true` = call again now: a full page came, or, with `kinds`, a stretch with few matches/);
    expect(d).toMatch(/Under a filter, an empty page with `has_more: true` is normal: call again with the new cursor/);
    // A cursor belongs to its question; labels and stars are not recorded; a start under a hold can repeat.
    expect(d).toMatch(/A cursor follows the `sectors` and `kinds` it was made with\. Under a cursor, leave them out to keep them, or name fewer to narrow it/);
    expect(d).toMatch(/naming more is refused, because it would skip changes: start another cursor for a wider question/);
    expect(d).toMatch(/If a sector is taken away, the cursor goes on with the sectors still granted/);
    expect(d).toMatch(/Changes to Gmail labels and stars are not recorded/);
    expect(d).toMatch(/While changes are held back, a start from now begins before the open write, so it can repeat changes/);
    expect(d).toMatch(/`held_since` says since when, and a `message` says when that is too long to be a sync/);
    expect(d).toMatch(/status: too_old` = .*read their current state with query, then keep following the cursor/);
    expect(d).toMatch(/status: reset`/);
    expect(d).toContain(`keeps ${CHANGE_BOUNDS.maxAgeDays} days and at most ${CHANGE_BOUNDS.maxEntriesPerSector} changes per sector`);
    expect(d).toMatch(/In mail, `removed` means no longer in the folders Postern syncs: archived and deleted look the same/);
    // Finance: an id change only is not bank news; a bridge's re-id cannot be told from removals.
    expect(d).toMatch(/A `replaced` whose `fields` hold only `id` is a change of id only .*not news from the bank/);
    expect(d).toMatch(/In finance, a bank that gives old transactions new ids looks like removals and appearances/);
    const props = tools.find((t) => t.name === "get_changes")!.inputSchema.properties as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(["cursor", "includeCurrent", "kinds", "limit", "object", "sectors", "since", "where"]);
  });

  // Mutation: `await deps.audit(...)` in withEdge — this call then never returns and the race goes red.
  it("answers without waiting for the audit write, and audits the call as get_changes", async () => {
    getChangesMock.mockResolvedValue(ANSWER);
    const audit = vi.fn(() => new Promise<void>(() => {})); // a sink that never finishes
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit: audit as unknown as (e: EdgeAuditEvent) => void });
    const call = client.callTool({ name: "get_changes", arguments: { sectors: ["finance"], kinds: ["changed"] } });
    const outcome = await Promise.race([call.then(() => "answered"), new Promise((r) => setTimeout(() => r("waited"), 2000))]);
    expect(outcome).toBe("answered");
    expect(getChangesMock.mock.calls[0][0]).toBe(FAKE_CTX);
    expect(getChangesMock.mock.calls[0][1]).toEqual({ sectors: ["finance"], kinds: ["changed"] });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "get_changes", decision: "allow", sector: "finance", resultCount: 0 }),
    );
  });

  it("an ungranted sector is audited as a deny and reaches the agent as an error", async () => {
    getChangesMock.mockRejectedValue(new AccessDenied("mail"));
    const audit = vi.fn();
    const client = await connect({ resolveCtx: async () => FAKE_CTX, audit });
    const res = await client.callTool({ name: "get_changes", arguments: { sectors: ["mail"] } });
    expect(res.isError).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "get_changes", decision: "deny", sector: "mail" }));
  });
});
