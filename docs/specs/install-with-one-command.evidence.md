<!-- SPDX-License-Identifier: Apache-2.0 -->

# Install with one command: what was measured

The evidence behind `install-with-one-command.md` and ADR 0048. Measured on 26 December 2026 on an Apple-silicon Mac (Node 23) and in throwaway Debian containers (Node 22; arm64 native, x64 emulated). The test scripts were throwaway. Every number here can be repeated with the packages named.

A result here is a fact about that day and those versions. Check again before you rely on one.

## Real Postgres from an npm package

Package `embedded-postgres` (MIT) with one platform package per system, `@embedded-postgres/<platform>`. Tested: `16.16.0-beta.19` and `18.7.0-beta.19`. Platform packages exist for macOS (arm64, x64), Linux (x64, arm64, arm, ia32, ppc64) and Windows (x64).

| Check | macOS arm64 | Linux (glibc) |
|---|---|---|
| All 27 files of `db/migrations/`, applied in order | pass on 16.16 and 18.7; 35 tables | pass on 16.16 |
| First run, which creates the data folder | about 3 s | 0.64 s |
| Start on existing data | 0.03 s | 0.016 s |
| Clean stop | under 0.1 s | 0.17 s |
| Advisory lock held by one connection refuses a second | yes | yes |
| `for update skip locked`, a plpgsql trigger, jsonb | pass | pass |
| A second process on the same database | pass | pass |
| 2,000 indexed reads on one connection | 0.043 ms each | 0.065 ms each |
| Insert 20,000 rows with jsonb | about 40 ms | 47 ms |
| Memory when idle, summed over the server's processes | about 42 MB | about 100 MB |
| Empty data folder | 70 MB, mode 700 | 70 MB, mode 700 |
| Socket only, no TCP listener | works | works |
| Hard kill of the database server | the next start recovers by itself; data kept | the same |
| Hard kill of the Node parent | see "Traps", 3 | the same |
| Install folder not writable by the user | not tested | works, once the library links exist |

Sizes: macOS about 119 MB to download and about 300 MB on disk; Linux about 23 MB and about 58 MB. The macOS package more than doubled in October 2026, when it began to ship copies of libraries in place of links.

What the platform packages hold: the programs `postgres`, `initdb` and `pg_ctl`, and their libraries. They do not hold `pg_dump`, `pg_restore`, `pg_upgrade` or `psql`.

Where the binaries come from: the Linux ones are built from the Postgres source by the project `zonkyio/embedded-postgres-binaries` (Apache-2.0) in an old Ubuntu image, and bundle ICU 60 and OpenSSL 1.1.1. The macOS ones are a repackaged vendor build: universal (x86_64 and arm64), signed, with the hardened runtime. They need macOS 12 for Postgres 16 and macOS 13 for Postgres 18. The Linux ones reference glibc 2.25 at most, so Node 22 (glibc 2.28) sets the floor.

## Traps, each one seen

1. **A package manager that runs no install scripts.** The Linux platform package makes 14 library links in a `postinstall` script. npm 12 does not run the scripts of dependencies unless the person allows each one, also for `npx` and for a global install, and a package cannot allow its own. Without the links `postgres` fails with a missing library. Node 22, 24 and 26 ship npm 10 or 11; npm 12 exists and people install it. Tested way out: make the links in a folder the user owns at start, point the loader at that folder, and run the programs directly. The wrapper's own repair option needs a writable install folder. The macOS package needs no links since October 2026.
2. **The encoding.** On a Linux with no language setting, the data folder is created as `SQL_ASCII`. Then `length()` counts bytes, `upper()` leaves accented letters alone, and a jsonb text with a `\u` escape is refused. UTF8 must be asked for when the data folder is created. On Postgres 16 the `builtin` locale provider does not exist; the ICU provider and `C.UTF-8` do.
3. **A database server that outlives its parent.** After a hard kill of the Node process, an uncaught error, or `process.exit()`, the server keeps running. A new start through the wrapper then fails, and the error it rejects with is empty. A client can still connect to the left-over server, and the shipped `pg_ctl stop` stops it. Another project was caught by the reverse case: after a reboot the stale lock file named a process id that now belonged to another program, and its start code believed the database was running.
4. **A database server that dies alone.** The parent is not told. With the wrapper, a later stop waits for its full timeout.
5. **The root user.** Postgres refuses to run as root. The wrapper's helper for this creates a system user and group, and fails when the application lives under a folder that user cannot enter. Running the whole Node process as a normal user works. A user id with no entry in the user database crashes the wrapper when it is constructed.
6. **musl.** On Alpine the install succeeds, because npm does not check the C library, and the start fails with "not found". With the `gcompat` package installed it works.
7. **The wrapper's defaults.** It listens on TCP on the loopback address and also makes a socket in `/tmp` with mode 777. The default user is `postgres` with the password `password`, sent in clear. It writes the password to a temporary file with default permissions while it creates the data folder. Its exit hook cannot be turned off. The wrapper is about 400 lines over `spawn`.
8. **Versions.** Every version has the label `-beta.N`. A range such as `^18.1.0-beta.16` therefore never moves to 18.2. Pin an exact version and move it on purpose.
9. **Other projects' reports** (not reproduced here): on a Linux server, systemd's `RemoveIPC` removes the database's shared memory when the user logs out; a full disk stops the server with no recovery; a socket path longer than 107 bytes is refused; ARM64 systems with 16 KB memory pages need Postgres 18.4 or later.

