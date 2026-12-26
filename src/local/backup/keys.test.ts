// The two places where backup and restore touch a vault key on disk or in settings: writing the restored
// key (never over another, never wider than 0600) and resolving the keys a backup checks the vault with
// (the same rules as keyById in src/secrets/key.ts).

import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackupRefused } from "./errors.js";
import { writeVaultKey } from "./files.js";
import { resolveVaultKeys } from "./vault.js";

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "postern-keys-test-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("writing the restored vault key", () => {
  // Mutations: write it with the process's umask; leave the folder as it is.
  it("writes 0600 in a 0700 folder, and leaves no temporary file", () => {
    const keyFile = path.join(scratch(), "vault", "master.key");
    const key = randomBytes(32);
    const old = process.umask(0o022);
    try {
      expect(writeVaultKey(keyFile, key)).toBe(true);
    } finally {
      process.umask(old);
    }
    expect(readFileSync(keyFile).equals(key)).toBe(true);
    expect(lstatSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(keyFile)).mode & 0o777).toBe(0o700);
    expect(readdirSync(path.dirname(keyFile))).toEqual(["master.key"]);
  });

  // Mutation: let the link fall back to a rename over the existing file.
  it("never over another key; the same key already there is left as it is", () => {
    const dir = path.join(scratch(), "vault");
    mkdirSync(dir, { mode: 0o700 });
    const keyFile = path.join(dir, "master.key");
    const theirs = randomBytes(32);
    writeFileSync(keyFile, theirs, { mode: 0o600 });
    const ino = statSync(keyFile).ino;
    expect(() => writeVaultKey(keyFile, randomBytes(32))).toThrow(BackupRefused);
    expect(readFileSync(keyFile).equals(theirs)).toBe(true);
    expect(writeVaultKey(keyFile, theirs)).toBe(false);
    expect(statSync(keyFile).ino).toBe(ino);
    expect(readdirSync(dir)).toEqual(["master.key"]);
  });
});

describe("the keys a backup checks the vault with", () => {
  // Mutations: answer "auto" or "file" from PCI_MASTER_KEY; answer a custom label's rows with "env".
  it("PCI_MASTER_KEY answers for its label, the key file for 'file' and 'auto', nothing else for anything", () => {
    const dir = scratch();
    const keyFile = path.join(dir, "master.key");
    const file = randomBytes(32);
    writeFileSync(keyFile, file);
    const env = randomBytes(32);

    const both = resolveVaultKeys({ keyFile, envKey: env.toString("base64"), envKeyId: "mine-1" });
    expect(both.custody).toBe("env");
    expect(both.envKeyId).toBe("mine-1");
    expect(both.keyFor("mine-1")?.equals(env)).toBe(true);
    expect(both.keyFor("env")).toBeNull();
    expect(both.keyFor("file")?.equals(file)).toBe(true);
    expect(both.keyFor("auto")?.equals(file)).toBe(true);
    expect(both.keyFor("rt-old")).toBeNull();
    expect(both.file?.equals(file)).toBe(true);

    const envOnly = resolveVaultKeys({
      keyFile: path.join(dir, "absent.key"),
      envKey: env.toString("base64"),
      envKeyId: "",
    });
    expect(envOnly.keyFor("env")?.equals(env)).toBe(true);
    expect(envOnly.envKeyId).toBeNull();
    expect(envOnly.keyFor("file")).toBeNull();
    expect(envOnly.file).toBeNull();

    const fileOnly = resolveVaultKeys({ keyFile, envKey: "" });
    expect(fileOnly.custody).toBe("file");
    expect(fileOnly.keyFor("env")).toBeNull();
    expect(fileOnly.keyFor("file")?.equals(file)).toBe(true);
  });

  // Mutation: drop either length check.
  it("a key of the wrong length refuses, and the refusal does not carry the key", () => {
    const dir = scratch();
    const short = randomBytes(31);
    expect(() =>
      resolveVaultKeys({ keyFile: path.join(dir, "x"), envKey: short.toString("base64") }),
    ).toThrow(/PCI_MASTER_KEY must decode to exactly 32 bytes/);
    const keyFile = path.join(dir, "master.key");
    writeFileSync(keyFile, short);
    let msg = "";
    try {
      resolveVaultKeys({ keyFile });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/must be exactly 32 bytes/);
    for (const s of [short.toString("hex"), short.toString("base64")]) expect(msg.includes(s)).toBe(false);
  });
});
