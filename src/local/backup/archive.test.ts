// The backup archive's reader is an attack surface: a backup file can come from anywhere. Each test below
// hands it one hostile or damaged archive that is valid in every other way, and shows the one refusal.
// The archives are crafted here, byte by byte, with a tar writer of the test's own that can make what
// Postern's writer never makes (links, folders, extended headers, prefixes, bad sums).

import { afterAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { readArchive, writeArchive, DEFAULT_LIMITS, type ArchiveLimits } from "./archive.js";
import { BackupRefused } from "./errors.js";
import { tarHeader, USTAR_MAX_SIZE } from "./tar.js";
import { FORMAT, FORMAT_VERSION, type Manifest } from "./manifest.js";

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "postern-archive-test-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const KEY = Buffer.alloc(32, 7);
const T1 = Buffer.from('1\tZoë Ångström 😀\t\\N\t{}\n2\t\t\\N\t{"a": [1, null]}\n', "utf8");
const T2 = Buffer.from("x\n", "utf8");

function manifestFor(tables: { name: string; body: Buffer }[], holdsVaultKey = true): Manifest {
  return {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    createdAt: "2026-12-26T10:15:00.000Z",
    postern: "0.0.1",
    notice: "SECRET. A test archive.",
    holdsVaultKey,
    vaultKey: { custody: "file", envKeyId: null, keyIds: ["file"], sealedRows: 1 },
    server: { version: "16.4", encoding: "UTF8" },
    migrations: [{ version: "0001", name: "baseline", checksum: "a".repeat(64) }],
    tables: tables.map((t) => ({
      name: t.name,
      columns: [{ name: "id", type: "text" }],
      generated: [],
      rows: t.body.toString("utf8").split("\n").length - 1,
      bytes: t.body.length,
      sha256: sha(t.body),
    })),
    sequences: [],
  };
}

// ── a tar writer of the test's own ─────────────────────────────────────────────────────────────────────

interface RawEntry {
  name: string;
  body: Buffer;
  type?: string;
  linkname?: string;
  prefix?: string;
  magic?: string;
  badSum?: boolean;
  size?: number;
  rawSize?: string;
  dirtyPad?: boolean;
}

function header(e: RawEntry): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(e.name, 0, 100, "latin1");
  h.write("0000600\0", 100, 8, "latin1");
  h.write("0000000\0", 108, 8, "latin1");
  h.write("0000000\0", 116, 8, "latin1");
  h.write(e.rawSize ?? `${(e.size ?? e.body.length).toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
  h.write("00000000000\0", 136, 12, "latin1");
  h.write(e.type ?? "0", 156, 1, "latin1");
  if (e.linkname) h.write(e.linkname, 157, 100, "latin1");
  h.write(e.magic ?? "ustar\0", 257, 6, "latin1");
  h.write("00", 263, 2, "latin1");
  if (e.prefix) h.write(e.prefix, 345, 155, "latin1");
  h.write("        ", 148, 8, "latin1");
  let sum = h.reduce((a, b) => a + b, 0);
  if (e.badSum) sum += 1;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return h;
}

function tar(entries: RawEntry[], tail: Buffer = Buffer.alloc(1024, 0)): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    parts.push(header(e), e.body);
    const rest = e.body.length % 512;
    if (rest) parts.push(Buffer.alloc(512 - rest, e.dirtyPad ? 1 : 0));
  }
  parts.push(tail);
  return Buffer.concat(parts);
}

const json = (m: unknown): Buffer => Buffer.from(JSON.stringify(m), "utf8");

/** The entries of a valid two-table archive with the key (last), which each test then spoils in one place. */
function validEntries(
  m: Manifest = manifestFor([
    { name: "alpha", body: T1 },
    { name: "beta", body: T2 },
  ]),
): RawEntry[] {
  return [
    { name: "manifest.json", body: json(m) },
    { name: "data/alpha.copy", body: T1 },
    { name: "data/beta.copy", body: T2 },
    { name: "vault/master.key", body: KEY },
  ];
}

async function readGz(gz: Buffer, limits?: ArchiveLimits, onManifest?: (m: Manifest) => void) {
  const dir = scratch();
  const file = path.join(dir, "backup.tar.gz");
  writeFileSync(file, gz);
  const staging = path.join(dir, "staging");
  // mkdtemp inside the scratch folder: the reader writes only here.
  const s = mkdtempSync(staging);
  try {
    const r = await readArchive(file, s, { limits, onManifest });
    return { ok: true as const, r, staging: s, dir };
  } catch (e) {
    return { ok: false as const, e: e as Error, staging: s, dir };
  }
}

async function refusal(entries: RawEntry[], tail?: Buffer, limits?: ArchiveLimits): Promise<string> {
  const out = await readGz(gzipSync(tar(entries, tail)), limits);
  if (out.ok) throw new Error("the archive was accepted");
  expect(out.e).toBeInstanceOf(BackupRefused);
  expect((out.e as BackupRefused).code).toBe(2); // the command line's exit code for a refusal
  // Whatever it refused, it wrote nothing outside its staging folder.
  expect(readdirSync(out.dir).sort()).toEqual(["backup.tar.gz", path.basename(out.staging)].sort());
  return out.e.message;
}

describe("the backup archive: what is accepted", () => {
  it("Postern's own writer and reader agree, and the reader writes only t-<n>.copy files, mode 0600", async () => {
    const dir = scratch();
    const f1 = path.join(dir, "a.copy");
    const f2 = path.join(dir, "b.copy");
    writeFileSync(f1, T1);
    writeFileSync(f2, T2);
    const m = manifestFor([
      { name: "alpha", body: T1 },
      { name: "beta", body: T2 },
    ]);
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on("data", (c: Buffer) => chunks.push(c));
    await writeArchive(sink, {
      manifest: json(m),
      key: KEY,
      tables: [
        { name: "alpha", file: f1, bytes: T1.length },
        { name: "beta", file: f2, bytes: T2.length },
      ],
      mtimeSec: 1_800_000_000,
    });
    const out = await readGz(Buffer.concat(chunks));
    if (!out.ok) throw out.e;
    expect(out.r.manifest).toEqual(m);
    expect(out.r.key?.equals(KEY)).toBe(true);
    expect(readdirSync(out.staging).sort()).toEqual(["t-0.copy", "t-1.copy"]);
    expect(readFileSync(out.r.files[0]).equals(T1)).toBe(true);
    expect(readFileSync(out.r.files[1]).equals(T2)).toBe(true);
    for (const f of out.r.files) expect(lstatSync(f).mode & 0o777).toBe(0o600);
  });

  it("an archive with no key entry is read when its manifest says it holds none", async () => {
    const m = manifestFor([{ name: "alpha", body: T1 }], false);
    const out = await readGz(
      gzipSync(
        tar([
          { name: "manifest.json", body: json(m) },
          { name: "data/alpha.copy", body: T1 },
        ]),
      ),
    );
    if (!out.ok) throw out.e;
    expect(out.r.key).toBeNull();
  });
});

describe("the backup archive: what the writer refuses to make", () => {
  // Mutation: drop the length check after a table's file is copied.
  it("a table file whose length is not the one declared", async () => {
    const dir = scratch();
    const f = path.join(dir, "a.copy");
    writeFileSync(f, T1);
    const m = manifestFor([{ name: "alpha", body: T1 }]);
    await expect(
      writeArchive(new PassThrough().resume(), {
        manifest: json(m),
        key: null,
        tables: [{ name: "alpha", file: f, bytes: T1.length + 1 }],
        mtimeSec: 0,
      }),
    ).rejects.toThrow(/changed while it was archived/);
  });

  // Mutation: make each header only when its entry is reached (the manifest is then already out).
  it("an entry the format cannot hold is refused before the first byte goes out", async () => {
    const dir = scratch();
    const f = path.join(dir, "a.copy");
    writeFileSync(f, T1);
    const sink = new PassThrough();
    let bytes = 0;
    sink.on("data", (c: Buffer) => (bytes += c.length));
    await expect(
      writeArchive(sink, {
        // Large and incompressible, so that gzip would have sent bytes out before a late refusal.
        manifest: randomBytes(512 * 1024),
        key: KEY,
        tables: [{ name: "alpha", file: f, bytes: USTAR_MAX_SIZE + 1 }],
        mtimeSec: 0,
      }),
    ).rejects.toThrow(/larger than a backup archive can hold/);
    expect(bytes).toBe(0);
  });

  // Mutations: drop the size bound or the name check of tarHeader.
  it("an entry larger than ustar can say, and a name it cannot store", () => {
    expect(() => tarHeader("data/a.copy", USTAR_MAX_SIZE + 1, 0)).toThrow(
      /larger than a backup archive can hold/,
    );
    expect(() => tarHeader("data/a b.copy", 1, 0)).toThrow(/cannot store/);
    expect(tarHeader("data/a.copy", USTAR_MAX_SIZE, 0).length).toBe(512);
  });
});

describe("the backup archive: what is refused", () => {
  // Mutation: accept any first entry.
  it("a first entry that is not manifest.json", async () => {
    const e = validEntries();
    e[0] = { ...e[0], name: "README" };
    expect(await refusal(e)).toMatch(/first entry is not manifest\.json/);
  });

  // Mutation: compare names loosely (startsWith "data/"), or build the staging path from the name.
  it("a name that leaves its folder, or any name the manifest does not expect", async () => {
    for (const name of [
      "data/../../escape.copy",
      "/tmp/escape.copy",
      "data/gamma.copy",
      "data/alpha.copy.x",
    ]) {
      const e = validEntries();
      e[1] = { ...e[1], name };
      expect(await refusal(e)).toMatch(/where "data\/alpha\.copy" belongs/);
    }
    expect(existsSync(path.join(tmpdir(), "escape.copy"))).toBe(false);
  });

  // Mutation: accept every type flag (or only skip the check for links).
  it("links, folders and extended headers", async () => {
    const cases: [string, RegExp][] = [
      ["2", /is a link/],
      ["1", /is a link/],
      ["5", /is a folder/],
      ["x", /extended header/],
      ["L", /extended header/],
      ["3", /not a regular file/],
    ];
    for (const [type, want] of cases) {
      const e = validEntries();
      e[1] = { ...e[1], type, linkname: type === "1" || type === "2" ? "/etc/passwd" : undefined };
      expect(await refusal(e)).toMatch(want);
    }
  });

  // Mutation: drop the link-name check.
  it("a regular file that names a link target", async () => {
    const e = validEntries();
    e[1] = { ...e[1], linkname: "../outside" };
    expect(await refusal(e)).toMatch(/names a link target/);
  });

  // Mutation: drop the prefix check (a prefix is how ustar spells a long or absolute path).
  it("a name prefix", async () => {
    const e = validEntries();
    e[1] = { ...e[1], prefix: "/etc" };
    expect(await refusal(e)).toMatch(/name prefix/);
  });

  // Mutation: skip the checksum comparison.
  it("a header whose checksum does not match", async () => {
    const e = validEntries();
    e[2] = { ...e[2], badSum: true };
    expect(await refusal(e)).toMatch(/checksum/);
  });

  // Mutation: drop the magic check.
  it("an archive that is not ustar", async () => {
    const e = validEntries();
    e[0] = { ...e[0], magic: "\0\0\0\0\0\0" };
    expect(await refusal(e)).toMatch(/not in the ustar format/);
  });

  // Mutation: drop the manifest size bound.
  it("a manifest larger than its bound", async () => {
    expect(await refusal(validEntries(), undefined, { ...DEFAULT_LIMITS, maxManifestBytes: 64 })).toMatch(
      /manifest is \d+ bytes, more than 64/,
    );
  });

  // Mutation: drop the per-table and the total bound (both are checked before any data is read).
  it("tables larger than their bounds, per table and together", async () => {
    expect(await refusal(validEntries(), undefined, { ...DEFAULT_LIMITS, maxEntryBytes: 10 })).toMatch(
      /table alpha is \d+ bytes, more than 10/,
    );
    expect(await refusal(validEntries(), undefined, { ...DEFAULT_LIMITS, maxTotalBytes: T1.length })).toMatch(
      /add up to \d+ bytes, more than/,
    );
  });

  // Mutation: do not compare the header's size with the manifest's.
  it("an entry whose size is not the one its manifest declared", async () => {
    const e = validEntries();
    const longer = Buffer.concat([T1, Buffer.from("3\tx\t\\N\t{}\n")]);
    e[1] = { ...e[1], body: longer };
    expect(await refusal(e)).toMatch(/data\/alpha\.copy" is \d+ bytes; its manifest says/);
  });

  // Mutation: skip the SHA-256 comparison.
  it("a table whose bytes are not the ones its manifest declared", async () => {
    const e = validEntries();
    const same = Buffer.from(T1);
    same[0] = "9".charCodeAt(0);
    e[1] = { ...e[1], body: same };
    expect(await refusal(e)).toMatch(/alpha does not match its manifest/);
  });

  // Mutation: accept a key of any size.
  it("a key that is not 32 bytes", async () => {
    const e = validEntries();
    e[3] = { ...e[3], body: KEY.subarray(0, 31) };
    expect(await refusal(e)).toMatch(
      /vault\/master\.key" is 31 bytes, more than|is 31 bytes; its manifest says 32/,
    );
  });

  // Mutation: read the key entry whatever holdsVaultKey says.
  it("a key the manifest does not declare, and a declared key that is missing", async () => {
    const noKey = manifestFor(
      [
        { name: "alpha", body: T1 },
        { name: "beta", body: T2 },
      ],
      false,
    );
    const e = validEntries(noKey);
    expect(await refusal(e)).toMatch(/holds "vault\/master\.key", which is not part of a Postern backup/);
    const missing = validEntries();
    missing.splice(3, 1);
    expect(await refusal(missing)).toMatch(/ends before "vault\/master\.key"/);
  });

  // Mutation: stop reading after the last table.
  it("an entry after the last table, and bytes after the end", async () => {
    const e = validEntries();
    e.push({ name: "data/beta.copy", body: T2 });
    expect(await refusal(e)).toMatch(/holds "data\/beta\.copy", which is not part of a Postern backup/);
    const tail = Buffer.concat([Buffer.alloc(1024, 0), Buffer.from("trailing bytes")]);
    expect(await refusal(validEntries(), tail)).toMatch(/goes on after its end/);
    const zeros = Buffer.alloc(4096, 0);
    expect(await refusal(validEntries(), zeros, { ...DEFAULT_LIMITS, maxTrailingBytes: 1024 })).toMatch(
      /goes on after its end/,
    );
  });

  // Mutation: treat the end of the stream as the end of the archive.
  it("an archive cut short, and a file that is not gzip", async () => {
    const entries = validEntries();
    const whole = tar(entries);
    expect(await refusal([])).toMatch(/archive is empty/);
    // Cut inside the manifest, and cut inside the first table's data.
    const manifestBlocks = 512 + Math.ceil(entries[0].body.length / 512) * 512;
    const insideData = manifestBlocks + 512 + 10;
    for (const at of [600, insideData]) {
      const cut = await readGz(gzipSync(whole.subarray(0, at)));
      expect(cut.ok).toBe(false);
      if (!cut.ok) expect(cut.e.message).toMatch(/ends in the middle of an entry/);
    }
    // The end blocks where a table belongs.
    const early = entries.slice(0, 1);
    expect(await refusal(early)).toMatch(/ends before "data\/alpha\.copy"/);
    // One zero block, then something that is not.
    const half = Buffer.concat([Buffer.alloc(512, 0), Buffer.alloc(512, 9)]);
    expect(await refusal(entries, half)).toMatch(/does not end where its manifest says/);
    const plain = await readGz(whole);
    expect(plain.ok).toBe(false);
    if (!plain.ok) expect(plain.e.message).toMatch(/not a gzip archive/);
  });

  // Mutation: parse the manifest without the schema, or without the version check before it.
  it("a manifest that is not valid, and a format newer than this Postern reads", async () => {
    const m = manifestFor([
      { name: "alpha", body: T1 },
      { name: "beta", body: T2 },
    ]);
    const bad = { ...m, tables: [{ ...m.tables[0], name: "../alpha" }, m.tables[1]] };
    expect(await refusal(validEntries(bad as Manifest))).toMatch(/manifest is not valid: tables\.0\.name/);
    const extra = { ...m, run: "rm -rf /" };
    expect(await refusal(validEntries(extra as Manifest))).toMatch(/manifest is not valid/);
    const newer = { ...m, formatVersion: FORMAT_VERSION + 1, whatever: true };
    expect(await refusal(validEntries(newer as unknown as Manifest))).toMatch(/^update Postern first/);
  });

  // Mutation: print the archive's names as they are.
  it("a name with control characters is never echoed raw", async () => {
    const e = validEntries();
    e[1] = { ...e[1], name: "data/\x1b[2Jx.copy" };
    const msg = await refusal(e);
    expect(msg.includes("\x1b")).toBe(false);
    expect(msg).toMatch(/data\/\?\[2Jx\.copy/);
  });

  // Mutation: accept any size text (parseInt reads a prefix and ignores the rest).
  it("a size field that is not an octal number", async () => {
    const e = validEntries();
    e[2] = { ...e[2], rawSize: "2x\0" };
    expect(await refusal(e)).toMatch(/size field is not a number/);
  });

  // Mutation: skip the padding without looking at it.
  it("padding that is not zero", async () => {
    const e = validEntries();
    e[1] = { ...e[1], dirtyPad: true };
    expect(await refusal(e)).toMatch(/padding is not zero/);
  });

  // Mutation: drop the character check of the header's name.
  it("a name with characters Postern never writes", async () => {
    const e = validEntries();
    e[1] = { ...e[1], name: "data/al pha.copy" };
    expect(await refusal(e)).toMatch(/has a name Postern never writes/);
  });

  // Mutation: open the staged file without the exclusive flag (it would write through the link).
  it("never writes through a link planted in its staging folder", async () => {
    const dir = scratch();
    const outside = path.join(dir, "outside.txt");
    const file = path.join(dir, "backup.tar.gz");
    writeFileSync(file, gzipSync(tar(validEntries())));
    const staging = mkdtempSync(path.join(dir, "staging-"));
    symlinkSync(outside, path.join(staging, "t-0.copy"));
    await expect(readArchive(file, staging)).rejects.toThrow(/EEXIST/);
    expect(existsSync(outside)).toBe(false);
  });

  // Mutation: call onManifest after the data is unpacked.
  it("a manifest the caller refuses stops the read before any data is unpacked", async () => {
    const out = await readGz(gzipSync(tar(validEntries())), undefined, () => {
      throw new BackupRefused("update Postern first: test");
    });
    expect(out.ok).toBe(false);
    expect(readdirSync(out.staging)).toEqual([]);
  });
});
