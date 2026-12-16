// Warm IMAP session pool — the shared plumbing behind the two IMAP body drills (gmail.ts,
// icloud-mail.ts). Mail bodies are never cached (ADR 0001, envelope-only), so EVERY "read this
// email" an agent performs is a live drill; before this, every drill paid a fresh TCP + TLS + LOGIN
// against imap.gmail.com / imap.mail.me.com (several hundred ms) plus, for a Sent id, a full LIST to
// rediscover the localized Sent path. This holds ONE authenticated session per connection for a
// bounded idle window and memoizes the discovered folder path, so the second and third drill in a
// burst skip the dial entirely. Transport plumbing only — nothing here reads, derives, or stores a
// row (ADR 0001 stands: the body is still cached NOWHERE).
//
// SECURITY — a warm client is a HELD AUTHENTICATED SESSION, which is why the lifetime rules below
// are properties, not preferences:
//   * ONE per key. Gmail caps simultaneous IMAP connections per account (~15); a pool is not the
//     design. A drill arriving while the held session is busy dials its own THROWAWAY client and
//     closes it at the end — never worse than the pre-warm behaviour, never a second held session.
//   * CREDENTIAL-BOUND. Each entry carries a fingerprint of the credential material that
//     authenticated it. A drill presenting different material (a re-pasted app password, a rotated
//     token) never rides the old session: the old one is closed and a fresh dial happens.
//   * BOUNDED IDLE. An unused session is closed after `idleMs` (tens of seconds). The timer is
//     unref'd so a held session can never keep the process alive.
//   * REVOCATION TEARDOWN. While any session exists, a watchdog re-asks the liveness probe every
//     `watchdogMs`; a connection that is no longer consented — revoked, paused, disconnected, or
//     whose credential now points at a different vault ref — has its session closed at once. The
//     probe is FAIL-CLOSED: an error answering it closes the session. This exists because the one
//     lifecycle teardown hook the repo has (`bestEffortStop` in src/core/lifecycle.ts) is gated on
//     `policy.mode === "push"`, and both IMAP connectors are poll-mode, so nothing outside this file
//     would ever tell them a credential died. `closeWarmForConnection` is exported as the seam that
//     hook should call once that gate is widened.
//   * NO INVISIBLE SOCKET. A session is registered before it is dialled and removed after it is
//     closed, so no authenticated socket ever exists that teardown cannot see — including one a
//     drill is still running on. Teardown against an in-flight session DOOMS it: the drill finishes
//     on the credential it was authorized with and the session is then closed, never retained.
//   * NO UNLISTENED 'error'. A held ImapFlow emits 'error' on any socket failure, and an
//     EventEmitter 'error' with no listener is an UNCAUGHT EXCEPTION that kills the gateway. Every
//     held client gets a guard that logs one secret-free line and evicts.
//   * PROCESS EXIT. An `exit` listener destroys every held socket synchronously. Deliberately NOT a
//     SIGINT/SIGTERM listener: registering one suppresses Node's default signal termination, so a
//     process that does not otherwise handle the signal would stop responding to Ctrl-C.
//
// The failure mode of "the held session went stale" must never reach the agent: `use()` retries a
// failed REUSE exactly once on a freshly dialled client, which is byte-for-byte the pre-warm path.

import { createHash } from "node:crypto";

/** The structural minimum this pool needs of a client. ImapFlow satisfies it (logout/close/usable). */
export interface WarmCloseable {
  /** Graceful close (LOGOUT). Best-effort — a teardown failure is always swallowed. */
  logout(): Promise<void>;
  /** Hard socket destroy, if the client has one (ImapFlow does). Used on process exit only. */
  close?(): void;
  /** ImapFlow's own liveness flag. `false` means the socket is gone — never reuse it. */
  usable?: boolean;
}

/**
 * The per-connection memo of resolved mailbox paths (in practice: the localized Sent path, a value
 * that changes ~never). Keyed by connection, never global — one mailbox's Sent path is meaningless
 * for another. A miss is always recoverable: the caller re-discovers and re-memoizes, so a renamed
 * or re-localized folder self-heals on the next drill.
 */
