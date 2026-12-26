#!/usr/bin/env node
/* global process */
// SPDX-License-Identifier: Apache-2.0
//
// The `prepack` hook of `npm pack` (and so of `npm publish` from a checkout). npm runs it before it
// lists the files of the tarball.
//
//   1. Refuses unless node_modules holds exactly the production tree of the committed lockfile. The
//      package bundles its dependencies (`bundleDependencies: true`), and npm bundles what is
//      INSTALLED, so a checkout whose node_modules came from anything but `npm ci` would ship another
//      tree than the tested one.
//   2. Removes dist/ and apps/web/dist/, then builds both again. The packed gateway and the packed
//      Console are therefore the ones of this commit, never a build left over from another branch.
//   3. Makes every bin target executable (tsc writes it as 0644).
//
// WHY BUNDLED, AND NOT A SHRINKWRAP (ADR 0048, point 8: the package carries the full tested tree).
// npm 12 no longer reads npm-shrinkwrap.json at all, also not from inside a dependency's tarball; its
// changelog names bundleDependencies as the way to ship a locked tree. Measured on 26 December 2026:
// with a shrinkwrap, npm 12 resolved the tree afresh (pg 8.23.1 for the tested 8.21.0) and npm 11
// installed 106 development packages into a project install; with the dependencies bundled, npm 10, 11
// and 12, in a folder and globally, all installed the 54 packages of the lockfile at their versions.
// The four database packages are not bundled: each install needs only its own, they are pinned to one
// exact version, and they have no dependencies of their own.
//
// No dependency: only node: modules. Run from the package root (npm sets the working folder to it).

import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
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

function refuse(lines) {
  process.stderr.write(lines.map((l) => `prepack: ${l}\n`).join(""));
  process.exit(1);
}

/** Every package the lockfile bundles is installed at the lockfile's version. */
function checkInstalledTree() {
  const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  const wrong = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (entry.inBundle !== true) continue;
    const at = path.join(ROOT, key, "package.json");
    const version = existsSync(at) ? JSON.parse(readFileSync(at, "utf8")).version : "missing";
    if (version !== entry.version) wrong.push(`${key}: ${version}, the lockfile has ${entry.version}`);
  }
  if (wrong.length) {
    refuse([
      "node_modules is not the lockfile's production tree, and the package bundles what is installed:",
      ...wrong.slice(0, 5).map((w) => `  ${w}`),
      "Run: npm ci",
    ]);
  }
}

function prepack() {
  checkInstalledTree();
  if (!existsSync(path.join(ROOT, "apps", "web", "node_modules", "vite", "package.json"))) {
    refuse([
      "the Console's dependencies are not installed, so the Console cannot be built.",
      "Run: npm ci --prefix apps/web",
    ]);
  }
  rmSync(path.join(ROOT, "dist"), { recursive: true, force: true });
  rmSync(path.join(ROOT, "apps", "web", "dist"), { recursive: true, force: true });
  run(["run", "build"]);
  run(["run", "build", "--prefix", "apps/web"]);
  // npm makes a bin target executable when it links it, but the tarball should not depend on that.
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  for (const target of Object.values(pkg.bin ?? {})) {
    if (existsSync(path.join(ROOT, target))) chmodSync(path.join(ROOT, target), 0o755);
  }
}

const step = process.argv[2];
if (step === "prepack") prepack();
else {
  process.stderr.write(`pack-hooks: unknown step '${step ?? ""}' (expected prepack)\n`);
  process.exit(2);
}
