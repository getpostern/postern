// Off-hot-path duration instrumentation for the core reads (L7).
//
// `timed(label, meta, fn)` runs `fn`, measures how long it took, and emits a single structured line
// to STDERR after `fn` resolves — so the read's return value and timing are unchanged (no awaited
// logging on the hot path), and a logging failure can never surface to the caller. stdout stays
// clean (MCP speaks JSON-RPC over stdout on stdio; instrumentation must never pollute it).
//
// `meta` is read AFTER `fn` resolves, so a caller may MUTATE the object inside `fn` to record a
// value only known post-read (e.g. query stamps `meta.rows` with the row/group count). No timing
// data is returned on the wire — this is operator-facing telemetry only.

import { performance } from "node:perf_hooks";

/**
 * Emit ONE instrumentation line — the single place the stderr shape is decided, so every caller
 * (timed, timedSync, and the action path's late-arrival line) is greppable with the same rule.
 * Never throws: best-effort telemetry must never become a caller-visible failure.
 */
export function emitDuration(
  label: string,
  meta: Record<string, unknown>,
  duration_ms: number,
): void {
  try {
    // console.error → stderr. `meta` is spread by the CALLER's reference, so any mutation the work
    // made before we got here lands in the line.
    console.error(JSON.stringify({ label, ...meta, duration_ms }));
  } catch {
    // Best-effort telemetry: a logging failure must never become a read/action failure.
  }
}

/**
 * Run `fn`, then log `{ label, ...meta, duration_ms }` to stderr. Fire-and-forget: the read's value
 * and latency are unchanged, and a thrown logger is swallowed (never propagates into the read). On an
 * `fn` rejection the error propagates as-is and NO line is emitted (we log only after a result resolves).
 *
 * That last rule shapes the ACTION path: to be measurable, `invokeAction` converts a DISPATCH that
 * throws — every read-only connector's `execute` throws by design — into a `failed` tri-state result,
 * so all three conclusions resolve and all three emit a line. It does NOT catch everything: a failure
 * before the dispatch (the vault, the pool) still throws, emits nothing here, and stays attributable
 * through the audit trail's `outcome: 'error'`.
 */
export async function timed<T>(
  label: string,
  meta: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  const result = await fn();
  emitDuration(label, meta, performance.now() - start);
  return result;
}

/**
 * The synchronous twin of `timed`, for a core primitive that is not async and must not become async
 * to be measurable (`get_schema` is a pure REGISTRY read served from memory). Same line, same rules:
 * the value is returned unchanged, and a throwing `fn` emits nothing and propagates as-is.
 */
export function timedSync<T>(label: string, meta: Record<string, unknown>, fn: () => T): T {
  const start = performance.now();
  const result = fn();
  emitDuration(label, meta, performance.now() - start);
  return result;
}
