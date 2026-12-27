#!/usr/bin/env node
/* global process, URL */
// SPDX-License-Identifier: Apache-2.0
//
// THE RELEASE PROOF: install the PACKED package, not the checkout, and use it the way a person and an
// agent do. Acceptances 6-8, 11-14, 16, 17, 19, 20, 22 and 24 of docs/specs/install-with-one-command.md.
// It drives only the frozen command surface of the design note, section 5: `postern status --json`
// (the StatusReport of src/local/seams.ts) and the exit codes 0 (running), 3 (not running) and 2 (a
// refusal before anything changed). It never parses a sentence to decide anything.
//
// USAGE (every command takes --tgz, --work and, where Postern runs, --rest-port and --mcp-port)
//
//   prove.mjs all          --tgz F --work D --rest-port N --mcp-port M [--with-container]
//       Everything one machine can prove: the lifecycle from a folder install, from a global install
//       whose files are read-only, and from a folder install with install scripts off; with
//       --with-container also the move from the last published container image, 0.1.4 (needs Docker).
//   prove.mjs lifecycle    --tgz F --work D --rest-port N --mcp-port M [--global] [--read-only]
//                          [--ignore-scripts] [--npm <version>] [--label L]
//   prove.mjs root-refusal --tgz F --work D                       (Linux, run as root)
//   prove.mjs seed-backup  --tgz F --work D --rest-port N --mcp-port M --out <backup> --facts <json>
//   prove.mjs restore-check --tgz F --work D --rest-port N --mcp-port M --backup <file> --facts <json>
//   prove.mjs container-move --tgz F --work D --rest-port N --mcp-port M [--project <compose project>]
//                          [--image <old image> --compose-ref <git ref of its compose file>]
//       The move from a container install of an OLD image: by default the last published one, 0.1.4.
//
// --work must be absent or empty, and outside the checkout. Every home, install and log is made under
// it and left there for reading; nothing outside it is written except npm's own cache (and, for
// container-move, Docker's own state: the pulled old image, and containers that it removes). The command is
// run with HOME pointed at a folder under --work, POSTERN_HOME at a decoy, and a DATABASE_URL, REST_PORT
// and MCP_HTTP_PORT in its environment that would break the run if they were read; every home is given
// with --home, and its ports are set in its settings.env. The default ports 8787, 8788 and 18787 are
// refused: on a developer's machine they may belong to a live install.
//
// Prints one JSON object on stdout ({ ok, steps, ... }); progress goes to stderr. Exit 0 or 1.

import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import {
  ProofError,
  alive,
  check,
  http,
  lanAddress,
  modeOf,
  octal,
  parseArgs,
  processes,
  randomHex,
  run,
  say,
  sha256,
  sha256File,
  sleep,
  tcpProbe,
  waitFor,
} from "./lib.mjs";
import { startRegistry } from "./registry.mjs";
import { callTool, connectionIds, mintAgent, proveAgentReads, seedHealth } from "./gateway.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REFUSED_PORTS = new Set([8787, 8788, 18787, 5432, 55432]);
const EXIT = { running: 0, notRunning: 3, refused: 2 };

// ── the record of what was proven ──────────────────────────────────────────────────────────────────

const steps = [];
async function step(name, fn, { record = true } = {}) {
  const t0 = Date.now();
  say(`${name} …`);
  try {
    const detail = await fn();
    steps.push({ name, ok: true, ms: Date.now() - t0, ...(detail && record ? { detail } : {}) });
    say(`${name}: ok (${Date.now() - t0} ms)`);
    return detail;
  } catch (e) {
    steps.push({ name, ok: false, ms: Date.now() - t0, error: e.message });
    throw e;
  }
}

// ── the work folder and the environment the command runs in ───────────────────────────────────────

function prepareWork(dir) {
  check(dir, "--work is required");
  const work = path.resolve(dir);
  if (existsSync(work)) check(readdirSync(work).length === 0, `--work ${work} is not empty`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  chmodSync(work, 0o700);
  const real = realpathSync(work);
  const repo = realpathSync(REPO_ROOT);
  check(!(real + path.sep).startsWith(repo + path.sep), `--work must be outside the checkout (${repo})`);
  return real;
}

function ports(a) {
  const rest = Number(a["rest-port"]);
  const mcp = Number(a["mcp-port"]);
  for (const [name, p] of [
    ["--rest-port", rest],
    ["--mcp-port", mcp],
  ]) {
    check(Number.isInteger(p) && p > 1024 && p < 65536, `${name} must be a port above 1024`);
    check(
      !REFUSED_PORTS.has(p),
      `${name} ${p} is refused: on a developer's machine it may be a live install`,
    );
  }
  check(rest !== mcp, "--rest-port and --mcp-port must differ");
  return { rest, mcp };
}

function makeCtx(a, { needPorts = true } = {}) {
  const work = prepareWork(a.work);
  check(a.tgz && existsSync(a.tgz), `--tgz ${a.tgz} is not a file`);
  const ctx = {
    work,
    tgz: path.resolve(a.tgz),
    ports: needPorts ? ports(a) : null,
    version: JSON.parse(
      execFileSync("tar", ["-xzOf", path.resolve(a.tgz), "package/package.json"], { encoding: "utf8" }),
    ).version,
    fakeHome: path.join(work, "user-home"),
    decoyHome: path.join(work, "decoy-postern-home"),
    cwds: [path.join(work, "cwd-one"), path.join(work, "cwd-two")],
    calls: 0,
    homes: new Set(),
    readOnly: [],
    registry: null,
  };
  ctx.bundle = bundleOf(ctx.tgz, work);
  active = ctx;
  for (const d of [ctx.fakeHome, ...ctx.cwds]) mkdirSync(d, { recursive: true, mode: 0o700 });
  return ctx;
}

/** The environment of every `postern` call: settings that would break the run if they were read. */
function posternEnv(ctx) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(PG|PCI_|POSTGRES_)/.test(k)) delete env[k];
  return {
    ...env,
    HOME: ctx.fakeHome,
    POSTERN_HOME: ctx.decoyHome,
    DATABASE_URL: "postgres://decoy:decoy@127.0.0.1:9/decoy_db",
    REST_PORT: "9",
    MCP_HTTP_PORT: "9",
    REST_HOST: "0.0.0.0",
    MCP_HTTP_HOST: "0.0.0.0",
  };
}

// ── install ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Installs postern@<version> from the one-package registry (registry.mjs says why not from the path).
 * `global`: `npm install -g --prefix <dir>`; otherwise into an empty folder of its own.
 */
