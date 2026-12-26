#!/usr/bin/env node
/* global process */
// SPDX-License-Identifier: Apache-2.0
//
// Checks a packed postern-<version>.tgz against what acceptance 26 of
// docs/specs/install-with-one-command.md asks of it: it holds what it needs (the gateway, its command,
// the Console, the migration files, the notices, the tested dependency tree) and nothing private (no
// test, fixture, plan, source map, source file or local path).
//
// It reads the TARBALL, never the checkout's build folders: a file that is only in the checkout cannot
// make it pass. With --repo it also compares the tarball with the checkout it came from: the migration
// files byte for byte, package.json, and the shrinkwrap against the committed lockfile.
//
//   node scripts/release-proof/check-tarball.mjs <file.tgz> [--repo <checkout>] [--extract-to <dir>]
//
// Prints one JSON object { ok, problems, files } on stdout. Exit 0 when there is no problem, 1 when
// there is one, 2 when it could not check at all. Uses only node: modules and the system `tar`.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What `files` in package.json must be, exactly: the shipped set, no more and no less. */
export const SHIPPED_FILES = [
  "dist/",
  "!dist/test-support/",
  "apps/web/dist/",
  "db/migrations/",
  "THIRD-PARTY-NOTICES.md",
  "NOTICE",
  "SECURITY.md",
  "npm-shrinkwrap.json",
];

/** The platform packages of the database programs (ADR 0048), pinned in optionalDependencies. */
export const PLATFORM_PACKAGES = [
  "@embedded-postgres/darwin-arm64",
  "@embedded-postgres/darwin-x64",
  "@embedded-postgres/linux-arm64",
  "@embedded-postgres/linux-x64",
];

const TOP_LEVEL = [
  "package.json",
  "README.md",
  "LICENSE",
  "NOTICE",
  "SECURITY.md",
  "THIRD-PARTY-NOTICES.md",
  "npm-shrinkwrap.json",
];

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** A path in the tarball that may be there. Everything else is a problem: an allowlist, not a denylist. */
function allowed(p) {
  if (TOP_LEVEL.includes(p)) return true;
  if (/^dist\/.+\.js$/.test(p)) return true;
  if (/^apps\/web\/dist\/.+/.test(p)) return true;
  if (/^db\/migrations\/\d{4}_[a-z0-9_]+\.sql$/.test(p)) return true;
  return false;
}

