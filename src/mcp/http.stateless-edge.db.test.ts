// The stateless edge (MCP 2026-07-28) against the real resolver and real rows — DB-backed, run only
// through `npm run test:db` / `npm run test:db:file` (a throwaway Postgres; see scripts/test-db.sh).
//
// What only real rows can show: a static key and a bridge token are each resolved afresh on every
// request, so a revoke, an expiry or a narrowed grant takes effect on the very next request with no
// sweep; a bridge token is accepted only while this process serves the bridge; the denied paths cost
// what they should in reads; and a 2.x client completes the whole OAuth flow through the bridge.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer as createNetServer } from "node:net";
import { randomBytes, createHash } from "node:crypto";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernHttpTransport } from "@modelcontextprotocol/client";
import { pool } from "../db.js";
import { startHttpEdge } from "./http.js";
import { lockTestResource } from "../test-support/advisory-lock.js";
import { parseTrustedProxies } from "./oauth-bridge.js";
import type { EdgeAudit } from "./server.js";

const HAS_DB = !!process.env.DATABASE_URL;
const LOCAL_USER = "00000000-0000-0000-0000-000000000001";
const REDIRECT = "https://client.test/cb"; // never dialed
const RUN = randomBytes(4).toString("hex");
const AGENT_PREFIX = `stateless-${RUN}-`;
const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "modern", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type EdgeAuditEvent = Parameters<EdgeAudit>[0];
let base = "";
let edge: ReturnType<typeof startHttpEdge>;
const auditEvents: EdgeAuditEvent[] = [];
let releaseClientsLock: (() => Promise<void>) | undefined;

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function seedGrant(over: { sectors?: string[]; expiresAt?: Date } = {}): Promise<{ id: string; agentId: string; key: string }> {
  const agentId = `${AGENT_PREFIX}${randomBytes(4).toString("hex")}`;
  const key = randomBytes(32).toString("base64url");
  const res = await pool.query(
    `insert into agent_grants (user_id, agent_id, key_hash, sectors, expires_at) values ($1, $2, $3, $4, $5) returning id`,
    [LOCAL_USER, agentId, sha256Hex(key), over.sectors ?? ["*"], over.expiresAt ?? new Date(Date.now() + 30 * 24 * 3600 * 1000)],
  );
  return { id: (res.rows[0] as { id: string }).id, agentId, key };
}

/** A bridge token pair for a grant, through the real /token endpoint (a planted, single-use code). */
async function mintPair(grantId: string): Promise<{ access_token: string }> {
  const clientId = `pcgcl_dir_stateless_${randomBytes(4).toString("hex")}`;
  await pool.query(
    `insert into oauth_bridge_clients (client_id, client_name, redirect_uris) values ($1, $2, $3)`,
    [clientId, "stateless test client", [REDIRECT]],
  );
  const verifier = randomBytes(32).toString("base64url");
  const code = "pcgac_" + randomBytes(32).toString("base64url");
  await pool.query(
    `insert into oauth_bridge_codes (code_hash, client_id, agent_grant_id, code_challenge, redirect_uri, resource, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [sha256Hex(code), clientId, grantId, createHash("sha256").update(verifier).digest("base64url"), REDIRECT, `${base}/mcp`, new Date(Date.now() + 5 * 60_000)],
  );
  const res = await fetch(`${base}/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string };
}

function modern(edgeBase: string, token: string | null, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${edgeBase}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }) });
}
async function toolText(r: Response): Promise<{ isError: boolean; text: string }> {
  // The stateless edge streams its answers (`responseMode: "sse"`): the message is the last `data:` line.
  const raw = await r.text();
  const body = (r.headers.get("content-type") ?? "").includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data: ")).pop()!.slice("data: ".length) : raw;
  const m = JSON.parse(body) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: !!m.result.isError, text: m.result.content[0].text };
}