async function install(
  ctx,
  { label, global = false, ignoreScripts = false, npmVersion = null, readOnly = false },
) {
  ctx.registry ??= await startRegistry(ctx.tgz);
  const dir = path.join(ctx.work, `install-${label}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const npmrc = path.join(ctx.work, "empty.npmrc");
  if (!existsSync(npmrc)) writeFileSync(npmrc, "");
  const [cmd, pre] = npmVersion ? ["npx", ["-y", `npm@${npmVersion}`]] : ["npm", []];
  const common = [
    // npm sends the requests of every other package to this registry too, as resolved URLs of the
    // public registry are rewritten to the configured one; registry.mjs sends them on. (npm 12 refuses
    // a tarball URL of another host than the configured registry: EALLOWREMOTE.)
    "--registry",
    ctx.registry.url,
    "--userconfig",
    npmrc,
    "--no-audit",
    "--no-fund",
    "--loglevel=warn",
    ...(ignoreScripts ? ["--ignore-scripts"] : []),
  ];
  let bin, pkgDir, args;
  if (global) {
    args = ["install", "-g", "--prefix", dir, ...common, `postern@${ctx.version}`];
    bin = path.join(dir, "bin", "postern");
    pkgDir = path.join(dir, "lib", "node_modules", "postern");
  } else {
    // An empty folder of its own; the package.json makes it the project root, so npm does not climb
    // to a project above it.
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "proof-app", private: true }) + "\n",
    );
    args = ["install", ...common, `postern@${ctx.version}`];
    bin = path.join(dir, "node_modules", ".bin", "postern");
    pkgDir = path.join(dir, "node_modules", "postern");
  }
  const t0 = Date.now();
  const r = await run(cmd, [...pre, ...args], { cwd: dir, timeoutMs: 20 * 60_000 });
  check(r.code === 0, `npm install exited ${r.code}: ${r.stderr.slice(-800)}`);
  check(existsSync(bin), `the install made no postern command at ${bin}`);
  const npmUsed = (await run(cmd, [...pre, "--version"], { cwd: dir })).stdout.trim();
  const tree = proveTree(ctx, pkgDir, global ? null : dir);
  let linksMissing = null;
  if (ignoreScripts || Number(npmUsed.split(".")[0]) >= 12) {
    linksMissing = proveNoInstallScriptRan(tree.platformDir);
    if (linksMissing === 0) {
      say(
        "this system's database package needs no links: a run with scripts off proves here no more than a run",
      );
      say(
        "with them. Acceptance 16 is proven by the Linux runs, whose package makes 14 links in its script.",
      );
    }
  }
  if (readOnly) {
    execFileSync("chmod", ["-R", "a-w", pkgDir]);
    ctx.readOnly.push(pkgDir);
    let writable = true;
    try {
      writeFileSync(path.join(pkgDir, "probe-write"), "x");
    } catch {
      writable = false;
    }
    check(!writable, `the installed files at ${pkgDir} are still writable`);
  }
  return {
    bin,
    pkgDir,
    dir,
    global,
    npm: npmUsed,
    seconds: Math.round((Date.now() - t0) / 1000),
    tree,
    linksMissing,
  };
}

/** The packages under `base`/node_modules, as "node_modules/a", "node_modules/a/node_modules/@s/b", … */
function packageRoots(base, prefix = "node_modules") {
  const dir = path.join(base, prefix);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const names = name.startsWith("@")
      ? readdirSync(path.join(dir, name)).map((n) => `${name}/${n}`)
      : [name];
    for (const n of names) {
      const key = `${prefix}/${n}`;
      if (!existsSync(path.join(base, key, "package.json"))) continue;
      out.push(key, ...packageRoots(base, `${key}/node_modules`));
    }
  }
  return out;
}

/** The bundle the packed file carries: package folder -> version, read from the tarball itself. */
function bundleOf(tgz, work) {
  const dir = path.join(work, "tarball");
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", dir]);
  const root = path.join(dir, "package");
  return new Map(
    packageRoots(root).map((k) => [
      k,
      JSON.parse(readFileSync(path.join(root, k, "package.json"), "utf8")).version,
    ]),
  );
}

/**
 * The installed tree is the tested one: every package the tarball bundles, at its version, and nothing
 * else but the one database package of this system. npm 12 resolves afresh whatever it is not given,
 * so an extra or a newer package here means the install did not take the bundle.
 */
function proveTree(ctx, pkgDir, projectRoot) {
  check(ctx.bundle.size > 10, `the tarball bundles ${ctx.bundle.size} packages`); // guard
  for (const [key, version] of ctx.bundle) {
    const at = path.join(pkgDir, key, "package.json");
    const v = existsSync(at) ? JSON.parse(readFileSync(at, "utf8")).version : "nothing";
    check(v === version, `${key} is installed at ${v}; the tarball bundles ${version}`);
  }
  const platform = `node_modules/@embedded-postgres/${process.platform}-${process.arch}`;
  const extra = packageRoots(pkgDir).filter((k) => !ctx.bundle.has(k) && k !== platform);
  check(extra.length === 0, `installed beside the bundle: ${extra.slice(0, 5).join(", ")}`);
  if (projectRoot) {
    const top = packageRoots(projectRoot).filter((k) => !k.startsWith("node_modules/postern/"));
    const unexpected = top.filter((k) => k !== "node_modules/postern" && k !== platform);
    check(
      unexpected.length === 0,
      `installed into the folder beside postern: ${unexpected.slice(0, 5).join(", ")}`,
    );
  }
  const at = [pkgDir, projectRoot]
    .filter(Boolean)
    .map((b) => path.join(b, platform))
    .filter((d) => existsSync(d));
  check(at.length === 1, `the database package of this system is installed ${at.length} times`);
  const others = [pkgDir, projectRoot]
    .filter(Boolean)
    .flatMap((b) => packageRoots(b))
    .filter((k) => k.includes("@embedded-postgres/") && !k.endsWith(platform));
  check(others.length === 0, `database packages of other systems were installed: ${others.join(", ")}`);
  return { bundled: ctx.bundle.size, platformDir: at[0] };
}

/** With install scripts off, the Linux package's library links must really be absent. */
function proveNoInstallScriptRan(platformDir) {
  const native = path.join(platformDir, "native");
  const map = JSON.parse(readFileSync(path.join(native, "pg-symlinks.json"), "utf8"));
  for (const { target } of map) {
    let present = true;
    try {
      lstatSync(path.join(native, "..", target));
    } catch {
      present = false;
    }
    check(
      !present,
      `${target} exists: the platform package's install script ran, so this run is not one with scripts off`,
    );
  }
  return map.length;
}

// ── the command ───────────────────────────────────────────────────────────────────────────────────

/** Runs `postern <args>`, from a working folder that changes from call to call (acceptance 4). */
async function postern(ctx, inst, args, { timeoutMs = 180_000 } = {}) {
  const cwd = ctx.cwds[ctx.calls++ % ctx.cwds.length];
  return run(inst.bin, args, { env: posternEnv(ctx), cwd, timeoutMs });
}

