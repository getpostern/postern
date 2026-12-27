/* global Buffer, fetch */
// SPDX-License-Identifier: Apache-2.0
//
// A registry of one package, on 127.0.0.1, for the release proof.
//
// It serves the packed file, byte for byte, as `postern@<version>`, so the proof installs it the way a
// person does (`npm install -g postern`, `npx postern`), by name from a registry, and not by a path.
// npm treats a path differently: on 26 December 2026 an install of the tarball by its path ignored the
// npm-shrinkwrap.json that the package then carried, which a registry install took. (The package now
// bundles its dependencies instead; see pack.mjs.) Every other request is fetched from the public
// registry and answered here, byte for byte: npm rewrites the public registry's tarball addresses to the
// configured registry, so those come here too. It answers them itself rather than with a redirect:
// npm 12 refuses a tarball address of another host than the configured registry (EALLOWREMOTE), and
// npm 11.3 and 11.5 turned a redirect to the public registry into https://127.0.0.1 and then dropped
// the database package of the system without a word.

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";

const UPSTREAM = "https://registry.npmjs.org";

/**
 * Starts the registry on `host` (127.0.0.1 unless told otherwise: the move from a container install
 * gives the address of the containers' network on Linux, where a container cannot reach the host's
 * loopback). Resolves { url, name, version, close() }.
 */
export async function startRegistry(tgz, { host = "127.0.0.1" } = {}) {
  const bytes = readFileSync(tgz);
  const pkg = JSON.parse(execFileSync("tar", ["-xzOf", tgz, "package/package.json"], { encoding: "utf8" }));
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const shasum = createHash("sha1").update(bytes).digest("hex");
  const file = `/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`;

  const server = createServer((req, res) => {
    // The tarball's address is the one this client reached the registry by: a container knows the host
    // by another name than the host itself does.
    const asked = req.headers.host ?? "";
    const base = /^[A-Za-z0-9.:[\]-]{1,200}$/.test(asked)
      ? `http://${asked}`
      : `http://${host}:${server.address().port}`;
    const url = (req.url ?? "/").split("?")[0];
    if (url === `/${pkg.name}`) {
      const version = {
        ...pkg,
        _id: `${pkg.name}@${pkg.version}`,
        // What the public registry records for a version: whether its tarball holds a shrinkwrap.
        _hasShrinkwrap: false,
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
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return;
    }
    fetch(UPSTREAM + req.url, { method: req.method, headers: { accept: req.headers.accept ?? "*/*" } })
      .then((up) => {
        // fetch has already undone any content-encoding, so only the type is passed on.
        res.writeHead(up.status, {
          "content-type": up.headers.get("content-type") ?? "application/octet-stream",
        });
        if (up.body && req.method === "GET") Readable.fromWeb(up.body).pipe(res);
        else res.end();
      })
      .catch(() => {
        res.writeHead(502);
        res.end();
      });
  });
  await new Promise((resolve) => server.listen(0, host, resolve));
  return {
    url: `http://${host}:${server.address().port}/`,
    port: server.address().port,
    name: pkg.name,
    version: pkg.version,
    integrity,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
