#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Run the whole suite, with its database-gated files, against the DATABASE PROGRAMS THE NPM PACKAGE
# SHIPS (the pinned @embedded-postgres platform package of this machine), not against a container.
# Acceptance 25 of docs/specs/install-with-one-command.md; the run that made it is probe 1 of the
# design note. `npm run test:db` stays the everyday gate; this one proves the second way to install.
#
# WHAT IT MAKES, AND REMOVES
#   A throwaway cluster in a new temporary folder of its own (mktemp), created by the shipped `initdb`:
#   UTF8 with the ICU provider (a bare Linux would make SQL_ASCII), a random password, scram-sha-256.
#   The server listens on NO network address (`listen_addresses=''`): only a Unix socket in a 0700
#   folder of the temporary folder, with socket mode 0700. It runs on UTC, as the image's Postgres does
#   (the machine's own zone, with daylight saving, made four tests answer one hour off). One database,
#   whose name ends in `_test`. Everything is stopped and removed when the script ends: on success, on
#   a failure, on Ctrl-C and on a TERM sent to this script. A KILL cannot be trapped; the next run
#   removes what a killed run left behind (see LEFTOVERS).
#
# SAFETY — the same guarantees as scripts/test-db.sh, applied in this order:
#   a) The caller never supplies an address. This script builds the only DATABASE_URL its children
#      see, and it overrides any DATABASE_URL or PG* variable of the caller's shell. The URL names the
#      socket folder in `host=`; its host name is `socket.invalid`, a name that never resolves (RFC
#      6761), so a client that ignored `host=` would fail to connect instead of reaching a TCP server.
#   b) The database name must match ^[a-z0-9_]+_test$ and may never be `pci`. Fail-closed, here.
#   c) Before it creates or migrates anything, it asks the server for its data folder and refuses
#      unless that is the folder this run just created. The socket lives in a folder only this run
#      knows, so this cannot fail in practice; it is checked because a check that is cheap and names
#      what it found beats an assumption.
#   d) The cluster is this run's own, in a folder that only this user can enter, and it is removed.
#   e) vitest.globalSetup.ts is not touched, and still runs: its guard aborts on a name that does not
#      end in `_test`. This script feeds it a safe value; it never sets PCI_TEST_DB.
#
# LINUX: npm 12 runs no install script of a dependency, and the Linux platform package makes its 14
# library links in one. Like the product, this script never relies on that script: it makes the links
# in its own temporary folder and points LD_LIBRARY_PATH at them for the three database programs only.
#
# LEFTOVERS: each run writes its own pid into its folder. At start, a folder of an earlier run whose
# pid is no longer alive is cleaned: its server is stopped, but only after its postmaster.pid names a
# live process whose command line is a `postgres` of that very folder (a stale pid may belong to
# another program after a reboot), and then the folder is removed. A link is never followed: an entry
# that is a link, or that does not resolve to a folder of this user right in the temporary folder, is
# left alone.
#
# Usage:
#   scripts/test-db-bundled.sh                         # whole suite
#   scripts/test-db-bundled.sh src/foo.db.test.ts      # one file (any vitest arguments)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DB="pci_bundled_test"
ROLE="pci"
PREFIX="postern-tdb"   # temporary folders of this script: ${TMPDIR}/postern-tdb.XXXXXX
PORT=54329             # names the socket file only: there is no TCP listener to collide with

fail() { echo "test-db-bundled: $*" >&2; exit 1; }

# ── refusals before anything is created ──────────────────────────────────────────────────────────
[ "$(id -u)" != "0" ] || fail "REFUSED: Postgres does not run as the root user. Run this as a normal user."
case "$DB" in pci|postgres|template0|template1) fail "REFUSED: '$DB' is not a disposable test database.";; esac
[[ "$DB" =~ ^[a-z0-9_]+_test$ ]] || fail "REFUSED: database name '$DB' must end in _test."

# The platform package of this machine, found the way the product finds it: by import().
PLATFORM="$(node -p 'process.platform + "-" + process.arch')"
BINS="$(node --input-type=module -e "
  try {
    const m = await import('@embedded-postgres/$PLATFORM');
    console.log([m.initdb, m.postgres, m.pg_ctl].join('\n'));
  } catch (e) { console.error(e.code || e.message); process.exit(3); }
" 2>/dev/null)" || fail "the database programs for $PLATFORM are not installed (@embedded-postgres/$PLATFORM). Run: npm ci"
INITDB="$(printf '%s\n' "$BINS" | sed -n 1p)"
POSTGRES="$(printf '%s\n' "$BINS" | sed -n 2p)"
PG_CTL="$(printf '%s\n' "$BINS" | sed -n 3p)"
[ -x "$INITDB" ] && [ -x "$POSTGRES" ] && [ -x "$PG_CTL" ] || fail "the database programs for $PLATFORM are incomplete: $INITDB"