/** `postern status --json`: exit 0 or 3, and the one JSON object, which must agree with the exit code. */
async function status(ctx, inst, home) {
  const r = await postern(ctx, inst, ["status", "--json", "--home", home]);
  check(
    r.code === EXIT.running || r.code === EXIT.notRunning,
    `status exited ${r.code}: ${r.stderr.slice(-400)}`,
  );
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    throw new ProofError(`status --json printed no single JSON object: ${r.stdout.slice(0, 300)}`);
  }
  check(
    report.running === (r.code === EXIT.running),
    `status exited ${r.code} but says running: ${report.running}`,
  );
  return { code: r.code, report };
}

/**
 * A new home with this proof's ports in its settings.env. Named h1, h2, … : the database's socket lives
 * in the home, and a socket path may be at most 103 bytes, so a long name under a deep --work would be
 * refused (rightly) before anything starts. `name` says in the log which home is which.
 */
function newHome(ctx, name) {
  ctx.homeCount = (ctx.homeCount ?? 0) + 1;
  const home = path.join(ctx.work, `h${ctx.homeCount}`);
  // The command refuses a home whose socket path would pass 103 bytes; say so before it does.
  const socket = path.join(home, "run", ".s.PGSQL.54321");
  check(
    socket.length <= 103,
    `--work is too deep: the database socket would be ${socket.length} bytes (103 at most)`,
  );
  say(`home ${home} is ${name}`);
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  writeFileSync(
    path.join(home, "settings.env"),
    `# written by the release proof\nREST_PORT=${ctx.ports.rest}\nMCP_HTTP_PORT=${ctx.ports.mcp}\n`,
    { mode: 0o600 },
  );
  return home;
}

function postmasterOf(dataDir) {
  const f = path.join(dataDir, "postmaster.pid");
  if (!existsSync(f)) return null;
  const l = readFileSync(f, "utf8").split("\n");
  return { pid: Number(l[0]), dataDir: l[1], socketDir: l[4], listen: l[5] ?? "" };
}

/** The live postgres server processes of one data folder (only the postmaster names its folder). */
async function serversOf(dataDir) {
  const names = new Set([dataDir]);
  if (existsSync(dataDir)) names.add(realpathSync(dataDir));
  return (await processes())
    .filter((p) => [...names].some((n) => p.args.includes(n)) && /postgres/.test(p.args))
    .map((p) => p.pid);
}

const loopback = (u) => ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);

/** Waits for a healthy run on `home` and checks what status says and what the machine shows. */
async function proveRunning(ctx, inst, home) {
  const { report } = await waitFor(
    "status to say running and healthy",
    async () => {
      const s = await status(ctx, inst, home);
      return s.code === EXIT.running && s.report.healthy === true ? s : null;
    },
    90_000,
    500,
  );
  check(
    report.version === ctx.version,
    `status says version ${report.version}; the package is ${ctx.version}`,
  );
  check(realpathSync(report.home) === realpathSync(home), `status says home ${report.home}, not ${home}`);
  check(report.database === "bundled", `status says the database is ${report.database}`);
  check(
    typeof report.data === "string" && report.data.startsWith(report.home),
    `status says data ${report.data}`,
  );
  check(
    report.autostart === "off",
    `status says autostart ${report.autostart}; this proof never turned it on`,
  );
  const consoleUrl = new URL(report.console);
  const agentUrl = new URL(report.agent);
  check(
    loopback(consoleUrl) && Number(consoleUrl.port) === ctx.ports.rest,
    `the Console address is ${report.console}`,
  );
  check(
    loopback(agentUrl) && Number(agentUrl.port) === ctx.ports.mcp && agentUrl.pathname === "/mcp",
    `the agent address is ${report.agent}`,
  );
  check(alive(report.pid), `status names supervisor pid ${report.pid}, which is not alive`);
  // The supervisor is `node <the postern command> run --home <home>` (the command is the bin link or
  // dist/cli/main.js, depending on how it was started).
  const sup = (await processes()).find((p) => p.pid === report.pid);
  check(
    sup && /(^|\s)run(\s|$)/.test(sup.args) && sup.args.includes(report.home),
    `pid ${report.pid} is not the postern supervisor of this home: ${sup?.args}`,
  );
  const pm = postmasterOf(report.data);
  check(pm && alive(pm.pid), "the database server of this home is not running");
  const servers = await serversOf(report.data);
  check(
    servers.length === 1 && servers[0] === pm.pid,
    `servers on this data folder: ${JSON.stringify(servers)}`,
  );
  return {
    report,
    supervisor: report.pid,
    postmaster: pm.pid,
    consoleUrl: report.console,
    agentUrl: report.agent,
  };
}

/** Stops `home` and checks that nothing of it is left. */
async function proveStopped(ctx, inst, home, running) {
  const r = await postern(ctx, inst, ["stop", "--home", home]);
  check(r.code === 0, `stop exited ${r.code}: ${r.stderr.slice(-400)}`);
  await waitFor("the supervisor to be gone", () => !alive(running.supervisor), 20_000);
  await waitFor(
    "the database server to be gone",
    async () => !alive(running.postmaster) && (await serversOf(running.report.data)).length === 0,
    20_000,
  );
  check(
    !existsSync(path.join(running.report.data, "postmaster.pid")),
    "postmaster.pid is left: the server did not stop cleanly",
  );
  const s = await status(ctx, inst, home);
  check(
    s.code === EXIT.notRunning && s.report.pid === null,
    `after stop, status exited ${s.code} with pid ${s.report.pid}`,
  );
  await waitFor(
    "the Console port to close",
    async () => (await tcpProbe("127.0.0.1", ctx.ports.rest)) !== "open",
    10_000,
  );
}

async function start(ctx, inst, home) {
  ctx.homes.add(home);
  const t0 = Date.now();
  const r = await postern(ctx, inst, ["start", "--home", home]);
  const ms = Date.now() - t0;
  check(r.code === 0, `start exited ${r.code}: ${(r.stdout + r.stderr).slice(-800)}`);
  check(
    r.pipesClosed,
    "start returned but its output stayed open: the detached supervisor holds the caller's pipe",
  );
  const said = r.stdout + r.stderr;
  check(said.includes(`:${ctx.ports.rest}`), `start did not say where the Console is: ${said.slice(-400)}`);
  check(
    said.includes(`:${ctx.ports.mcp}/mcp`),
    `start did not say where an agent connects: ${said.slice(-400)}`,
  );
  return ms;
}

// ── the trust boundary, as the machine shows it ────────────────────────────────────────────────────