beforeAll(async () => {
  if (!HAS_DB) return;
  releaseClientsLock = await lockTestResource("oauth_bridge_clients");
  const port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  process.env.MCP_PUBLIC_URL = base; // the bridge's one switch (loopback http = the dev carve-out)
  edge = startHttpEdge({
    port,
    audit: (e) => auditEvents.push(e),
    bridge: { publicUrl: base, trustedProxies: parseTrustedProxies("127.0.0.1") },
  });
  for (let i = 0; i < 200 && edge.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await edge.close();
  await pool.query(`delete from agent_grants where agent_id like $1`, [`${AGENT_PREFIX}%`]); // cascades bridge rows
  await pool.query(`delete from oauth_bridge_clients where client_id like 'pcgcl_dir_stateless_%' or client_name = $1`, [`stateless ${RUN}`]);
  delete process.env.MCP_PUBLIC_URL;
  await releaseClientsLock?.();
});

describe.skipIf(!HAS_DB)("a static key on the stateless edge is resolved afresh on every request", () => {
  it("served as its agent; a narrowed grant, a revoke and an expiry each take effect on the next request", async () => {
    const grant = await seedGrant({ sectors: ["finance", "home"] });
    const schema = await toolText(await modern(base, grant.key, "tools/call", { name: "get_schema", arguments: {} }));
    expect(schema.isError).toBe(false);
    const sectors = new Set(Object.keys(JSON.parse(schema.text)).map((k) => k.split(".")[0]));
    expect([...sectors].sort()).toEqual(["finance", "home"]); // the grant's view, and only it
    expect(auditEvents.filter((e) => e.agentId === grant.agentId).map((e) => e.tool)).toEqual(["get_schema"]);

    await pool.query(`update agent_grants set sectors = $2 where id = $1`, [grant.id, ["finance"]]);
    const narrowed = await toolText(await modern(base, grant.key, "tools/call", { name: "query", arguments: { sector: "home.entity" } }));
    expect(narrowed.isError).toBe(true);

    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
    const revoked = await modern(base, grant.key, "tools/list");
    expect(revoked.status).toBe(401);
    await revoked.text();

    const shortLived = await seedGrant({ expiresAt: new Date(Date.now() + 1_500) });
    expect((await modern(base, shortLived.key, "tools/list")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1_700));
    const expired = await modern(base, shortLived.key, "tools/list");
    expect(expired.status).toBe(401);
    await expired.text();
  });

  it("a missing bearer reads nothing; a refused static key reads once; a refused bridge-shaped token reads twice", async () => {
    const reads = vi.spyOn(pool, "query");
    try {
      await (await modern(base, null, "tools/list")).text();
      expect(reads).toHaveBeenCalledTimes(0);
      await (await modern(base, randomBytes(32).toString("base64url"), "tools/list")).text();
      expect(reads).toHaveBeenCalledTimes(1);
      reads.mockClear();
      await (await modern(base, "pcgat_" + randomBytes(32).toString("base64url"), "tools/list")).text();
      expect(reads).toHaveBeenCalledTimes(2); // the bridge table, then the static keys
    } finally {
      reads.mockRestore();
    }
  });
});

describe.skipIf(!HAS_DB)("a bridge token on the stateless edge", () => {
  it("works as a bearer while this process serves the bridge, and stops at revoke and at its expiry", async () => {
    const grant = await seedGrant();
    const { access_token } = await mintPair(grant.id);
    const ok = await modern(base, access_token, "tools/call", { name: "get_schema", arguments: {} });
    expect(ok.status).toBe(200);
    await ok.text();
    expect(auditEvents.filter((e) => e.agentId === grant.agentId && e.tool === "get_schema")).toHaveLength(1);

    // The same token at an edge that does not serve the bridge: inert, the bridge tables never read.
    const offPort = await getFreePort();
    const off = startHttpEdge({ port: offPort, audit: () => {}, bridge: null });
    for (let i = 0; i < 200 && off.port === 0; i++) await new Promise((r) => setTimeout(r, 5));
    delete process.env.MCP_PUBLIC_URL;
    try {
      const inert = await modern(`http://127.0.0.1:${offPort}`, access_token, "tools/list");
      expect(inert.status).toBe(401);
      await inert.text();
    } finally {
      process.env.MCP_PUBLIC_URL = base;
      await off.close();
    }

    // Its own expiry.
    await pool.query(`update oauth_bridge_tokens set access_expires_at = now() - interval '1 second' where access_hash = $1`, [sha256Hex(access_token)]);
    expect((await modern(base, access_token, "tools/list")).status).toBe(401);

    // A fresh token, then the grant revoked.
    const second = await mintPair(grant.id);
    expect((await modern(base, second.access_token, "tools/list")).status).toBe(200);
    await pool.query(`update agent_grants set revoked_at = now() where id = $1`, [grant.id]);
    expect((await modern(base, second.access_token, "tools/list")).status).toBe(401);
  });
});

describe.skipIf(!HAS_DB)("a 2.x client completes the OAuth flow through the bridge, on the stateless edge", () => {
  it("401 with the challenge → discovery → registration → the approval page with the pasted key → token → calls as that agent", async () => {
    const grant = await seedGrant();
    let clientInfo: Record<string, unknown> | undefined;
    let tokens: Record<string, unknown> | undefined;
    let verifier = "";
    let approved: { code: string; iss: string | null } | undefined;
    const provider = {
      get redirectUrl() {
        return REDIRECT;
      },
      get clientMetadata() {
        return {
          redirect_uris: [REDIRECT],
          client_name: `stateless ${RUN}`,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        };
      },
      clientInformation: () => clientInfo as never,
      saveClientInformation: (info: Record<string, unknown>) => void (clientInfo = info),
      tokens: () => tokens as never,
      saveTokens: (t: Record<string, unknown>) => void (tokens = t),
      saveCodeVerifier: (v: string) => void (verifier = v),
      codeVerifier: () => verifier,
      // The person's part, done here by hand: open the approval page, paste the agent key, approve.
      async redirectToAuthorization(authorizationUrl: URL) {
        const page = await fetch(authorizationUrl, { redirect: "manual" });
        expect(page.status).toBe(200);
        const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1];
        const form = new URLSearchParams(authorizationUrl.searchParams);
        form.set("csrf", csrf);
        form.set("key", grant.key);
        const post = await fetch(`${base}/authorize`, { method: "POST", redirect: "manual", body: form });
        expect(post.status).toBe(302);
        const loc = new URL(post.headers.get("location")!);
        approved = { code: loc.searchParams.get("code")!, iss: loc.searchParams.get("iss") };
      },
    };

    const first = new ModernHttpTransport(new URL(`${base}/mcp`), { authProvider: provider as never });
    const firstClient = new ModernClient({ name: "modern", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await expect(firstClient.connect(first)).rejects.toThrow(); // stopped to send the person to approve
    expect(approved?.code?.startsWith("pcgac_")).toBe(true);
    await first.finishAuth(approved!.code, approved!.iss ?? undefined);
    expect(String((tokens as { access_token?: string } | undefined)?.access_token ?? "").startsWith("pcgat_")).toBe(true);

    const transport = new ModernHttpTransport(new URL(`${base}/mcp`), { authProvider: provider as never });
    const client = new ModernClient({ name: "modern", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(transport);
    expect(transport.sessionId).toBeUndefined();
    const r = (await client.callTool({ name: "get_schema", arguments: {} })) as { isError?: boolean };
    expect(r.isError).toBeFalsy();
    expect(auditEvents.filter((e) => e.agentId === grant.agentId && e.tool === "get_schema")).toHaveLength(1);
    await client.close();
  }, 60_000);
});