TMPROOT="${TMPDIR:-/tmp}"
TMPROOT="${TMPROOT%/}"

# ── LEFTOVERS of a run that was killed ───────────────────────────────────────────────────────────
stop_group() { # stop_group <pgid>: TERM the suite's process group, then KILL what is left of it
  kill -TERM -- "-$1" 2>/dev/null || return 0
  for _ in $(seq 1 50); do kill -0 -- "-$1" 2>/dev/null || return 0; sleep 0.1; done
  kill -KILL -- "-$1" 2>/dev/null || true
}
reap_one() { # reap_one <folder>
  local dir="" owner="" pm="" args=""
  # Never follow a link: a link named like a folder of ours would make `rm -rf` remove its target.
  [ -L "$1" ] && return 0
  [ -d "$1" ] && [ -O "$1" ] || return 0                  # a real folder, and this user's own
  dir="$(cd "$1" && pwd -P)" || return 0                  # the server names its folder resolved
  [ "$(dirname "$dir")" = "$TMPROOT_REAL" ] || return 0   # …and it is still where the glob found it
  owner="$(cat "$dir/owner.pid" 2>/dev/null || true)"
  if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then return 0; fi   # its run is still going
  # The suite of a run that was killed outlives it, in a process group of its own. Stop that group,
  # but only while a vitest still runs in it (a group id, like a pid, can be taken again).
  local group="" members=""
  group="$(cat "$dir/suite.pgid" 2>/dev/null || true)"
  if [[ "$group" =~ ^[0-9]+$ ]]; then
    members="$(ps -A -o pgid=,args= 2>/dev/null | awk -v g="$group" '$1 == g' || true)"
    [[ "$members" == *vitest* ]] && stop_group "$group"
  fi
  if [ -f "$dir/data/postmaster.pid" ]; then
    pm="$(sed -n 1p "$dir/data/postmaster.pid")"
    # Signal only a live postgres whose command line names this very folder. A pid that is dead, or
    # that now belongs to another program, means the server is gone: the folder can simply go.
    args="$(ps -ww -o args= -p "$pm" 2>/dev/null || true)"
    if [ -n "$pm" ] && [[ "$args" == *postgres* && "$args" == *"$dir/data"* ]]; then
      kill -INT "$pm" 2>/dev/null || true
      for _ in $(seq 1 50); do kill -0 "$pm" 2>/dev/null || break; sleep 0.1; done
      if kill -0 "$pm" 2>/dev/null; then echo "test-db-bundled: left $dir: its server $pm did not stop" >&2; return 0; fi
    fi
  fi
  rm -rf "$dir"
}
TMPROOT_REAL="$(cd "$TMPROOT" && pwd -P)"
for old in "$TMPROOT/$PREFIX".*; do reap_one "$old"; done

# ── the cluster ──────────────────────────────────────────────────────────────────────────────────
umask 077
WORK="$(mktemp -d "$TMPROOT/$PREFIX.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)"           # the server reports its data folder with symlinks resolved
echo "$$" > "$WORK/owner.pid"
DATA="$WORK/data"
SOCK="$WORK/run"
mkdir -m 700 "$SOCK"
SOCKET_FILE="$SOCK/.s.PGSQL.$PORT"
[ "${#SOCKET_FILE}" -le 103 ] || fail "the socket path is ${#SOCKET_FILE} bytes, over the 103 a Unix socket allows. Set a shorter TMPDIR."

LIBDIR=""
pg_env() { # pg_env <program> <args…>: a database program with the C locale and, on Linux, the links
  if [ -n "$LIBDIR" ]; then env LC_ALL=C LANG=C LD_LIBRARY_PATH="$LIBDIR" "$@"; else env LC_ALL=C LANG=C "$@"; fi
}

SERVER_PID=""
CHILD_PID=""
cleanup() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if [ -n "$CHILD_PID" ]; then stop_group "$CHILD_PID"; wait "$CHILD_PID" 2>/dev/null || true; fi
  if [ -f "$DATA/postmaster.pid" ]; then
    pg_env "$PG_CTL" stop -D "$DATA" -m fast -w -t 30 >/dev/null 2>&1 \
      || pg_env "$PG_CTL" stop -D "$DATA" -m immediate -w -t 30 >/dev/null 2>&1 || true
  fi
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "test-db-bundled: the server $SERVER_PID did not stop; $WORK is left for the next run to clean" >&2
  else
    rm -rf "$WORK"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# The library links, on Linux only, in this run's folder; the loader is pointed at them for the three
