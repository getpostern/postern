// Test-only: a network the tests control, for the webhook sender (src/wake/network.ts). A resolver that
// answers what a test says (and counts its calls), and a dial that records every address it is asked for
// and, BY CONSTRUCTION, connects only to the test's own listeners on loopback: a test address routed to one,
// or loopback itself on a port the test registered as its own (so a sender that wrongly dialled loopback
// reaches that listener and is seen). Any other address is refused without a packet: a regression of the
// sender, or a mutation run, can never send anything to a private, metadata or other real address.
// Receivers are HTTPS servers on loopback with a throwaway certificate (src/test-support/tls.ts).
// Imported ONLY from *.test.ts files.

import { connect, createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WakeNetwork } from "../wake/network.js";
import { testCerts, type TestCerts } from "./tls.js";

/** Addresses the tests treat as public: never contacted, the test dial routes them to loopback. */
export const PUBLIC_A = "198.20.0.10";
export const PUBLIC_B = "198.20.0.11";
export const PUBLIC_C = "198.20.0.12";
/** The invented names of the test receivers (the certificate covers them). */
export const NAMES = ["hooks.test", "a.hooks.test", "b.hooks.test", "c.hooks.test", "rebind.hooks.test", "mixed.hooks.test", "slow.hooks.test"];

export class TestNet implements WakeNetwork {
  readonly answers = new Map<string, string[][]>();
  readonly resolveCalls = new Map<string, number>();
  readonly lookupCalls = new Map<string, number>();
  readonly dials: { address: string; port: number }[] = [];
  readonly routes = new Map<string, number>();
  /** Loopback ports that are the test's own listeners: a dial to loopback reaches only these. */
  readonly ownLoopbackPorts = new Set<number>();
  ca: string;

  constructor(certs: TestCerts) {
    this.ca = certs.ca;
  }

  /** `name` answers each of `sequence` in turn, the last one for ever after. */
  answer(name: string, ...sequence: string[][]): void {
    this.answers.set(name, sequence);
  }

  private next(name: string, calls: Map<string, number>): string[] {
    calls.set(name, (calls.get(name) ?? 0) + 1);
    const seq = this.answers.get(name);
    if (!seq || seq.length === 0) return [];
    return seq.length > 1 ? (seq.shift() as string[]) : seq[0];
  }

  async resolve(name: string): Promise<string[]> {
    return this.next(name, this.resolveCalls);
  }

  /** Names whose system lookup does not come back until `endHangingLookups` (a resolver thread that hangs). */
  readonly hangingLookups = new Set<string>();
  private readonly hung: ((a: string[]) => void)[] = [];

  async lookup(name: string): Promise<string[]> {
    if (this.hangingLookups.has(name)) {
      this.lookupCalls.set(name, (this.lookupCalls.get(name) ?? 0) + 1);
      return new Promise<string[]>((resolve) => this.hung.push(resolve));
    }
    return this.next(name, this.lookupCalls);
  }

  /** The hanging lookups come back at last (with no address). */
  endHangingLookups(): void {
    for (const r of this.hung.splice(0)) r([]);
  }

  dial(address: string, port: number, signal: AbortSignal): Promise<Socket> {
    this.dials.push({ address, port });
    const local = this.routes.get(address);
    const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
    const target = local !== undefined ? local : loopback && this.ownLoopbackPorts.has(port) ? port : undefined;
    if (target === undefined) return Promise.reject(new Error("the test network reaches only the test's own listeners"));
    return new Promise((resolve, reject) => {
      const s = connect({ host: "127.0.0.1", port: target });
      const onAbort = () => {
        s.destroy();
        reject(new Error("aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      s.once("connect", () => {
        signal.removeEventListener("abort", onAbort);
        resolve(s);
      });
      s.once("error", (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      });
    });
  }

  /** Route a test address to a receiver's port on loopback. */
  route(address: string, port: number): void {
    this.routes.set(address, port);
  }

  /** A loopback port that is the test's own listener (a dial to loopback may reach it, and is counted there). */
  ownLoopback(port: number): void {
    this.ownLoopbackPorts.add(port);
  }

  resolvesOf(name: string): number {
    return this.resolveCalls.get(name) ?? 0;
  }
}

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export type Behaviour = (seen: Seen, res: ServerResponse) => void;

/** Answer a verification with its challenge, and accept everything else. */
export const ACCEPT: Behaviour = (seen, res) => {
  try {
    const b = JSON.parse(seen.body) as { type?: string; challenge?: string };
    if (b.type === "verification") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ challenge: b.challenge }));
      return;
    }
  } catch {
    // not JSON
  }
  res.writeHead(200).end();
};

export interface Receiver {
  port: number;
  seen: Seen[];
  connections: number;
  behave: Behaviour;
  close(): Promise<void>;
}

/** An HTTPS receiver on loopback that records every request and counts every connection. */
export async function startReceiver(behave: Behaviour = ACCEPT, certs: TestCerts = testCerts(NAMES, [PUBLIC_A, PUBLIC_B, PUBLIC_C])): Promise<Receiver> {
  const r: Receiver = { port: 0, seen: [], connections: 0, behave, close: async () => {} };
  const server: HttpsServer = createHttpsServer({ key: certs.key, cert: certs.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      r.seen.push(seen);
      r.behave(seen, res);
    });
  });
  server.on("connection", () => r.connections++);
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  r.port = (server.address() as { port: number }).port;
  r.close = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return r;
}

export interface Counter {
  port: number;
  connections: number;
  close(): Promise<void>;
}

/** A plain TCP listener on loopback that only counts the connections it gets. */
export async function startCounter(): Promise<Counter> {
  const c: Counter = { port: 0, connections: 0, close: async () => {} };
  const server: TcpServer = createTcpServer((s) => {
    c.connections++;
    s.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  c.port = (server.address() as { port: number }).port;
  c.close = () => new Promise((resolve) => server.close(() => resolve()));
  return c;
}
