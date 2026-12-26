<!-- SPDX-License-Identifier: Apache-2.0 -->

# Install with one command: design note

The plan is `install-with-one-command.md`; the decision is ADR 0048. This note answers the five probes from runs made on 26 December 2026, fixes the shape of the build, and splits it.

**At the top, plainly:** all five premises hold. Two findings change the shape. First, `initdb` copies the machine's time zone into the server, so the same SQL answered one hour off in four tests; the bundled server runs on UTC, as the image's Postgres does, and with that the tests passed. Second, one existing test assumes TCP, and the bundled server has no TCP. Two points in the plan are wrong or in tension; they are in "What the plan got wrong".

## 1. The probes

Runs used the pinned version `16.16.0-beta.19`, throwaway clusters in a scratch folder, each with a socket only, a random password and one database whose name ends in `_test`. Every cluster was stopped and removed, and no Postgres process was left.

**Probe 1. The suite on the shipped programs: PASS, with two findings.** On macOS arm64, `initdb` and `postgres` came from `@embedded-postgres/darwin-arm64`, installed with `--ignore-scripts`. The cluster was UTF8 with the ICU provider, socket only (0 TCP listeners, socket mode 0700). The migrator applied 27 of 27 files, then `npx vitest run --no-file-parallelism` ran the whole suite: 5,510 passed, 5 failed, 3 skipped (224 s; the server counted 45,965 commits in the test database, so the database-gated files really ran). Four of the five failed because the server took the machine's time zone, which has daylight saving: `now() + 90 days` gave 90 days less one hour, and a sweep-fence test failed as well. On a rerun of those files with `-c timezone=UTC`, all four passed. It is not shown whether the sweep-fence failure was the time zone or a timing flake; it passed on the rerun. The fifth is `homeassistant.order.db.test.ts`, "the writer's own session has … server keepalives of about 25 s". On a Unix socket, `tcp_keepalives_*` read 0, because keepalives exist only on TCP. The SQL of the gateway did not change.

**Probe 2. One version for every platform, including the Linux trap: PASS.** `16.16.0-beta.19` exists for darwin-arm64, darwin-x64, linux-x64 and linux-arm64, all published the same day under MIT. A probe package pinned the four platform packages exactly as its own optional dependencies, with an `npm-shrinkwrap.json` made on macOS. In throwaway `node:22-slim` containers (arm64 native, x64 emulated), the root user ran `npm i -g npm@12` and then a global install. npm blocked the platform package's install script, made 0 of its 14 links and installed only the matching platform package. A normal user then ran from that root-owned, read-only folder. The program made the links in a folder of its own home, pointed `LD_LIBRARY_PATH` at it for the Postgres programs only, created the cluster with `-E UTF8 --locale-provider=icu --icu-locale=und --locale=C` and `dynamic_shared_memory_type=mmap`, and applied 27 of 27 migrations. `upper('héllo')` gave `HÉLLO`, a jsonb `\u00e9` was accepted and `'a' < 'B'` was true. The stop was clean. The same start as root refused before it created anything. On macOS the install with scripts off needed no links. The darwin-x64 package holds a byte-identical `native/` tree (universal binaries, signed by the vendor with the hardened runtime). Its x86_64 half could not be run here (no Rosetta), so the release proof runs it on an Intel runner.

**Probe 3. Backup and restore with only what ships: PASS.** The gateway's own code (the migrator, change capture and the vault) seeded a source cluster: one sealed secret, one credential, one connection, one agent grant and 500 contacts with non-ASCII text and jsonb. The backup used one `repeatable read read only` transaction. For each table it ran `copy … to stdout` (text format, the data format that `pg_dump` writes), left out generated columns, recorded every sequence by value and every applied migration by version and checksum, and copied the key file. Every file was mode 0600. The restore went into a fresh cluster. The gateway's migrator made the schema, and the restore checked the migration list and the table set against the manifest. It loaded the data in one transaction with `session_replication_role = replica` and set the sequences. Every one of 36 tables, row for row as text, was identical (535 rows). Then the gateway's boot steps ran on the restored store with the key from the backup. The restore check emptied the record of changes and started a new generation (as it does after a `pg_dump` restore today), the vault gate passed and the sealed credential opened. With another key, the vault gate refused: `VaultKeyError … reason: did_not_open`. No `pg_dump`, `pg_restore` or `psql` was used.

