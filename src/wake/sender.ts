// THE SENDER: one HTTPS POST to a callback that an agent named (design note §8). Hardened against
// server-side request forgery, because calling out is that by design:
//
//   - At every attempt the name is resolved ONCE (a DNS query; the system resolver only for an origin the
//     person listed), every address it gave is judged (src/wake/address.ts), and the attempt is refused if
//     ANY of them may not be called. Then Postern connects only to those very addresses, by number: there
//     is no second lookup between the check and the connect, so a name that changes cannot race the check.
//   - TLS is verified against the callback's name (the name goes in SNI and in `Host`); no switch turns
//     verification off. A redirect is never followed: a 3xx is a failure.
//   - One deadline for the whole attempt (lookup, connect, TLS, answer): 5 s. At most 4 KiB of the answer
//     is read, then the connection is closed.
//   - At most 8 calls at once in the process and 2 per origin, so one slow receiver cannot hold the rest.
//
// What it says about an attempt is one of six categories (the extension's own list), never a status
// code, a message, an address or a time: those would let a caller map a network it cannot see. Every
// refusal before a connection is `connection_refused`, the answer of a closed port.

import { request as httpRequest } from "node:http";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { mayConnect } from "./address.js";
import { wakeNetwork } from "./network.js";
import type { CallbackUrl } from "./url.js";

export const ATTEMPT_MS = 5_000;
export const READ_BYTES = 4_096;
export const CALLS_PER_PROCESS = 8;
export const CALLS_PER_ORIGIN = 2;

export const CATEGORIES = ["connection_refused", "timeout", "tls_error", "http_4xx", "http_5xx", "challenge_failed"] as const;
export type Category = (typeof CATEGORIES)[number];

/** An attempt's outcome: the answer (status and at most READ_BYTES of the body), or a category. */
export type Outcome = { status: number; body: string } | { error: Category };

const TLS_FAILURE = /CERT|UNABLE_TO_VERIFY|INVALID_CA|SELF_SIGNED|DEPTH_ZERO|HOSTNAME|ALTNAME|^ERR_SSL_|^ERR_TLS_|^EPROTO$/;

let attemptMs = ATTEMPT_MS;
/** Test seam: the attempt's deadline (null: 5 s). */
export function __setAttemptMsForTests(ms: number | null): void {
  attemptMs = ms ?? ATTEMPT_MS;
}

const slots = { total: 0, byOrigin: new Map<string, number>() };

/** A call slot for `origin`, or null when the process or the origin has its most calls at once. */
export function takeSlot(origin: string): (() => void) | null {
  const mine = slots.byOrigin.get(origin) ?? 0;
  if (slots.total >= CALLS_PER_PROCESS || mine >= CALLS_PER_ORIGIN) return null;
  slots.total++;
  slots.byOrigin.set(origin, mine + 1);
  let given = false;
  return () => {
    if (given) return;
    given = true;
    slots.total--;
    const left = (slots.byOrigin.get(origin) ?? 1) - 1;
    if (left > 0) slots.byOrigin.set(origin, left);
    else slots.byOrigin.delete(origin);
  };
}

/** Diagnostics and tests: calls in flight now. */
export function callsInFlight(): { total: number; byOrigin: Record<string, number> } {
  return { total: slots.total, byOrigin: Object.fromEntries(slots.byOrigin) };
}

/** Whether every address may be called (and there is one). The decision of the whole attempt. */
function allowed(addresses: string[], listed: boolean): boolean {
  return addresses.length > 0 && addresses.every((a) => mayConnect(a, listed));
}

/**
 * POST `body` to `target`, once. `listed`: the target's origin is on the person's list of private origins
 * (read by the caller at this attempt). The caller holds a slot (takeSlot) for the target's origin.
 */
export async function post(target: { url: CallbackUrl; listed: boolean }, headers: Record<string, string>, body: string): Promise<Outcome> {
  const { url, listed } = target;
  const net = wakeNetwork();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), attemptMs);
  timer.unref?.();
  let socket: TLSSocket | undefined;
  let rawSocket: { destroy(): void } | undefined;
  try {
    // 1. One lookup, and the decision on what it gave.
    const addresses = url.literal ? [url.hostname] : await withDeadline(listed ? net.lookup(url.hostname) : net.resolve(url.hostname), ac.signal);
    if (ac.signal.aborted) return { error: "timeout" };
    if (!allowed(addresses, listed)) return { error: "connection_refused" };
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
        headers: { host: url.host, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...headers },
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
