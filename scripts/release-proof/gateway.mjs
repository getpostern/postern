/* global URL */
// SPDX-License-Identifier: Apache-2.0
//
// What the release proof asks of a running Postern, through the same doors a person and an agent use:
// the Console's admin routes (loopback, no bearer) and the agent edge (MCP over HTTP, with a key).
// All data here is invented: an agent called `release-proof`, and one step count from a made-up phone.

import { check, http, randomHex } from "./lib.mjs";

const MODERN = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "postern-release-proof", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** POST /api/agents: mints a key for `agentId` with the given sectors. Returns the key. */
export async function mintAgent(consoleUrl, agentId, sectors) {
  const r = await http(new URL("/api/agents", consoleUrl), { method: "POST", body: { agentId, sectors } });
  check(
    r.status === 201 && typeof r.json?.key === "string",
    `minting an agent key answered ${r.status}: ${r.text.slice(0, 200)}`,
  );
  return r.json.key;
}

/** One MCP request of revision 2026-07-28 to the agent edge. Returns { status, message }. */
export async function mcp(agentUrl, key, method, params = {}) {
  const headers = {
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MODERN,
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await http(agentUrl, {
    method: "POST",
    headers,
    body: { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } },
  });
  let message = r.json;
  if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = r.text.split("\n").filter((l) => l.startsWith("data: "));
    message = data.length ? JSON.parse(data[data.length - 1].slice("data: ".length)) : undefined;
  }
  return { status: r.status, message };
}

/** A tool call that must succeed; returns its result parsed from the text content. */
export async function callTool(agentUrl, key, name, args) {
  const { status, message } = await mcp(agentUrl, key, "tools/call", { name, arguments: args });
  check(
    status === 200 && message?.result && !message.result.isError,
    `${name} answered ${status}: ${JSON.stringify(message).slice(0, 300)}`,
  );
  const text = message.result.content?.[0]?.text;
  check(typeof text === "string", `${name} returned no text content`);
  return JSON.parse(text);
}

/**
 * Makes an Apple Health connection the way the Console does (a credential, whose secret is sealed in
 * the vault, and a connection on it), mints its push secret, and pushes one invented step count.
 * The sealed secret matters: the vault gate opens the credentials of live connections at every start,
 * so after a restart, a restore or a move, a healthy start means the vault key really opened it.
 */
export async function seedHealth(consoleUrl, value) {
  const cred = await http(new URL("/api/credentials", consoleUrl), {
    method: "POST",
    body: { provider: "apple_health", secret: `release-proof-${randomHex(16)}` },
  });
  check(
    cred.status === 201 && cred.json?.credentialId,
    `storing a credential answered ${cred.status}: ${cred.text.slice(0, 200)}`,
  );
  const conn = await http(new URL("/api/connectors", consoleUrl), {
    method: "POST",
    body: { credentialId: cred.json.credentialId, sector: "health" },
  });
  check(
    conn.status === 201 && conn.json?.connectionId,
    `making a connection answered ${conn.status}: ${conn.text.slice(0, 200)}`,
  );
  const connectionId = conn.json.connectionId;
  const hook = await http(new URL(`/api/connectors/${connectionId}/webhook`, consoleUrl), {
    method: "POST",
    body: {},
  });
  check(hook.status === 201 && hook.json?.secret, `minting the push secret answered ${hook.status}`);
  const push = await http(new URL(`/api/ingest/${connectionId}`, consoleUrl), {
    method: "POST",
    headers: { "x-pci-webhook-secret": hook.json.secret },
    body: {
      data: {
        metrics: [
          {
            name: "step_count",
            units: "count",
            data: [{ date: "2026-06-10 00:00:00 -0700", qty: value, source: "Invented Phone" }],
          },
        ],
        workouts: [],
      },
    },
  });
  check(
    push.status === 200 && push.json?.upserted === 1,
    `pushing one sample answered ${push.status}: ${push.text.slice(0, 200)}`,
  );
  return { connectionId, credentialId: cred.json.credentialId };
}

/** The step-count values the agent can read in the health sector. */
export async function stepCounts(agentUrl, key) {
  const result = await callTool(agentUrl, key, "query", { sector: "health.sample", limit: 100 });
  check(Array.isArray(result.rows), `query returned no rows array: ${JSON.stringify(result).slice(0, 200)}`);
  return result.rows.filter((r) => r.metric_type === "step_count").map((r) => Number(r.value));
}

/** The agent reads back exactly the value written before; a wrong key is refused. */
export async function proveAgentReads(agentUrl, key, value) {
  const values = await stepCounts(agentUrl, key);
  check(
    values.length === 1 && values[0] === value,
    `the agent read step counts ${JSON.stringify(values)}, expected [${value}]`,
  );
  const refused = await mcp(agentUrl, `not-a-key-${randomHex(8)}`, "tools/list");
  check(refused.status === 401, `a wrong agent key answered ${refused.status}, expected 401`);
}

/** GET /api/connectors: the ids of the connections the Console lists. */
export async function connectionIds(consoleUrl) {
  const r = await http(new URL("/api/connectors", consoleUrl));
  check(r.status === 200, `listing connections answered ${r.status}`);
  const list = Array.isArray(r.json) ? r.json : (r.json?.connectors ?? []);
  return list.map((c) => c.id ?? c.connectionId);
}
