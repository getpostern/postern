// The backup file: `manifest.json`, then `vault/master.key` when the backup holds the key, then one
// `data/<table>.copy` per table in the manifest's order, as a ustar archive in gzip.
//
// THE READER IS AN ATTACK SURFACE. A backup file can come from anywhere, and a restore runs it into a
// person's home. So the reader:
//   - accepts exactly those names, in exactly that order, each once; any other entry is a refusal;
//   - accepts regular files only: no link, folder, device or extended header (tar.ts);
//   - bounds every size before it reads it: the manifest, the key (exactly 32 bytes), each table (the size
//     its manifest declared, under a ceiling), all tables together, and the zeros after the end;
//   - checks each table file against the length and the SHA-256 its manifest declared;
//   - never builds a path from a name in the archive. A table's file in the staging folder is named by its
//     position (t-<n>.copy), created exclusively (never through an existing file or link), mode 0600. The
//     key never touches the disk here: it is returned in memory.
// The caller owns the staging folder and removes it.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Transform, type TransformCallback, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { BackupRefused, printable } from "./errors.js";
import { describeIssues, FORMAT, FORMAT_VERSION, manifestSchema, type Manifest } from "./manifest.js";
import {
  BLOCK,
  ByteReader,
  END_OF_ARCHIVE,
  isZeroBlock,
  padding,
  readTarHeader,
  tarHeader,
  USTAR_MAX_SIZE,
} from "./tar.js";

export const MANIFEST_NAME = "manifest.json";
export const KEY_NAME = "vault/master.key";
export const dataName = (table: string): string => `data/${table}.copy`;
const KEY_BYTES = 32;

export interface ArchiveLimits {
  readonly maxManifestBytes: number;
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  readonly maxTrailingBytes: number;
}

export const DEFAULT_LIMITS: ArchiveLimits = {
  maxManifestBytes: 4 * 1024 * 1024,
  maxEntryBytes: USTAR_MAX_SIZE,
  maxTotalBytes: 64 * 1024 * 1024 * 1024,
  maxTrailingBytes: 1024 * 1024,
};

export interface ArchiveTable {
  readonly name: string;
  readonly file: string;
  readonly bytes: number;
}

/** Writes the archive to `out` and resolves with the compressed size. Does not end `out` when `end` is false. */
export async function writeArchive(
  out: Writable,
  parts: { manifest: Buffer; key: Buffer | null; tables: readonly ArchiveTable[]; mtimeSec: number },
  opts: { end: boolean } = { end: true },
): Promise<number> {
  async function* entries(): AsyncGenerator<Buffer> {
    yield tarHeader(MANIFEST_NAME, parts.manifest.length, parts.mtimeSec);
    yield parts.manifest;
    yield padding(parts.manifest.length);
    if (parts.key) {
      yield tarHeader(KEY_NAME, parts.key.length, parts.mtimeSec);
      yield parts.key;
      yield padding(parts.key.length);
    }
    for (const t of parts.tables) {
      yield tarHeader(dataName(t.name), t.bytes, parts.mtimeSec);
      let n = 0;
      for await (const chunk of createReadStream(t.file)) {
        n += (chunk as Buffer).length;
        yield chunk as Buffer;
      }
      if (n !== t.bytes)
        throw new Error(`backup: the staged file of ${t.name} changed while it was archived`);
      yield padding(t.bytes);
    }
    yield END_OF_ARCHIVE;
  }
  let compressed = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback) {
      compressed += chunk.length;
      done(null, chunk);
    },
  });
  await pipeline(Readable.from(entries()), createGzip(), count, out, { end: opts.end });
  return compressed;
}

export interface ReadArchive {
  readonly manifest: Manifest;
  /** The key bytes, when the archive holds them. Never written to disk by the reader. */
  readonly key: Buffer | null;
  /** One staged file per manifest table, in the manifest's order. */
  readonly files: string[];
}

function parseManifest(raw: Buffer): Manifest {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BackupRefused("this is not a Postern backup: its manifest is not JSON");
  }
  const head = json as { format?: unknown; formatVersion?: unknown };
  if (typeof json !== "object" || json === null || head.format !== FORMAT) {
    throw new BackupRefused("this is not a Postern backup: its manifest does not say so");
  }
  if (typeof head.formatVersion === "number" && head.formatVersion > FORMAT_VERSION) {
    throw new BackupRefused(
      `update Postern first: this backup is in format ${head.formatVersion}, and this Postern reads format ` +
        `${FORMAT_VERSION}. Nothing was restored.`,
    );
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new BackupRefused(`the backup's manifest is not valid: ${printable(describeIssues(parsed.error))}`);
  }
  return parsed.data;
}

async function skipPadding(r: ByteReader, size: number): Promise<void> {
  const pad = padding(size).length;
  if (pad > 0 && !isZeroBlock(await r.read(pad))) {
    throw new BackupRefused("the archive is damaged: an entry's padding is not zero");
  }
}

