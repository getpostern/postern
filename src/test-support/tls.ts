// Test-only: a throwaway certificate authority and a server certificate for invented names, made with the
// `openssl` command into a temporary directory (nothing is committed). Imported ONLY from *.test.ts files.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestCerts {
  /** The root to trust (the sender's test seam), PEM. */
  ca: string;
  key: string;
  cert: string;
}

const made = new Map<string, TestCerts>();

// The same certificates from whichever `openssl` is first on PATH: OpenSSL 3, OpenSSL 1.1.1 (the one of
// GitHub's macOS runners) or LibreSSL (the one of macOS itself). Their defaults differ in three ways that
// Node refuses, so nothing is left to them:
//   - LibreSSL writes an EC key with the curve's explicit parameters, not its name ("Certificate public
//     key has explicit ECC parameters"), and its `x509 -req` signs with SHA-1 ("ca md too weak").
//   - OpenSSL 1.1.1 adds its default config's CA extensions to `req -x509` AND any `-addext`, so the root
//     had basicConstraints twice; OpenSSL 3 then holds the root invalid, and every handshake failed with
//     UNABLE_TO_VERIFY_LEAF_SIGNATURE. A config of our own, the only one read, names each extension once.
const EC_KEY = ["-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve"];
const CONFIG = `[req]
distinguished_name = dn
[dn]
[root]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign
`;

/** A root, and a certificate signed by it for `names` (DNS) and `ips`. Cached per process. */
export function testCerts(names: string[], ips: string[] = []): TestCerts {
  const id = JSON.stringify([names, ips]);
  const had = made.get(id);
  if (had) return had;
  const dir = mkdtempSync(join(tmpdir(), "wake-tls-"));
  const run = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "openssl.cnf"), CONFIG);
  run([
    "req",
    "-config",
    "openssl.cnf",
    "-x509",
    "-extensions",
    "root",
    "-newkey",
    "ec",
    ...EC_KEY,
    "-sha256",
    "-nodes",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "2",
    "-subj",
    "/CN=wake test root",
  ]);
  run([
    "req",
    "-config",
    "openssl.cnf",
    "-newkey",
    "ec",
    ...EC_KEY,
    "-nodes",
    "-keyout",
    "srv.key",
    "-out",
    "srv.csr",
    "-subj",
    `/CN=${names[0] ?? "wake test"}`,
  ]);
  const san = [...names.map((n) => `DNS:${n}`), ...ips.map((i) => `IP:${i}`)].join(",");
  writeFileSync(join(dir, "ext.cnf"), `subjectAltName=${san}\n`);
  run([
    "x509",
    "-req",
    "-sha256",
    "-in",
    "srv.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "srv.pem",
    "-days",
    "2",
    "-extfile",
    "ext.cnf",
  ]);
  const out = {
    ca: readFileSync(join(dir, "ca.pem"), "utf8"),
    key: readFileSync(join(dir, "srv.key"), "utf8"),
    cert: readFileSync(join(dir, "srv.pem"), "utf8"),
  };
  made.set(id, out);
  return out;
}
