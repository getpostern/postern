// Where the one-command install cannot work, it says so BEFORE it changes anything, and names what does work
// (plan, acceptance 19). Pure over the facts it is given, so every refusal is testable on any machine.

import { LocalRefusal } from "./home.js";

export interface PlatformFacts {
  platform: NodeJS.Platform;
  arch: string;
  /** null when the process has no uid (Windows). */
  uid: number | null;
  /** The glibc version on Linux; null on another C library (musl) or another system. */
  glibc: string | null;
  nodeVersion: string;
}

/** The platforms for which a pinned database package exists and was proven (design note, probe 2). */
export const SUPPORTED_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;

export const MIN_NODE_MAJOR = 22;

/** What works where the bundled database cannot: the person's own Postgres. No image is published any more. */
const WAYS_THAT_WORK =
  "What works instead: your own Postgres. Put its address as DATABASE_URL in settings.env, in the " +
  "Postern home folder.";

export function platformFacts(): PlatformFacts {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)
    ?.header;
  return {
    platform: process.platform,
    arch: process.arch,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    glibc: process.platform === "linux" ? (header?.glibcVersionRuntime ?? null) : null,
    nodeVersion: process.versions.node,
  };
}

/**
 * Throws a LocalRefusal for a machine on which this start cannot work. `bundled` is true when Postern would
 * start its own database (no DATABASE_URL in the settings): only that path needs the database programs, a
 * C library they were built for, and a user that is not root.
 */
export function preflight(facts: PlatformFacts, opts: { bundled: boolean }): void {
  if (facts.platform === "win32") {
    throw new LocalRefusal(
      "Postern does not run on Windows yet. Linux under WSL is not tested. Nothing was changed.",
    );
  }
  const major = Number(facts.nodeVersion.split(".")[0]);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new LocalRefusal(
      `Postern needs Node ${MIN_NODE_MAJOR} or later; this is Node ${facts.nodeVersion}. Nothing was changed.`,
    );
  }
  if (!opts.bundled) return;
  const id = `${facts.platform}-${facts.arch}`;
  if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(id)) {
    throw new LocalRefusal(
      `Postern brings its database for ${SUPPORTED_PLATFORMS.join(", ")}, and this machine is ${id}. ` +
        `${WAYS_THAT_WORK} Nothing was changed.`,
    );
  }
  if (facts.platform === "linux" && !facts.glibc) {
    throw new LocalRefusal(
      "The database programs that Postern brings need the GNU C library (glibc), and this system uses " +
        `another one (for example musl, on Alpine). ${WAYS_THAT_WORK} Nothing was changed.`,
    );
  }
  if (facts.uid === 0) {
    throw new LocalRefusal(
      "Postgres does not run as the root user, so Postern does not start its database as root. Run this " +
        `command as your normal user. ${WAYS_THAT_WORK} Nothing was changed.`,
    );
  }
}
