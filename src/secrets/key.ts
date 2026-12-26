// Master-key resolution + key_id labelling for the vault.
//
// Resolution order (convenient-by-default): env override > persisted key file > first-run autogen.
// The 32-byte AES-256 key is cached in-process after first resolution and is NEVER logged.
// `key_id` labels which key sealed a row so opening honours it (rotation-ready seam; V0 has one key).

import {
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  existsSync,
  chmodSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { hkdfSync, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { MasterKeyError } from "./index.js";

export interface MasterKey {
  keyId: string;
  key: Buffer; // exactly 32 bytes
}

const KEY_BYTES = 32;

// In-process cache, keyed by key_id. V0 holds at most one entry.
const cache = new Map<string, MasterKey>();

/** Resolve the key used for SEALING (env > file > first-run autogen). Cached after first call. */
export function activeKey(): MasterKey {
  // 1) Env override — self-managed key.
  if (config.masterKey !== undefined && config.masterKey !== "") {
    const keyId = config.masterKeyId ?? "env";
    const cached = cache.get(keyId);
    if (cached) return cached;
    const key = decodeEnvKey(config.masterKey);
    const mk: MasterKey = { keyId, key };
    cache.set(keyId, mk);
    return mk;
  }

  // 2) Persisted key file.
  if (existsSync(config.secretsKeyPath)) {
    const cached = cache.get("file");
    if (cached) return cached;
    const key = readKeyFile(config.secretsKeyPath);
    const mk: MasterKey = { keyId: "file", key };
    cache.set("file", mk);
    return mk;
  }

  // 3) First run — generate, persist 0600, notify once. Several processes of one installation (the
  // server, and each stdio process beside it) can get here at the same moment: exactly one key is
  // written, and every process keeps the key that is on disk (loadOrCreateKeyFile). A key this process
  // already held (the file was removed under it) is written back, so what it sealed stays openable.
  const held = cache.get("auto") ?? cache.get("file");
  const { key, created } = loadOrCreateKeyFile(config.secretsKeyPath, held?.key);
  if (created) notifyGenerated(config.secretsKeyPath);
  const mk: MasterKey = { keyId: created ? "auto" : "file", key };
  cache.set(mk.keyId, mk);
  return mk;
}

/**
 * Make sure the vault has its key, before anything serves (the boot gate calls this, so no request path
 * of a running gateway is the first to create it). A no-op for a key given in PCI_MASTER_KEY.
 */
export function ensureVaultKey(): void {
  activeKey();
}

/**
 * The key in the file at `path`, creating the file when there is none, such that EXACTLY ONE writer wins
 * among any number of processes that try at once, and no reader ever sees a part-written file. The key is
 * written in full (and flushed) to a temporary file in the same directory, which is then hard-linked to
 * `path`: a link never replaces an existing file, so a process that loses the race gets EEXIST and reads
 * the winner's complete file. The file is 0600 under a 0700 directory, as writeKeyFile makes them.
 * `content` is the key to write (default: 32 new random bytes). `created`: this call wrote the file.
 * Exported for the race test (key.race.test.ts); activeKey is the only caller in the product.
 */
export function loadOrCreateKeyFile(path: string, content?: Buffer): { key: Buffer; created: boolean } {
  if (existsSync(path)) return { key: readKeyFile(path), created: false };
  const dir = dirname(path);
  if (dir && dir !== ".") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700); // mkdir(recursive) won't re-tighten an already-existing dir
  }
  const key = content ?? randomBytes(KEY_BYTES);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, key);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, 0o600); // the create mode is masked by the umask
    try {
      linkSync(tmp, path);
      return { key, created: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return { key: readKeyFile(path), created: false };
      // A filesystem without hard links: an exclusive create still lets one writer win. The key is one
      // 32-byte write, so the window in which a reader could see a shorter file is that one write.
      if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS" || code === "EOPNOTSUPP") {
        try {
          writeFileSync(path, key, { flag: "wx", mode: 0o600 });
          chmodSync(path, 0o600);
          return { key, created: true };
        } catch (again) {
          if ((again as NodeJS.ErrnoException).code === "EEXIST")
            return { key: readKeyFile(path), created: false };
          throw again;
        }
      }
      throw err;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone; nothing to tidy
    }
  }
}