export interface PathMemo {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  clear(key: string): void;
}

/** The identity of a held session, as the liveness probe sees it. Carries no credential material. */
export interface WarmIdentity {
  userId: string;
  connectionId: string;
  /** The vault ref the session authenticated with — a re-paste mints a new one, which fails the probe. */
  secretRef: string | null;
}

/** Answers "is this connection still consented, with this same credential?". Fail-closed on throw. */
export type WarmLiveness = (id: WarmIdentity) => Promise<boolean>;

export interface WarmImapPoolOptions {
  /** How long an unused session is held. Tens of seconds — it is an authenticated session. */
  idleMs?: number;
  /** How often a held session is re-checked against the liveness probe. */
  watchdogMs?: number;
  /** The consent probe. `null` disables the watchdog entirely (unit pools that must not touch the DB). */
  liveness?: WarmLiveness | null;
  /** Install the process `exit` destroyer. Off for test-owned pools so listeners never accumulate. */
  installExitHook?: boolean;
}

/** One `use()` call: how to dial, and what to do with the client once there is one. */
export interface WarmUse<C extends WarmCloseable, R> {
  /** The pool key — one held session per key. Callers use `<provider>:<connectionId>`. */
  key: string;
  userId: string;
  connectionId: string;
  secretRef: string | null;
  /** Opaque digest of the credential material; a change means "never reuse the old session". */
  fingerprint: string;
  /** Create AND connect a client. Its failure propagates unchanged (the cold path's error). */
  dial: () => Promise<C>;
  /** The drill itself. `reused` is true when no dial happened (for counters/observability). */
  run: (client: C, memo: PathMemo, reused: boolean) => Promise<R>;
}

interface Entry<C extends WarmCloseable> {
  /**
   * The authenticated client, or null for the window between claiming the slot and `connect()`
   * returning. The slot is claimed BEFORE dialling so that a session is reachable by teardown from
   * the instant it can possibly exist — see the class doc's "visible from authentication" rule.
   */
  client: C | null;
  userId: string;
  connectionId: string;
  secretRef: string | null;
  fingerprint: string;
  /** A drill is running on this session right now — never close it under the drill, never share it. */
  busy: boolean;
  /**
   * A teardown landed while a drill held this session. The drill finishes on the credential it was
   * authorized with, and then the session is CLOSED instead of being kept for reuse. This is the
   * whole answer to "a revoke races an in-flight drill".
   */
  doomed: boolean;
  /**
   * False for a throwaway slot (a concurrent drill already owns this key). A throwaway is closed at
   * drill end, never kept — that is what holds the "at most ONE held session per key" property.
   */
  retain: boolean;
  idleTimer: NodeJS.Timeout | null;
}

const DEFAULT_IDLE_MS = 30_000;
const DEFAULT_WATCHDOG_MS = 5_000;

/**
 * The domain separator between the two fingerprint inputs — a NUL, because it cannot occur in either
 * a username or a password, so ("ab", "c") and ("a", "bc") can never digest alike.
 *
 * WRITTEN AS AN ESCAPE, NEVER AS A LITERAL BYTE. A literal U+0000 in the source makes git classify
 * this file as BINARY: no diff, no line history, and ripgrep skips it — on the one file whose entire
 * subject is how long a decrypted credential stays in memory. That is a review-blindness defect, and
 * it hid here through a whole security review.
 */
const FINGERPRINT_SEPARATOR = "\u0000";

/**
 * A non-reversible digest of the credential material a session authenticated with. Compared, never
 * logged, never persisted. Truncated: a collision would only cause a session to be reused, and 128
 * bits of SHA-256 is not colliding by accident.
 *
 * It is NOT a claim that the pool avoids holding the password: the ImapFlow client the pool holds
 * carries `auth.pass` in plaintext for as long as the session is held. See the class doc for what
 * that actually costs.
 */
