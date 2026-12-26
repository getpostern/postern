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
//             2. Copies package-lock.json to npm-shrinkwrap.json, byte for byte. `npm pack` packs a
//               shrinkwrap only when `files` lists it, and an install from the registry (a global
//               install too) ignores package-lock.json. Without this copy the tested dependency tree
//               of ADR 0048 does not ship and nothing says so. A copy cannot drift from the lockfile:
//               it IS the lockfile, made again at every pack.
//   postpack  Removes npm-shrinkwrap.json again. In a checkout, `npm ci` and `npm install` prefer a
//             shrinkwrap to the lockfile, and `npm install` would then update the shrinkwrap and leave
//             the lockfile stale. The file is in .gitignore as well, and every prepack writes it anew.
//
// No dependency: only node: modules. Run from the package root (npm sets the working folder to it).

import { copyFileSync, existsSync, rmSync } from "node:fs";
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
  copyFileSync(LOCK, SHRINKWRAP);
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
