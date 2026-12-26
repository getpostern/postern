<!-- SPDX-License-Identifier: Apache-2.0 -->

# Install with one command

## The problem

To run Postern a person must have Docker, fetch a compose file, write a settings file with a database password, and start two containers. Each step is a place to stop. The people this project is for run their own agent on a Mac or a Linux machine. They have Node. Many of them do not run Docker, and on a Mac Docker is a second product to install and keep running.

An agent that sets Postern up for its person has the same steps, and a longer list of things that can be wrong before the first answer.

The gateway is plain JavaScript and starts with one `node` command. What stands between that and "one command" is everything the containers do today without saying so: they bring the database, create it, give the vault key a place that survives, pass the settings, start at boot, and are the unit of backup.

## Evidence

Measured and read on 26 December 2026. The numbers and the file references are in `install-with-one-command.evidence.md`. Confirm the code facts there before you change anything.

1. The package cannot be installed from npm today: it is `private`, has no command, and `npm start` needs a development dependency.
2. The gateway never creates its database. The compose file's Postgres image does.
3. The vault key lives at a path relative to the working folder. A start from another folder either refuses to start (credentials stored) or makes a second key without a word (empty vault).
4. The agent port is off unless a setting turns it on. The compose file turns it on.
5. Settings are read from the environment only. A program that the system starts at login does not get the person's shell environment.
6. Backup and restore need Docker at every step.
7. Real Postgres, installed as an npm dependency, started in 0.03 s on existing data, applied every migration file, held its locks, survived a hard kill, and ran with no network listener, on macOS and on Linux. ADR 0048 chose it. Its traps are real and are listed below.

## Who has this problem

Everyone who would run Postern beside their own agent and does not run Docker, and every agent that installs software for its person. On a Mac that is most people.

## Acceptance

A person or an agent starts from a machine with a supported Node and nothing else.

**The first start**

1. **One command ends with Postern running.** It needs no Docker, no settings file, no password to invent and no second command. It says where the Console is and where an agent connects. The time the first start takes is said while it runs, not after.
2. **The agent address works after that one command,** as `docs/SETUP.md` describes it for the image.
3. **The Console in the package is the one built from the same commit,** and it is served from wherever the package was installed.
4. **A start from any working folder is the same install.** The same data, the same vault key, the same settings. A start from a second folder never makes a second vault key or a second database. A test must fail if the key or the data is resolved against the working folder again.

**The life of the process**

5. **Stop leaves nothing running.** After a stop there is no gateway and no database process of this install.
6. **A second start does not become a second server.** While one Postern runs on a home folder, another start on the same folder says so and changes nothing. There are never two database servers on one data folder, and never two gateways polling the same sources.
7. **After a hard kill of the gateway, the next start works with no help from the person,** whatever became of the database process. After a hard kill of the database, the gateway does not go on answering as healthy: it brings the database back or it stops loudly. After a reboot that left a stale lock file whose process id now belongs to another program, the start still works.
8. **Status tells the truth, in a form an agent can read without parsing a sentence:** running or not, the version, the addresses, where the data is.
9. **It can start at login and survive a reboot,** on macOS and on Linux, and that can be undone with one command. On a Linux server it keeps running after the person logs out, once the system's setting for that is on (acceptance 18).
10. **An update keeps the data.** A newer package on an existing home folder starts, applies its migrations as today, and keeps every credential readable. A start on a data folder of another Postgres major refuses with a clear message and does not touch the folder.

**The home folder and the trust boundary**

11. **Only the person's user can read the home folder,** the vault key and the settings. A different user on the same machine cannot read those files and cannot connect to the database. This is about the files and the database. It is not a promise about the Console port: any user of the machine can reach a loopback port, and the admin routes have no sign-in of their own. That is the trust boundary of `SECURITY.md`, the same as for the image, and the documentation says it.
12. **The database that Postern started listens on no network address,** also not on the loopback address. Its credentials are not a known default.
13. **The Console and admin routes listen on this machine only,** as `SECURITY.md` states. On this path there is no container between the port and the network. A test must fail if the default bind address becomes anything else.
14. **Every setting that the image takes from its settings file can be set on this path in one documented place** that also holds for a start at login. The place can hold a provider's secret, so only the person's user can read it.
15. **A person's own Postgres still works.** With a database address given, Postern starts no database and behaves as it does today.

**What the install may not need**