export function credentialFingerprint(username: string, secret: string): string {
  return createHash("sha256")
    .update(username)
    .update(FINGERPRINT_SEPARATOR)
    .update(secret)
    .digest("hex")
    .slice(0, 32);
}

/** logout(), swallowing everything — teardown is best-effort by construction (a dead socket throws). */
async function closeQuietly(client: WarmCloseable): Promise<void> {
  try {
    await client.logout();
  } catch {
    // The session is being discarded either way; a failed LOGOUT must never surface to the agent.
  }
}

/**
 * The EventEmitter surface a held client is expected to have. Reached through ONE cast rather than
 * widened into `ImapClient`, because it is genuinely duck-typed: `ImapFlow extends EventEmitter`, so
 * the methods are inherited, not declared on the connector's structural subset — and a client that
 * has no `on` simply gets no guard (it cannot emit either).
 */
interface ErrorEmitter {
  on?: (event: string, listener: (err: unknown) => void) => unknown;
  off?: (event: string, listener: (err: unknown) => void) => unknown;
  removeListener?: (event: string, listener: (err: unknown) => void) => unknown;
}

/**
 * THE CRASH VECTOR THIS GUARDS. `ImapFlow extends EventEmitter` (imapflow/lib/imap-flow.js:116) and
 * its `emitError` (:433-468) reports every socket-level failure — ECONNRESET, EPIPE, ETIMEDOUT — by
 * calling `closeAfter()` and then `this.emit('error', err)`. That last emit is guarded ONLY while
 * the initial `connect()` promise is still pending (`initialReject` owns the error, and the
 * library's own comment there notes the emit "would also throw if the caller has not attached an
 * 'error' listener"). Once connect has RESOLVED — which is exactly when this pool starts holding the
 * client — the emit is unconditional, and an EventEmitter 'error' with no listener is an uncaught
 * exception that takes the whole gateway process down. A parked session is where that lands:
 * imapflow's autoidle puts an idle socket into IMAP IDLE, and a provider-side idle reap arrives with
 * no in-flight command to absorb it. This repo already paid for the identical lesson on the pg pool
 * (src/db.ts:18-21) — a held handle needs an 'error' listener or a transient blip is a crash.
 *
 * The listener is attached for the WHOLE life of a held client, not only while parked: there is no
 * moment between `connect()` resolving and the socket closing in which an unlistened 'error' is
 * survivable.
 */
const errorGuards = new WeakMap<object, (err: unknown) => void>();

/**
 * The connector statuses that mean "this connection is still live and being worked". It is the
 * SCHEDULER's set (src/sync/scheduler.ts) on purpose, because that is this repo's existing
 * definition of a live connection — including `syncing`, which is NOT a momentary flag: ADR 0016 has
 * `markSyncing` (src/sync/runner.ts) write it durably after ANY retryable failure, and the row can
 * sit there across many polls while it resumes from its cursor. Reading `syncing` as "not live"
 * evicts the warm session of a perfectly consented connection on the first watchdog tick and makes
 * every drill re-dial — the unit's entire win, silently gone in production.
 *
 * `paused` is deliberately EXCLUDED: pausing already closes a connection's live sockets today
 * (lifecycle.bestEffortStop runs on pause), so a held IMAP session must not survive it either.
 */
const LIVE_CONNECTOR_STATUSES = ["active", "error", "syncing"];

/**
 * The default consent probe: the connection must still exist, be in a live status, belong to a
 * non-revoked credential, and still point at the SAME vault ref the session authenticated with.
 * Revoke nulls `secret_ref`; disconnect deletes the row; a Console re-paste mints a fresh ref — all
 * three fail this query and close the session. `../db.js` is imported lazily so a unit test that
 * builds its own probe-free pool never constructs a pg pool.
 *
 * DELIBERATE POLICY — a credential that needs re-auth KEEPS its session. `connectors.status` going
 * to `error` (a dead app password, a refused login) is the source saying "this token no longer
 * works"; it is not the PERSON withdrawing the grant. Withdrawal is revoke, disconnect or pause, and
 * all three are caught above. A session that is already open and still usable is therefore left
 * alone on a needs-reauth row: closing it would degrade a working read path over a signal that says
 * nothing about consent. (A genuinely dead session is closed by the idle timer anyway.)
 */