## Not confirmed

- The licence of two vendor extras inside the macOS package (`system_stats`, `plugin_debugger`). The package also holds an LGPL library (`libiconv`), linked dynamically inside the Postgres program. The design note settled this point for the pinned version: one extra is under the PostgreSQL Licence, the other under Artistic-2.0, and Postern copies none of these files.
- macOS on an Intel chip, and Linux x64 on real hardware.
- Whether the macOS binaries are notarized. They ran without a prompt when installed by npm.

A second source of binaries exists if the first one fails a check: `theseus-rs/postgresql-binaries`. Built from source with provenance and a parts list, Postgres licence, smaller (macOS about 89 MB). It is not an npm package, and it needs macOS 15 or glibc 2.36.

## PGlite

`@electric-sql/pglite` 0.6.4 with `pglite-socket` 0.3.5, on Postgres 19.0.

| Check | Result |
|---|---|
| All 27 migration files | applied |
| A plpgsql trigger; 2,000 reads in process | pass; 0.040 ms each |
| Two connections, default setting | the second is reset |
| Two connections, five allowed | both connect, to one session |
| Advisory lock held by A refuses B | no: B is given the lock too |
| B reads while A is in a transaction | no answer in 4 s |
| A second process opens the same data folder | it is not refused |
| A second process writes 1,000 rows | 110 were lost, with no error, in both processes' later view |
| Restart after a run with a second process | one data folder of four never started again |
| Memory of the one process | 420 to 810 MB |

The start parameters include `-F`, which turns `fsync` off. The project's own text says "alpha" and "single user/connection".

## SQLite: what a port would touch

Read from the code at commit `cbab18c`.

- About 60 production files use the database: 511 query calls, about 370 statements, and three generators of SQL (the read builder, the batch upsert, the change triggers).
- The record of changes (ADR 0042) orders its entries by Postgres transaction id and reads with snapshots: 41 lines in 11 files, 5 columns of type `xid8`.
- The change triggers are generated plpgsql.
- 12 advisory locks, 14 `for update`, 53 `= any()`, 42 array casts, 19 jsonb columns, 5 writes inside a `with`.
- 85 database test files with about 1,150 cases; 44 of the files test Postgres behaviour directly.
- The migration files are frozen by checksum, so a SQLite schema would be a second series.

## How other tools that install with one command get a database

| Tool | Database without Docker |
|---|---|
| A workflow automation server (through its 2.x line) | SQLite in the home folder; its 3.x line ships as a container only |
| Two content systems, a budgeting server, a home automation hub, a backend in one executable | SQLite |
| An agent orchestration tool started with `npx` | real Postgres through `embedded-postgres`, data in the home folder, with its own patch of the wrapper and its own backup code |
| A developer portal's command line | real Postgres through `embedded-postgres` |
| A hosted database vendor's command line | Docker by default; a native mode that downloads Postgres archives is experimental |
| An ORM's local database | PGlite, described as for development |
| A commerce framework | the person installs Postgres |

## Facts about the code that the plan rests on

- `package.json` is `private`, has no `bin` and no `files`; a test pins `private: true` (`src/packaging.release.test.ts`). `npm start` needs a development dependency.
- The default database address assumes a separate server that already runs (`src/config.ts:16`). The code never creates a database or a role.
- The vault key path is relative to the working folder (`src/config.ts:20`). With stored credentials and another working folder, the start is refused; with an empty vault a new key is made silently in each folder.
- The agent port is off unless `MCP_HTTP_PORT` is set (`src/index.ts:184`). The compose file sets it.
- The server reads only the environment. There is no settings file.
- The Console and the migration files are found relative to the module, not the working folder (`src/rest/index.ts:144`, `src/db/migrate.ts:28`).
- The REST edge listens on `127.0.0.1` by default (`src/bootstrap.ts:102`); the image overrides this inside the container.
- One gateway process holds the database in a normal install. A second full process would also start the poll scheduler, which has no lock across processes (`src/sync/scheduler.ts:198`), and the HTTP edge has no handler for a port that is taken (`src/mcp/http.ts:786`).
- The backup runbook needs Docker at every step (`docs/runbooks/backup-restore.md`). The export (`src/core/export.ts`) holds no credentials, grants or keys and has no import.
- The release workflow publishes the image only (`.github/workflows/release-image.yml`).
- `scripts/test-db.sh` gets its throwaway Postgres from Docker. The suite itself needs only a database whose name ends in `_test`.
