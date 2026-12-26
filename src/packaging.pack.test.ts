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
function check(target: string | { unpacked: string }, repo: string | null): CheckResult {
  const what = typeof target === "string" ? [target] : ["--unpacked", target.unpacked];
  const cache = ["--tarball-cache", path.join(work, "registry-tarballs")];
  const r = spawnSync(process.execPath, [CHECKER, ...what, ...(repo ? ["--repo", repo] : []), ...cache], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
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

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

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
  });

  // A copy of the unpacked tree with one change, checked as a folder (packing each variant again took
  // seconds apiece). Only the cases about the bundle copy node_modules/; for the others the checker then
  // also reports the missing bundle, and each case asserts only its own defect.
  function variant(name: string, change: (pkgDir: string) => void, bundle: boolean): CheckResult {
    const dir = path.join(work, `variant-${name}`);
    const nodeModules = path.join(tree, "package", "node_modules");
    cpSync(tree, dir, { recursive: true, filter: (src) => bundle || !src.startsWith(nodeModules) });
    change(path.join(dir, "package"));
    return check({ unpacked: dir }, REPO_ROOT);
  }
  const write = (p: string, text: string) => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, text);
  };

  const BUNDLE_CASES = [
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

  for (const [name, change, problem] of cases) {
    const bundle = BUNDLE_CASES.includes(name);
    it(`names the defect: ${name}`, { timeout: 60_000 }, () => {
      const r = variant(name, change, bundle);
      expect(r.ok).toBe(false);
      expect(r.problems.some((p) => problem.test(p))).toBe(true);
    });
  }
});