export const dbConsentLiveness: WarmLiveness = async (id) => {
  if (!id.secretRef) return false; // nothing to match — refuse to keep holding the session
  const { pool } = await import("../db.js");
  const res = await pool.query(
    `select 1
       from connectors c
       join provider_credentials pc on pc.id = c.credential_id
      where c.id = $1
        and c.user_id = $2
        and c.status = any($4::text[])
        and pc.status <> 'revoked'
        and pc.secret_ref = $3`,
    [id.connectionId, id.userId, id.secretRef, LIVE_CONNECTOR_STATUSES],
  );
  return (res.rowCount ?? 0) > 0;
};

/**
 * At most one HELD IMAP session per key, for a bounded idle window, torn down the moment the
 * credential behind it stops being consented.
 *
 * WHAT THIS ACTUALLY COSTS, stated plainly, because it is an auth-lifetime change: the ImapFlow
 * client this pool holds carries the DECRYPTED app password in `auth.pass` for as long as the
 * session exists. Before this unit that plaintext lived for the duration of one request; now it
 * lives up to `idleMs` (30s) past the last drill. The fingerprint does not avoid that — it only
 * makes a credential CHANGE observable without the pool comparing passwords itself. Nothing here is
 * logged or persisted, and the window is bounded and revocation-swept, but the honest summary is:
 * a decrypted credential is resident for tens of seconds rather than milliseconds.
 *
 * VISIBLE FROM AUTHENTICATION. Every session — including one a drill is still running on, and
 * including a throwaway — is in `entries` from before its socket is dialled until after it is
 * closed. There is no window in which an authenticated socket exists that `closeForConnection`,
 * `closeAll`, the consent watchdog and the exit hook cannot see. Teardown against a BUSY entry does
 * not yank the socket out from under the drill: it marks the entry doomed, the drill completes on
 * the credential it was authorized with, and the session is closed instead of retained.
 */
export class WarmImapPool {
  /**
   * Every session, held or in flight. The key is the caller's `key` for the one retainable session,
   * or `<key>#<n>` for a throwaway (a drill that arrived while another owned the slot). Throwaways
   * are never retained, so "one held session per key" holds while teardown still reaches every
   * authenticated socket.
   */
  private readonly entries = new Map<string, Entry<WarmCloseable>>();
  /** Path memos live per CONNECTION and outlive a single session — a cold dial skips the LIST too. */
  private readonly memos = new Map<string, Map<string, string>>();
  private readonly idleMs: number;
  private readonly watchdogMs: number;
  private readonly liveness: WarmLiveness | null;
  private readonly installExitHook: boolean;
  private watchdog: NodeJS.Timeout | null = null;
  private exitHookInstalled = false;
  private transientSeq = 0;

  constructor(opts: WarmImapPoolOptions = {}) {
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.watchdogMs = opts.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.liveness = opts.liveness === undefined ? dbConsentLiveness : opts.liveness;
    this.installExitHook = opts.installExitHook ?? false;
  }