async function proveBoundary(ctx, home, running) {
  const keyFile = path.join(home, "vault", "master.key");
  const modes = {
    home: modeOf(home),
    settings: modeOf(path.join(home, "settings.env")),
    vaultKey: modeOf(keyFile),
    data: modeOf(running.report.data),
    dbPassword: modeOf(path.join(home, "pg", "password")),
  };
  check(modes.home === 0o700, `the home folder is ${octal(modes.home)}`);
  check(modes.settings === 0o600, `settings.env is ${octal(modes.settings)}`);
  check(modes.vaultKey === 0o600, `the vault key is ${octal(modes.vaultKey)}`);
  check(modes.data === 0o700, `the data folder is ${octal(modes.data)}`);
  check(modes.dbPassword === 0o600, `the database password file is ${octal(modes.dbPassword)}`);
  check(statSync(keyFile).size === 32, "the vault key file is not 32 bytes");
  const pm = postmasterOf(running.report.data);
  check(pm.listen === "", `the database listens on "${pm.listen}"; it must listen on no network address`);
  check(modeOf(pm.socketDir) === 0o700, `the database's socket folder is ${octal(modeOf(pm.socketDir))}`);
  let lsof = "not available";
  const l = await run("lsof", ["-nP", "-a", "-p", String(pm.pid), "-iTCP", "-sTCP:LISTEN"], {
    timeoutMs: 20_000,
  }).catch(() => null);
  if (l && l.code !== 127 && !/not found/.test(l.stderr)) {
    check(l.stdout.trim() === "", `the database server has a TCP listener: ${l.stdout}`);
    lsof = "no TCP listener";
  }
  check(
    (await tcpProbe("127.0.0.1", ctx.ports.rest)) === "open",
    "the Console port is not open on 127.0.0.1",
  ); // guard
  const lan = lanAddress();
  const fromLan = {};
  if (lan) {
    for (const [name, port] of Object.entries(ctx.ports)) {
      fromLan[name] = await tcpProbe(lan, port);
      check(fromLan[name] !== "open", `port ${port} answers on ${lan}: it must listen on this machine only`);
    }
  }
  return {
    modes: Object.fromEntries(Object.entries(modes).map(([k, v]) => [k, octal(v)])),
    lsof,
    lan: lan ? fromLan : "none",
  };
}

async function proveConsole(inst, running) {
  const page = await http(running.consoleUrl);
  check(
    page.status === 200 && (page.headers.get("content-type") ?? "").includes("text/html"),
    `the Console answered ${page.status}`,
  );
  const shipped = readFileSync(path.join(inst.pkgDir, "apps", "web", "dist", "index.html"), "utf8");
  check(page.text === shipped, "the Console page is not the one in the installed package");
  const asset = /(?:src|href)="(\/assets\/[^"]+\.js)"/.exec(page.text)?.[1];
  check(asset, "the Console page names no script");
  const a = await http(new URL(asset, running.consoleUrl));
  check(a.status === 200, `the Console's script ${asset} answered ${a.status}`);
  return { asset };
}

// ── backup files ──────────────────────────────────────────────────────────────────────────────────

function proveBackupFile(file, keySha) {
  check(existsSync(file), `no backup at ${file}`);
  check(modeOf(file) === 0o600, `the backup is ${octal(modeOf(file))}, not 0600 (it holds the vault key)`);
  const head = readFileSync(file).subarray(0, 2);
  check(head[0] === 0x1f && head[1] === 0x8b, "the backup is not gzip");
  const names = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split("\n").filter(Boolean);
  check(names.includes("manifest.json"), "the backup holds no manifest.json");
  check(names.includes("vault/master.key"), "the backup holds no vault/master.key");
  check(
    names.some((n) => /^data\/.+\.copy$/.test(n)),
    "the backup holds no table data",
  );
  const manifest = JSON.parse(execFileSync("tar", ["-xzOf", file, "manifest.json"], { encoding: "utf8" }));
  check(manifest.holdsVaultKey === true, "the manifest does not say that it holds the vault key");
  const key = execFileSync("tar", ["-xzOf", file, "vault/master.key"]);
  if (keySha) check(sha256(key) === keySha, "the backup's vault key is not the install's");
  return {
    bytes: statSync(file).size,
    tables: names.filter((n) => n.startsWith("data/")).length,
    keySha: sha256(key),
  };
}

// ── the lifecycle ─────────────────────────────────────────────────────────────────────────────────

