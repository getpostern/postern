#!/usr/bin/env node
/* global process */
// SPDX-License-Identifier: Apache-2.0
//
// THE ONLY WAY THE PACKAGE IS PACKED:  node scripts/release-proof/pack.mjs --out <folder>
// (or `npm run pack:release -- --out <folder>`). A bare `npm pack` or `npm publish` in the checkout
// is refused by the prepack hook (`--refuse`), because it would bundle the checkout's node_modules.
//
// WHY BUNDLED (ADR 0048, point 8: the package carries the full tested tree). npm 12 no longer reads
// npm-shrinkwrap.json, also not from inside a dependency's tarball; its changelog names
// bundleDependencies as the way to ship a locked tree. Measured on 26 December 2026: with a
// shrinkwrap, npm 12 resolved the tree afresh (pg 8.23.1 for the tested 8.21.0); with the dependencies
// bundled, npm 10, 11 and 12, in a folder and globally, installed the 54 packages of the lockfile at
// their versions. The four database packages are not bundled: each install needs only its own, they are
// pinned to one exact version, and they have no dependencies of their own.
//
// WHY A STAGING FOLDER. npm bundles what is INSTALLED. The checkout's node_modules is where the build
// tools run and where install scripts ran, so any of them could have changed a production package
// there, and npm pack also turns a symlink into the files it points at. So the bundle is installed
// afresh in a folder of its own, by `npm ci --omit=dev --ignore-scripts` from the committed lockfile
// (npm checks every tarball against the lockfile's integrity hash), and no build step and no install
// script ever runs in it. check-tarball.mjs then proves the bundle file by file against the registry's
// tarballs, so the guarantee does not rest on this script alone.
//
// What it does:
//   1. Builds the gateway and the Console in the checkout, after removing the old builds (a file only
//      an older build made cannot reach the tarball), with NODE_ENV=production (under a test runner a
//      development Console was built, whose bundles carry the build machine's paths).
//   2. Copies the package's own files (the `files` of package.json and npm's defaults) to a new
//      temporary folder, installs the bundle there, and packs that folder with scripts off.
//   3. Prints npm's JSON answer on stdout and removes the temporary folder.
//
// No dependency: only node: modules.

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/** The package's own files, copied to the staging folder: what `files` names, and npm's defaults. */
const OWN = [
  "package.json",
  "package-lock.json",
  "README.md",
  "LICENSE",
  "NOTICE",
  "SECURITY.md",
  "THIRD-PARTY-NOTICES.md",
  "dist",
  "apps/web/dist",
  "db/migrations",
];

function refuse(lines) {
  process.stderr.write(lines.map((l) => `pack: ${l}\n`).join(""));
  process.exit(1);
}

/** Runs npm with its output on stderr, so that stdout carries only the JSON answer. */
function npm(args, cwd, extraEnv = {}) {
  return execFileSync(NPM, args, {
    cwd,
    stdio: ["ignore", "pipe", 2],
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "production", ...extraEnv },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function build() {
  if (!existsSync(path.join(ROOT, "apps", "web", "node_modules", "vite", "package.json"))) {
    refuse([
      "the Console's dependencies are not installed, so the Console cannot be built.",
      "Run: npm ci --prefix apps/web",
    ]);
  }
  rmSync(path.join(ROOT, "dist"), { recursive: true, force: true });
  rmSync(path.join(ROOT, "apps", "web", "dist"), { recursive: true, force: true });
  process.stderr.write(npm(["run", "build"], ROOT));
  process.stderr.write(npm(["run", "build", "--prefix", "apps/web"], ROOT));
  // npm makes a bin target executable when it links it, but the tarball should not depend on that.
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  for (const target of Object.values(pkg.bin ?? {})) {
    if (existsSync(path.join(ROOT, target))) chmodSync(path.join(ROOT, target), 0o755);
  }
}

function pack(out) {
  build();
  const staging = mkdtempSync(path.join(tmpdir(), "postern-pack-"));
  try {
    for (const rel of OWN) {
      const from = path.join(ROOT, rel);
      if (!existsSync(from)) refuse([`${rel} is missing; nothing was packed`]);
      mkdirSync(path.dirname(path.join(staging, rel)), { recursive: true });
      cpSync(from, path.join(staging, rel), { recursive: true, verbatimSymlinks: true });
    }
    // The production tree, and nothing else: no development package, no database package of this
    // machine (no system is called "none", so npm skips every package that names its systems), and no
    // install script.
    npm(
      [
        "ci",
        "--omit=dev",
        "--ignore-scripts",
        "--os=none",
        "--cpu=none",
        "--no-audit",
        "--no-fund",
        "--loglevel=warn",
      ],
      staging,
    );
    const empty = path.join(staging, "node_modules", "@embedded-postgres");
    if (existsSync(empty) && readdirSync(empty).length === 0) rmdirSync(empty);
    mkdirSync(out, { recursive: true });
    const answer = npm(
      ["pack", "--ignore-scripts", "--json", "--pack-destination", path.resolve(out)],
      staging,
    );
    process.stdout.write(answer);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args[0] === "--refuse") {
  refuse([
    "`npm pack` and `npm publish` are refused in the checkout: they would bundle its node_modules, where",
    "the build tools and install scripts run. Pack with: npm run pack:release -- --out <folder>",
    "A release is published by .github/workflows/release.yml alone (docs/runbooks/releasing.md).",
  ]);
} else if (args[0] === "--out" && args[1]) {
  pack(args[1]);
} else {
  refuse(["usage: node scripts/release-proof/pack.mjs --out <folder>"]);
}
