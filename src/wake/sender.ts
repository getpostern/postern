// THE SENDER: one HTTPS POST to a callback that an agent named (design note §8). Hardened against
// server-side request forgery, because calling out is that by design:
//
//   - At every attempt the name is resolved ONCE (a DNS query; the system resolver only for an origin the
//     person listed), every address it gave is judged at the callback's port (src/wake/address.ts: this
//     machine is called only for a listed origin, never at a port of Postern's own edges), and the attempt
//     is refused if ANY of them may not be called. Then Postern connects only to those very addresses, by number: there
//     is no second lookup between the check and the connect, so a name that changes cannot race the check.
//   - TLS is verified against the callback's name (the name goes in SNI and in `Host`); no switch turns
//     verification off. A redirect is never followed: a 3xx is a failure.
//   - One deadline for the whole attempt (lookup, connect, TLS, answer): 5 s. At most 4 KiB of the answer
//     is read, then the connection is closed.
//   - Two pools of calls, in each Postern process, that never take from each other. Verifications: at most
//     2 at once per key, and nothing shared between keys (the keys are the owner's own; a limit across them
//     that refused would be a lockout lever, ADR 0035). Wake-ups and `terminated`: at most 2 at once per key,
//     2 per origin and 8 in all; those last two only make a delivery wait its turn, claimed fairly between
//     keys (src/wake/queue.ts). So what one key does never refuses another, and a key's slow wake-ups never
//     cost it a verification.
//   - Every request carries the callback mark (src/gateway/callback-mark.ts): its user agent, set here after
//     the caller's headers so that none can replace it, and the webhook headers its callers add. Postern's
//     own edges refuse a marked request first, so a proxy on this machine to one of them gets nothing done.
//
// What it says about an attempt is one of six categories (the extension's own list), never a status
// code, a message, an address or a time: those would let a caller map a network it cannot see. Every
// refusal before a connection is `connection_refused`, the answer of a closed port. A refusal BY THE RULES
// also carries why (`refused`), for the person only: src/wake/queue.ts stores it in a column that only the
// Console reads, and the audit names it; nothing an agent is told ever carries it.

import { request as httpRequest } from "node:http";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { CALLBACK_USER_AGENT } from "../gateway/callback-mark.js";
import { refusalOf, type RuleRefusal } from "./address.js";
import { wakeNetwork } from "./network.js";
import type { CallbackUrl } from "./url.js";

export const ATTEMPT_MS = 5_000;
export const READ_BYTES = 4_096;
export const CALLS_PER_PROCESS = 8;
export const CALLS_PER_ORIGIN = 2;
export const CALLS_PER_KEY = 2;
/** At most this many lookups on the system resolver's threads at once (listed origins): a slow one cannot pile them up. */
export const LOOKUPS_AT_ONCE = 4;

export const CATEGORIES = ["connection_refused", "timeout", "tls_error", "http_4xx", "http_5xx", "challenge_failed"] as const;
export type Category = (typeof CATEGORIES)[number];

/**
 * An attempt's outcome: the answer (status and at most READ_BYTES of the body), or a category. A refusal by
 * the address rules is `connection_refused` with `refused` saying why, for the person only.
 */
export type Outcome = { status: number; body: string } | { error: Category; refused?: RuleRefusal };

const TLS_FAILURE = /CERT|UNABLE_TO_VERIFY|INVALID_CA|SELF_SIGNED|DEPTH_ZERO|HOSTNAME|ALTNAME|^ERR_SSL_|^ERR_TLS_|^EPROTO$/;

let attemptMs = ATTEMPT_MS;
/** Test seam: the attempt's deadline (null: 5 s). */
export function __setAttemptMsForTests(ms: number | null): void {
  attemptMs = ms ?? ATTEMPT_MS;
}
/** One attempt's deadline now (5 s, unless a test set another). */
export function attemptDeadlineMs(): number {
  return attemptMs;
}