**Probe 4. Data leaving a container install: PASS by reasoning; the recorded run is part of the build.** Probe 4 uses the same format as probe 3, and the same code makes it. In a container install, the backup command runs inside the app container of the release that ships both ways, with a flag that takes the database address and the key from that container's environment. It therefore reads the vault key from the volume path that the gateway reads, which also closes the trap of a stale host copy of the key. It reads the data over the compose network with `copy … to stdout`, which needs only read rights; the compose role owns every table. The source is `postgres:16`: the same major, and UTF8. Text COPY does not depend on the source's locale or chip. The restore is the one proven in probe 3. An install on an image older than that release must update its image first: the old image has no backup command. No container experiment was run in this step. The release proof makes the run from a throwaway compose install and records it (acceptance 22).

**Probe 5. A login entry survives an update: PASS, under two rules.** Check: a small package was installed globally into a scratch prefix at version 0.0.1 and then 0.0.2. The package folder was replaced (its inode changed) at the same path, the bin link stayed the same, and `[node, <prefix>/lib/node_modules/<name>/<entry>]` ran the new version. So an entry that names the installed package's path survives `npm install -g` of a newer version. **Rule one:** `process.execPath` on a Homebrew Node is a versioned path (`…/Cellar/node/<version>/bin/node`), which `brew upgrade` plus `brew cleanup` deletes. The entry names the `node` found on `PATH` (for example `/opt/homebrew/bin/node`) and does not resolve it. **Rule two:** `npx` ran the package from `~/.npm/_npx/<hash>/`. That path changes with the version and npm may clear it, so `autostart on` refuses to run from an npx cache and says `npm install -g postern` first. A switch of Node version under a version manager moves both paths; `status` reports a login entry whose paths no longer exist as `autostart: "broken"`.

## 2. The design

**Where the database programs come from.** Postern lists only the four platform packages, as its own `optionalDependencies`, each pinned to exactly `16.16.0-beta.19`. It does not use the wrapper package. The wrapper's own optional dependencies are caret ranges (`^16.16.0-beta.19` also takes a later beta of 16.16.0), and its defaults are the ones the plan rejects. Its roughly 400 lines over `spawn` are replaced by Postern's own supervisor, which Postern needs anyway. The programs are found by `import()` of the platform package, which exports the three paths. Its `package.json` is not exported. The published tarball carries `npm-shrinkwrap.json`, made from the committed lockfile at release. It must be listed in `files`: the probe showed that `npm pack` leaves it out otherwise, and a global install ignores `package-lock.json`. Without it, ADR 0048's "full tested tree" does not ship, and nothing says so. On Linux the install-script trap is closed at every start: links in `<home>/runtime/<platform-package-version>/lib/`, rebuilt when absent, and `LD_LIBRARY_PATH` set only in the environment of `initdb`, `pg_ctl` and `postgres`, never for Node. Missing optional packages read as "the database programs for <platform> are not installed", with the reinstall line and the two ways that work (the image, or your own Postgres).

**The cluster.** `initdb -E UTF8 --locale-provider=icu --icu-locale=und --locale=C`, run with `LC_ALL=C` in its environment. macOS has no `C.UTF-8` locale, so ICU is the one setting that behaves the same on both systems. Auth is `scram-sha-256` with a random 32-byte password kept in the home folder. The role and the database are `pci`, as in the image. The server runs with `listen_addresses=''`, its socket in `<home>/run` (mode 0700, `unix_socket_permissions=0700`) and `timezone=UTC`, plus `dynamic_shared_memory_type=mmap` on Linux, so that systemd's `RemoveIPC` has no shared memory of it to remove at logout. A socket path over 103 bytes is refused before anything is created, with the advice to set a shorter home.