/** Shapes that are never shipped, even inside an allowed folder. */
function forbidden(p) {
  if (/\.(test|spec|fixtures|conformance)\.[cm]?[jt]sx?$/.test(p))
    return "a test, fixture or conformance file";
  if (/(^|\/)test-support\//.test(p)) return "a test helper";
  if (p === "dist/sdk/conformance.js" || p === "dist/sdk/index.js")
    return "the SDK test harness or its barrel";
  if (/\.map(\.gz)?$/.test(p)) return "a source map (it can carry the build machine's paths)";
  if (/\.(ts|tsx|mts|cts)$/.test(p)) return "a source file";
  if (/(^|\/)(\.env[^/]*|\.pci|master\.key|[^/]*\.pem)$/.test(p)) return "a secret-shaped file";
  if (/(^|\/)(docs|specs)\//.test(p)) return "a plan or a doc folder";
  if (/(^|\/)node_modules\//.test(p)) return "a bundled dependency";
  return null;
}

function walk(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

/** The checks. `root` is the unpacked `package/` folder; `repo` the checkout, or null. */
export function checkUnpacked(root, repo) {
  const problems = [];
  const files = walk(root).sort();
  const has = new Set(files);
  const readText = (p) => readFileSync(path.join(root, p), "utf8");

  if (files.length === 0) return { problems: ["the tarball holds no files"], files };

  // ── every file is allowed and none is forbidden; no links ──
  for (const p of files) {
    if (lstatSync(path.join(root, p)).isSymbolicLink()) problems.push(`${p}: a link`);
    if (!allowed(p)) problems.push(`${p}: not part of the shipped set`);
    const why = forbidden(p);
    if (why) problems.push(`${p}: ${why}`);
  }

  // ── what must be there ──
  for (const p of TOP_LEVEL) if (!has.has(p)) problems.push(`${p}: missing`);
  if (!has.has("dist/index.js")) problems.push("dist/index.js: missing (the server)");

  let pkg = null;
  if (has.has("package.json")) {
    try {
      pkg = JSON.parse(readText("package.json"));
    } catch {
      problems.push("package.json: not JSON");
    }
  }
  if (pkg) {
    if (pkg.name !== "postern") problems.push(`package.json: name is ${JSON.stringify(pkg.name)}`);
    if ("private" in pkg) problems.push("package.json: has a private field (it could never be published)");
    if (!EXACT_VERSION.test(pkg.version ?? "")) problems.push(`package.json: version ${pkg.version}`);
    if (pkg.bin?.postern !== "dist/cli/main.js") {
      problems.push(`package.json: bin.postern is ${JSON.stringify(pkg.bin?.postern)}`);
    }
    if (JSON.stringify(pkg.files) !== JSON.stringify(SHIPPED_FILES)) {
      problems.push(`package.json: files is ${JSON.stringify(pkg.files)}`);
    }
    if (pkg.engines?.node !== ">=22")
      problems.push(`package.json: engines.node is ${JSON.stringify(pkg.engines?.node)}`);
    if ("os" in pkg || "cpu" in pkg) {
      problems.push("package.json: an os or cpu field (Windows must reach Postern's own message)");
    }
    if (pkg.repository?.url !== "git+https://github.com/getpostern/postern.git") {
      problems.push(
        `package.json: repository.url is ${JSON.stringify(pkg.repository?.url)} (provenance needs it)`,
      );
    }
    for (const s of ["preinstall", "install", "postinstall"]) {
      if (pkg.scripts?.[s] !== undefined)
        problems.push(`package.json: a ${s} script (the install must need none)`);
    }
    if (pkg.bundleDependencies || pkg.bundledDependencies)
      problems.push("package.json: bundled dependencies");
    const opt = pkg.optionalDependencies ?? {};
    const optNames = Object.keys(opt).sort();
    if (JSON.stringify(optNames) !== JSON.stringify(PLATFORM_PACKAGES)) {
      problems.push(`package.json: optionalDependencies are ${JSON.stringify(optNames)}`);
    }
    const pins = new Set(Object.values(opt));
    if (pins.size !== 1 || ![...pins].every((v) => EXACT_VERSION.test(v))) {
      problems.push(`package.json: the platform packages are not one exact version: ${JSON.stringify(opt)}`);
    }

    // Every command file is there and can be run through a bin link.
    for (const [name, target] of Object.entries(pkg.bin ?? {})) {
      if (!has.has(target)) {
        problems.push(`${target}: missing (the target of bin.${name})`);
        continue;
      }
      if ((lstatSync(path.join(root, target)).mode & 0o111) === 0) {
        problems.push(`${target}: is not executable in the tarball`);
      }
      if (!readText(target).startsWith("#!/usr/bin/env node\n")) {
        problems.push(
          `${target}: does not start with "#!/usr/bin/env node" (a bin link would not run it with node)`,
        );
      }
    }
  }

  // ── the Console: its page, and every asset the page names ──
  if (!has.has("apps/web/dist/index.html")) problems.push("apps/web/dist/index.html: missing (no Console)");
  else {
    const html = readText("apps/web/dist/index.html");
    const refs = [...html.matchAll(/(?:src|href)="\/?(assets\/[^"?#]+)"/g)].map(
      (m) => `apps/web/dist/${m[1]}`,
    );
    if (refs.length === 0) problems.push("apps/web/dist/index.html: names no asset (not a built Console)");
    for (const r of refs)
      if (!has.has(r)) problems.push(`${r}: named by the Console's index.html but missing`);
  }

  // ── the migrations ──
  const migrations = files.filter((p) => p.startsWith("db/migrations/"));
  if (migrations.length === 0) problems.push("db/migrations: no migration file");
  if (repo) {
    const repoDir = path.join(repo, "db", "migrations");
    const want = readdirSync(repoDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const got = migrations.map((p) => p.slice("db/migrations/".length)).sort();
    if (JSON.stringify(want) !== JSON.stringify(got)) {
      problems.push(
        `db/migrations: the tarball has ${JSON.stringify(got)}, the checkout ${JSON.stringify(want)}`,
      );
    }
    for (const f of got) {
      const a = path.join(repoDir, f);
      if (existsSync(a) && !readFileSync(a).equals(readFileSync(path.join(root, "db", "migrations", f)))) {
        problems.push(`db/migrations/${f}: differs from the checkout (migrations are frozen by checksum)`);
      }
    }
  }

  // ── the tested dependency tree ──
  if (has.has("npm-shrinkwrap.json") && pkg) {
    let sw = null;
    try {
      sw = JSON.parse(readText("npm-shrinkwrap.json"));
    } catch {
      problems.push("npm-shrinkwrap.json: not JSON");
    }
    const rootEntry = sw?.packages?.[""];
    if (sw && (!(sw.lockfileVersion >= 2) || !rootEntry)) {
      problems.push("npm-shrinkwrap.json: not a lockfile of version 2 or 3");
    } else if (sw) {
      if (rootEntry.name !== pkg.name || rootEntry.version !== pkg.version || sw.version !== pkg.version) {
        problems.push(
          `npm-shrinkwrap.json: is for ${rootEntry.name}@${rootEntry.version}, not ${pkg.name}@${pkg.version}`,
        );
      }
      for (const dep of Object.keys(pkg.dependencies ?? {})) {
        if (!sw.packages[`node_modules/${dep}`])
          problems.push(`npm-shrinkwrap.json: no entry for the dependency ${dep}`);
      }
      for (const [dep, version] of Object.entries(pkg.optionalDependencies ?? {})) {
        const e = sw.packages[`node_modules/${dep}`];
        if (!e || e.version !== version || e.optional !== true || !e.integrity) {
          problems.push(
            `npm-shrinkwrap.json: ${dep} is not locked at ${version} as an optional package with an integrity`,
          );
        }
      }
      // No development package: npm installs the ones a dependency's shrinkwrap lists (see pack-hooks.mjs).
      const dev = Object.keys(sw.packages).filter((k) => sw.packages[k].dev === true);
      if (dev.length)
        problems.push(`npm-shrinkwrap.json: lists ${dev.length} development package(s), e.g. ${dev[0]}`);
      if (rootEntry.devDependencies) problems.push("npm-shrinkwrap.json: its root lists devDependencies");
    }
    // The tree is exactly the tested one: every entry of the committed lockfile that is not for
    // development, unchanged, and no entry the lockfile does not have. Checked here entry by entry,
    // independently of the hook that wrote the file.
    if (repo && sw?.packages) {
      const lock = JSON.parse(readFileSync(path.join(repo, "package-lock.json"), "utf8"));
      const { devDependencies: _dev, ...lockRoot } = lock.packages[""] ?? {};
      const want = { ...lock.packages, "": lockRoot };
      for (const k of Object.keys(want)) if (want[k].dev === true) delete want[k];
      const drift = [];
      for (const k of new Set([...Object.keys(want), ...Object.keys(sw.packages)])) {
        if (JSON.stringify(want[k]) !== JSON.stringify(sw.packages[k])) drift.push(k === "" ? "(root)" : k);
      }
      const { packages: _a, ...lockTop } = lock;
      const { packages: _b, ...swTop } = sw;
      if (JSON.stringify(lockTop) !== JSON.stringify(swTop)) drift.push("(top-level fields)");
      if (drift.length) {
        problems.push(
          `npm-shrinkwrap.json: differs from the committed package-lock.json at ${drift.length} entr(y/ies), e.g. ${drift[0]}`,
        );
      }
    }
  }
  if (repo && pkg) {
    const repoPkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
    if (JSON.stringify(repoPkg) !== JSON.stringify(pkg))
      problems.push("package.json: differs from the checkout's");
  }

  // ── no path of the machine that packed it ──
  const local = [repo ? path.resolve(repo) : null, homedir(), path.resolve(tmpdir())].filter(
    (p) => p && p.length > 4,
  );
  for (const p of files) {
    if (/\.(gz|woff2?|png|ico)$/.test(p)) continue;
    const buf = readFileSync(path.join(root, p));
    if (buf.subarray(0, 8000).includes(0)) continue; // a binary file
    const text = buf.toString("utf8");
    for (const l of local)
      if (text.includes(l)) problems.push(`${p}: holds a path of the machine that packed it`);
  }

  return { problems, files };
}

/** Unpacks `tgz` and checks it. Returns { ok, problems, files }. */
export function checkTarball(tgz, { repo = null, extractTo = null } = {}) {
  if (!tgz || !existsSync(tgz)) throw new Error(`no tarball at ${tgz}`);
  const dir = extractTo ?? mkdtempSync(path.join(tmpdir(), "postern-tgz-"));
  try {
    execFileSync("tar", ["-xzf", path.resolve(tgz), "-C", dir], { stdio: ["ignore", "ignore", "inherit"] });
    const top = readdirSync(dir);
    if (JSON.stringify(top) !== JSON.stringify(["package"])) {
      return {
        ok: false,
        problems: [`the tarball's top level is ${JSON.stringify(top)}, not ["package"]`],
        files: [],
      };
    }
    const { problems, files } = checkUnpacked(path.join(dir, "package"), repo);
    return { ok: problems.length === 0, problems, files };
  } finally {
    if (!extractTo) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const tgz = args.shift();
  const opts = {};
  let result;
  try {
    while (args.length) {
      const a = args.shift();
      if (a === "--repo") opts.repo = args.shift();
      else if (a === "--extract-to") opts.extractTo = args.shift();
      else throw new Error(`unknown argument ${a}`);
    }
    result = checkTarball(tgz, opts);
  } catch (e) {
    process.stderr.write(`check-tarball: ${e.message}\n`);
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  for (const p of result.problems) process.stderr.write(`check-tarball: ${p}\n`);
  process.exit(result.ok ? 0 : 1);
}
