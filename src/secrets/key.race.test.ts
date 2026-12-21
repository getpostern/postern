// The vault key file under a race: separate processes of one installation (the server, and each stdio
// process beside it) that first need the key at the same instant. Real processes, not threads or a fake
// clock: the property is about the file system. A review showed the first form of key.ts writing up to 6
// different keys in one trial of 8 processes, one process reading a part-written file and throwing, and the
// key on disk after a restart matching 1 of the 8. The property: exactly one key is written, every process
// holds the key that is on disk, and nobody throws. All keys here are random and live in a temp directory.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createHash, hkdfSync } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY_MODULE = new URL("./key.ts", import.meta.url).href;
const PROCESSES = 8;
const fingerprint = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 16);

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "pci-key-race-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * Start `n` processes running `script` (an ES module, through tsx so it can load key.ts), each with `env`,
 * and give back what each printed. A process that throws prints its error name and code instead.
 */
async function race(script: string, args: string[], env: NodeJS.ProcessEnv, n = PROCESSES): Promise<Array<{ out: string; err: string; code: number | null }>> {
  const file = join(tmp, `racer-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(file, script);
  const runs = Array.from({ length: n }, () =>
    new Promise<{ out: string; err: string; code: number | null }>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", file, ...args], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("close", (code) => done({ out, err, code }));
    }),
  );
  return Promise.all(runs);
}

/** The environment of a process with no key of its own: only the file path decides. */
function fileCustodyEnv(keyPath?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.PCI_MASTER_KEY;
  delete env.PCI_MASTER_KEY_ID;
  if (keyPath) env.PCI_MASTER_KEY_PATH = keyPath;
  return env;
}

describe("the vault key file, created by several processes at once", () => {
  // Mutation: the file written in place (writeFileSync, no exclusive create): several keys win, and a
  // process reads a part-written file and throws. Also: the loser keeping the key it made.
  it("one key is written, and every process holds it, in each of many trials", async () => {
    const TRIALS = 40;
    const GAP_MS = 25;
    const base = join(tmp, "trials");
    // Each process walks the same trials; trial t starts for all of them at the same instant.
    const script = `
      import { createHash } from "node:crypto";
      import { join } from "node:path";
      const [keyModule, startAt, base, trials, gap] = process.argv.slice(2);
      const { loadOrCreateKeyFile } = await import(keyModule);
      const out = [];
      for (let t = 0; t < Number(trials); t++) {
        const at = Number(startAt) + t * Number(gap);
        while (Date.now() < at) { /* the shared instant */ }
        try {
          const { key, created } = loadOrCreateKeyFile(join(base, String(t), "master.key"));
          out.push(createHash("sha256").update(key).digest("hex").slice(0, 16) + (created ? " wrote it" : ""));
        } catch (e) {
          out.push("ERROR " + (e.code ?? e.name));
        }
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const startAt = Date.now() + 2_500; // every process is up and spinning before the first instant
    const runs = await race(script, [KEY_MODULE, String(startAt), base, String(TRIALS), String(GAP_MS)], fileCustodyEnv());
    for (const r of runs) expect(r.code, r.err).toBe(0);
    const seen = runs.map((r) => JSON.parse(r.out) as string[]);
    for (let t = 0; t < TRIALS; t++) {
      const dir = join(base, String(t));
      const onDisk = fingerprint(readFileSync(join(dir, "master.key")));
      const held = seen.map((s) => s[t]);
      // Exactly one process wrote the file, and every process holds what is on disk.
      expect(held.filter((h) => h.endsWith(" wrote it")), `trial ${t}: ${held.join(", ")}`).toHaveLength(1);
      expect(held.map((h) => h.replace(" wrote it", "")), `trial ${t}`).toEqual(Array(PROCESSES).fill(onDisk));
      // The file as the existing code makes it, and no temporary file left behind.
      expect(statSync(join(dir, "master.key")).mode & 0o777, `trial ${t}`).toBe(0o600);
      expect(statSync(dir).mode & 0o777, `trial ${t}`).toBe(0o700);
      expect(readdirSync(dir), `trial ${t}`).toEqual(["master.key"]);
    }
  }, 60_000);

  // The whole path an agent's first get_changes takes in a process (activeKey through purposeKey), each
  // trial in fresh processes on a fresh directory, as the review's racer did.
  it("every process derives its cursor key from the one key on disk", async () => {
    const script = `
      import { createHash } from "node:crypto";
      const [keyModule, startAt] = process.argv.slice(2);
      const { purposeKey } = await import(keyModule);
      while (Date.now() < Number(startAt)) { /* the shared instant */ }
      process.stdout.write(createHash("sha256").update(purposeKey("get_changes cursor")).digest("hex").slice(0, 16));
    `;
    for (let trial = 0; trial < 3; trial++) {
      const keyPath = join(tmp, `fresh-${trial}`, "master.key");
      const runs = await race(script, [KEY_MODULE, String(Date.now() + 2_500)], fileCustodyEnv(keyPath));
      for (const r of runs) expect(r.code, r.err).toBe(0);
      const onDisk = readFileSync(keyPath);
      const want = fingerprint(Buffer.from(hkdfSync("sha256", onDisk, Buffer.alloc(0), "postern purpose key: get_changes cursor", 32)));
      expect(runs.map((r) => r.out), `trial ${trial}`).toEqual(Array(PROCESSES).fill(want));
    }
  }, 60_000);
});