/**
 * Resolve the key for a given `key_id` (the seam for opening rows / lazy rotation).
 * V0 has one active key; honouring the row's key_id makes a later rotation non-breaking.
 */
export function keyById(keyId: string): MasterKey {
  const cached = cache.get(keyId);
  if (cached) return cached;

  // 'env' / a configured masterKeyId resolves from the env override.
  if (config.masterKey !== undefined && config.masterKey !== "" && keyId === (config.masterKeyId ?? "env")) {
    const key = decodeEnvKey(config.masterKey);
    const mk: MasterKey = { keyId, key };
    cache.set(keyId, mk);
    return mk;
  }

  // 'file' and 'auto' both live in the persisted key file.
  if ((keyId === "file" || keyId === "auto") && existsSync(config.secretsKeyPath)) {
    const key = readKeyFile(config.secretsKeyPath);
    const mk: MasterKey = { keyId, key };
    cache.set(keyId, mk);
    return mk;
  }

  throw new MasterKeyError(`no master key available for key_id '${keyId}'`);
}

// ── Keys for one purpose, derived from the master key ─────────────────────────────────────────────

/** Derived keys, by purpose, with the master key each came from (a rotation in-process derives again). */
const derived = new Map<string, { from: Buffer; key: Buffer }>();

/**
 * A 32-byte key for ONE purpose of this installation, derived from the ACTIVE master key with
 * HKDF-SHA256 (RFC 5869, `node:crypto`): the master key is the input key, the purpose is the `info`. No
 * salt: the master key is already 32 uniformly random bytes. Nothing is stored and nothing new is managed:
 * every process that opens this vault derives the same key, and a rotation of the master key changes it.
 * Distinct purposes give independent keys, and none of them is the master key, so what one purpose seals
 * no other purpose (and not the vault) can open. NEVER logged; resolving the master key may throw
 * MasterKeyError, whose words carry no key material.
 */
export function purposeKey(purpose: string): Buffer {
  const { key } = activeKey();
  const hit = derived.get(purpose);
  if (hit && hit.from === key) return hit.key;
  const out = Buffer.from(
    hkdfSync("sha256", key, Buffer.alloc(0), `postern purpose key: ${purpose}`, KEY_BYTES),
  );
  derived.set(purpose, { from: key, key: out });
  return out;
}

function decodeEnvKey(b64: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(b64, "base64");
  } catch {
    throw new MasterKeyError("PCI_MASTER_KEY is not valid base64");
  }
  if (key.length !== KEY_BYTES) {
    // Fail closed: a wrong-length key would silently corrupt every future open.
    throw new MasterKeyError(`PCI_MASTER_KEY must decode to exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

function readKeyFile(path: string): Buffer {
  const key = readFileSync(path);
  if (key.length !== KEY_BYTES) {
    throw new MasterKeyError(`master key file ${path} must be exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

/**
 * Persist `data` 0600 under a 0700 parent dir. Used for the master key itself AND for the ack marker
 * beside it — one hardening idiom, so the marker can never land world-readable in the key's directory.
 */
function writeKeyFile(path: string, data: Buffer | string): void {
  const dir = dirname(path);
  if (dir && dir !== ".") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700); // mkdir(recursive) won't re-tighten an already-existing dir
  }
  writeFileSync(path, data, { mode: 0o600 });
  chmodSync(path, 0o600); // writeFile's mode only applies on create; enforce on a pre-existing file too
}

/** How this gateway was installed, as far as the process knows: the npm install, the container image, or neither. */
export type InstallKind = "npm" | "image" | null;

