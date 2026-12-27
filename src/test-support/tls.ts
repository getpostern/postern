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

// The same certificates from OpenSSL and from LibreSSL (the `openssl` of macOS). LibreSSL's own defaults
// differ in two ways that Node refuses: it writes an EC key with the curve's explicit parameters, not
// its name ("Certificate public key has explicit ECC parameters"), and `x509 -req` signs with SHA-1
// ("ca md too weak"). Both are therefore stated here, for both programs.
const EC_KEY = ["-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve"];

/** A root, and a certificate signed by it for `names` (DNS) and `ips`. Cached per process. */
export function testCerts(names: string[], ips: string[] = []): TestCerts {
  const id = JSON.stringify([names, ips]);
  const had = made.get(id);
  if (had) return had;
  const dir = mkdtempSync(join(tmpdir(), "wake-tls-"));
  const run = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  run([
    "req",
    "-x509",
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
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign",
  ]);
  run([
    "req",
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
