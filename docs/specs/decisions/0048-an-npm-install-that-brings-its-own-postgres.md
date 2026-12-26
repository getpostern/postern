<!-- SPDX-License-Identifier: Apache-2.0 -->

# ADR 0048 — An npm install that brings its own Postgres

**Status:** Accepted · **Date:** 2026-12-26 · **Builds on:** ADR 0011 (backup and key rotation), ADR 0015 (tests run only on a throwaway database), ADR 0033 (the vault key and the fail-closed boot). **Keeps:** the invariant "Postgres IS the cache".

## Context

Postern installs today as two containers: the gateway and Postgres. A person needs Docker, a compose file and a settings file with a database password before the first start. The people this project is for run their own agent on a Mac or a Linux box. They all have Node. Many do not run Docker, and on a Mac Docker is a second product to install, license and keep running.

The gateway itself is plain JavaScript and starts with one `node` command. The one thing that is not in the npm world is the database. So the question of an install with one command is the question of where the database comes from.

Three answers were tested on 26 December 2026. The numbers are in `docs/specs/install-with-one-command.evidence.md`. The plan is `docs/specs/install-with-one-command.md`.

## Decision

1. **Postern is installed with npm.** The npm package is the one way that is published and proven at a release. The container image is no longer published: version 0.1.4 is the last. This was the owner's decision on 26 December 2026, after both ways had been built: one package and one path to prove at every release, for the people this project is for, who all have Node. A person who runs the container install can move to the npm install and keep everything; the release proves that move against the last published image.
2. **Postgres stays the only database.** The npm install brings real Postgres programs, built for the person's machine, as a dependency. It is the Postgres major that the container install ran, so the schema and the SQL did not change, and data moves from a container install without a conversion.
3. **A person may bring their own Postgres.** When a database address is given, Postern uses it and starts no database. This is what the gateway does today and it stays.
4. **Postern owns the life of a database that it started.** It creates it on the first start, starts it, watches it, and stops it. It never runs two database servers on one data folder, and it never creates a new database over an existing one.
5. **A database that Postern started is reachable only by the same user on the same machine.** It has no listener on the network, also not on the loopback address, and its password is never a known default.
6. **One home folder holds everything that must survive**: the database, the vault key and the settings. It is the same folder wherever the command is started from. Only the person's user can read it. The vault key is resolved inside it and never against the working folder.
7. **The install never needs an install script to work, and never changes the machine's users.** It works when the package manager runs no script of any dependency, and when the installed files cannot be written by the person who runs them.
8. **The database programs are an exact, pinned version**, and the published package carries the full tested tree of dependencies. A move to a newer Postgres major is a release of its own with a tested path for the data. It never happens through a version range.
9. **The trust boundary does not move.** The Console and the admin routes listen on this machine only, as `SECURITY.md` states. An npm install has no container to stand between the port and the network, so the bind address in the code is now the whole control for it.

## Rejected

- **PGlite (Postgres compiled to WebAssembly).** It serves one session. With more than one connection allowed, an advisory lock held by one connection was also given to a second, and a second connection got no answer while the first was in a transaction. A second process opened the same data folder without being refused, and 110 of the 1,000 rows it wrote were lost with no error. It starts with `fsync` off. Its makers describe it as alpha, for development, tests and the browser. Postern's locks guard a token refresh, the finance merge and the wake-up matcher; a database on which they do not hold is not an option.
- **SQLite.** It gives the smallest install, and most tools that install with one command use it. They were built on it from the first day. Here about 60 files and about 370 statements would be rewritten, the generated triggers too, and the record of changes (ADR 0042) is built on Postgres transaction ids and snapshots, for which SQLite has nothing: that part would need a new design. The gain is a smaller download. No person gets a new ability. The cost is several weeks and a second proof of the parts that were hardest to get right. Nothing in this decision blocks a later move, and a later ADR may make it.
- **The person installs Postgres first.** It is not one command, and it makes the person the keeper of a database server.
- **A system package manager as the main way.** No well-known project ships a Node server with its own Postgres that way, the database would be shared with the person's other work, and it covers one operating system.

## Consequences

- The download is large on a Mac (about 120 MB, about 300 MB on disk) and moderate on Linux (about 23 MB, about 58 MB on disk). The documentation says so before the person starts.
- The database programs come from a small project with one maintainer, and the Mac build is a repackaged vendor build. The pin, the lockfile and the release test are the controls. A second source of binaries exists and is named in the evidence page.
- The programs that ship are the server and the two that create and control it. The usual dump, restore and upgrade tools do not ship. Backup, restore and a move between Postgres majors therefore cannot be written around those tools on this path.
- Postgres does not run as the root user, and the binaries need the common C library of Linux. On those machines Postern says so and names what works: the person's own Postgres.
- The container files stay in the repository for now, for the people who still run the old image and for the contributors' test database. They are no longer a way to install, and they say so at their top. Removing them is later work.