/**
 * The supervisor of the npm install (src/local/settings.ts gatewayEnv) sets POSTERN_INSTALL=npm; the Dockerfile
 * sets POSTERN_INSTALL=image. Anything else (a run from a checkout) is null: neither set of words is known true.
 * The vault key's banners, its boot refusal and the Console's Vault key row choose their words by it.
 */
export function installKind(): InstallKind {
  const v = process.env.POSTERN_INSTALL;
  return v === "npm" || v === "image" ? v : null;
}

/** True inside the npm install. Words that name the Docker volume would send that person to the wrong place. */
function onNpmPath(): boolean {
  return installKind() === "npm";
}

let notified = false;
function notifyGenerated(path: string): void {
  if (notified) return;
  notified = true;
  // One-time operator notice. No key/secret material is ever printed. The per-boot banner
  // (vaultBackupNotice) is the durable half — this line only marks the moment of generation.
  process.stderr.write(
    `Generated a vault key at ${path}. Back it up; or set PCI_MASTER_KEY to manage it yourself.\n` +
      (onNpmPath()
        ? `It lives in the Postern home folder: \`postern backup\` writes it into a backup with the ` +
          `database (keep that file off this machine), and deleting the home folder deletes it and makes ` +
          `every stored credential unopenable.\n`
        : `Under Docker this file lives in the \`pci_master_key\` volume: \`docker compose down -v\` ` +
          `deletes it and every stored credential becomes permanently unopenable.\n`),
  );
}

// ── Key custody status + the backup acknowledgement seam (#97 item 3) ────────────────────────────
//
// The Console follow-up (a GET/POST pair in src/rest/) consumes exactly these three functions
// unchanged. Nothing here touches the DB, and nothing here ever generates a key.

export type VaultKeyCustody = "env" | "file";

export interface VaultKeyStatus {
  custody: VaultKeyCustody; // 'env' = operator-managed via PCI_MASTER_KEY; 'file' = gateway-managed key file
  keyPath: string | null; // config.secretsKeyPath when custody === 'file'; null when 'env'
  keyExists: boolean; // custody 'file': does the key file exist yet? custody 'env': always true
  backupAcknowledged: boolean; // true when custody === 'env', or the ack marker file exists
}

/** The ack marker sits BESIDE the key, inside the same volume — if the volume is gone, so is both. */
function ackMarkerPath(keyPath: string): string {
  return `${keyPath}.backed-up`;
}

/**
 * The marker's line naming the key FILE it was written for: its inode. Never the key's bytes. Not the device
 * number too: a mount can be given another device number at a restart, and that would ask again for a key
 * that did not change. The change-time check below covers a file that only reuses the number.
 */
const KEY_FILE_LINE = /^key-file (\d+)$/m;

/**
 * Does the marker beside the key acknowledge THE KEY FILE THAT IS THERE (ADR 0033, addendum 2026-12-24)? An
 * acknowledgement is for one key: a new key at the same path (regenerated, swapped in, written by a rotation or
 * a restore) must not read as backed up. Two facts of the file system decide it, neither derived from the key:
 *  - the marker is not older than the key file's last change (its ctime, which no tool sets back: writing,
 *    replacing, renaming in, copying over with preserved times, chmod — each moves it), so a marker written
 *    before this key existed counts for nothing. `touch <keyPath>.backed-up` still works for the key there;
 *  - when the marker names a key file (acknowledgeVaultKey writes its inode), it must be this one.
 * A key that only looks new (chmod'd, restored) is asked about again: that errs toward asking.
 */
function acknowledgesKeyHere(keyPath: string): boolean {
  const marker = ackMarkerPath(keyPath);
  let key: ReturnType<typeof statSync>;
  let mark: ReturnType<typeof statSync>;
  try {
    key = statSync(keyPath, { bigint: true });
    mark = statSync(marker, { bigint: true });
  } catch {
    return false; // no key, or no marker
  }
  if (mark.mtimeNs < key.ctimeNs) return false;
  let named: RegExpExecArray | null = null;
  try {
    named = KEY_FILE_LINE.exec(readFileSync(marker, "utf8"));
  } catch {
    return false;
  }
  return named === null || BigInt(named[1]) === key.ino;
}

