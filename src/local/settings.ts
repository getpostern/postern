// The settings of an install made with the one command: `<home>/settings.env`, the ONE place (plan,
// acceptance 14). It is read the same way for a start by hand and a start at login, because the command never
// reads a gateway setting from the shell's environment: a stray DATABASE_URL in a developer's shell must
// never point Postern at another project's database, and a start at login has no shell at all.
//
// FORMAT. `KEY=VALUE` lines. A line that starts with `#` is a comment. Nothing else is a comment: a `#` inside
// a value is part of the value (a trailing comment once became a vault key id, ADR 0033). One pair of
// matching quotes around a whole value is removed. An empty value means unset, as compose's `${VAR:-}` does.
// No dotenv: one parser, one precedence, no second delivery path (src/secrets/packaging.test.ts).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { PosternHome, Settings } from "./seams.js";
import { LocalRefusal } from "./home.js";

/**
 * The keys that settings.env may hold: every variable that docker-compose.yml delivers to the gateway,
 * except those in REFUSED_KEYS. A test derives the compose list and holds the two together.
 */
export const SETTING_KEYS = [
  "DATABASE_URL",
  "REST_PORT",
  "REST_ALLOWED_HOSTS",
  "PCI_CONSOLE_DIR",
  "MCP_HTTP_PORT",
  "MCP_PUBLIC_URL",
  "MCP_TRUSTED_PROXIES",
  "PCI_PUBLIC_BASE_URL",
  "PCI_CONSOLE_SUCCESS_URL",
  "PCI_MASTER_KEY",
  "PCI_MASTER_KEY_ID",
  "HA_URL",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "MICROSOFT_OAUTH_CLIENT_ID",
  "MICROSOFT_OAUTH_CLIENT_SECRET",
  "WHOOP_OAUTH_CLIENT_ID",
  "WHOOP_OAUTH_CLIENT_SECRET",
  "PLAID_CLIENT_ID",
  "PLAID_SECRET",
  "PLAID_ENV",
  "PCI_INGEST_DEBUG_DIR",
  "PCI_RETRY_5XX_BASE_MS",
] as const;

/** Keys the image takes that this path refuses, each with the reason the person is told. */
export const REFUSED_KEYS: Readonly<Record<string, string>> = {
  REST_HOST:
    "the Console and the admin routes listen on this machine only; on this path no container stands " +
    "between the port and the network, so the bind address is not a setting (SECURITY.md)",
  MCP_HTTP_HOST: "the agent edge listens on this machine only; reach it from away through a tunnel",
  PCI_MASTER_KEY_PATH: "the vault key lives in the home folder, at vault/master.key",
  POSTGRES_USER: "Postern creates and owns its database; give DATABASE_URL to use your own Postgres",
  POSTGRES_PASSWORD: "Postern makes a random database password; give DATABASE_URL to use your own Postgres",
  POSTGRES_DB: "Postern creates and owns its database; give DATABASE_URL to use your own Postgres",
  POSTERN_VERSION: "the version is the installed package's version",
};

/** The default ports on this path: the agent edge is ON, as the compose file turns it on. */
export const DEFAULT_REST_PORT = 8787;
export const DEFAULT_MCP_HTTP_PORT = 8788;

const KEY_SHAPE = /^[A-Z][A-Z0-9_]*$/;

export function parseSettings(text: string, file: string): Settings {
  const values: Record<string, string> = {};
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const eq = line.indexOf("=");
    const where = `${file}, line ${i + 1}`;
    if (eq <= 0) throw new LocalRefusal(`${where} is not KEY=VALUE. Nothing was changed.`);
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (!KEY_SHAPE.test(key))
      throw new LocalRefusal(`${where}: "${key}" is not a setting name. Nothing was changed.`);
    if (key in REFUSED_KEYS) {
      throw new LocalRefusal(
        `${where}: ${key} is not a setting here: ${REFUSED_KEYS[key]}. Nothing was changed.`,
      );
    }
    if (!(SETTING_KEYS as readonly string[]).includes(key)) {
      throw new LocalRefusal(
        `${where}: ${key} is not a setting Postern knows (a misspelt name would do nothing at all). ` +
          `The settings are: ${SETTING_KEYS.join(", ")}. Nothing was changed.`,
      );
    }
    if (key in values) throw new LocalRefusal(`${where}: ${key} is set twice. Nothing was changed.`);
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    if (value === "") return; // empty means unset
    if (key === "REST_PORT" && value === "0") {
      throw new LocalRefusal(
        `${where}: REST_PORT=0 would turn the Console off, and the Console is where sources are connected. ` +
          `Choose a port. Nothing was changed.`,
      );
    }
    if (key === "REST_PORT" || key === "MCP_HTTP_PORT") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new LocalRefusal(
          `${where}: ${key} must be a port number (0 turns that edge off). Nothing was changed.`,
        );
      }
    }
    values[key] = value;
  });
  return { values, databaseUrl: values.DATABASE_URL ?? null };
}