async function lifecycle(ctx, opts) {
  const label = opts.label;
  const inst = await step(`${label}: install the packed file`, () => install(ctx, opts));
  const home = newHome(ctx, `${label}-home-a`);
  const value = 1000 + (randomBytes(2).readUInt16BE(0) % 9000);

  await step(`${label}: status before the first start`, async () => {
    const s = await status(ctx, inst, home);
    check(s.code === EXIT.notRunning && s.report.running === false, `status exited ${s.code}`);
  });
  const firstStartMs = await step(`${label}: start`, () => start(ctx, inst, home));
  let r1 = await step(`${label}: status tells the truth`, () => proveRunning(ctx, inst, home));
  const keySha = await step(
    `${label}: the vault key is in the home, not in the working folder`,
    () => {
      const keyFile = path.join(home, "vault", "master.key");
      check(existsSync(keyFile), `no vault key at ${keyFile}`);
      for (const c of ctx.cwds) check(readdirSync(c).length === 0, `the working folder ${c} is not empty`);
      return sha256File(keyFile);
    },
    { record: false },
  );
  await step(`${label}: the trust boundary`, () => proveBoundary(ctx, home, r1));
  await step(`${label}: read the Console`, () => proveConsole(inst, r1));
  await step(`${label}: a second start does not become a second server`, async () => {
    await start(ctx, inst, home);
    const again = await proveRunning(ctx, inst, home);
    check(
      again.supervisor === r1.supervisor && again.postmaster === r1.postmaster,
      "a second start replaced the running one",
    );
  });
  const key = await step(
    `${label}: mint an agent key and make one agent call`,
    async () => {
      const k = await mintAgent(r1.consoleUrl, "release-proof", ["health"]);
      const ctxResult = await callTool(r1.agentUrl, k, "describe_context", {});
      check(ctxResult && typeof ctxResult === "object", "describe_context returned nothing");
      return k;
    },
    { record: false },
  );
  const seeded = await step(`${label}: write a row and a sealed credential`, async () => {
    const s = await seedHealth(r1.consoleUrl, value);
    await proveAgentReads(r1.agentUrl, key, value);
    return s;
  });
  await step(`${label}: stop leaves nothing running`, () => proveStopped(ctx, inst, home, r1));
  r1 = await step(`${label}: start again, with the data kept`, async () => {
    await start(ctx, inst, home);
    const r = await proveRunning(ctx, inst, home);
    check(
      sha256File(path.join(home, "vault", "master.key")) === keySha,
      "the vault key changed across a restart",
    );
    await proveAgentReads(r.agentUrl, key, value);
    return r;
  });
  const orphan = await step(`${label}: kill the supervisor hard`, async () => {
    process.kill(r1.supervisor, "SIGKILL");
    await waitFor("the killed supervisor to be gone", () => !alive(r1.supervisor), 15_000);
    const left = (await processes()).filter(
      (p) => p.pid === r1.supervisor || (/\srun\s/.test(p.args) && p.args.includes(home)),
    );
    check(left.length === 0, `a postern process of this home is still there: ${JSON.stringify(left)}`);
    const s = await status(ctx, inst, home);
    check(s.code === EXIT.notRunning, `after a hard kill, status exited ${s.code}`);
    return { databaseServerOutlivedIt: alive(r1.postmaster) };
  });
  const r2 = await step(`${label}: start after the hard kill`, async () => {
    await start(ctx, inst, home);
    const r = await proveRunning(ctx, inst, home);
    check(
      !alive(r1.postmaster) || r1.postmaster === r.postmaster,
      "the left-over database server still runs beside a new one",
    );
    await proveAgentReads(r.agentUrl, key, value);
    return r;
  });
  const backupFile = path.join(ctx.work, `${label}-backup.tar.gz`);
  await step(`${label}: back up while running`, async () => {
    const b = await postern(ctx, inst, ["backup", "--out", backupFile, "--home", home]);
    check(b.code === 0, `backup exited ${b.code}: ${b.stderr.slice(-400)}`);
    return proveBackupFile(backupFile, keySha);
  });
  await step(`${label}: stop`, () => proveStopped(ctx, inst, home, r2));

  const homeB = newHome(ctx, `${label}-home-b`);
  await step(`${label}: restore into a second home and start it`, async () => {
    const rr = await postern(ctx, inst, ["restore", backupFile, "--home", homeB]);
    check(rr.code === 0, `restore exited ${rr.code}: ${rr.stderr.slice(-400)}`);
    const s = await status(ctx, inst, homeB);
    check(s.code === EXIT.notRunning, "restore left the home running");
    await start(ctx, inst, homeB);
    const r = await proveRunning(ctx, inst, homeB);
    check(r.report.data !== r2.report.data, "the second home uses the first home's data folder");
    check(
      sha256File(path.join(homeB, "vault", "master.key")) === keySha,
      "the restored vault key is not the original",
    );
    await proveAgentReads(r.agentUrl, key, value);
    check(
      (await connectionIds(r.consoleUrl)).includes(seeded.connectionId),
      "the restored install lacks the connection",
    );
    await proveStopped(ctx, inst, homeB, r);
  });
  await step(`${label}: a restore with the wrong vault key is refused loudly`, () =>
    proveWrongKey(ctx, inst, backupFile),
  );
  return { firstStartMs, orphan };
}

async function proveWrongKey(ctx, inst, backupFile) {
  const home = newHome(ctx, `wrong-key-${randomHex(3)}`);
  const rr = await postern(ctx, inst, ["restore", backupFile, "--home", home]);
  check(rr.code === 0, `restore exited ${rr.code}`);
  const keyFile = path.join(home, "vault", "master.key");
  check(existsSync(keyFile), "the restore wrote no vault key");
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  ctx.homes.add(home);
  // The start must fail (the vault gate refuses before the gateway serves), and status must then say,
  // by its exit code and its JSON, that nothing runs. A word in a log proves nothing: a normal boot
  // names the vault too.
  const r = await postern(ctx, inst, ["start", "--home", home]);
  check(r.code !== 0, `a start with the wrong vault key exited ${r.code}; it must fail`);
  const s = await waitFor(
    "status to say that the refused home does not run",
    async () => {
      const st = await status(ctx, inst, home);
      return st.code === EXIT.notRunning && st.report.running === false ? st : null;
    },
    30_000,
    500,
  );
  check(s.report.healthy !== true, "status calls the refused home healthy");
  await waitFor(
    "nothing of the refused home to run",
    async () => (await processes()).every((p) => !p.args.includes(home)),
    20_000,
  );
  const logs = path.join(home, "logs");
  const logText = existsSync(logs)
    ? readdirSync(logs)
        .map((f) => readFileSync(path.join(logs, f), "utf8"))
        .join("\n")
    : "";
  return { startExit: r.code, logNamesTheGate: /VaultKeyError|did_not_open|no_key/.test(logText) };
}

// ── the other proofs ──────────────────────────────────────────────────────────────────────────────

async function rootRefusal(ctx) {
  check(process.getuid?.() === 0, "root-refusal must run as root (for example under sudo)");
  const inst = await step("root: install the packed file", () =>
    install(ctx, { label: "root", global: true }),
  );
  await step("root: a start as root is refused and creates nothing", async () => {
    const home = path.join(ctx.work, "root-home");
    const r = await postern(ctx, inst, ["start", "--home", home]);
    check(
      r.code === EXIT.refused,
      `start as root exited ${r.code}, expected ${EXIT.refused}: ${(r.stdout + r.stderr).slice(-400)}`,
    );
    check(/root/i.test(r.stdout + r.stderr), "the refusal does not say that root is the reason");
    check(!existsSync(home), "the refused start created the home folder");
    const d = await postern(ctx, inst, ["start"]);
    check(d.code === EXIT.refused, `start as root with the default home exited ${d.code}`);
    check(!existsSync(path.join(ctx.fakeHome, ".postern")), "the refused start created ~/.postern");
    check(!existsSync(ctx.decoyHome), "the refused start created POSTERN_HOME");
  });
}

async function seedBackup(ctx, a) {
  check(a.out && a.facts, "--out and --facts are required");
  const inst = await step("seed: install the packed file", () =>
    install(ctx, { label: "seed", global: true }),
  );
  const home = newHome(ctx, "seed-home");
  const value = 1000 + (randomBytes(2).readUInt16BE(0) % 9000);
  await step("seed: start", () => start(ctx, inst, home));
  const r = await step("seed: running", () => proveRunning(ctx, inst, home));
  const key = await mintAgent(r.consoleUrl, "release-proof", ["health"]);
  const seeded = await step("seed: write a row and a sealed credential", () =>
    seedHealth(r.consoleUrl, value),
  );
  await proveAgentReads(r.agentUrl, key, value);
  const keySha = sha256File(path.join(home, "vault", "master.key"));
  const out = path.resolve(a.out);
  // The proof makes the folders of its own output: `postern backup` refuses a folder that does not exist.
  for (const f of [out, path.resolve(a.facts)]) mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  await step("seed: back up", async () => {
    const b = await postern(ctx, inst, ["backup", "--out", out, "--home", home]);
    check(b.code === 0, `backup exited ${b.code}: ${b.stderr.slice(-400)}`);
    return proveBackupFile(out, keySha);
  });
  await step("seed: stop", () => proveStopped(ctx, inst, home, r));
  // Invented data of a throwaway install: the key opens nothing but that install.
  const facts = {
    version: ctx.version,
    platform: `${process.platform}-${process.arch}`,
    agentKey: key,
    value,
    keySha,
    connectionId: seeded.connectionId,
  };
  writeFileSync(path.resolve(a.facts), JSON.stringify(facts, null, 2) + "\n", { mode: 0o600 });
}

