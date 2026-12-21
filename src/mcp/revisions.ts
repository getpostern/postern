import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";

/**
 * How many authorized requests of each MCP protocol revision the HTTP edge saw (ADR 0045, decision 6):
 * the witness for the later decision to retire the session edge. Nobody can say today which revision
 * each client sends.
 *
 * The keys are a CLOSED set, fixed at build time: the legacy revisions the package accepts in an
 * `initialize`, the modern revision it serves, and one "other" per era. A revision string is chosen by
 * the client, so counting it by its own text would let any caller grow the map and write its bytes
 * into the operator's log. Nothing else is counted: no client id, no key, no address.
 *
 * What a self-hoster sees: one stderr line per interval in which anything was counted (and one at
 * shutdown), in `docker compose logs`, beside the session-capacity lines. The grammar is closed and
 * test-pinned. The counts start again after each line.
 */
export const LEGACY_REVISIONS: readonly string[] = SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v < "2026-07-28").sort();
export const MODERN_REVISIONS: readonly string[] = ["2026-07-28"];
export const REVISION_LOG_INTERVAL_MS = 60 * 60_000;

export type Era = "legacy" | "modern";

export interface RevisionCounter {
  /** Count one authorized request of `era`, naming `revision` (any text; unknown text is "other"). */
  note(era: Era, revision: unknown): void;
  /** Write the line now if anything was counted, and start again. */
  flush(): void;
  /** Stop the interval, writing what is left. */
  stop(): void;
}

export function createRevisionCounter(opts: { intervalMs?: number; log?: (line: string) => void } = {}): RevisionCounter {
  const intervalMs = opts.intervalMs ?? REVISION_LOG_INTERVAL_MS;
  const log =
    opts.log ??
    ((line: string): void => {
      try {
        console.error(line);
      } catch {
        // Best-effort telemetry: a logging failure must never become an edge failure.
      }
    });
  const known: Record<Era, readonly string[]> = { legacy: LEGACY_REVISIONS, modern: MODERN_REVISIONS };
  const fresh = (): Record<Era, Map<string, number>> => ({
    legacy: new Map([...LEGACY_REVISIONS, "other"].map((k) => [k, 0])),
    modern: new Map([...MODERN_REVISIONS, "other"].map((k) => [k, 0])),
  });
  let counts = fresh();
  let any = false;
  let since = Date.now();

  const flush = (): void => {
    if (!any) return;
    const minutes = Math.max(1, Math.round((Date.now() - since) / 60_000));
    const part = (era: Era): string => [...counts[era]].map(([k, n]) => `${k}=${n}`).join(" ");
    log(`[pci-gateway] mcp_revisions over the last ${minutes} min: legacy ${part("legacy")}; modern ${part("modern")}`);
    counts = fresh();
    any = false;
    since = Date.now();
  };
  const timer = setInterval(flush, intervalMs);
  if (typeof timer.unref === "function") timer.unref();

  return {
    note(era, revision) {
      const key = typeof revision === "string" && known[era].includes(revision) ? revision : "other";
      counts[era].set(key, (counts[era].get(key) ?? 0) + 1);
      any = true;
    },
    flush,
    stop() {
      clearInterval(timer);
      flush();
    },
  };
}
