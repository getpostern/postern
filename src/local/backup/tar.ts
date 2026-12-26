// The smallest ustar (POSIX.1-1988 tar) that a Postern backup needs, and nothing more: regular files with
// short names, written and read by this code only. No dependency: the archive is plain `tar` over gzip, so
// a person can still open it with the tools of any system, but Postern never needs one.
//
// The reader is strict by design. It accepts only the header this writer makes: the ustar magic, a valid
// checksum, a regular file, no link name, no name prefix, a plain size. Everything else (links, folders,
// the pax and GNU extended headers, device files) is refused, not skipped. What a name may be is decided
// one layer up, in archive.ts.

import { BackupRefused, printable } from "./errors.js";

export const BLOCK = 512;
/** The largest size eleven octal digits can say: 8 GiB less one byte. */
export const USTAR_MAX_SIZE = 0o77777777777;

const NAME_CHARS = /^[A-Za-z0-9._/-]{1,99}$/;

function octal(value: number, width: number): string {
  // `width` digits, then a NUL: the field is width + 1 bytes.
  return value.toString(8).padStart(width, "0");
}

/** The 512-byte header of one regular file, mode 0600, owner 0, the given modification time. */
export function tarHeader(name: string, size: number, mtimeSec: number): Buffer {
  if (!NAME_CHARS.test(name)) throw new Error(`tar: a name this writer cannot store: ${printable(name)}`);
  if (!Number.isSafeInteger(size) || size < 0 || size > USTAR_MAX_SIZE) {
    throw new BackupRefused(
      `an entry of ${size} bytes is larger than a backup archive can hold (8 GiB less one byte per table)`,
    );
  }
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, "ascii");
  h.write(`${octal(0o600, 7)}\0`, 100, 8, "ascii");
  h.write(`${octal(0, 7)}\0`, 108, 8, "ascii");
  h.write(`${octal(0, 7)}\0`, 116, 8, "ascii");
  h.write(`${octal(size, 11)}\0`, 124, 12, "ascii");
  h.write(`${octal(Math.max(0, Math.floor(mtimeSec)), 11)}\0`, 136, 12, "ascii");
  h.write("0", 156, 1, "ascii"); // a regular file
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write("        ", 148, 8, "ascii"); // the checksum is summed over spaces in its own field
  const sum = h.reduce((acc, b) => acc + b, 0);
  h.write(`${octal(sum, 6)}\0 `, 148, 8, "ascii");
  return h;
}

/** Zero bytes that bring an entry of `size` bytes up to a whole block. */
export function padding(size: number): Buffer {
  const rest = size % BLOCK;
  return Buffer.alloc(rest === 0 ? 0 : BLOCK - rest, 0);
}

/** The end of an archive: two zero blocks. */
export const END_OF_ARCHIVE = Buffer.alloc(2 * BLOCK, 0);

export function isZeroBlock(b: Buffer): boolean {
  for (const byte of b) if (byte !== 0) return false;
  return true;
}

function field(h: Buffer, start: number, length: number): Buffer {
  return h.subarray(start, start + length);
}

/** A numeric field: octal digits, then a NUL or a space (or both). Anything else is refused. */
function parseOctal(b: Buffer, what: string): number {
  const text = b.toString("latin1").replace(/[\0 ]+$/, "");
  if (!/^[0-7]{1,11}$/.test(text))
    throw new BackupRefused(`the archive is damaged: a ${what} field is not a number`);
  return parseInt(text, 8);
}

export interface TarEntryHeader {
  readonly name: string;
  readonly size: number;
}

/**
 * Decode and check one header block (not a zero block). Refuses whatever this writer does not make.
 */
export function readTarHeader(h: Buffer): TarEntryHeader {
  if (h.length !== BLOCK) throw new BackupRefused("the archive is damaged: a header is cut short");
  const stored = parseOctal(field(h, 148, 8), "checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  if (sum !== stored) throw new BackupRefused("the archive is damaged: a header's checksum does not match");
  if (field(h, 257, 6).toString("latin1") !== "ustar\0" || field(h, 263, 2).toString("latin1") !== "00") {
    throw new BackupRefused(
      "this is not a Postern backup: the archive is not in the ustar format Postern writes",
    );
  }

  const rawName = field(h, 0, 100);
  const nul = rawName.indexOf(0);
  const name = rawName.subarray(0, nul === -1 ? 100 : nul).toString("latin1");
  const type = String.fromCharCode(h[156]);
  if (type !== "0") {
    const kind =
      type === "1" || type === "2"
        ? "a link"
        : type === "5"
          ? "a folder"
          : type === "x" || type === "g" || type === "L" || type === "K"
            ? "an extended header"
            : "not a regular file";
    throw new BackupRefused(
      `refused: the archive entry "${printable(name)}" is ${kind}; a backup holds only files`,
    );
  }
  if (!isZeroBlock(field(h, 157, 100))) {
    throw new BackupRefused(`refused: the archive entry "${printable(name)}" names a link target`);
  }
  if (!isZeroBlock(field(h, 345, 155))) {
    throw new BackupRefused(`refused: the archive entry "${printable(name)}" has a name prefix`);
  }
  if (nul === -1 || !isZeroBlock(rawName.subarray(nul)) || !NAME_CHARS.test(name)) {
    throw new BackupRefused(
      `refused: the archive entry "${printable(name)}" has a name Postern never writes`,
    );
  }
  const size = parseOctal(field(h, 124, 12), "size");
  return { name, size };
}

/**
 * Exact reads over an async stream of chunks (the gunzip output), with backpressure: it pulls only what it
 * is asked for, so a refusal stops the decompression where it is.
 */
export class ByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private readonly it: AsyncIterator<Buffer>;

  constructor(source: AsyncIterable<Buffer>) {
    this.it = source[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    if (this.ended) return false;
    const r = await this.it.next();
    if (r.done) {
      this.ended = true;
      return false;
    }
    const chunk = Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value);
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    return true;
  }

  /** Exactly `n` bytes, or a refusal when the stream ends first. */
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (!(await this.pull()))
        throw new BackupRefused("the archive is damaged: it ends in the middle of an entry");
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  /** Exactly `n` bytes as a series of chunks, without holding them all. */
  async *chunks(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (this.buf.length === 0 && !(await this.pull())) {
        throw new BackupRefused("the archive is damaged: it ends in the middle of an entry");
      }
      const take = Math.min(left, this.buf.length);
      const out = Buffer.from(this.buf.subarray(0, take));
      this.buf = this.buf.subarray(take);
      left -= take;
      yield out;
    }
  }

  /** Reads to the end; true when every byte left was zero and there were at most `limit` of them. */
  async restIsZero(limit: number): Promise<boolean> {
    let seen = 0;
    for (;;) {
      if (!isZeroBlock(this.buf)) return false;
      seen += this.buf.length;
      this.buf = Buffer.alloc(0);
      if (seen > limit) return false;
      if (!(await this.pull())) return true;
    }
  }
}