**Who owns the database process.** One Node process, `postern run`, is the supervisor. It starts `postgres` directly as its child, not through `pg_ctl`, so that it sees the child exit. It waits until the socket answers, then sets the gateway's environment and calls the gateway's own `main()` in the same process. This is the same server, not a second implementation. When the server dies alone, the supervisor starts it again (at most three times in five minutes; `/healthz` answers 503 meanwhile, and the pool heals itself on the same socket). After that it stops loudly. At the gateway's shutdown, the supervisor stops Postgres after the pool has closed. This needs one seam in `src/index.ts`: `main()` takes an optional exit callback, and the image calls it without one, so the image is unchanged. A process `exit` handler signals the child on an uncaught error. A hard kill of Node leaves the server running. The next start handles that:

- A server that answers on this home's socket, and whose `pg_postmaster_start_time()` equals line 3 of `postmaster.pid`, is a left-over of this install. It is stopped with SIGINT to that verified pid and is then started fresh.
- A `postmaster.pid` whose pid is not alive, or is alive but is not a `postgres` of a platform package for this data folder (its command line is checked), is stale. It is removed before the start. That covers the reboot in which another program took the pid.
- A pid is never signalled until it is verified.

**One install, one server, one gateway.** A lock file, created exclusively in `<home>/run`, holds the supervisor's pid, its start time and the boot time. It is stale when the machine booted after it was written, or when its pid is not a `postern run` for this home. A second start on a running home prints the status and changes nothing (exit 0). The supervisor also holds a Postgres advisory lock on its own connection for its whole life, so that two homes, or two machines, pointed at one database never both start a gateway. Postgres itself refuses a second server on one data folder. The image does not take this lock, so it is unchanged.

**The home folder.** It is `POSTERN_HOME` or `--home`, else `~/.postern` on both systems, never the working folder. Every path below is absolute:

- `settings.env` (0600)
- `vault/master.key` (0600, in a 0700 folder), passed to the gateway as `PCI_MASTER_KEY_PATH`
- `pg/data/` (0700) and `pg/password` (0600)
- `run/`, for the socket, the lock and the run state
- `runtime/`
- `logs/`
- `backups/`

The supervisor runs with umask 077. At each start it refuses a home owned by another user and tightens the modes. `src/config.ts` keeps its relative default `.pci/master.key`. The image's working folder is `/app`, so the image resolves the same file as today. The npm path never reaches that default, because the command always sets the path, and a test starts from two working folders and asserts one key path and one data path. The command always sets `DATABASE_URL` too. Otherwise the code's default address (`pci:pci@localhost:5432`) could reach someone else's Postgres on a developer's laptop, and a test pins that this cannot happen.

**Settings.** `<home>/settings.env` is the one place, in `KEY=VALUE` lines, read by a small parser of the command's own (no `dotenv`; a packaging test already forbids it). The command never reads gateway settings from the shell's environment. A start by hand and a start at login are therefore the same, and a stray `DATABASE_URL` in a developer's shell cannot point Postern at another project's database. The allowed keys are the variables the image takes from `.env`. Out are the compose-only ones (`POSTGRES_*`, `POSTERN_VERSION`), the bind addresses (`REST_HOST`, `MCP_HTTP_HOST` are refused: nothing widens a bind) and `PCI_MASTER_KEY_PATH` (the key lives in the home). A `DATABASE_URL` in the file means your own Postgres: no database is started, and nothing else changes. On this path `MCP_HTTP_PORT` defaults to 8788, so the agent address works after the one command. The command writes the file with comments on the first start; it holds no secret until the person adds one.

**The command.** It is `postern`, at `dist/cli/main.js`. The one command is `npx postern`. A bare `postern` means `start`.

