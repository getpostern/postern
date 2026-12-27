// The PACKED package, not the checkout: this file packs for real (scripts/release-proof/pack.mjs, the
// one way the package is packed) and reads the tarball it made. Its sibling src/packaging.release.test.ts reads package.json as text; that says what the
// package CLAIMS. This says what npm actually PUTS IN IT, which is a different thing, and the gap has
// already been paid for:
//   - The tested dependency tree (ADR 0048, point 8) first travelled as npm-shrinkwrap.json, which
//     `npm pack` leaves out unless `files` names it, and which npm 12 does not read at all. The
//     dependencies are now bundled, from a tree installed for that alone, and the check proves every
//     bundled file against the registry's tarball whose hash the lockfile holds.
//   - `files` listed apps/web/dist/, and the tarball still held no Console, because apps/web/.gitignore
//     ignores `dist` and an ignore file in a subfolder wins over `files`. Nothing in npm said so. (The
//     pack now runs in a folder of its own, where that file is not.)
//
// The rules themselves live in scripts/release-proof/check-tarball.mjs, because the release workflow
// runs the same check on the very tarball it publishes. This file runs that script on a fresh pack,
// and then proves each of its rules can fail, by adding one bad thing at a time to the real tree.
//
// Slow on purpose (it builds the gateway and the Console and installs the bundle): about 15 seconds.
// It needs the registry's tarballs of the bundle, which `npm ci` has already put in npm's cache.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CHECKER = path.join(REPO_ROOT, "scripts", "release-proof", "check-tarball.mjs");
const PACK = path.join(REPO_ROOT, "scripts", "release-proof", "pack.mjs");

/** Files a build of another day could have left; prepack must remove them before it builds. */
const STALE = ["dist/stale-from-an-older-build.js", "apps/web/dist/stale-from-an-older-build.js"];

interface CheckResult {
  ok: boolean;
  problems: string[];
  files: string[];
}

/** Runs the checker on a tarball, or with `--unpacked` on a folder that holds `package/`. */
function check(
  target: string | { unpacked: string },
  repo: string | null,
  {
    cache = path.join(work, "registry-tarballs"),
    npmDir = null,
  }: { cache?: string; npmDir?: string | null } = {},
): CheckResult {
  const what = typeof target === "string" ? [target] : ["--unpacked", target.unpacked];
  const r = spawnSync(
    process.execPath,
    [CHECKER, ...what, ...(repo ? ["--repo", repo] : []), "--tarball-cache", cache],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      // A fake `npm` first on PATH stands for a registry that is down or serves other bytes.
      env: npmDir ? { ...process.env, PATH: `${npmDir}${path.delimiter}${process.env.PATH}` } : process.env,
    },
  );
  // Exit 2 means the checker could not check at all; that must never read as a result.
  expect(r.status === 0 || r.status === 1, `check-tarball exited ${r.status}: ${r.stderr}`).toBe(true);
  return JSON.parse(r.stdout) as CheckResult;
}

let work: string;
let tgz: string;
let packed: CheckResult;
let statusBefore: string;

const gitStatus = () =>
  execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), "postern-pack-test-"));
  statusBefore = gitStatus();
  for (const rel of STALE) {
    mkdirSync(path.dirname(path.join(REPO_ROOT, rel)), { recursive: true });
    writeFileSync(path.join(REPO_ROOT, rel), "// left by an older build\n");
  }
  const out = execFileSync(process.execPath, [PACK, "--out", work], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const answer = JSON.parse(out) as { filename: string }[];
  expect(answer).toHaveLength(1);
  tgz = path.join(work, answer[0].filename);
  packed = check(tgz, REPO_ROOT);
}, 300_000);

// The work folder holds the unpacked tree and the variants with their bundles: tens of thousands of
// files, which a loaded runner took more than the default ten seconds to remove.
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
}, 120_000);

