// The backup file: `manifest.json`, then one `data/<table>.copy` per table in the manifest's order, then
// `vault/master.key` when the backup holds the key, as a ustar archive in gzip. The key comes LAST so that a
// backup interrupted while it writes its temporary file has, nearly always, not written the key yet.
//
// THE READER IS AN ATTACK SURFACE. A backup file can come from anywhere, and a restore runs it into a
// person's home. So the reader:
//   - accepts exactly those names, in exactly that order, each once; any other entry is a refusal;
//   - accepts regular files only: no link, folder, device or extended header (tar.ts);
//   - bounds every size before it reads it: the manifest, the key (exactly 32 bytes), each table (the size
//     its manifest declared, under a ceiling), all tables together, and the zeros after the end. A table
//     cannot run past its declared size: its header must declare exactly that size, and exactly that many
//     bytes are read;
//   - checks each table file against the length and the SHA-256 its manifest declared;
//   - never builds a path from a name in the archive. A table's file in the staging folder is named by its
//     position (t-<n>.copy), created exclusively (never through an existing file or link), mode 0600. The
//     key never touches the disk here: it is returned in memory.
// It reads in two steps (openArchive, then readRest), so that the caller can judge the manifest, and the
// schema it describes, before one byte of table data is staged. The caller owns the staging folder.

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

export interface WriteOptions {
  /** Do not end `out` (stdout must stay open). */
  readonly end?: boolean;
  readonly signal?: AbortSignal;
  /** Test seam: the compressed bytes written so far. */
  readonly onProgress?: (bytes: number) => void;
}

/**
 * Writes the archive to `out` and resolves with the compressed size. Every header is made before the first
 * byte goes out, so an entry the format cannot hold is refused with nothing written.
 */
export async function writeArchive(
  out: Writable,
  parts: { manifest: Buffer; key: Buffer | null; tables: readonly ArchiveTable[]; mtimeSec: number },
  opts: WriteOptions = {},
): Promise<number> {
  const manifestHeader = tarHeader(MANIFEST_NAME, parts.manifest.length, parts.mtimeSec);
  const tableHeaders = parts.tables.map((t) => tarHeader(dataName(t.name), t.bytes, parts.mtimeSec));
  const keyHeader = parts.key ? tarHeader(KEY_NAME, parts.key.length, parts.mtimeSec) : null;
  async function* entries(): AsyncGenerator<Buffer> {
    yield manifestHeader;
    yield parts.manifest;
    yield padding(parts.manifest.length);
    for (const [i, t] of parts.tables.entries()) {
      yield tableHeaders[i];
      let n = 0;
      for await (const chunk of createReadStream(t.file)) {
        n += (chunk as Buffer).length;
        yield chunk as Buffer;
      }
      if (n !== t.bytes)
        throw new Error(`backup: the staged file of ${t.name} changed while it was archived`);
      yield padding(t.bytes);
    }
    if (parts.key && keyHeader) {
      yield keyHeader;
      yield parts.key;
      yield padding(parts.key.length);
    }
    yield END_OF_ARCHIVE;
  }
  let compressed = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback) {
      compressed += chunk.length;
      opts.onProgress?.(compressed);
      done(null, chunk);
    },
  });
  await pipeline(Readable.from(entries()), createGzip(), count, out, {
    end: opts.end ?? true,
    signal: opts.signal,
  });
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

function zlibRefusal(e: unknown): unknown {
  // zlib's own errors (not gzip, cut short, a bad checksum) mean a damaged file, not a broken machine.
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" && code.startsWith("Z_")) {
    return new BackupRefused("the backup file is damaged or is not a gzip archive. Nothing was restored.");
  }
  return e;
}

export interface ArchiveReader {
  readonly manifest: Manifest;
  /** Stages every table into `stagingDir` (existing, empty, the caller's) and reads the key and the end. */
  readRest(stagingDir: string): Promise<{ key: Buffer | null; files: string[] }>;
  /** Stops reading. Always call it. */
  close(): Promise<void>;
}

/** Opens a backup file and reads and checks its manifest; no table data is read yet. */
export async function openArchive(
  file: string,
  opts: { limits?: ArchiveLimits; signal?: AbortSignal } = {},
): Promise<ArchiveReader> {
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const gunzip = createGunzip();
  const feeding = pipeline(createReadStream(file), gunzip, { signal: opts.signal }).catch((e: unknown) => e);
  const r = new ByteReader(gunzip);
  const close = async (): Promise<void> => {
    gunzip.destroy();
    await feeding;
  };
  let manifest: Manifest;
  try {
    opts.signal?.throwIfAborted();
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
    manifest = parseManifest(await r.read(manifestSize));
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
  } catch (e) {
    await close();
    throw zlibRefusal(e);
  }

  const m = manifest;
  return {
    manifest: m,
    close,
    async readRest(stagingDir: string) {
      try {
        const files: string[] = [];
        for (const [i, t] of m.tables.entries()) {
          opts.signal?.throwIfAborted();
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
          await pipeline(body, createWriteStream(target, { flags: "wx", mode: 0o600 }), {
            signal: opts.signal,
          });
          if (hash.digest("hex") !== t.sha256) {
            throw new BackupRefused(`the archive is damaged: table ${t.name} does not match its manifest`);
          }
          files.push(target);
          await skipPadding(r, t.bytes);
        }

        let key: Buffer | null = null;
        if (m.holdsVaultKey) {
          await expectEntry(r, KEY_NAME, KEY_BYTES, KEY_BYTES);
          key = await r.read(KEY_BYTES);
          await skipPadding(r, KEY_BYTES);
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
        return { key, files };
      } catch (e) {
        throw zlibRefusal(e);
      }
    },
  };
}

/**
 * Reads and checks a whole backup file into `stagingDir` (which must exist, be empty and belong to the
 * caller). `onManifest` runs as soon as the manifest is read, before any data is unpacked: a refusal there
 * costs nothing.
 */
export async function readArchive(
  file: string,
  stagingDir: string,
  opts: { limits?: ArchiveLimits; onManifest?: (m: Manifest) => void; signal?: AbortSignal } = {},
): Promise<ReadArchive> {
  const reader = await openArchive(file, { limits: opts.limits, signal: opts.signal });
  try {
    opts.onManifest?.(reader.manifest);
    const rest = await reader.readRest(stagingDir);
    return { manifest: reader.manifest, ...rest };
  } finally {
    await reader.close();
  }
}