  /**
   * Run one drill, on a held session when there is a usable one for this key and this credential,
   * otherwise on a freshly dialled client. A failed REUSE degrades to a fresh dial once — so a
   * server-side idle disconnect between two drills is invisible to the agent, and every error the
   * agent can see is an error the pre-warm code would have produced too.
   */
  async use<C extends WarmCloseable, R>(opts: WarmUse<C, R>): Promise<R> {
    const memo = this.memoFor(opts.connectionId);
    const held = this.entries.get(opts.key) as Entry<C> | undefined;

    // Drop a held session that cannot serve THIS drill, before deciding to reuse anything:
    //   * different credential material — never ride a session the old app password authenticated;
    //   * `usable === false` — ImapFlow's own flag saying the socket is gone. Leaving a dead client
    //     parked is not harmless: it keeps `auth.pass` resident until the idle timer expires while
    //     silently turning every drill into a throwaway dial, so discovery must EVICT, not skip.
    // A busy entry is only doomed here — its drill owns the socket and closes it at the end.
    if (held && (held.fingerprint !== opts.fingerprint || held.client?.usable === false)) {
      await this.evict(opts.key, held);
    }

    // No await since the guard above, so the surviving entry is still usable and same-credential.
    const reusable = this.entries.get(opts.key) as Entry<C> | undefined;
    if (reusable && !reusable.busy && !reusable.doomed && reusable.client != null) {
      const client = reusable.client;
      this.disarm(reusable);
      reusable.busy = true;
      try {
        const out = await opts.run(client, memo, true);
        await this.finish(opts.key, reusable);
        return out;
      } catch {
        // The held session failed mid-drill. Two causes that look identical here demand OPPOSITE
        // answers, so the doom mark must be read BEFORE it is overwritten:
        //   * it simply died (a server idle-disconnect) — degrade to a fresh dial, invisible to the
        //     agent, exactly as the pre-warm code behaved;
        //   * a teardown DOOMED it while the drill ran — the operator withdrew this credential
        //     mid-flight. Re-dialling would hand that credential straight back to the source and arm
        //     a full idle window for a session `closeForConnection` already promised would not
        //     survive. Refuse the drill instead; the connectors mask this into their ordinary
        //     "live record fetch failed", which is an answer the pre-warm code could also produce.
        const withdrawn = reusable.doomed;
        reusable.busy = false;
        reusable.doomed = true;
        await this.evict(opts.key, reusable);
        if (withdrawn) throw new Error("warm imap session withdrawn mid-drill");
      }
    }

    // ── Cold path: the pre-warm sequence (dial, run, and on failure close) — but the slot is
    // claimed BEFORE the dial, so the authenticated socket is never invisible to teardown. A
    // revoke racing a drill is precisely the case the exported teardown seam exists for, and it
    // must not be the one case the seam cannot see. ──
    const retain = !this.entries.has(opts.key);
    const slot = retain ? opts.key : `${opts.key}#${++this.transientSeq}`;
    const entry: Entry<C> = {
      client: null,
      userId: opts.userId,
      connectionId: opts.connectionId,
      secretRef: opts.secretRef,
      fingerprint: opts.fingerprint,
      busy: true,
      doomed: false,
      retain,
      idleTimer: null,
    };
    this.entries.set(slot, entry as Entry<WarmCloseable>);
    this.startWatchdog();
    this.installExit();

    let client: C;
    try {
      client = await opts.dial();
    } catch (err) {
      // No socket was ever authenticated — drop the claim and let the cold-path error propagate
      // exactly as it did before this unit.
      this.entries.delete(slot);
      this.stopWatchdogIfIdle();
      throw err;
    }
    entry.client = client;
    // Attach BEFORE the drill runs: from here on the socket is authenticated and can emit 'error'.
    this.attachErrorGuard(slot, entry, client);

    try {
      const out = await opts.run(client, memo, false);
      await this.finish(slot, entry);
      return out;
    } catch (err) {
      entry.busy = false;
      entry.doomed = true; // a session whose drill failed is never retained
      await this.evict(slot, entry);
      throw err;
    }
  }

  /**
   * Close every session for a connection and forget its memo. The teardown seam a lifecycle verb
   * (revoke / disconnect / pause) should call; until `bestEffortStop` stops gating on push-mode
   * connectors, the watchdog is what actually reaches it.
   *
   * A session with a drill IN FLIGHT is not yanked out from under it. It is marked doomed, which
   * means: it will NOT be retained when the drill ends, it will be closed at that moment, and no
   * idle window is ever armed for it. That is the difference between this and a no-op — the caller
   * gets "no session for this connection survives", not "no idle session right now".
   */
  async closeForConnection(connectionId: string): Promise<void> {
    for (const [key, entry] of [...this.entries]) {
      if (entry.connectionId === connectionId) await this.evict(key, entry);
    }
    this.memos.delete(connectionId);
  }