16. **It works when the package manager ran no install script of any dependency,** on macOS and on Linux.
17. **It works when the installed files cannot be written by the user who runs them,** as after a global install by an administrator.
18. **It changes nothing on the machine outside the home folder and the one login entry of acceptance 9.** It creates no user and no group. One exception, on a Linux server: to keep running after logout, the system must be told to keep the user's services (systemd's "linger"), and that is a file outside the home folder. The person's own command to start at login may turn it on where the system allows it, says that it did, and its undo turns off only what it turned on. Where an administrator is needed, the command prints the one line to run and says what happens without it.
19. **Where it cannot work, it says so before it changes anything, and names what does work:** as the root user on Linux, on a system with another C library, on a system for which no database programs exist, on an unsupported Node. An example that must still fail: a start as root must end with that message and with no data folder created.

**Backup, restore, and moving**

20. **A person can make a backup and restore it on another machine with documented commands** that need no Docker and no program that is not in the package. The other machine may be another supported system or chip: a person moves from a laptop to a small server. The backup holds the vault key and says that it is a secret. After a restore every stored credential opens. An example that must still fail: a restore with the wrong vault key is refused loudly, as today.
21. **A backup taken while Postern runs is either consistent or refused.** It is never silently torn.
22. **A person with a container install can move to this one** and keep their data, their credentials, their agent keys and their wake-up requests. The path is documented, and the release proof runs it from a throwaway container install. It is a path, not a product: no tool is required by this plan.

**The release**

23. **One tag publishes both.** The package's version equals the tag. The package is published with provenance from the release workflow. If the proof of either way fails, neither is published.
24. **The proof is an install of the packed package, not of the checkout:** into an empty folder, on macOS and on Linux, on each supported Node line; start, read the Console, mint an agent key, make one agent call, stop, start again with the data kept, kill hard, start again. Once with install scripts off.
25. **The database test suite passes against the database programs that the package ships.**
26. **The packed package holds what it needs and nothing private.** The Console, the migration files, the notices of third-party code. No test fixture, no plan, no local file. The repository's scrub check passes on the packed files.
27. **The image install is unchanged.** Every test that pins the image's behaviour still passes, unedited or edited only where this plan makes its old claim false, and each such edit is listed in the design note.

**The words**

28. **`docs/SETUP.md` and `setup-with-your-agent.md` lead with the one command** and keep the image as the second way. The agent's contract says how to install, how to know that it worked, and how to read the status. The download size is said before the person starts.
29. **`THIRD-PARTY-NOTICES.md` records the database programs and what they bundle,** with their licences.

## Changed by the owner during the build: npm only

Decided on 26 December 2026, after the parts were built and joined: **Postern is installed with npm only. No new container image is published; version 0.1.4 is the last.** There is one release for all of this work. The acceptances above were written for two ways to install. These change:

- **Acceptance 22** (moving from a container install). The move needs no new image. The last published image holds Node and `npx`, so the new backup command runs in a one-off container of that old image, which already has the database address and the vault key volume. The release proof runs this move against the published 0.1.4 image, whose schema is ten migrations behind, and checks that the restored install migrates forward and that a stored credential opens.
- **Acceptance 23** (one tag publishes both). One tag publishes the npm package. No job of the release pushes an image, and a test fails if one is added.
- **Acceptance 27** (the image install is unchanged). It falls away. The Dockerfile and the compose files stay in the repository for the people who still run the old image and for the contributors' test database; each says at its top that the image is no longer published and where the install is described. Removing them, and moving the contributors' database to the bundled programs, is later work.
- **Acceptance 28** (the words). The documentation describes the npm install as the way to run Postern, and has one section for moving from the container install.
- **Acceptance 2 and 14** read "as for the image" and "that the image takes": they mean the settings and the agent address that the container install had.

## Constraints that bind

- **ADR 0048.** Real Postgres, the same major as the image, pinned exactly. No imitation of Postgres and no second engine.
- **The licence.** Apache-2.0: a GPL, AGPL or SSPL dependency is a violation. The licence of two extras in the macOS database package is not confirmed (evidence page). Settle it in the design note before the build. If it is not plainly permissive, stop and report.
- **The trust boundary in `SECURITY.md`.** Nothing in this plan adds a route, widens a bind address or adds a way to reach the admin side.
- **The vault key is the one thing that cannot be replaced** (ADR 0033). No path of this plan may overwrite a key, move it without the person's act, print it or put it in a log.
- **Migrations are frozen by checksum.** No merged migration file is edited.
- **Tests run only against a throwaway database** (ADR 0015). The guard in `vitest.globalSetup.ts` is not weakened to make a new way of running the suite pass.
- **No model on our side, no new cache tier, no derived data.** A command line and a process supervisor do not change what Postern is.
- **Everything is an adapter over core.** The command starts the same server. It is not a second implementation of anything the server does.
- **The repository is public.** No name of a real person, machine or network in code, tests, docs or commit messages.