async function restoreCheck(ctx, a) {
  check(a.backup && a.facts, "--backup and --facts are required");
  const facts = JSON.parse(readFileSync(a.facts, "utf8"));
  const inst = await step("move: install the packed file", () =>
    install(ctx, { label: "move", global: true }),
  );
  const home = newHome(ctx, "moved-home");
  await step(
    `move: restore a backup made on ${facts.platform} here on ${process.platform}-${process.arch}`,
    async () => {
      const rr = await postern(ctx, inst, ["restore", path.resolve(a.backup), "--home", home]);
      check(rr.code === 0, `restore exited ${rr.code}: ${rr.stderr.slice(-400)}`);
    },
  );
  await step("move: start", () => start(ctx, inst, home));
  const r = await step("move: every row and the credential came along", async () => {
    const running = await proveRunning(ctx, inst, home);
    check(
      sha256File(path.join(home, "vault", "master.key")) === facts.keySha,
      "the moved vault key is not the original",
    );
    await proveAgentReads(running.agentUrl, facts.agentKey, facts.value);
    check(
      (await connectionIds(running.consoleUrl)).includes(facts.connectionId),
      "the moved install lacks the connection",
    );
    return running;
  });
  await step("move: stop", () => proveStopped(ctx, inst, home, r));
}

/** The last published image (0.1.4), by digest, and the compose file that shipped with it. */
const LAST_IMAGE =
  "ghcr.io/getpostern/postern@sha256:ffe541ed28fd43c5b69bb829915d8826258c33d6dcdd6c09b3b77b61c3303811";
const LAST_COMPOSE_REF = "v0.1.4";
const LAST_COMPOSE_SHA256 = "5e40486b9324950c6055c580756cad718339888a9775bcf2cefb64f8849c4248";
/**
 * The schema of a 0.1.4 install: its migrations end at 0018, and there are 17 of them (0015 is reserved and
 * never used). A fact of the published image that no later release changes; how far it is behind this
 * package is read from the package's own files, so a new migration needs no edit here.
 */
const LAST_IMAGE_MIGRATIONS = 17;
const LAST_IMAGE_HEAD = 18;