export type Pool = "verify" | "deliver";
const pools: Record<Pool, { total: number; byOrigin: Map<string, number>; byKey: Map<string, number> }> = {
  verify: { total: 0, byOrigin: new Map(), byKey: new Map() },
  deliver: { total: 0, byOrigin: new Map(), byKey: new Map() },
};
const bump = (m: Map<string, number>, k: string, by: number) => {
  const v = (m.get(k) ?? 0) + by;
  if (v > 0) m.set(k, v);
  else m.delete(k);
};

/**
 * A call slot of `pool` for `key` (a grant) and `origin`. "key": this key has its most calls at once in that
 * pool (its own limit). "wait": the deliveries' process or origin share is full; the delivery waits its
 * turn, nothing refuses. A verification is limited only by its key's own 2.
 */
export function takeSlot(pool: Pool, key: string, origin: string): (() => void) | "key" | "wait" {
  const p = pools[pool];
  if ((p.byKey.get(key) ?? 0) >= CALLS_PER_KEY) return "key";
  if (pool === "deliver" && (p.total >= CALLS_PER_PROCESS || (p.byOrigin.get(origin) ?? 0) >= CALLS_PER_ORIGIN)) return "wait";
  p.total++;
  bump(p.byOrigin, origin, 1);
  bump(p.byKey, key, 1);
  let given = false;
  return () => {
    if (given) return;
    given = true;
    p.total--;
    bump(p.byOrigin, origin, -1);
    bump(p.byKey, key, -1);
  };
}

/** Diagnostics, fair scheduling and tests: the calls of a pool in flight now (a verification's is held to its answer). */
export function callsInFlight(pool: Pool = "deliver"): { total: number; byOrigin: Record<string, number>; byKey: Record<string, number> } {
  const p = pools[pool];
  return { total: p.total, byOrigin: Object.fromEntries(p.byOrigin), byKey: Object.fromEntries(p.byKey) };
}

let lookupsInFlight = 0;
/** A system lookup, at most LOOKUPS_AT_ONCE at once; its thread is counted until it really returns. */
function boundedLookup(f: () => Promise<string[]>): Promise<string[]> | null {
  if (lookupsInFlight >= LOOKUPS_AT_ONCE) return null;
  lookupsInFlight++;
  const p = f();
  void p.finally(() => lookupsInFlight--).catch(() => {});
  return p;
}

/**
 * A system lookup for an origin the person listed, on the same bound as the sender's own (at most
 * LOOKUPS_AT_ONCE at once, counted until the resolver's thread really returns). null: every place is taken.
 * The Console's check of a new entry uses it (src/wake/origins.ts), so a save cannot pile lookups up either.
 */
export function lookupListed(name: string): Promise<string[]> | null {
  return boundedLookup(() => wakeNetwork().lookup(name));
}

/**
 * The decision of the whole attempt: null when every address may be called at `port` (and there is one);
 * "none" when the name gave no address (not a refusal by rule: nobody answered); else why the rules refuse
 * it (`never` when any address is never called, so the person is told what listing cannot change).
 */
function refusal(addresses: string[], listed: boolean, port: number): RuleRefusal | "none" | null {
  if (addresses.length === 0) return "none";
  const why = addresses.map((a) => refusalOf(a, listed, port));
  if (why.includes("never")) return "never";
  return why.includes("not_listed") ? "not_listed" : null;
}

/**
 * POST `body` to `target`, once. `listed`: the target's origin is on the person's list of private origins
 * (read by the caller at this attempt). The caller holds a slot (takeSlot) for the target's origin.
 */