# database programs and nothing else (never for node).
if [ "$(uname -s)" = "Linux" ]; then
  LIBDIR="$WORK/lib"
  node --input-type=module -e "
    import fs from 'node:fs'; import path from 'node:path';
    const [bin, out] = process.argv.slice(1);
    const native = path.resolve(bin, '..', '..');
    const lib = path.join(native, 'lib');
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    for (const f of fs.readdirSync(lib)) {
      const src = path.join(lib, f);
      if (fs.lstatSync(src).isFile()) fs.symlinkSync(src, path.join(out, f));
    }
    const map = JSON.parse(fs.readFileSync(path.join(native, 'pg-symlinks.json'), 'utf8'));
    const pkgRoot = path.resolve(native, '..');
    for (const { source, target } of map) {
      const t = path.join(out, path.basename(target));
      fs.rmSync(t, { force: true });
      fs.symlinkSync(path.resolve(pkgRoot, source), t);
    }
  " "$INITDB" "$LIBDIR"
fi

PASSWORD="$(node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"
printf '%s' "$PASSWORD" > "$WORK/pwfile"
pg_env "$INITDB" -D "$DATA" -U "$ROLE" --auth=scram-sha-256 --pwfile="$WORK/pwfile" \
  -E UTF8 --locale-provider=icu --icu-locale=und --locale=C >"$WORK/initdb.log" 2>&1 \
  || { cat "$WORK/initdb.log" >&2; fail "initdb failed"; }
rm -f "$WORK/pwfile"

EXTRA=()
[ "$(uname -s)" = "Linux" ] && EXTRA=(-c dynamic_shared_memory_type=mmap)
pg_env "$PG_CTL" start -D "$DATA" -l "$WORK/server.log" -w -t 60 -o \
  "-c listen_addresses='' -c unix_socket_directories='$SOCK' -c unix_socket_permissions=0700 -c timezone=UTC -c log_timezone=UTC -p $PORT ${EXTRA[*]:-}" \
  >/dev/null || { cat "$WORK/server.log" >&2; fail "the server did not start"; }
SERVER_PID="$(sed -n 1p "$DATA/postmaster.pid")"

# ── a) the only address the children see ─────────────────────────────────────────────────────────
# Every PG* variable of the caller goes, not only the address: PGOPTIONS=-c timezone=… would undo UTC,
# and PGCLIENTENCODING or PGAPPNAME would change what the suite sees.
for name in $(compgen -e); do case "$name" in PG*) unset "$name" ;; esac; done
unset DATABASE_URL PCI_TEST_DB
ADMIN_URL="postgres://$ROLE:$PASSWORD@socket.invalid:$PORT/postgres?host=$SOCK"
TEST_URL="postgres://$ROLE:$PASSWORD@socket.invalid:$PORT/$DB?host=$SOCK"

# ── c) the server we reached is the one this run made; then the one database ─────────────────────
# The address, which holds the password, goes in the environment, not on the command line (`ps`).
ADMIN_URL="$ADMIN_URL" node --input-type=module -e "
  import pg from 'pg';
  const url = process.env.ADMIN_URL;
  const [data, db] = process.argv.slice(1);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const r = await c.query(\"select current_setting('data_directory') as d, current_setting('listen_addresses') as l, current_setting('TimeZone') as tz, current_setting('server_encoding') as enc\");
  const { d, l, tz, enc } = r.rows[0];
  if (d !== data) { console.error('REFUSED: reached the server of ' + d + ', not ' + data); process.exit(1); }
  if (l !== '' || tz !== 'UTC' || enc !== 'UTF8') { console.error('REFUSED: the server is not socket-only UTF8 UTC: ' + JSON.stringify(r.rows[0])); process.exit(1); }
  await c.query('create database ' + db);
  await c.end();
  console.error('==> ' + db + ' on a socket-only Postgres of the npm package (' + enc + ', ' + tz + ')');
" "$DATA" "$DB"

DATABASE_URL="$TEST_URL" npm run --silent migrate

# ── run ──────────────────────────────────────────────────────────────────────────────────────────
# One file at a time, like scripts/test-db.sh (its header says why). In the background with `wait`, so
# that a TERM sent to this script runs the cleanup at once instead of after the whole suite.
# In a process group of its own (job control on for this one job), so that the cleanup, and the next run
# after a KILL of this one, can stop the whole suite and not only npx.
set -m
DATABASE_URL="$TEST_URL" npx vitest run --no-file-parallelism "$@" &
CHILD_PID=$!
set +m
echo "$CHILD_PID" > "$WORK/suite.pgid"
set +e
wait "$CHILD_PID"
RC=$?
set -e
CHILD_PID=""
exit "$RC"