  /** Close every session (shutdown, or a test tearing its pool down); in-flight ones are doomed. */
  async closeAll(): Promise<void> {
    for (const [key, entry] of [...this.entries]) await this.evict(key, entry);
    this.memos.clear();
    this.stopWatchdogIfIdle();
  }

  /**
   * Observability for tests: every session slot the pool is tracking — held, in-flight and
   * throwaway alike. It is deliberately NOT "idle sessions only": a teardown assertion that cannot
   * see an in-flight authenticated socket is the exact blind spot this pool was rebuilt to remove.
   */
  heldKeys(): string[] {
    return [...this.entries.keys()];
  }

  /** Observability for tests: sessions marked for closure at the end of their in-flight drill. */
  doomedKeys(): string[] {
    return [...this.entries].filter(([, e]) => e.doomed).map(([k]) => k);
  }

  /** Run the consent watchdog once, now — the same sweep the timer runs. */
  async checkLivenessNow(): Promise<void> {
    await this.sweep();
  }

  // ── internals ──────────────────────────────────────────────────────────────────────

  private memoFor(connectionId: string): PathMemo {
    let m = this.memos.get(connectionId);
    if (!m) {
      m = new Map<string, string>();
      this.memos.set(connectionId, m);
    }
    const store = m;
    return {
      get: (k) => store.get(k),
      set: (k, v) => {
        store.set(k, v);
      },
      clear: (k) => {
        store.delete(k);
      },
    };
  }

  /**
   * A drill has ended. This is the ONE place an idle window is ever armed, and it re-checks before
   * arming: a session that a teardown doomed while the drill was running, and a throwaway that was
   * never retainable, are closed here instead. Without this re-check a revoke that lands mid-drill
   * would be followed by a fresh 30s window for the credential that was just withdrawn.
   */
  private async finish(key: string, entry: Entry<WarmCloseable>): Promise<void> {
    entry.busy = false;
    if (entry.doomed || !entry.retain) {
      await this.evict(key, entry);
      return;
    }
    this.arm(key, entry);
    this.startWatchdog();
  }

  private arm(key: string, entry: Entry<WarmCloseable>): void {
    this.disarm(entry);
    const t = setTimeout(() => {
      void this.evict(key, entry);
    }, this.idleMs);
    // A held session must never be the reason the process stays alive.
    if (typeof t.unref === "function") t.unref();
    entry.idleTimer = t;
  }

  private disarm(entry: Entry<WarmCloseable>): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  /**
   * Drop an entry and close its socket.
   *
   * A BUSY entry is DOOMED rather than closed: a drill owns that socket, and destroying it mid-FETCH
   * would surface as an error the pre-warm code would never have produced. The doom mark is not a
   * deferral of intent — `finish()` reads it and closes the session instead of arming an idle window,
   * so "teardown returned" still means "this session will not survive this drill".
   */
  private async evict(key: string, entry: Entry<WarmCloseable>): Promise<void> {
    if (entry.busy) {
      entry.doomed = true;
      return;
    }
    this.disarm(entry);
    if (this.entries.get(key) === entry) this.entries.delete(key);
    this.stopWatchdogIfIdle();
    const client = entry.client;
    entry.client = null;
    if (client) {
      this.detachErrorGuard(client);
      await closeQuietly(client);
    }
  }

  /**
   * Subscribe to the client's 'error' so a socket failure on a held session is absorbed instead of
   * crashing the process (see the errorGuards note above). The handler logs ONE fixed, secret-free
   * line — never the library's message, which can carry protocol text and, on the auth path, the
   * server's echo of a credential — and then evicts, so the next drill dials fresh. It NEVER
   * rethrows: an 'error' listener that throws is the same uncaught exception with extra steps.
   */
  private attachErrorGuard(key: string, entry: Entry<WarmCloseable>, client: WarmCloseable): void {
    const emitter = client as unknown as ErrorEmitter;
    if (typeof emitter.on !== "function") return;
    const handler = (): void => {
      console.error(
        "[pci-gateway] warm IMAP session dropped on a socket error — the next read dials fresh",
      );
      void this.evict(key, entry).catch(() => {
        // teardown is best-effort; never let the guard itself escalate
      });
    };
    errorGuards.set(client as unknown as object, handler);
    emitter.on("error", handler);
  }

