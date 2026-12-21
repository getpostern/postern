// Test-only helpers for the webhook way's database tests: invented users, keys and connections; raw MCP
// requests to a real HTTP edge; and a driven clock for the matcher and the sender. Imported ONLY from
// *.db.test.ts files, which run only against a *_test database.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";

export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const NAME = "changes.matched";
export const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "w", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
};
/** An invented Standard Webhooks secret (whsec_ and base64 of 32 bytes). */
export const fakeSecret = (tag: string): string => "whsec_" + Buffer.from(`fake-secret-${tag}`.padEnd(32, "x").slice(0, 32)).toString("base64");

export class Seeds {
  readonly users: string[] = [];
  constructor(
    private readonly pool: pg.Pool,
    private readonly run: string,
  ) {}

  async user(): Promise<string> {
    const id = randomUUID();
    this.users.push(id);
    await this.pool.query(`insert into users (id, label) values ($1, 'wake-test')`, [id]);
    return id;
  }

  async grant(userId: string, sectors: string[]): Promise<{ id: string; agentId: string; key: string }> {
    const agentId = `wake-${this.run}-${randomBytes(4).toString("hex")}`;
    const key = randomBytes(32).toString("base64url");
    const r = await this.pool.query(
      `insert into agent_grants (user_id, agent_id, key_hash, sectors, expires_at) values ($1, $2, $3, $4, now() + interval '30 days') returning id`,
      [userId, agentId, sha256Hex(key), sectors],
    );
    return { id: r.rows[0].id as string, agentId, key };
  }

  /** A connection whose first load is over, so its writes are news. */
  async conn(userId: string, sector: string): Promise<string> {
    const cred = await this.pool.query(
      `insert into provider_credentials (user_id, provider, custody, external_item_id) values ($1, 'wake_test', 'static_token', $2) returning id`,
      [userId, randomUUID()],
    );
    const k = await this.pool.query(
      `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, $3, 'wake_test', 'active') returning id`,
      [userId, cred.rows[0].id, sector],
    );
    await this.pool.query(`insert into change_log_load (connection_id, loaded) values ($1, true)`, [k.rows[0].id]);
    return k.rows[0].id as string;
  }

  async mail(userId: string, c: string, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      await this.pool.query(
        `insert into mail_messages (connection_id, user_id, source_object_id, subject, from_address, received_at, raw)
         values ($1, $2, $3, 'invented subject', 'sender@example.test', now(), '{}')`,
        [c, userId, `mail-${randomUUID()}`],
      );
    }
  }

  async contact(userId: string, c: string): Promise<void> {
    await this.pool.query(`insert into contacts (connection_id, user_id, source_object_id, display_name, raw) values ($1, $2, $3, 'Invented Person', '{}')`, [c, userId, `contact-${randomUUID()}`]);
  }

  /** The saved requests made so far, and their vault rows, gone: one test's requests never wake the next. */
  async dropRequests(): Promise<void> {
    if (this.users.length === 0) return;
    await this.pool.query(`delete from wake_requests where user_id = any($1::uuid[])`, [this.users]);
    await this.pool.query(`delete from secrets where user_id = any($1::uuid[]) and aad like '%|wake|webhook %'`, [this.users]);
  }

  /** Everything made, gone: requests and their vault rows first, then the rest. */
  async cleanup(): Promise<void> {
    for (const u of this.users) {
      await this.pool.query(`delete from wake_requests where user_id = $1`, [u]);
      await this.pool.query(`delete from secrets where user_id = $1`, [u]);
      await this.pool.query(`delete from change_log where user_id = $1`, [u]);
      await this.pool.query(`delete from change_log_horizon where user_id = $1`, [u]);
      await this.pool.query(`delete from connectors where user_id = $1`, [u]);
      await this.pool.query(`delete from provider_credentials where user_id = $1`, [u]);
      await this.pool.query(`delete from agent_grants where user_id = $1`, [u]);
      await this.pool.query(`delete from audit_log where user_id = $1`, [u]);
      await this.pool.query(`delete from users where id = $1`, [u]);
    }
  }
}

export type Rpc = { status: number; result?: Record<string, unknown>; error?: { code: number; message: string; data?: Record<string, unknown> } };

/** One raw 2026-07-28 request to an HTTP edge. */
export async function rpc(base: string, token: string | null, method: string, params: Record<string, unknown> = {}): Promise<Rpc> {
  const h: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") h["mcp-name"] = params.name;
  if (token) h.authorization = `Bearer ${token}`;
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } }) });
  const text = await r.text();
  const data = (r.headers.get("content-type") ?? "").includes("text/event-stream") ? text.split("\n").filter((l) => l.startsWith("data: ")).pop()?.slice(6) : text;
  if (!data) return { status: r.status };
  const body = JSON.parse(data) as { result?: Record<string, unknown>; error?: Rpc["error"] };
  return { status: r.status, ...body };
}