/**
 * Pure: reads config + fs only. NEVER generates a key, never touches the DB, never logs.
 * `config.masterKey !== undefined` is sufficient — config.ts normalises "" to undefined, so a
 * compose-delivered `PCI_MASTER_KEY=""` reads as "no self-managed key", not as an empty one.
 * `backupAcknowledged` is true only for an acknowledgement of the key file now at the path
 * (acknowledgesKeyHere); a marker left from an earlier key does not count.
 */
export function vaultKeyStatus(): VaultKeyStatus {
  if (config.masterKey !== undefined) {
    return { custody: "env", keyPath: null, keyExists: true, backupAcknowledged: true };
  }
  const keyPath = config.secretsKeyPath;
  return {
    custody: "file",
    keyPath,
    keyExists: existsSync(keyPath),
    backupAcknowledged: acknowledgesKeyHere(keyPath),
  };
}

/**
 * Record that the operator has a copy of the gateway-managed key now at the path. Idempotent (re-acknowledging
 * just re-stamps the marker). No-op when custody === 'env' — an operator-managed key has nothing for the
 * gateway to acknowledge, and when there is no key file. Writes a timestamp and the key FILE's inode
 * (which file, so a different key at the path does not inherit it): never the key, never a fingerprint of it.
 */
export function acknowledgeVaultKey(): void {
  const status = vaultKeyStatus();
  if (status.custody === "env" || status.keyPath === null) return;
  let file: { ino: bigint };
  try {
    file = statSync(status.keyPath, { bigint: true });
  } catch {
    return; // no key file: nothing to acknowledge
  }
  writeKeyFile(ackMarkerPath(status.keyPath), `${new Date().toISOString()}\nkey-file ${file.ino}\n`);
}

/**
 * The stderr banner to emit when a gateway-managed key exists and has not been acknowledged.
 * Returns null when there is nothing to say. Pure — the caller does the writing.
 *
 * It prints on EVERY boot until acknowledged, not once at generation: an un-backed-up key is a
 * standing, unbounded, unrecoverable data-loss risk, and a single line at first boot buried in
 * container logs is precisely the defect this replaces (#97).
 */
export function vaultBackupNotice(): string | null {
  const status = vaultKeyStatus();
  if (status.custody !== "file" || !status.keyExists || status.backupAcknowledged) return null;
  const keyPath = status.keyPath ?? config.secretsKeyPath;
  return [
    "",
    "  ┌─ VAULT KEY IS NOT BACKED UP ────────────────────────────────────────────",
    `  │ Every stored credential in this gateway is sealed under the key at`,
    `  │   ${keyPath}`,
    ...(onNpmPath()
      ? [
          "  │ That path is inside your Postern home folder. Deleting the folder",
          "  │ deletes the key. There is no recovery: every credential becomes",
          "  │ permanently unopenable.",
          "  │",
          "  │ Do one of these now:",
          "  │   * run `postern backup`, then copy the file it writes OFF this",
          "  │     machine: it is written in the home folder, and goes with it, or",
        ]
      : [
          "  │ Under Docker that path lives INSIDE the `pci_master_key` volume.",
          "  │ `docker compose down -v` DELETES that volume. There is no recovery:",
          "  │ every credential becomes permanently unopenable.",
          "  │",
          "  │ Do one of these now:",
          `  │   * copy ${keyPath} somewhere safe (see docs/runbooks/backup-restore.md), or`,
        ]),
    "  │   * set PCI_MASTER_KEY to a base64 32-byte key you manage yourself.",
    "  │",
    "  │ Then acknowledge in the Console once you have a copy — this banner",
    "  │ prints on every boot until you do.",
    "  └─────────────────────────────────────────────────────────────────────────",
  ].join("\n");
}