  /** Remove the guard when the client is discarded, so a reaped socket cannot resurrect eviction. */
  private detachErrorGuard(client: WarmCloseable): void {
    const key = client as unknown as object;
    const handler = errorGuards.get(key);
    if (!handler) return;
    errorGuards.delete(key);
    const emitter = client as unknown as ErrorEmitter;
    if (typeof emitter.off === "function") emitter.off("error", handler);
    else if (typeof emitter.removeListener === "function") emitter.removeListener("error", handler);
  }

  private startWatchdog(): void {
    if (this.watchdog || !this.liveness || this.entries.size === 0) return;
    const t = setInterval(() => {
      void this.sweep();
    }, this.watchdogMs);
    if (typeof t.unref === "function") t.unref();
    this.watchdog = t;
  }

  private stopWatchdogIfIdle(): void {
    if (this.watchdog && this.entries.size === 0) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  /**
   * Re-ask consent for every idle held session; close the ones that lost it. FAIL-CLOSED — a probe
   * that throws (DB down, pool closed) closes the session, because "we cannot prove this credential
   * is still granted" must not resolve to "keep the authenticated socket open".
   */
  private async sweep(): Promise<void> {
    const probe = this.liveness;
    if (!probe) return;
    for (const [key, entry] of [...this.entries]) {
      // In-flight entries are swept TOO. Skipping them is how a revoke that lands during a drill
      // ends up followed by a fresh idle window for the credential that was just withdrawn; here it
      // dooms the entry instead, and `finish()` closes the session at drill end.
      let consented = false;
      try {
        consented = await probe({
          userId: entry.userId,
          connectionId: entry.connectionId,
          secretRef: entry.secretRef,
        });
      } catch {
        consented = false;
      }
      if (!consented) {
        await this.evict(key, entry);
        this.memos.delete(entry.connectionId);
      }
    }
    this.stopWatchdogIfIdle();
  }

  /**
   * Destroy every held socket on process exit. `exit` (not SIGINT/SIGTERM): an 'exit' listener
   * cannot prevent termination, whereas registering a signal listener SUPPRESSES Node's default
   * termination for every process that imports this module. The gateway's graceful shutdown ends in
   * process.exit(), so this fires there; a hard kill skips it and the kernel closes the sockets.
   * Synchronous by necessity — `close()` destroys the socket, `logout()` could not finish here.
   */
  private installExit(): void {
    if (this.exitHookInstalled || !this.installExitHook) return;
    this.exitHookInstalled = true;
    process.on("exit", this.exitDestroyer);
  }

  /**
   * Held as a field (not an inline closure) so a test can look it up in `process.listeners("exit")`,
   * invoke it, and then remove it — an exit destroyer nothing ever executes is exactly the kind of
   * teardown that rots green.
   */
  private readonly exitDestroyer = (): void => {
    for (const entry of this.entries.values()) {
      const client = entry.client;
      entry.client = null;
      if (!client) continue;
      try {
        this.detachErrorGuard(client);
        client.close?.();
      } catch {
        // best-effort — the process is going away regardless
      }
    }
    this.entries.clear();
  };
}

/**
 * The process-wide pool the shipped connectors use. Test pools are constructed per suite so no
 * suite inherits another's held sessions — and so a unit test never reaches the DB-backed probe.
 */
export const warmImap = new WarmImapPool({ installExitHook: true });

/** Close every held IMAP session for a connection on the shipped pool (revoke/disconnect seam). */
export async function closeWarmForConnection(connectionId: string): Promise<void> {
  await warmImap.closeForConnection(connectionId);
}