- `start`: if Postern runs, it prints the status. Otherwise it checks the ports first, because a taken REST port today leaves a gateway running without its Console, and a taken agent port crashes it. Then it starts `run` detached, with its output going to `logs/`. It prints each phase with its expected time ("creating the database, about 3 s") and ends with the Console address, the agent address and where the data is.
- `stop`: SIGTERM to the verified supervisor, a wait, then a check that no server of this data folder is left.
- `restart` and `run`: `run` is the foreground form, used by `start` and by the login entry.
- `status [--json]`: the frozen `StatusReport` below. Exit code 0 when running, 3 when not.
- `autostart on|off`, `backup`, `restore <file>` and `version`.

Before it changes anything, the command refuses the root user with the bundled database, a C library other than glibc, Windows, a platform with no package and a Node below 22. Each refusal says what does work.

**Start at login.** On macOS, a LaunchAgent plist in `~/Library/LaunchAgents/` with `RunAtLoad` and `KeepAlive: {SuccessfulExit: false}`. Its `ProgramArguments` are `[node on PATH, package entry, run, --home, <home>]`, and it is loaded with `launchctl bootstrap gui/<uid>`. On Linux, a systemd user unit with `Restart=on-failure`. To keep running after logout on a server, the user needs systemd's linger. `autostart on` turns linger on when logind allows it; otherwise it prints the one administrator command and says that without it Postern stops at logout. It records in the home whether it turned linger on, so that `autostart off` undoes only what it did. With no systemd, `autostart` refuses. A `run` that finds the home already running exits 0, so that a keep-alive never loops.

**Backup and restore.** The format is the one proven in probe 3, in one file, `postern-backup-<UTC stamp>.tar.gz` (mode 0600, written under a temporary name and then renamed). It holds:

- `manifest.json`: the format version, the Postern version, the migrations with their checksums, the tables with their columns and row counts, the sequences, the custody of the key, and `holdsVaultKey`
- `vault/master.key`, only when the key is a file
- `data/<table>.copy`

The archive is written and read by Postern's own small ustar code over `node:zlib`. The reader accepts only those names, with bounded sizes and no links. The one new dependency is `pg-copy-streams` (MIT, no dependencies). The backup is one snapshot. In that snapshot it checks that the key opens one sealed row of each key id in the scope of ADR 0033 D3, and it refuses, writing nothing, when the key does not open them. So it is consistent or it is refused. It works while Postern runs, through the socket, and when Postern is stopped: then it starts the database for the call and holds the lock. When the key is not a file (`PCI_MASTER_KEY`), the archive says where the key must come from. `restore` works only into a home with no data folder, and while Postern is stopped:

1. It checks that every migration in the backup exists in this package with the same checksum; otherwise it says "update Postern first".
2. It creates the cluster in a staging folder and applies the migrations up to the backup's head. This needs a `through` option in `src/db/migrate.ts`, which is not a migration file.
3. It loads the data as in probe 3.
4. It renames the staging folder into place and writes the key, never over an existing key.

The normal start then applies the newer migrations, the restore check and the vault gate, which refuses a wrong key loudly, as today. Restore into a person's own Postgres stays `pg_dump` and `pg_restore`, as today. Moving from a container install is the probe 4 path: update the image, `docker compose exec -T app node dist/cli/main.js backup --stdout --env > file`, stop the container install, then `postern restore file` and `postern start`. Agent keys, wake-up requests and grants are rows, so they travel. The OAuth redirect address does not change while the ports stay the same.

**What the package ships.**

- `files`: `dist/`, `apps/web/dist/`, `db/migrations/`, `THIRD-PARTY-NOTICES.md`, `NOTICE`, `SECURITY.md` and `npm-shrinkwrap.json`; `LICENSE` and `README.md` come by default.
- The package has `bin`, has no `private` field, uses the tag as its version and keeps `engines.node >=22`. It sets no `os` field, so that Windows gets Postern's own message.
- A `prepack` script builds the gateway and the Console, so the packed Console comes from the same commit.
- The image keeps its own Postgres. Its runner stage installs with `--omit=dev --omit=optional`, so the Linux platform package (58 MB) does not enter it.