/** The install's settings; none when the file does not exist yet. */
export function readSettings(home: PosternHome): Settings {
  if (!existsSync(home.settingsFile)) return { values: {}, databaseUrl: null };
  return parseSettings(readFileSync(home.settingsFile, "utf8"), home.settingsFile);
}

export function restPort(settings: Settings): number {
  return settings.values.REST_PORT !== undefined ? Number(settings.values.REST_PORT) : DEFAULT_REST_PORT;
}

export function mcpPort(settings: Settings): number {
  return settings.values.MCP_HTTP_PORT !== undefined
    ? Number(settings.values.MCP_HTTP_PORT)
    : DEFAULT_MCP_HTTP_PORT;
}

const TEMPLATE = `# Postern settings. One KEY=VALUE per line. A line that starts with # is a comment.
# Only your user can read this file: a provider's secret may live here.
# Postern reads its settings from this file only, never from your shell, so a start at login and a
# start by hand are the same. Restart Postern after a change: postern restart
#
# The Console and admin port, and the agent port (0 turns that edge off). Moving REST_PORT moves the
# OAuth redirect address that you register with a provider.
#REST_PORT=${DEFAULT_REST_PORT}
#MCP_HTTP_PORT=${DEFAULT_MCP_HTTP_PORT}
#
# Your own Postgres. When set, Postern starts no database of its own.
#DATABASE_URL=postgres://user:password@host:5432/dbname
#
# The other settings. docs/SETUP.md in the Postern repository describes them:
# https://github.com/getpostern/postern/blob/main/docs/SETUP.md
# ${SETTING_KEYS.filter((k) => !["DATABASE_URL", "REST_PORT", "MCP_HTTP_PORT"].includes(k)).join(", ")}
`;

/** Write the commented settings file on a first start. Never over an existing file. */
export function writeSettingsTemplate(home: PosternHome): void {
  try {
    writeFileSync(home.settingsFile, TEMPLATE, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

/**
 * The inherited variables that a process of this install keeps: what any program needs to run (where its
 * programs and its home are, who runs it, its language, time zone and temporary folder), and nothing that
 * changes WHAT runs. An allow-list, never a deny-list: NODE_OPTIONS loads code into the gateway and can open
 * a debugger port, NODE_TLS_REJECT_UNAUTHORIZED and NODE_EXTRA_CA_CERTS change whom it trusts, the PG
 * variables change how the database driver connects, and a start at login has none of them, so a start by
 * hand must not have them either. Proxy variables are not kept: neither the image nor this path routes
 * provider calls through a proxy today (Node's own fetch ignores them unless told otherwise), and a knob
 * that reaches nothing is worse than none.
 *
 * THE ZONE IS NOT INHERITED: every process of this install runs on UTC, as the container did (src/utc.ts). The
 * shell's TZ is replaced, never kept; and TZ is always present, because the supervisor deletes every key this
 * function does not return, and deleting TZ puts Node back on the machine's zone at once.
 */
export const INHERITED_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LANGUAGE",
  "TMPDIR",
  "TMP",
  "TEMP",
];

/** The inherited environment, reduced to INHERITED_KEYS and the locale's LC_* variables, with TZ=UTC. */
export function inheritedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (INHERITED_KEYS.includes(k) || /^LC_[A-Z]+$/.test(k))) out[k] = v;
  }
  out.TZ = "UTC";
  return out;
}

/**
 * The environment the gateway runs with: the inherited one reduced to INHERITED_KEYS, then the settings, then
 * what the command itself decides. Never a bind address: the code's default (127.0.0.1) holds.
 */
export function gatewayEnv(
  inherited: NodeJS.ProcessEnv,
  settings: Settings,
  decided: { databaseUrl: string; vaultKeyFile: string },
): NodeJS.ProcessEnv {
  const env = inheritedEnv(inherited);
  for (const [k, v] of Object.entries(settings.values)) env[k] = v;
  env.DATABASE_URL = decided.databaseUrl;
  env.PCI_MASTER_KEY_PATH = decided.vaultKeyFile;
  env.REST_PORT = String(restPort(settings));
  env.MCP_HTTP_PORT = String(mcpPort(settings));
  env.POSTERN_INSTALL = "npm";
  return env;
}
