// The database programs: `postgres`, `initdb` and `pg_ctl` from the pinned platform package (design note §2).
//
// THE INSTALL-SCRIPT TRAP (evidence page, trap 1). The Linux package makes 14 library links in a postinstall
// script, and npm 12 runs no install script of a dependency. So the links are never taken from the package:
// at every start they are made in a folder of the home (one per package version), and LD_LIBRARY_PATH points
// there, in the environment of the database programs only, never in Node's own. The macOS package needs no
// links. The programs also get a small environment of their own: an inherited PGDATA, PGPORT or locale must
// not reach initdb or the server.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { PosternHome } from "./seams.js";
import { LocalRefusal, homeInternals } from "./home.js";
import type { PlatformFacts } from "./preflight.js";

export interface DbPrograms {
  postgres: string;
  initdb: string;
  pgCtl: string;
  packageName: string;
  packageVersion: string;
  /** The environment for every run of the three programs. */
  env: NodeJS.ProcessEnv;
}

/** Where a platform package's programs are; overridable so a test can say "not installed". */
export type ProgramsImporter = (
  name: string,
) => Promise<{ postgres: string; initdb: string; pg_ctl: string }>;

const importPackage: ProgramsImporter = (name) => import(name);

export function platformPackageName(facts: Pick<PlatformFacts, "platform" | "arch">): string {
  return `@embedded-postgres/${facts.platform}-${facts.arch}`;
}

/** The database programs for this machine, or a refusal that says they are not installed and what works. */
export async function locatePrograms(
  facts: PlatformFacts,
  home: PosternHome,
  importer: ProgramsImporter = importPackage,
): Promise<DbPrograms> {
  const name = platformPackageName(facts);
  let paths: { postgres: string; initdb: string; pg_ctl: string };
  try {
    paths = await importer(name);
  } catch {
    throw new LocalRefusal(
      `The database programs for this machine (${name}) are not installed. The package manager left out an ` +
        `optional dependency of Postern. Install Postern again with optional dependencies on, for example ` +
        `"npm install -g postern". Two ways that work without them: the container image (docs/SETUP.md), or ` +
        `your own Postgres (DATABASE_URL in settings.env). Nothing was changed.`,
    );
  }
  const pkgRoot = path.resolve(path.dirname(paths.postgres), "..", "..");
  const packageVersion = (
    JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as { version: string }
  ).version;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME,
    LC_ALL: "C",
    LANG: "C",
    TZ: "UTC",
  };
  if (facts.platform === "linux") {
    env.LD_LIBRARY_PATH = ensureLibraryLinks(
      pkgRoot,
      path.join(homeInternals(home).runtimeDir, packageVersion, "lib"),
    );
  }
  return {
    postgres: paths.postgres,
    initdb: paths.initdb,
    pgCtl: paths.pg_ctl,
    packageName: name,
    packageVersion,
    env,
  };
}

/**
 * Make, in a folder the user owns, a link to every library of the package plus the links its install script
 * would have made (pg-symlinks.json). Rebuilt when absent or incomplete; cheap (about 40 links).
 */
export function ensureLibraryLinks(pkgRoot: string, linksDir: string): string {
  const libDir = path.join(pkgRoot, "native", "lib");
  const map = JSON.parse(readFileSync(path.join(pkgRoot, "native", "pg-symlinks.json"), "utf8")) as {
    source: string;
    target: string;
  }[];
  const files = readdirSync(libDir).filter((f) => statSync(path.join(libDir, f)).isFile());
  const wanted = new Set([...files, ...map.map((m) => path.basename(m.target))]);
  const done = path.join(linksDir, ".complete");
  if (existsSync(done) && readFileSync(done, "utf8") === String(wanted.size)) return linksDir;
  rmSync(linksDir, { recursive: true, force: true });
  mkdirSync(linksDir, { recursive: true, mode: 0o700 });
  for (const f of files) symlinkSync(path.join(libDir, f), path.join(linksDir, f));
  for (const m of map) {
    const target = path.join(linksDir, path.basename(m.target));
    rmSync(target, { force: true });
    symlinkSync(path.resolve(pkgRoot, m.source), target);
  }
  writeFileSync(done, String(wanted.size), { mode: 0o600 });
  return linksDir;
}
