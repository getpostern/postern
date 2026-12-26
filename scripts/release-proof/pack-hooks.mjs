#!/usr/bin/env node
/* global process */
// SPDX-License-Identifier: Apache-2.0
//
// The two lifecycle hooks of `npm pack` (and so of `npm publish` from a checkout). npm runs `prepack`
// before it lists the files of the tarball and `postpack` after the tarball is written.
//
//   prepack   1. Removes dist/ and apps/web/dist/, then builds both again. The packed gateway and the
//               packed Console are therefore the ones of this commit, never a build left over from
//               another branch: a file that only an older build made cannot reach the tarball.
//             2. Writes npm-shrinkwrap.json from the committed package-lock.json: the same file with
//               its development-only entries taken out, and nothing else changed. `npm pack` packs a
//               shrinkwrap only when `files` lists it, and an install from the registry ignores
//               package-lock.json; without this file the tested dependency tree of ADR 0048 does not
//               ship and nothing says so. It is made again from the lockfile at every pack, so it
//               cannot drift from it. The development entries go because npm installs them: measured
//               on 26 December 2026 with npm 11, a project install of a package whose shrinkwrap held
//               them (what `npx postern` does) brought in 106 development packages besides the 55 the
//               gateway runs on. A global install did not; a person should not depend on which one ran.
//             3. Makes every bin target executable (tsc writes it as 0644).
//   postpack  Removes npm-shrinkwrap.json again. In a checkout, `npm ci` and `npm install` prefer a
//             shrinkwrap to the lockfile, and `npm install` would then update the shrinkwrap and leave
//             the lockfile stale. src/packaging.pack.test.ts fails when a pack leaves it behind.
//
// No dependency: only node: modules. Run from the package root (npm sets the working folder to it).

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const LOCK = path.join(ROOT, "package-lock.json");
const SHRINKWRAP = path.join(ROOT, "npm-shrinkwrap.json");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/**
 * The builds write to stderr only: `npm pack --json` prints its answer on stdout, and the release
 * workflow reads that answer as JSON.
 *
 * NODE_ENV is set to production for them, whatever the caller's shell says. Seen on 26 December 2026:
 * a pack run under a test runner (NODE_ENV=test) built a development Console, whose bundles carry the
 * absolute path of every source file on the machine that built it. The tarball check refuses such a
 * tarball; this line makes sure a pack never builds one.
 */
function run(args) {
  execFileSync(NPM, args, {
    cwd: ROOT,
    stdio: ["ignore", 2, 2],
    env: { ...process.env, NODE_ENV: "production" },
  });
}

/** The lockfile without its development-only entries. Refuses anything but lockfile version 3. */
function shrinkwrapFrom(lockText) {
  const lock = JSON.parse(lockText);
  if (lock.lockfileVersion !== 3 || !lock.packages?.[""]) {
    throw new Error(
      `package-lock.json is lockfile version ${lock.lockfileVersion}; this hook reads version 3 only`,
    );
  }
  const packages = {};
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === "") {
      const { devDependencies: _dev, ...root } = entry;
      packages[key] = root;
    } else if (entry.dev !== true) {
      packages[key] = entry;
    }
  }
  return JSON.stringify({ ...lock, packages }, null, 2) + "\n";
}

function prepack() {
  if (!existsSync(path.join(ROOT, "apps", "web", "node_modules", "vite", "package.json"))) {
    process.stderr.write(
      "prepack: the Console's dependencies are not installed, so the Console cannot be built.\n" +
        "         Run: npm ci --prefix apps/web\n",
    );
    process.exit(1);
  }
  rmSync(path.join(ROOT, "dist"), { recursive: true, force: true });
  rmSync(path.join(ROOT, "apps", "web", "dist"), { recursive: true, force: true });
  run(["run", "build"]);
  run(["run", "build", "--prefix", "apps/web"]);
  // tsc writes the command file as 0644. npm makes a bin target executable when it links it, but the
  // tarball should not depend on that: it carries the command as 0755.
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  for (const target of Object.values(pkg.bin ?? {})) {
    if (existsSync(path.join(ROOT, target))) chmodSync(path.join(ROOT, target), 0o755);
  }
  writeFileSync(SHRINKWRAP, shrinkwrapFrom(readFileSync(LOCK, "utf8")));
}

function postpack() {
  rmSync(SHRINKWRAP, { force: true });
}

const step = process.argv[2];
if (step === "prepack") prepack();
else if (step === "postpack") postpack();
else {
  process.stderr.write(`pack-hooks: unknown step '${step ?? ""}' (expected prepack or postpack)\n`);
  process.exit(2);
}