/** Rows from the bundled database of a running home, read with the installed package's own `pg`. */
async function queryHome(inst, home, sql) {
  const pg = createRequire(path.join(inst.pkgDir, "package.json"))("pg");
  const password = readFileSync(path.join(home, "pg", "password"), "utf8").trim();
  const client = new pg.Client({
    host: path.join(home, "run"),
    port: 54321,
    user: "pci",
    password,
    database: "pci",
  });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

/**
 * Acceptance 22, with no new image: the move from a container install of an OLD image to the npm
 * install. By default the old install is the last published image (0.1.4, by digest) with the compose
 * file that shipped at v0.1.4; `--image` and `--compose-ref` name another (a build of `main`).
 *
 * The move is the documented one, command for command:
 *   docker compose stop app
 *   ( umask 077; docker compose run --rm -T -e POSTERN_INSTALL=image -e npm_config_omit=optional \
 *       --entrypoint npx app -y postern@<version> backup --stdout --env </dev/null > postern-backup.tar.gz )
 *   postern restore postern-backup.tar.gz && postern start
 * with ONE difference: `-e npm_config_registry=<the proof's registry>`, so that npx in the old image
 * installs the PACKED file under test and not a published one.
 *
 * The container install runs under a project name of its own with NO named volume: an override puts the
 * database on a tmpfs and the vault key folder on a bind mount under --work (the one-off container must
 * see the very key the service used), so nothing is left behind and nothing needs `down -v`.
 */
async function containerMove(ctx, a) {
  const image = a.image ?? LAST_IMAGE;
  const composeRef = a["compose-ref"] ?? LAST_COMPOSE_REF;
  const project = a.project ?? `postern-proof-${randomHex(3)}`;
  check(/^[a-z0-9][a-z0-9_-]*$/.test(project), `--project ${project} is not a compose project name`);
  const dir = path.join(ctx.work, "container");
  const keyDir = path.join(dir, "vault-key");
  mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  const composeFile = path.join(dir, "docker-compose.yml");
  const composeText = execFileSync("git", ["-C", REPO_ROOT, "show", `${composeRef}:docker-compose.yml`]);
  if (composeRef === LAST_COMPOSE_REF) {
    check(
      sha256(composeText) === LAST_COMPOSE_SHA256,
      `the compose file at ${composeRef} is not the one that shipped`,
    );
  }
  writeFileSync(composeFile, composeText);
  const override = path.join(dir, "override.yml");
  writeFileSync(
    override,
    [
      "services:",
      "  db:",
      "    volumes: !reset []",
      "    tmpfs:",
      "      - /var/lib/postgresql/data",
      "  app:",
      `    image: ${image}`,
      "    pull_policy: never",
      "    volumes: !override",
      `      - ${JSON.stringify(keyDir + ":/app/.pci")}`,
      "volumes: !reset {}",
      "",
    ].join("\n"),
  );
  const envFile = path.join(dir, "compose.env");
  writeFileSync(
    envFile,
    `POSTGRES_PASSWORD=${randomHex(24)}\nREST_PORT=${ctx.ports.rest}\nMCP_HTTP_PORT=${ctx.ports.mcp}\n`,
    { mode: 0o600 },
  );
  const compose = ["compose", "-p", project, "-f", composeFile, "-f", override, "--env-file", envFile];
  const docker = (args, opts = {}) => run("docker", args, { timeoutMs: 15 * 60_000, ...opts });
  const leftovers = async () => {
    const v = await docker(["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`]);
    const c = await docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]);
    return { volumes: v.stdout.trim(), containers: c.stdout.trim() };
  };
  // The image's user (node, uid 1000) owns the key folder of a named volume; here it is a bind mount,
  // so the folder is given to that user for the run and back to this one after it.
  const own = (owner) =>
    docker([
      "run",
      "--rm",
      "--user",
      "0",
      "--entrypoint",
      "chown",
      "-v",
      `${keyDir}:/d`,
      image,
      "-R",
      owner,
      "/d",
    ]);
  const before = await leftovers();
  check(
    !before.volumes && !before.containers,
    `compose project ${project} already has containers or volumes`,
  );
  const backupFile = path.join(ctx.work, "postern-backup.tar.gz");
  let up = false;
  let containerRegistry = null;
  try {
    await step(`container: the old image ${image}`, async () => {
      if ((await docker(["image", "inspect", image])).code !== 0) {
        const p = await docker(["pull", image]);
        check(p.code === 0, `docker pull ${image} exited ${p.code}: ${p.stderr.slice(-400)}`);
      }
      const o = await own("1000:1000");
      check(o.code === 0, `could not give the key folder to the image's user: ${o.stderr.slice(-300)}`);
    });
    const seeded = await step(
      "container: an old container install, with a credential, an agent key and a row",
      async () => {
        up = true;
        const u = await docker([...compose, "up", "-d", "--wait", "--wait-timeout", "240"]);
        check(u.code === 0, `compose up exited ${u.code}: ${u.stderr.slice(-800)}`);
        const consoleUrl = `http://127.0.0.1:${ctx.ports.rest}`;
        await waitFor(
          "the container's Console",
          async () => (await http(new URL("/healthz", consoleUrl))).status === 200,
          60_000,
        );
        // Through the old install's own admin routes, with invented data.
        const value = 1000 + (randomBytes(2).readUInt16BE(0) % 9000);
        const key = await mintAgent(consoleUrl, "release-proof", ["health"]);
        const s = await seedHealth(consoleUrl, value);
        return { key, value, connectionId: s.connectionId };
      },
      { record: false },
    );
    const hashKey =
      "const c=require('crypto'),f=require('fs');" +
      "process.stdout.write(c.createHash('sha256').update(f.readFileSync('/app/.pci/master.key')).digest('hex'))";
    const keySha = await step("container: the running gateway's vault key", async () => {
      const h = await docker([...compose, "exec", "-T", "app", "node", "-e", hashKey]);
      check(
        h.code === 0 && /^[0-9a-f]{64}$/.test(h.stdout.trim()),
        `could not read the key's hash: ${h.stderr}`,
      );
      return h.stdout.trim();
    });
    const manifest = await step(
      "container: stop the gateway, then back up in a one-off container with npx",
      async () => {
        const s = await docker([...compose, "stop", "app"]);
        check(s.code === 0, `compose stop app exited ${s.code}`);
        // The registry for npx inside the container. On Linux a container cannot reach the host's
        // loopback, so it listens on the address of the compose network's gateway (reachable from that
        // network only); Docker Desktop forwards host.docker.internal to the host's loopback.
        let listen = "127.0.0.1";
        let asContainerSees = "host.docker.internal";
        if (process.platform === "linux") {
          const n = await docker([
            "network",
            "inspect",
            `${project}_default`,
            "--format",
            "{{range .IPAM.Config}}{{.Gateway}}{{end}}",
          ]);
          listen = n.stdout.trim();
          check(
            /^\d+\.\d+\.\d+\.\d+$/.test(listen),
            `no gateway address for ${project}_default: ${n.stderr}`,
          );
          asContainerSees = listen;
        }
        containerRegistry = await startRegistry(ctx.tgz, { host: listen });
        const registryUrl = `http://${asContainerSees}:${containerRegistry.port}/`;
        // The documented command, run by a shell under umask 077 (the shell, not this script, makes the
        // file), with the one extra variable that points npx at the packed file.
        const code = await new Promise((resolve, reject) => {
          const child = spawn(
            "sh",
            [
              "-c",
              'umask 077; f="$1"; shift; exec docker "$@" </dev/null > "$f"',
              "sh",
              backupFile,
              ...compose,
              "run",
              "--rm",
              "-T",
              "-e",
              "POSTERN_INSTALL=image",
              "-e",
              "npm_config_omit=optional",
              "-e",
              `npm_config_registry=${registryUrl}`,
              "--entrypoint",
              "npx",
              "app",
              "-y",
              `postern@${ctx.version}`,
              "backup",
              "--stdout",
              "--env",
            ],
            { stdio: ["ignore", "inherit", "inherit"] },
          );
          child.on("error", reject);
          child.on("exit", resolve);
        });
        check(code === 0, `the backup in the old container exited ${code}`);
        const b = proveBackupFile(backupFile, keySha);
        const m = JSON.parse(
          execFileSync("tar", ["-xzOf", backupFile, "manifest.json"], { encoding: "utf8" }),
        );
        return { ...b, versions: m.migrations.map((x) => Number(x.version)).sort((x, y) => x - y) };
      },
    );
    await step("container: remove the container install, leaving nothing", async () => {
      const d = await docker([...compose, "down"]);
      check(d.code === 0, `compose down exited ${d.code}`);
      up = false;
      const left = await leftovers();
      check(!left.volumes && !left.containers, `the container install left ${JSON.stringify(left)}`);
    });
    const inst = await step("container: install the packed file", () =>
      install(ctx, { label: "from-container", global: true }),
    );
    const shipped = readdirSync(path.join(inst.pkgDir, "db", "migrations"))
      .filter((f) => /^\d+_.+\.sql$/.test(f))
      .map((f) => Number(f.split("_")[0]))
      .sort((x, y) => x - y);
    const newer = shipped.filter((v) => !manifest.versions.includes(v));
    await step("container: the backup holds the old schema, behind this package", async () => {
      check(
        manifest.versions.every((v) => shipped.includes(v)),
        `the backup has migrations this package lacks: ${manifest.versions}`,
      );
      // The last published image must start the move from its old schema; another image (a build of
      // main) may be as new as this package.
      if (image === LAST_IMAGE) {
        check(
          manifest.versions.length === LAST_IMAGE_MIGRATIONS && manifest.versions.at(-1) === LAST_IMAGE_HEAD,
          `the 0.1.4 backup holds ${manifest.versions.length} migrations ending at ${manifest.versions.at(-1)}, ` +
            `not ${LAST_IMAGE_MIGRATIONS} ending at ${LAST_IMAGE_HEAD}`,
        );
        check(
          newer.length === shipped.length - LAST_IMAGE_MIGRATIONS &&
            newer.length > 0 &&
            newer[0] > LAST_IMAGE_HEAD,
          `0.1.4 is ${newer.length} migrations behind, not the ${shipped.length - LAST_IMAGE_MIGRATIONS} this package adds after ${LAST_IMAGE_HEAD}`,
        );
      }
      return { backup: manifest.versions.length, package: shipped.length, newer };
    });
    const home = newHome(ctx, "from-container-home");
    await step("container: restore the old backup into the npm install", async () => {
      const rr = await postern(ctx, inst, ["restore", backupFile, "--home", home]);
      check(rr.code === 0, `restore exited ${rr.code}: ${rr.stderr.slice(-600)}`);
    });
    await step(
      "container: start; the newer migrations, the credential, the agent key and the row",
      async () => {
        await start(ctx, inst, home);
        const r = await proveRunning(ctx, inst, home); // healthy: the vault gate opened the sealed credential
        const applied = (await queryHome(inst, home, "select version from schema_migrations"))
          .map((x) => Number(x.version))
          .sort((x, y) => x - y);
        check(
          JSON.stringify(applied) === JSON.stringify(shipped),
          `after the start the schema holds ${applied}, not ${shipped}`,
        );
        const inScope = await queryHome(
          inst,
          home,
          "select count(*)::int as n from connectors c join provider_credentials p on p.id = c.credential_id " +
            "join secrets s on s.ref = p.secret_ref where c.status = 'active'",
        );
        check(
          inScope[0].n >= 1,
          "no sealed credential of a live connection came along: the vault gate had nothing to open",
        );
        check(
          sha256File(path.join(home, "vault", "master.key")) === keySha,
          "the moved vault key is not the container's",
        );
        await proveAgentReads(r.agentUrl, seeded.key, seeded.value);
        check(
          (await connectionIds(r.consoleUrl)).includes(seeded.connectionId),
          "the moved install lacks the connection",
        );
        await proveStopped(ctx, inst, home, r);
        return { appliedAtStart: newer, sealedInScope: inScope[0].n };
      },
    );
    await step("container: the same backup with a wrong vault key is refused", () =>
      proveWrongKey(ctx, inst, backupFile),
    );
  } finally {
    if (containerRegistry) await containerRegistry.close();
    if (up) await docker([...compose, "down"]).catch(() => {});
    await own(`${process.getuid()}:${process.getgid()}`).catch(() => {});
  }
}

// ── cleanup and the end ───────────────────────────────────────────────────────────────────────────

async function cleanup(ctx) {
  if (!ctx) return 0;
  for (const home of ctx.homes) {
    const bin = [...readdirSync(ctx.work)]
      .map((d) => [
        path.join(ctx.work, d, "bin", "postern"),
        path.join(ctx.work, d, "node_modules", ".bin", "postern"),
      ])
      .flat()
      .find((b) => existsSync(b));
    if (bin)
      await run(bin, ["stop", "--home", home], { env: posternEnv(ctx), timeoutMs: 60_000 }).catch(() => {});
  }
  // Anything still running under --work: a supervisor or a database server of a home made here.
  // Matched by the path of --work in the command line, which nothing else on the machine holds.
  const mine = (await processes().catch(() => [])).filter(
    (p) => p.args.includes(ctx.work) && p.pid !== process.pid && !p.args.includes("prove.mjs"),
  );
  for (const p of mine) {
    say(`left running: ${p.pid} ${p.args.slice(0, 120)}; stopping it`);
    try {
      process.kill(p.pid, /postgres/.test(p.args) ? "SIGINT" : "SIGTERM");
    } catch {
      /* gone already */
    }
  }
  if (mine.length) await sleep(3000);
  for (const p of mine) if (alive(p.pid)) process.kill(p.pid, "SIGKILL");
  for (const dir of ctx.readOnly) await run("chmod", ["-R", "u+w", dir]).catch(() => {});
  if (ctx.registry) await ctx.registry.close();
  return mine.length;
}

async function finalChecks(ctx) {
  await step("nothing is left running, and nothing was written outside the homes", async () => {
    const left = (await processes()).filter(
      (p) => p.args.includes(ctx.work) && p.pid !== process.pid && !p.args.includes("prove.mjs"),
    );
    check(left.length === 0, `processes left: ${JSON.stringify(left.map((p) => p.pid))}`);
    check(!existsSync(path.join(ctx.fakeHome, ".postern")), "something used the default home ~/.postern");
    check(!existsSync(ctx.decoyHome), "POSTERN_HOME was used although --home was given");
    for (const c of ctx.cwds)
      check(
        readdirSync(c).length === 0,
        `the working folder ${c} is not empty: a path was resolved against it`,
      );
  });
}

/** The context of this run, for a cleanup on a signal. */
let active = null;
let cleaning = false;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => {
    if (cleaning) return;
    cleaning = true;
    say(`${signal}: stopping what this proof started`);
    cleanup(active)
      .catch((e) => say(`cleanup failed: ${e.message}`))
      .finally(() => process.exit(code));
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = parseArgs(rest, { flags: ["global", "read-only", "ignore-scripts", "with-container"] });
  let ctx = null;
  let ok = false;
  let error = null;
  try {
    if (cmd === "all") {
      ctx = makeCtx(a);
      await lifecycle(ctx, { label: "folder" });
      await lifecycle(ctx, { label: "global-read-only", global: true, readOnly: true });
      await lifecycle(ctx, { label: "scripts-off", ignoreScripts: true, npmVersion: a.npm ?? null });
      if (a["with-container"]) await containerMove(ctx, a);
    } else if (cmd === "lifecycle") {
      ctx = makeCtx(a);
      await lifecycle(ctx, {
        label: a.label ?? (a.global ? "global" : "folder"),
        global: !!a.global,
        readOnly: !!a["read-only"],
        ignoreScripts: !!a["ignore-scripts"],
        npmVersion: a.npm ?? null,
      });
    } else if (cmd === "root-refusal") {
      ctx = makeCtx(a, { needPorts: false });
      await rootRefusal(ctx);
    } else if (cmd === "seed-backup") {
      ctx = makeCtx(a);
      await seedBackup(ctx, a);
    } else if (cmd === "restore-check") {
      ctx = makeCtx(a);
      await restoreCheck(ctx, a);
    } else if (cmd === "container-move") {
      ctx = makeCtx(a);
      await containerMove(ctx, a);
    } else {
      throw new ProofError(
        `unknown command '${cmd ?? ""}'; read the header of ${path.relative(process.cwd(), fileURLToPath(import.meta.url))}`,
      );
    }
    // The check that nothing is left runs BEFORE the cleanup, which would otherwise have removed what it
    // looks for; and the cleanup must then find nothing to stop.
    if (cmd !== "root-refusal") await finalChecks(ctx);
    const left = await cleanup(ctx);
    check(left === 0, `the cleanup had to stop ${left} process(es) that the proof left running`);
    ok = true;
  } catch (e) {
    error = e instanceof ProofError ? e.message : e.stack;
    say(`FAILED: ${error}`);
    await cleanup(ctx).catch((c) => say(`cleanup failed: ${c.message}`));
  }
  process.stdout.write(
    JSON.stringify(
      {
        ok,
        command: cmd,
        version: ctx?.version ?? null,
        platform: `${process.platform}-${process.arch}`,
        node: process.version,
        work: ctx?.work ?? null,
        steps,
        ...(error ? { error } : {}),
      },
      null,
      2,
    ) + "\n",
    () => process.exit(ok ? 0 : 1), // only once stdout is written (a pipe takes a large write in parts)
  );
}

await main();
