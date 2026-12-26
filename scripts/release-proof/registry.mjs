/* global Buffer */
// SPDX-License-Identifier: Apache-2.0
//
// A registry of one package, on 127.0.0.1, for the release proof.
//
// WHY THE PROOF DOES NOT SIMPLY RUN `npm install ./postern-x.y.z.tgz`. npm takes a package's
// npm-shrinkwrap.json only when the registry says the version has one (`_hasShrinkwrap: true` in its
// metadata; the public registry sets it at publish). An install from a tarball path never reads it:
// tried on 26 December 2026, it resolved every dependency afresh by its range, and 12 of 55 packages
// came out at versions the lockfile does not hold (pg 8.23.1 for the tested 8.21.0). So a proof that
// installs the tarball by path would prove a dependency tree that no person gets. This server serves
// the packed file, byte for byte, as `postern@<version>` with the flag the registry sets, so the install
// takes the same path as `npm install -g postern`. Every other request is sent on to the public
// registry, which is what a person's npm reaches.

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const UPSTREAM = "https://registry.npmjs.org";

/** Starts the registry. Resolves { url, name, version, close() }. */
export async function startRegistry(tgz) {
  const bytes = readFileSync(tgz);
  const pkg = JSON.parse(execFileSync("tar", ["-xzOf", tgz, "package/package.json"], { encoding: "utf8" }));
  const hasShrinkwrap = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" })
    .split("\n")
    .includes("package/npm-shrinkwrap.json");
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const shasum = createHash("sha1").update(bytes).digest("hex");
  const file = `/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`;

  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const url = (req.url ?? "/").split("?")[0];
    if (url === `/${pkg.name}`) {
      const version = {
        ...pkg,
        _id: `${pkg.name}@${pkg.version}`,
        _hasShrinkwrap: hasShrinkwrap,
        dist: { tarball: base + file, integrity, shasum },
      };
      const body = JSON.stringify({
        name: pkg.name,
        "dist-tags": { latest: pkg.version },
        versions: { [pkg.version]: version },
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (url === file) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
      res.end(bytes);
      return;
    }
    res.writeHead(302, { location: UPSTREAM + req.url });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    name: pkg.name,
    version: pkg.version,
    integrity,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
