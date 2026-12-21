// How Postern reaches the network for a callback: the name lookups and the TCP connect, as one seam. In
// production these are Node's own. Tests inject their own (a resolver they control, and a dial that may
// route a test address to a listener on loopback) and so attack the real sender over real sockets; nothing
// here can loosen a check, which is the sender's (src/wake/sender.ts), made on the very addresses dialled.

import { Resolver, lookup } from "node:dns/promises";
import { connect, type Socket } from "node:net";

export interface WakeNetwork {
  /** The A and AAAA addresses of `name`, by a DNS query (never the hosts file); [] when it has none. */
  resolve(name: string): Promise<string[]>;
  /** The system resolver, the hosts file included: only for an origin the person listed. */
  lookup(name: string): Promise<string[]>;
  /** A TCP connection to exactly `address`:`port`. */
  dial(address: string, port: number, signal: AbortSignal): Promise<Socket>;
  /** Trust roots added to Node's own, for tests only; in production a private CA is the operator's own Node setting. */
  ca?: string | Buffer;
}

const NO_ADDRESS = new Set(["ENODATA", "ENOTFOUND", "ESERVFAIL", "EREFUSED", "ETIMEOUT", "ECONNREFUSED", "EBADRESP", "EFORMERR", "ENONAME"]);

async function dnsQuery(name: string): Promise<string[]> {
  const r = new Resolver({ timeout: 1_000, tries: 2 });
  const each = async (f: () => Promise<string[]>): Promise<string[]> => {
    try {
      return await f();
    } catch (e) {
      if (NO_ADDRESS.has((e as NodeJS.ErrnoException).code ?? "")) return [];
      throw e;
    }
  };
  const [a, aaaa] = await Promise.all([each(() => r.resolve4(name)), each(() => r.resolve6(name))]);
  return [...a, ...aaaa];
}

async function systemLookup(name: string): Promise<string[]> {
  try {
    return (await lookup(name, { all: true, verbatim: true })).map((x) => x.address);
  } catch {
    return [];
  }
}

function dialTcp(address: string, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: address, port, noDelay: true });
    const fail = (e: unknown) => {
      s.destroy();
      reject(e instanceof Error ? e : new Error("aborted"));
    };
    const onAbort = () => fail(new Error("aborted"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    s.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(s);
    });
    s.once("error", (e) => {
      signal.removeEventListener("abort", onAbort);
      fail(e);
    });
  });
}

const NODE_NETWORK: WakeNetwork = { resolve: dnsQuery, lookup: systemLookup, dial: dialTcp };
let current: WakeNetwork = NODE_NETWORK;

/** The network the sender uses now. */
export function wakeNetwork(): WakeNetwork {
  return current;
}

/** Test seam: the network every callback uses (null: Node's own). */
export function __setWakeNetworkForTests(n: WakeNetwork | null): void {
  current = n ?? NODE_NETWORK;
}