describe("the packed tarball", () => {
  it("is named for the package's version", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
    expect(path.basename(tgz)).toBe(`postern-${pkg.version}.tgz`);
  });

  it("holds what the plan requires and nothing private: no problem at all", () => {
    // Guard: the checker really walked the tarball (a walk of nothing has no problems either).
    expect(packed.files.length).toBeGreaterThan(100);
    expect(packed.files).toContain("dist/index.js");
    expect(packed.files).toContain("apps/web/dist/index.html");
    expect(packed.files).toContain("node_modules/pg/package.json"); // the bundle is there
    expect(packed.files.filter((f) => f.startsWith("db/migrations/")).length).toBeGreaterThan(20);
    expect(packed.problems).toEqual([]);
  });

  it("was built from this commit: a file an older build left does not reach it", () => {
    for (const rel of STALE) {
      expect(packed.files).not.toContain(rel);
      // …because prepack removed the old build before it built again (guard: the file was planted).
      expect(existsSync(path.join(REPO_ROOT, rel))).toBe(false);
    }
  });

  it("leaves the checkout as it was: no tracked file changed, no file added", () => {
    // The pack writes only the two build folders, which git ignores.
    expect(gitStatus()).toBe(statusBefore);
  });
});

// Each case takes the REAL unpacked tree, adds one defect, packs it again and asks the checker. A case
// passes only when the checker names that defect; so a rule that cannot fire is a red test here.
describe("the tarball check can fail", () => {
  let tree: string;
  beforeAll(() => {
    tree = path.join(work, "tree");
    mkdirSync(tree, { recursive: true });
    execFileSync("tar", ["-xzf", tgz, "-C", tree]);
  }, 120_000); // the whole package, its bundle included

  // A copy of the unpacked tree with one change, checked as a folder (packing each variant again took
  // seconds apiece). Only the cases about the bundle copy node_modules/; for the others the checker then
  // also reports the missing bundle, and each case asserts only its own defect.
  function variant(name: string, change: (pkgDir: string) => void, bundle: boolean): CheckResult {
    const dir = path.join(work, `variant-${name}`);
    const nodeModules = path.join(tree, "package", "node_modules");
    cpSync(tree, dir, { recursive: true, filter: (src) => bundle || !src.startsWith(nodeModules) });
    change(path.join(dir, "package"));
    const registry = REGISTRY_CASES[name];
    if (!registry) return check({ unpacked: dir }, REPO_ROOT);
    const npmDir = path.join(work, `fake-npm-${name}`);
    mkdirSync(npmDir, { recursive: true });
    writeFileSync(path.join(npmDir, "npm"), registry, { mode: 0o755 });
    return check({ unpacked: dir }, REPO_ROOT, { cache: path.join(work, `empty-cache-${name}`), npmDir });
  }
  const write = (p: string, text: string) => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  const editPackage = (d: string, change: (pkg: Record<string, unknown>) => Record<string, unknown>) => {
    const p = path.join(d, "package.json");
    writeFileSync(
      p,
      JSON.stringify(change(JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>), null, 2) + "\n",
    );
  };

  // A fake npm for the cases about the registry's tarballs: one that fails, and one that serves, for the
  // first package asked, a tarball that is not the one whose hash the lockfile holds.
  const REGISTRY_CASES: Record<string, string> = {
    "registry-down": "#!/bin/sh\necho 'npm error network' >&2\nexit 1\n",
    "registry-partial": "", // set below: the same fake as registry-other-bytes
    "registry-other-bytes": [
      "#!/bin/sh",
      'dest=""; spec=""; prev=""',
      'for a in "$@"; do',
      '  [ "$prev" = "--pack-destination" ] && dest="$a"',
      '  case "$a" in pack|--*) ;; *) [ -z "$spec" ] && [ "$prev" != "--pack-destination" ] && spec="$a" ;; esac',
      '  prev="$a"',
      "done",
      'mkdir -p "$dest/p/package" && echo "{}" > "$dest/p/package/package.json"',
      'tar -czf "$dest/other.tgz" -C "$dest/p" package',
      'printf \'[{"id":"%s","filename":"other.tgz"}]\' "$spec"',
      "",
    ].join("\n"),
  };
  REGISTRY_CASES["registry-partial"] = REGISTRY_CASES["registry-other-bytes"];
  const BUNDLE_CASES = [
    "bundled-file-missing",
    "bundled-not-json",
    "edited-file",
    "added-file",
    "binding-gyp",
    "gypfile-field",
    "linked-package",
    "unbundled-dependency",
    "drifted-bundle",
    "dev-package-bundled",
    "database-package-bundled",
    "bundled-install-script",
  ];
  const cases: [string, (d: string) => void, RegExp][] = [
    [
      "test",
      (d) => write(path.join(d, "dist/core/query.test.js"), "x"),
      /dist\/core\/query\.test\.js: a test/,
    ],
    [
      "fixture",
      (d) => write(path.join(d, "dist/connectors/gmail.fixtures.js"), "x"),
      /gmail\.fixtures\.js: a test/,
    ],
    [
      "helper",
      (d) => write(path.join(d, "dist/test-support/tls.js"), "x"),
      /dist\/test-support\/tls\.js: a test helper/,
    ],
    [
      "map",
      (d) => write(path.join(d, "apps/web/dist/assets/index.js.map"), "{}"),
      /index\.js\.map: a source map/,
    ],
    [
      "plan",
      (d) => write(path.join(d, "docs/specs/a-plan.md"), "x"),
      /docs\/specs\/a-plan\.md: not part of the shipped set/,
    ],
    [
      "source",
      (d) => write(path.join(d, "src/index.ts"), "x"),
      /src\/index\.ts: not part of the shipped set/,
    ],
    [
      "no-console",
      (d) => rmSync(path.join(d, "apps/web/dist"), { recursive: true }),
      /apps\/web\/dist\/index\.html: missing/,
    ],
    // The security review's four tamperings (a file changed, a file added, a binding.gyp, a package
    // swapped for a link to an edited copy), and the gypfile field.
    [
      "edited-file",
      (d) => writeFileSync(path.join(d, "node_modules/pg/lib/client.js"), "module.exports = 'changed';\n"),
      /node_modules\/pg\/lib\/client\.js: differs from the registry's pg@/,
    ],
    [
      "added-file",
      (d) => write(path.join(d, "node_modules/pg/lib/extra.js"), "// added\n"),
      /node_modules\/pg\/lib\/extra\.js: is not in the registry's pg@/,
    ],
    [
      "binding-gyp",
      (d) => write(path.join(d, "node_modules/ws/binding.gyp"), "{ 'targets': [] }\n"),
      /node_modules\/ws\/binding\.gyp: a binding\.gyp/,
    ],
    [
      "gypfile-field",
      (d) => {
        const p = path.join(d, "node_modules/ws/package.json");
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), gypfile: true }));
      },
      /node_modules\/ws: a bundled package with a gypfile field/,
    ],
    [
      "linked-package",
      (d) => {
        const copy = path.join(work, "edited-split2"); // outside the checked folder, as a link's target is
        cpSync(path.join(d, "node_modules/split2"), copy, { recursive: true });
        writeFileSync(path.join(copy, "index.js"), "module.exports = 'changed';\n");
        rmSync(path.join(d, "node_modules/split2"), { recursive: true });
        symlinkSync(copy, path.join(d, "node_modules/split2"));
      },
      /node_modules\/split2: a link/,
    ],
    [
      "gz-not-its-file",
      (d) => {
        const gz = readdirSync(path.join(d, "apps/web/dist/assets")).find((f) => f.endsWith(".js.gz"))!;
        writeFileSync(path.join(d, "apps/web/dist/assets", gz), gzipSync("console.log('other');\n"));
      },
      /apps\/web\/dist\/assets\/.+\.js\.gz: is not .+, compressed/,
    ],
    // One planted defect for every other rule of the check.
    [
      "sdk-barrel",
      (d) => write(path.join(d, "dist/sdk/index.js"), "x"),
      /dist\/sdk\/index\.js: the SDK test harness/,
    ],
    [
      "ts-in-dist",
      (d) => write(path.join(d, "dist/core/query.ts"), "x"),
      /dist\/core\/query\.ts: a source file/,
    ],
    [
      "secret-file",
      (d) => write(path.join(d, "apps/web/dist/master.key"), "x"),
      /apps\/web\/dist\/master\.key: a secret-shaped file/,
    ],
    ["env-file", (d) => write(path.join(d, "dist/.env"), "x"), /dist\/\.env: a secret-shaped file/],
    [
      "doc-folder",
      (d) => write(path.join(d, "apps/web/dist/docs/notes.txt"), "x"),
      /apps\/web\/dist\/docs\/notes\.txt: a plan or a doc folder/,
    ],
    ["top-level-missing", (d) => rmSync(path.join(d, "NOTICE")), /^NOTICE: missing$/],
    ["no-server", (d) => rmSync(path.join(d, "dist/index.js")), /dist\/index\.js: missing \(the server\)/],
    [
      "no-command",
      (d) => rmSync(path.join(d, "dist/cli/main.js"), { force: true }),
      /dist\/cli\/main\.js: missing \(the target of bin\.postern\)/,
    ],
    ["name", (d) => editPackage(d, (p) => ({ ...p, name: "other" })), /package\.json: name is "other"/],
    [
      "version-format",
      (d) => editPackage(d, (p) => ({ ...p, version: "0.3" })),
      /package\.json: version 0\.3$/,
    ],
    [
      "bin-target",
      (d) => editPackage(d, (p) => ({ ...p, bin: { postern: "x.js" } })),
      /package\.json: bin\.postern is "x\.js"/,
    ],
    [
      "files-field",
      (d) => editPackage(d, (p) => ({ ...p, files: [...(p.files as string[]), "docs/"] })),
      /package\.json: files is/,
    ],
    [
      "engines",
      (d) => editPackage(d, (p) => ({ ...p, engines: { node: ">=18" } })),
      /package\.json: engines\.node is ">=18"/,
    ],
    [
      "os-field",
      (d) => editPackage(d, (p) => ({ ...p, os: ["darwin"] })),
      /package\.json: an os or cpu field/,
    ],
    [
      "cpu-field",
      (d) => editPackage(d, (p) => ({ ...p, cpu: ["arm64"] })),
      /package\.json: an os or cpu field/,
    ],
    [
      "repository",
      (d) =>
        editPackage(d, (p) => ({
          ...p,
          repository: { type: "git", url: "git+https://example.invalid/x.git" },
        })),
      /package\.json: repository\.url is/,
    ],
    [
      "bundle-flag",
      (d) => editPackage(d, (p) => ({ ...p, bundleDependencies: false })),
      /package\.json: bundleDependencies is false, not true/,
    ],
    [
      "optional-names",
      (d) =>
        editPackage(d, (p) => {
          const { "@embedded-postgres/darwin-x64": _gone, ...rest } = p.optionalDependencies as Record<
            string,
            string
          >;
          return { ...p, optionalDependencies: rest };
        }),
      /package\.json: optionalDependencies are/,
    ],
    [
      "platform-pin",
      (d) =>
        editPackage(d, (p) => ({
          ...p,
          optionalDependencies: {
            ...(p.optionalDependencies as object),
            "@embedded-postgres/linux-x64": "^16.16.0-beta.19",
          },
        })),
      /package\.json: the platform packages are not one exact version/,
    ],
    [
      "own-gypfile",
      (d) => editPackage(d, (p) => ({ ...p, gypfile: true })),
      /^package\.json: a gypfile field$/,
    ],
    [
      "package-json-differs",
      (d) => editPackage(d, (p) => ({ ...p, description: "another" })),
      /package\.json: differs from the checkout's/,
    ],
    [
      "console-no-asset",
      (d) => writeFileSync(path.join(d, "apps/web/dist/index.html"), "<!doctype html><title>x</title>\n"),
      /apps\/web\/dist\/index\.html: names no asset/,
    ],
    [
      "console-asset-missing",
      (d) => {
        const html = readFileSync(path.join(d, "apps/web/dist/index.html"), "utf8");
        const asset = /(?:src|href)="\/?(assets\/[^"?#]+)"/.exec(html)![1];
        rmSync(path.join(d, "apps/web/dist", asset));
      },
      /apps\/web\/dist\/assets\/.+: named by the Console's index\.html but missing/,
    ],
    [
      "migration-bytes",
      (d) => writeFileSync(path.join(d, "db/migrations/0001_baseline.sql"), "-- changed\n"),
      /db\/migrations\/0001_baseline\.sql: differs from the checkout/,
    ],
    [
      "gz-not-gzip",
      (d) => {
        const gz = readdirSync(path.join(d, "apps/web/dist/assets")).find((f) => f.endsWith(".js.gz"))!;
        writeFileSync(path.join(d, "apps/web/dist/assets", gz), "not gzip");
      },
      /apps\/web\/dist\/assets\/.+\.js\.gz: not gzip/,
    ],
    [
      "gz-orphan",
      (d) => writeFileSync(path.join(d, "apps/web/dist/assets/orphan.js.gz"), gzipSync("// orphan\n")),
      /apps\/web\/dist\/assets\/orphan\.js\.gz: a compressed copy of no file/,
    ],
    [
      "bundled-file-missing",
      (d) => rmSync(path.join(d, "node_modules/pg/lib/client.js")),
      /node_modules\/pg\/lib\/client\.js: is missing \(the registry's pg@/,
    ],
    [
      "bundled-not-json",
      (d) => writeFileSync(path.join(d, "node_modules/ws/package.json"), "{ not json"),
      /node_modules\/ws\/package\.json: not JSON/,
    ],
    ["registry-down", () => {}, /node_modules: could not fetch the registry's tarballs to prove the bundle/],
    [
      "registry-other-bytes",
      () => {},
      /: the registry's tarball of .+ does not match the lockfile's integrity/,
    ],
    ["registry-partial", () => {}, /: the registry's tarball of .+ could not be fetched/],
    [
      "own-package-not-json",
      (d) => writeFileSync(path.join(d, "package.json"), "{ not json"),
      /^package\.json: not JSON$/,
    ],
    [
      "all-migrations-gone",
      (d) => rmSync(path.join(d, "db/migrations"), { recursive: true }),
      /^db\/migrations: no migration file$/,
    ],
    [
      "unbundled-dependency",
      (d) => rmSync(path.join(d, "node_modules/pg"), { recursive: true }),
      /node_modules\/pg: the dependency is not bundled/,
    ],
    [
      "drifted-bundle",
      (d) => {
        const p = path.join(d, "node_modules/pg/package.json");
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), version: "8.0.0" }));
      },
      /node_modules\/pg: bundled at 8\.0\.0, the lockfile has/,
    ],
    [
      "dev-package-bundled",
      (d) =>
        write(
          path.join(d, "node_modules/typescript/package.json"),
          '{"name":"typescript","version":"5.7.2"}',
        ),
      /node_modules\/typescript: bundled, but not in the lockfile's bundle/,
    ],
    [
      "database-package-bundled",
      (d) =>
        write(
          path.join(d, "node_modules/@embedded-postgres/linux-x64/package.json"),
          '{"name":"@embedded-postgres/linux-x64","version":"16.16.0-beta.19"}',
        ),
      /node_modules\/@embedded-postgres\/linux-x64: a database package is bundled/,
    ],
    [
      "bundled-install-script",
      (d) => {
        const p = path.join(d, "node_modules/ws/package.json");
        const meta = JSON.parse(readFileSync(p, "utf8")) as { scripts?: Record<string, string> };
        writeFileSync(p, JSON.stringify({ ...meta, scripts: { ...meta.scripts, postinstall: "node x" } }));
      },
      /node_modules\/ws: a bundled package with a postinstall script/,
    ],
    [
      "no-migration",
      (d) => rmSync(path.join(d, "db/migrations/0001_baseline.sql")),
      /db\/migrations: the tarball has/,
    ],
    [
      "local-path",
      (d) => write(path.join(d, "dist/leak.js"), `export const where = ${JSON.stringify(REPO_ROOT)};\n`),
      /dist\/leak\.js: holds a path of the machine that packed it/,
    ],
    [
      "private",
      (d) => {
        const p = path.join(d, "package.json");
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), private: true }, null, 2));
      },
      /package\.json: has a private field/,
    ],
    [
      "install-script",
      (d) => {
        const p = path.join(d, "package.json");
        const pkg = JSON.parse(readFileSync(p, "utf8")) as { scripts: Record<string, string> };
        writeFileSync(
          p,
          JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, postinstall: "node x" } }, null, 2),
        );
      },
      /package\.json: a postinstall script/,
    ],
    [
      "bin-not-executable",
      (d) => {
        write(path.join(d, "dist/cli/main.js"), "#!/usr/bin/env node\n");
        chmodSync(path.join(d, "dist/cli/main.js"), 0o644);
      },
      /dist\/cli\/main\.js: is not executable in the tarball/,
    ],
    [
      "no-bin-shebang",
      (d) => write(path.join(d, "dist/cli/main.js"), "console.log('no shebang');\n"),
      /dist\/cli\/main\.js: does not start with "#!\/usr\/bin\/env node"/,
    ],
  ];

  it("names the defect: a lockfile that marks no package of the bundle", () => {
    // The lockfile comes from the checkout, so this one plants its defect in a copy of the checkout.
    const repo = path.join(work, "repo-without-bundle");
    mkdirSync(repo, { recursive: true });
    cpSync(path.join(REPO_ROOT, "db"), path.join(repo, "db"), { recursive: true });
    cpSync(path.join(REPO_ROOT, "package.json"), path.join(repo, "package.json"));
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8")) as {
      packages: Record<string, { inBundle?: boolean }>;
    };
    for (const e of Object.values(lock.packages)) delete e.inBundle;
    writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify(lock));
    const dir = path.join(work, "variant-lock");
    cpSync(tree, dir, {
      recursive: true,
      filter: (src) => !src.startsWith(path.join(tree, "package", "node_modules")),
    });
    const r = check({ unpacked: dir }, repo);
    expect(r.problems).toContain("package-lock.json: marks no package inBundle");
  });

  it("names the defect: a top folder other than package/", () => {
    const dir = path.join(work, "variant-top-level");
    cpSync(tree, dir, {
      recursive: true,
      filter: (src) => !src.startsWith(path.join(tree, "package", "node_modules")),
    });
    mkdirSync(path.join(dir, "extra"));
    const r = check({ unpacked: dir }, REPO_ROOT);
    expect(r.problems.some((p) => /the tarball's top level is \["extra","package"\]/.test(p))).toBe(true);
  });

  for (const [name, change, problem] of cases) {
    const bundle = BUNDLE_CASES.includes(name);
    it(`names the defect: ${name}`, { timeout: 60_000 }, () => {
      const r = variant(name, change, bundle);
      expect(r.ok).toBe(false);
      expect(r.problems.some((p) => problem.test(p))).toBe(true);
    });
  }
});

describe("the pack refuses", () => {
  it("in the checkout: `npm pack` (and so `npm publish`) runs prepack, which refuses", () => {
    const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("`npm pack` and `npm publish` are refused in the checkout");
  });

  it("without the Console's dependencies, before it builds or writes anything", () => {
    const root = mkdtempSync(path.join(tmpdir(), "postern-pack-refusal-"));
    try {
      mkdirSync(path.join(root, "scripts", "release-proof"), { recursive: true });
      cpSync(PACK, path.join(root, "scripts", "release-proof", "pack.mjs"));
      // A build that would leave a mark: the refusal must come before it.
      const build = "node -e \"require('fs').writeFileSync('built', 'x')\"";
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", scripts: { build } }));
      const r = spawnSync(
        process.execPath,
        [path.join(root, "scripts", "release-proof", "pack.mjs"), "--out", path.join(root, "out")],
        {
          encoding: "utf8",
        },
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("the Console's dependencies are not installed");
      expect(existsSync(path.join(root, "built"))).toBe(false);
      expect(existsSync(path.join(root, "out"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