**The release workflow.** One `v*` tag runs `release.yml`, which replaces `release-image.yml`. The jobs:

1. Check that the package version equals the tag.
2. Pack once and keep the `.tgz` as an artifact. Run the scrub check on the unpacked files and check the contents.
3. Prove the packed `.tgz` on Ubuntu x64, Ubuntu arm64, macOS arm64 and an Intel macOS runner, each with Node 22, 24 and 26, in an empty folder and as a global install. Each proof does the steps of acceptance 24, then a backup and a restore into a second home. One run per system uses npm 12 with scripts off, and one Linux run as root must refuse and leave no data folder.
4. Restore a backup made on macOS on Linux, and the reverse.
5. Build the image, start it with compose, and make the container move once (acceptance 22).
6. Run the database suite on the shipped programs, on Linux and on macOS.
7. Publish the image and the npm package (`npm publish --provenance` with `id-token: write`, through npm's trusted publishing, so no token is stored). Both publish jobs need every proof.

The owner's step is to connect the npm package to this workflow. A CI job on every pull request runs the database suite on the shipped programs on Linux.

**The database suite on the shipped programs.** `npm run test:db:bundled` runs `scripts/test-db-bundled.sh`, the probe 1 script made permanent. It creates a throwaway cluster from the platform package in a temporary folder, socket only, on UTC. It makes its own `_test` database, migrates, runs the suite one file at a time and removes everything. `vitest.globalSetup.ts` is not touched.

## 3. The licence

The macOS platform package holds one licence file, `LICENSE.md` (MIT, the packager's). The two vendor extras are loadable modules that Postgres loads only after a `CREATE EXTENSION`, and Postern never runs one:

- `system_stats` has no licence text in the package. Its upstream source is under the PostgreSQL Licence (permissive).
- `plugin_debugger` (with `pldbgapi`) says in its own SQL files, and upstream: "Licensed under the Artistic License v2.0" (OSI-approved, not copyleft in the GPL sense).

The 16.16.0-beta.19 build has `libiconv` (LGPL-2.1-or-later), which `libxml2` links dynamically inside the `postgres` process. It has no `libintl`; the evidence page names one, and that is out of date for this version. The other libraries are Kerberos, OpenSSL 3, ICU, libedit, lz4, zstd, zlib, libxml2 and libuuid, all permissive. Postern is Apache-2.0. It names the platform packages as dependencies, does not copy their files into its tarball and does not link them: they run as a separate program. The duties to pass on licence texts and to offer source fall on whoever distributes those binaries, which is the platform package's publisher on the npm registry. Nothing here is GPL, AGPL or SSPL. **This is plainly fine.** `THIRD-PARTY-NOTICES.md` records the programs and what they bundle (acceptance 29).

## 4. Existing tests whose claims change

- `src/packaging.release.test.ts`, "… and still private". The new claim is that the package is publishable. It has no `private` field, `bin.postern` is `dist/cli/main.js`, and `files` holds exactly the shipped set, including `npm-shrinkwrap.json`. The four platform packages are pinned to one exact version with no range characters. That version's major equals the major of the compose file's Postgres image. A second, new test packs the package and checks the tarball itself: it holds what it needs and no test, fixture or plan.
- `src/connectors/homeassistant.order.db.test.ts`, "the writer's own session has no idle timeout and server keepalives of about 25 s". The new claim is about the transport. On TCP it stays as it is. On a Unix socket the test asserts that the session is a socket (`inet_server_addr()` is null) and has no idle timeout; keepalives do not apply there, and a dead peer closes the socket.
- `src/secrets/key.test.ts` and `src/secrets/verify.db.test.ts` pin banner and refusal text that names only the Docker volume. On the npm path that text would send a person to the wrong place. The new claim is that the text names the volume in the image and `postern backup` on the npm path.
- The four time-zone failures need no edit. Their claim stays true because the bundled server runs on UTC, as the image's does.
- Every other test that pins the image stays as it is: the Dockerfile, compose, `.env.example`, and the one-origin and packaging tests. The Dockerfile's `npm ci` line changes, and no test pins it.

## 5. The split

Most of the work is one connected piece: the local runtime. One builder (part A) owns it. Three parts are truly separate. **The seam commit lands first**, made by the lead:

- `src/local/seams.ts`, exactly as below
- in `package.json` and its lockfile, `pg-copy-streams@7.0.0`, `@types/pg-copy-streams` and the four exact optional pins

After that, A, B, C and D start at the same time.

- **A, the local runtime** (the lead builder). It owns `src/cli/**`; `src/local/**` except `src/local/backup/**` and `src/local/seams.ts`; `src/index.ts` (the exit-callback seam only); and the npm-path wording in `src/secrets/key.ts` and `src/secrets/verify.ts`, with their two tests. Its scope is everything in section 2 from "the cluster" to "start at login".
- **B, backup and restore.** It owns `src/local/backup/**` and `src/db/migrate.ts` (the `through` option), with their tests. It builds against `LocalRuntime` in the seam and tests on the `_test` database of `npm run test:db`.
- **C, the package and the release.** It owns `package.json` and `package-lock.json` after the seam commit; `.github/workflows/release.yml` (replacing `release-image.yml`) and `ci.yml`; the `Dockerfile` (the omit line only); `scripts/test-db-bundled.sh`; `scripts/release-proof/**`; `src/packaging.release.test.ts`, the new pack test and the `homeassistant.order.db.test.ts` edit. It drives the frozen command surface.
- **D, the words.** It owns `docs/SETUP.md`, `setup-with-your-agent.md`, `docs/runbooks/backup-restore.md` (the npm section and the move from a container), `THIRD-PARTY-NOTICES.md` (keep the strings its test pins), `SECURITY.md` (one paragraph: on this path the bind address in code is the whole control) and `README.md`. It writes from the frozen surface and the status shape.

Shared files that only one part edits: `package.json` and its lockfile (C), `src/index.ts` (A), `src/db/migrate.ts` (B) and `src/local/seams.ts` (nobody after the seam commit; a change is a new decision). `CLAUDE.md`, `docs/PROGRESS.md` and `docs/BACKLOG.md` belong to whoever merges.

The frozen command surface: `postern [start|stop|restart|status [--json]|run|autostart on|off|backup [--out <file>|--stdout] [--env]|restore <file>|version] [--home <dir>]`. The default ports are 8787 for the Console and 8788 for the agent edge. `status` exits 0 when running and 3 when not. A refusal made before anything changed exits 2.

```ts
// src/local/seams.ts: frozen for the parallel build of install-with-one-command.
import type pg from "pg";

/** Every path of one install, absolute. From --home, else POSTERN_HOME, else ~/.postern. Never the working folder. */
export interface PosternHome {
  readonly root: string;
  readonly settingsFile: string;
  readonly vaultKeyFile: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly logDir: string;
  readonly backupDir: string;
}

export interface Settings {
  /** The allow-listed pairs of settings.env. Never read from the shell's environment. */
  readonly values: Readonly<Record<string, string>>;
  /** DATABASE_URL from settings.env: the person's own Postgres. Null: the bundled one. */
  readonly databaseUrl: string | null;
}

/** A connection to an install's database for a maintenance command. */
export interface MaintenanceStore {
  readonly kind: "bundled" | "own";
  /** A new client on the install's database. The caller ends it. */
  connect(): Promise<pg.Client>;
  /** Releases the install lock; stops the bundled server if this store started it. Idempotent. */
  close(): Promise<void>;
}

export interface FreshStore extends MaintenanceStore {
  /** Makes the staging data folder the install's data folder. Before this, a failure leaves the home as it was. */
  commit(): Promise<void>;
}

/** Implemented by part A. */
export interface LocalRuntime {
  resolveHome(opts?: { home?: string }): PosternHome;
  readSettings(home: PosternHome): Settings;
  /** Works whether or not Postern runs; when it does not, starts the bundled server for the call and holds the lock. */
  openForBackup(home: PosternHome): Promise<MaintenanceStore>;
  /** An empty bundled database in a staging folder. Refuses while Postern runs, when a data folder exists, or for an own Postgres. */
  createFreshForRestore(home: PosternHome): Promise<FreshStore>;
}

export interface BackupResult {
  readonly file: string;
  readonly bytes: number;
  readonly tables: number;
  readonly rows: number;
  readonly holdsVaultKey: boolean;
}

export interface RestoreResult {
  readonly tables: number;
  readonly rows: number;
  readonly backupMigrationHead: string;
}

/** Implemented by part B in src/local/backup/index.ts. `home: null` with `fromEnvironment: true` is the image's use, inside the container. */
export type RunBackup = (
  rt: LocalRuntime,
  opts: { home: PosternHome | null; out: string | "-"; fromEnvironment: boolean },
) => Promise<BackupResult>;
export type RunRestore = (rt: LocalRuntime, opts: { home: PosternHome; file: string }) => Promise<RestoreResult>;

/** What `postern status --json` prints. Read by the release proof and by the agent contract. */
export interface StatusReport {
  readonly running: boolean;
  readonly pid: number | null;
  /** The installed package's version. */
  readonly version: string;
  /** The version of the running process, when it differs after an update. */
  readonly runningVersion: string | null;
  /** For example "http://localhost:8787". */
  readonly console: string | null;
  /** For example "http://127.0.0.1:8788/mcp". */
  readonly agent: string | null;
  readonly home: string;
  /** The data folder of the bundled database; null for an own Postgres. */
  readonly data: string | null;
  readonly database: "bundled" | "own";
  /** True when /healthz answered ok; null when not running. */
  readonly healthy: boolean | null;
  readonly autostart: "on" | "off" | "broken";
}
```

## 6. Open choices for the owner

There is no choice that makes a person pay a third party, and none without a defensible default. One point needs the owner's reading of the plan, because the plan is in tension with itself. It is the first item in section 7. My default is the linger handling in section 2.

## 7. What the plan got wrong, and risks it missed

- **Acceptance 9 and 18 conflict on Linux.** "Keeps running after the person logs out" needs systemd's linger, which is a file under `/var/lib/systemd/linger/`, outside the home folder. Over SSH, turning it on usually needs an administrator. The plan should allow it as the one other change, made only by the person's command and undone by `autostart off`.
- **Acceptance 22 asks for the recorded container run in this note.** By the lead's instruction it moves to the build: the release proof makes the run and records it.
- **The evidence page names `libintl` in the macOS package.** The pinned build has none; only `libiconv` is LGPL.
- **The server takes the machine's time zone.** In a zone with daylight saving, the same SQL gives a different answer than in the image (probe 1). The bundled server runs on UTC.
- **The full dependency tree can silently fail to ship.** The shrinkwrap is not packed when `files` is set, and a global install ignores the lockfile (probe 2). A test pins both the field and the packed tarball.
- **The wrapper package does not pin.** Its platform dependencies are caret ranges. This is the reason the design uses the platform packages directly.
- **Homebrew's `process.execPath` is versioned,** and a login entry built on it dies at the next Node upgrade (probe 5).
- **The bundled cluster uses ICU, and the platforms carry different ICU versions** (60 on Linux, 68 on macOS). A later pin that changes the ICU major changes the collation version of an existing data folder, and Postgres then warns. Such a pin move needs a tested reindex step in its release. Moves between machines go through the logical backup, which is not affected.
- **The gateway's ports.** The REST edge keeps running without its port when the port is taken, and the agent edge crashes. The command checks both ports before it starts.
- **The code's default database address** is a known password on `localhost:5432`. The command always sets the address and never reads it from the shell.
- **macOS on an Intel chip is still unproven.** Its files are identical to the arm64 package. The proof needs an Intel macOS runner; the runner label is to be checked when the workflow is written.

## 8. Changed during the build

The sections above are the note as it was written before the build. The build and its reviews changed these points. Where this section and an earlier one differ, this section is what the code does.

- **No shrinkwrap; the regular dependencies are bundled.** npm 12 reads no `npm-shrinkwrap.json`, also not inside a dependency's tarball, and npm 11 installed development packages into a folder install. The tarball now carries its regular dependencies (`bundleDependencies`), installed for the pack in a clean folder with no install scripts, and the release compares every bundled file with the registry tarball that the lockfile's hash stands for. The four database packages are not bundled; they stay exact optional pins. A pack is made only by `npm run pack:release`.
- **A restore rebuilds exactly the migrations that the backup had,** not every migration up to its newest. A later package that fills a reserved number would otherwise refuse every older backup. The start after the restore applies the rest, as an upgrade in place does.
- **One snapshot was not enough for a consistent backup.** A `truncate` committed under the snapshot makes a table look empty. The backup also holds the migrator's lock in shared mode and a read lock on every table, with a bound on the server, so a stuck backup loses its locks.
- **A backup and a restore can be interrupted.** A signal cleans up fully. The next run removes stale staging folders of its own naming. The vault key is the last entry of the archive.
- **The archive is treated as hostile on restore.** Every string from it is sanitized before it is printed; the table set and the free disk space are checked before anything is staged; the result says what the restored install now holds and that a restored file becomes the whole install.
- **`backup --env` is for a container install only.** It reads the database address and the key from the process's own configuration, so it runs only when `POSTERN_INSTALL=image` is set; the move from a container install sets it on the one-off container. The move stops the gateway first and makes the backup under a tight umask.
- **The shell's environment is an allow-list.** Only what a process needs to run is inherited. `NODE_OPTIONS` is refused by the foreground form. Proxy variables are not passed on; neither install routes provider calls through a proxy today.
- **The home is known by its real path.** A home under a folder that another user owns or that others can write is refused. The lock belongs to a location, not to a spelling, and a lock is taken over only under an exclusive takeover file. A database server whose parent is a live supervisor is never treated as a left-over.
- **A dead database is brought back by one loop,** which waits until the old server's processes have let go of its shared memory. Three failed tries end in a loud stop that leaves nothing running.
- **Start at login.** One login entry per home. Under the service manager a refusal exits 0 and `status` shows the reason, so that it does not loop, and a stop that the person asked for is not undone. The unit is written by systemd's own quoting rules: `WorkingDirectory=` takes no quotes.
- **The port check covers both loopback families,** because the printed Console address uses the name `localhost`.
- **npm only.** The owner decided, after the parts were joined, that no new container image is published. The release publishes the npm package alone, under one protected environment, `release`. It does not overwrite: a rerun finishes a release that stopped half way. `latest` moves only on a pushed tag that is not a prerelease. The owner's settings are in `docs/runbooks/releasing.md`. The move from a container install runs the new backup command through `npx` in a one-off container of the old image, and the release proof runs it against the last published image.
- **A fault in the sync code that the fast local database exposed.** A sweep's fence and the rows' stamps were two readings of the JavaScript clock. With no network between the gateway and the database, a row of the previous run could share a millisecond with the next run's fence and then stayed in the cache until a later sweep. Both now come from one sequence in `src/sync/fence.ts`. A row that a run saw was never at risk.

Known and left for later: an integrity check of the database programs at the first start; pinning the image's base by digest; two comparisons that can be off by one millisecond in `src/core/freshness.ts` and `src/changes/position.ts`; a proxy for provider calls.