export async function post(target: { url: CallbackUrl; listed: boolean }, headers: Record<string, string>, body: string): Promise<Outcome> {
  // Never an empty body and never exactly `{}`: Postern's own REST edge takes those two, and only those, on a
  // route that reads no body (refuseBody in src/rest/router.ts), so a call of this sender can never pass
  // there, even through a proxy that strips the callback mark. Every body Postern sends is an object with
  // members (a verification, a wake-up, `terminated`); anything else is a defect of the caller.
  if (body === "" || body === "{}") throw new Error("internal: a callback body is never empty");
  const { url, listed } = target;
  const net = wakeNetwork();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), attemptMs);
  timer.unref?.();
  let socket: TLSSocket | undefined;
  let rawSocket: { destroy(): void } | undefined;
  try {
    // 1. One lookup, and the decision on what it gave.
    let lookup: Promise<string[]> | null = null;
    if (!url.literal) lookup = listed ? boundedLookup(() => net.lookup(url.hostname)) : net.resolve(url.hostname);
    if (!url.literal && lookup === null) return { error: "timeout" }; // the system resolver's threads are all busy
    const addresses = url.literal ? [url.hostname] : await withDeadline(lookup as Promise<string[]>, ac.signal);
    if (ac.signal.aborted) return { error: "timeout" };
    const refused = refusal(addresses, listed, url.port);
    if (refused === "none") return { error: "connection_refused" };
    if (refused !== null) return { error: "connection_refused", refused };
    // 2. Connect to those very addresses, in turn.
    let raw: Awaited<ReturnType<typeof net.dial>> | undefined;
    for (const a of addresses) {
      if (ac.signal.aborted) break;
      try {
        raw = await net.dial(a, url.port, ac.signal);
        rawSocket = raw;
        break;
      } catch {
        // the next address
      }
    }
    if (ac.signal.aborted) return { error: "timeout" };
    if (!raw) return { error: "connection_refused" };
    // 3. TLS, verified against the callback's name.
    const tlsSocket = tlsConnect({
      socket: raw,
      host: url.hostname,
      servername: url.literal ? undefined : url.hostname,
      ca: net.ca,
      ALPNProtocols: ["http/1.1"],
    });
    socket = tlsSocket;
    const secured = await new Promise<"ok" | Category>((resolve) => {
      const onAbort = () => resolve("timeout");
      ac.signal.addEventListener("abort", onAbort, { once: true });
      tlsSocket.once("secureConnect", () => resolve("ok"));
      tlsSocket.once("error", (e: NodeJS.ErrnoException) => resolve(TLS_FAILURE.test(e.code ?? "") || TLS_FAILURE.test(e.message) ? "tls_error" : "connection_refused"));
    });
    if (secured !== "ok") return { error: secured };
    // 4. One request, no redirect followed, at most READ_BYTES of the answer.
    return await new Promise<Outcome>((resolve) => {
      let settled = false;
      const done = (o: Outcome) => {
        if (settled) return;
        settled = true;
        resolve(o);
      };
      const req = httpRequest({
        method: "POST",
        path: url.path,
        createConnection: () => tlsSocket,
        headers: {
          host: url.host,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
          // A caller's user agent, in any spelling, never replaces the mark.
          ...Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== "user-agent")),
          "user-agent": CALLBACK_USER_AGENT,
        },
      });
      ac.signal.addEventListener("abort", () => {
        req.destroy();
        done({ error: "timeout" });
      }, { once: true });
      req.on("error", () => done(ac.signal.aborted ? { error: "timeout" } : { error: "connection_refused" }));
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).subarray(0, READ_BYTES).toString("utf8") });
        res.on("data", (c: Buffer) => {
          if (size >= READ_BYTES) return;
          chunks.push(c);
          size += c.length;
          if (size >= READ_BYTES) {
            finish();
            res.destroy();
            req.destroy();
          }
        });
        res.on("end", finish);
        res.on("error", () => done(ac.signal.aborted ? { error: "timeout" } : { status: res.statusCode ?? 0, body: "" }));
      });
      req.end(body);
    });
  } catch {
    return ac.signal.aborted ? { error: "timeout" } : { error: "connection_refused" };
  } finally {
    clearTimeout(timer);
    socket?.destroy();
    rawSocket?.destroy();
  }
}

function withDeadline<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** The category of an answer: 2xx is no failure; any other status is a failure of its class. */
export function categoryOf(o: Outcome): Category | null {
  if ("error" in o) return o.error;
  if (o.status >= 200 && o.status < 300) return null;
  return o.status >= 500 ? "http_5xx" : "http_4xx";
}