## What this plan does not do

- Windows. A start there must end with a clear message.
- A menu bar or desktop application.
- A stdio command for agents. The agent address is the HTTP one. Do not make a later stdio proxy harder.
- A move to a newer Postgres major, and a move to another database. Both are later decisions.
- A tool that converts a container install. Acceptance 22 asks for a proven path in words.
- The documentation site and the website. They live in other repositories and are changed after this merges.
- A change to the image's own Postgres or compose file, except where a shared fact must stay true for both.

## Traps already paid for

Each one was seen in a test or in another project's reports. The evidence page has the detail.

- **npm 12 runs no install scripts of dependencies,** and a package cannot allow its own. The Linux database package makes its library links in one. Do not answer this with a sentence in the documentation.
- **A bare Linux creates the database as `SQL_ASCII`.** Then a jsonb text with a unicode escape is refused. The schema applies cleanly all the same, so only a test with real non-ASCII text can see it.
- **The database server outlives a parent that dies hard,** and also one that exits by an uncaught error. The wrapper's own start then fails with an empty error.
- **A stale lock file can name a live process that is not Postgres.**
- **The wrapper package's defaults are not acceptable here:** a TCP listener, a world-writable socket in `/tmp`, the password `password` sent in clear, a password file with default permissions, an exit hook that cannot be turned off, a helper that creates a system user. It is about 400 lines over `spawn`. Whether to use it, patch it or use only the platform packages is the builder's choice, with the reason in the design note.
- **`npx` runs from a cache that npm may clear.** A login entry that points into it will one day point at nothing.
- **A program started at login has no shell environment** and, on a Linux server, may lose its shared memory when the person logs out.
- **Only the server and its two control programs ship.** No dump, restore or upgrade program. A plan that reaches for one has to say where it comes from.
- **A Postgres data folder is not portable.** It belongs to one Postgres major, one system and one chip, and another project found that even the language setting of the machine that made it can stop it from starting elsewhere. A copy of the folder is a backup for the same machine only.
- **Optional platform packages are sometimes not installed** by other package managers. Missing database programs must read as that, not as a crash.
- **A second full gateway process would poll every source twice,** because the scheduler has no lock across processes, and would crash on the agent port that is taken.
- **A test that cannot fail is this project's signature defect.** For every new test, break what it guards and see it go red. A start-and-stop test that passes when the database never started proves nothing.
- **The proof must install the packed file.** A test that runs from the checkout sees files that the package does not ship.
- **Text that is the only control must be pinned by a test.** The image's documentation of its publish address is pinned that way today. On this path the control is code; where a sentence still carries safety, pin it.

## Provisional, to be probed first

These are the premises most likely to be wrong. The design note answers each one from a run, before the build.

1. That the gateway itself, unchanged in its SQL, runs its whole database suite on the shipped database programs.
2. That one Postgres 16 version of the database package exists and works for every platform of this plan, including the way out of the install-script trap on Linux.
3. That a backup and a restore can be made correct with only what the package ships.
4. That data can leave a container install in a form that this path can read with only what it ships.
5. That a login entry can be made to survive an update of the package.

If one of them fails, stop and report. A second blocker of the same kind means the requirement is wrong, not the code.

## How the work is done

One builder writes a design note first, `install-with-one-command.design.md`: the answers to the five probes, the shape it chose and why, the licence point, the list of existing tests whose claims change, and a split of the build into parts that can be built at the same time without touching the same files. The build starts after that note is read. A choice that would make a person pay a third party, or a choice with no clear default, is reported before it is built.

Review before merge: a correctness review and a security review (the home folder, the database's reachability, the bind address, the backup that holds a key, the release workflow that publishes).

## Owner's steps

Two things only the owner of the npm name and the repository can do: connect the npm package to the release workflow, and say when the first version is published. The build prepares both and does neither.