async function expectEntry(
  r: ByteReader,
  name: string,
  size: number | null,
  maxSize: number,
): Promise<number> {
  const block = await r.read(BLOCK);
  if (isZeroBlock(block)) throw new BackupRefused(`the archive is damaged: it ends before "${name}"`);
  const h = readTarHeader(block);
  if (h.name !== name) {
    throw new BackupRefused(`refused: the archive holds "${printable(h.name)}" where "${name}" belongs`);
  }
  if (h.size > maxSize) {
    throw new BackupRefused(`refused: the archive entry "${name}" is ${h.size} bytes, more than ${maxSize}`);
  }
  if (size !== null && h.size !== size) {
    throw new BackupRefused(
      `refused: the archive entry "${name}" is ${h.size} bytes; its manifest says ${size}`,
    );
  }
  return h.size;
}

/**
 * Reads and checks a backup file into `stagingDir` (which must exist, be empty and belong to the caller).
 * `onManifest` runs as soon as the manifest is read, before any data is unpacked: a refusal there costs
 * nothing.
 */
export async function readArchive(
  file: string,
  stagingDir: string,
  opts: { limits?: ArchiveLimits; onManifest?: (m: Manifest) => void } = {},
): Promise<ReadArchive> {
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const gunzip = createGunzip();
  const feeding = pipeline(createReadStream(file), gunzip).catch((e: unknown) => e);
  const r = new ByteReader(gunzip);
  try {
    const first = await r.read(BLOCK);
    if (isZeroBlock(first)) throw new BackupRefused("this is not a Postern backup: the archive is empty");
    const firstHeader = readTarHeader(first);
    if (firstHeader.name !== MANIFEST_NAME) {
      throw new BackupRefused("this is not a Postern backup: its first entry is not manifest.json");
    }
    const manifestSize = firstHeader.size;
    if (manifestSize > limits.maxManifestBytes) {
      throw new BackupRefused(
        `refused: the manifest is ${manifestSize} bytes, more than ${limits.maxManifestBytes}`,
      );
    }
    const manifest = parseManifest(await r.read(manifestSize));
    await skipPadding(r, manifestSize);

    let total = 0;
    for (const t of manifest.tables) {
      if (t.bytes > limits.maxEntryBytes) {
        throw new BackupRefused(
          `refused: table ${t.name} is ${t.bytes} bytes, more than ${limits.maxEntryBytes}`,
        );
      }
      total += t.bytes;
    }
    if (total > limits.maxTotalBytes) {
      throw new BackupRefused(
        `refused: the backup's tables add up to ${total} bytes, more than ${limits.maxTotalBytes}`,
      );
    }
    opts.onManifest?.(manifest);

    let key: Buffer | null = null;
    if (manifest.holdsVaultKey) {
      await expectEntry(r, KEY_NAME, KEY_BYTES, KEY_BYTES);
      key = await r.read(KEY_BYTES);
      await skipPadding(r, KEY_BYTES);
    }

    const files: string[] = [];
    for (const [i, t] of manifest.tables.entries()) {
      await expectEntry(r, dataName(t.name), t.bytes, limits.maxEntryBytes);
      const target = path.join(stagingDir, `t-${i}.copy`);
      const hash = createHash("sha256");
      const body = Readable.from(
        (async function* () {
          for await (const chunk of r.chunks(t.bytes)) {
            hash.update(chunk);
            yield chunk;
          }
        })(),
      );
      await pipeline(body, createWriteStream(target, { flags: "wx", mode: 0o600 }));
      if (hash.digest("hex") !== t.sha256) {
        throw new BackupRefused(`the archive is damaged: table ${t.name} does not match its manifest`);
      }
      files.push(target);
      await skipPadding(r, t.bytes);
    }

    const end = await r.read(2 * BLOCK);
    if (!isZeroBlock(end)) {
      const h = isZeroBlock(end.subarray(0, BLOCK)) ? null : readTarHeader(end.subarray(0, BLOCK));
      throw new BackupRefused(
        h
          ? `refused: the archive holds "${printable(h.name)}", which is not part of a Postern backup`
          : "the archive is damaged: it does not end where its manifest says",
      );
    }
    if (!(await r.restIsZero(limits.maxTrailingBytes))) {
      throw new BackupRefused("refused: the archive goes on after its end");
    }
    const fed = await feeding;
    if (fed instanceof Error) throw fed;
    return { manifest, key, files };
  } catch (e) {
    // zlib's own errors (not gzip, cut short, a bad checksum) mean a damaged file, not a broken machine.
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("Z_")) {
      throw new BackupRefused("the backup file is damaged or is not a gzip archive. Nothing was restored.");
    }
    throw e;
  } finally {
    gunzip.destroy();
    await feeding;
  }
}
