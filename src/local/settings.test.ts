import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSettings,
  gatewayEnv,
  inheritedEnv,
  writeSettingsTemplate,
  SETTING_KEYS,
  REFUSED_KEYS,
} from "./settings.js";
import { LocalRefusal, resolveHome } from "./home.js";

const decided = {
  databaseUrl: "postgres://pci:x@localhost:54321/pci?host=%2Fh%2Frun",
  vaultKeyFile: "/h/vault/master.key",
};

describe("settings.env is the one place (plan, acceptance 14)", () => {
  it("holds every setting the image takes from its settings file, except the ones this path refuses", () => {
    // The image's settings are what docker-compose.yml delivers to the gateway container. Derived from the
    // file, so a variable added to the image without a decision here turns this red.
    const compose = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
    const app = compose.slice(compose.indexOf("\n  app:"));
    const env = app.slice(app.indexOf("environment:"), app.indexOf("\n    ports:"));
    const delivered = [...env.matchAll(/^ {6}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]);
    expect(delivered.length).toBeGreaterThan(20); // guard: the block was found
    const covered = [...SETTING_KEYS, ...Object.keys(REFUSED_KEYS)];
    expect(delivered.filter((k) => !covered.includes(k))).toEqual([]);
    // …and every key here is one the image knows (or a refused image-only one), so none is invented.
    for (const k of SETTING_KEYS) expect(delivered).toContain(k);
  });

  it("parses KEY=VALUE, comments, quotes, and empty-as-unset; a # inside a value is part of it", () => {
    const s = parseSettings(
      `# a comment\n\nREST_PORT=47001\nHA_URL="http://192.0.2.10:8123"\nPLAID_ENV=\nPCI_MASTER_KEY_ID=label # not a comment\n`,
      "settings.env",
    );
    expect(s.values).toEqual({
      REST_PORT: "47001",
      HA_URL: "http://192.0.2.10:8123",
      PCI_MASTER_KEY_ID: "label # not a comment",
    });
    expect(s.databaseUrl).toBeNull();
    expect(parseSettings("DATABASE_URL=postgres://u:p@db.example/x\n", "f").databaseUrl).toBe(
      "postgres://u:p@db.example/x",
    );
  });

  it("refuses a bind address, the key path, an unknown key, a repeated key and a bad port, naming the line", () => {
    for (const [text, why] of [
      ["REST_HOST=0.0.0.0", /REST_HOST is not a setting here/],
      ["MCP_HTTP_HOST=0.0.0.0", /MCP_HTTP_HOST is not a setting here/],
      ["PCI_MASTER_KEY_PATH=/elsewhere/key", /vault\/master\.key/],
      ["REST_PROT=1", /not a setting Postern knows/],
      ["REST_PORT=1\nREST_PORT=2", /line 2: REST_PORT is set twice/],
      ["REST_PORT=http", /port number/],
      ["REST_PORT=0", /would turn the Console off/],
      ["just words", /not KEY=VALUE/],
    ] as const) {
      expect(() => parseSettings(text, "settings.env")).toThrow(LocalRefusal);
      expect(() => parseSettings(text, "settings.env")).toThrow(why);
    }
  });
});

describe("the gateway's environment comes from settings.env, never from the shell", () => {
  it("drops every gateway and driver variable of the shell, then sets the decided ones", () => {
    const shell = {
      PATH: "/usr/bin",
      HOME: "/home/someone",
      DATABASE_URL: "postgres://other:project@localhost:5432/theirs",
      PGHOST: "db.example",
      PGPASSWORD: "x",
      PCI_TEST_DB: "1",
      REST_HOST: "0.0.0.0",
      MCP_HTTP_HOST: "0.0.0.0",
      PLAID_SECRET: "from-the-shell",
      HA_URL: "http://192.0.2.99:8123",
    };
    const env = gatewayEnv(shell, parseSettings("PLAID_SECRET=from-the-file\n", "f"), decided);
    expect(env.DATABASE_URL).toBe(decided.databaseUrl);
    expect(env.PLAID_SECRET).toBe("from-the-file");
    for (const k of ["PGHOST", "PGPASSWORD", "PCI_TEST_DB", "HA_URL"]) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.POSTERN_INSTALL).toBe("npm");
  });

  it("never sets a bind address, so the code's default (127.0.0.1) holds (plan, acceptance 13)", () => {
    const env = gatewayEnv(
      { REST_HOST: "0.0.0.0", MCP_HTTP_HOST: "::" },
      { values: {}, databaseUrl: null },
      decided,
    );
    expect("REST_HOST" in env).toBe(false);
    expect("MCP_HTTP_HOST" in env).toBe(false);
  });

  it("turns the agent edge on by default, as the compose file does (plan, acceptance 2)", () => {
    const env = gatewayEnv({}, { values: {}, databaseUrl: null }, decided);
    expect(env.MCP_HTTP_PORT).toBe("8788");
    expect(env.REST_PORT).toBe("8787");
    expect(gatewayEnv({}, parseSettings("MCP_HTTP_PORT=0\n", "f"), decided).MCP_HTTP_PORT).toBe("0");
  });
});

describe("what a process of this install inherits is an allow-list (security review, finding 1)", () => {
  it("keeps what a program needs to run, and drops Node's, TLS, proxy and database driver variables", () => {
    const shell = {
      PATH: "/usr/bin",
      HOME: "/home/someone",
      USER: "someone",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "Europe/Paris",
      TMPDIR: "/tmp/x",
      NODE_OPTIONS: "--inspect=127.0.0.1:0",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      NODE_EXTRA_CA_CERTS: "/tmp/ca.pem",
      HTTPS_PROXY: "http://proxy.example:3128",
      PGSSLMODE: "require",
      LD_PRELOAD: "/tmp/evil.so",
      SOMETHING_ELSE: "x",
    };
    expect(inheritedEnv(shell)).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/someone",
      USER: "someone",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp/x",
    });
    const env = gatewayEnv(shell, { values: {}, databaseUrl: null }, decided);
    for (const k of [
      "NODE_OPTIONS",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "HTTPS_PROXY",
      "PGSSLMODE",
      "LD_PRELOAD",
    ]) {
      expect(env[k]).toBeUndefined();
    }
  });
});

// The commented file a first start writes is the person's first view of the settings. No image is published any
// more, so it must not describe the settings as the image's. MUTATION: put back "Every other setting the
// container image takes from its .env", or drop the pointer to docs/SETUP.md → red.
describe("the settings file a first start writes", () => {
  it("parses to no setting, lists every other key, and points at docs/SETUP.md, not at an image or its .env", () => {
    const dir = mkdtempSync(join(tmpdir(), "postern-settings-template-"));
    try {
      const home = resolveHome({ home: dir });
      writeSettingsTemplate(home);
      const text = readFileSync(home.settingsFile, "utf8");
      expect(parseSettings(text, home.settingsFile).values).toEqual({});
      expect(text).toContain("docs/SETUP.md");
      for (const k of SETTING_KEYS) expect(text).toContain(k);
      expect(text).not.toMatch(/image|container|docker|compose/i);
      expect(text.replace(/settings\.env/g, "")).not.toContain(".env");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Item 1 of docs/specs/the-npm-install-behaves-as-the-container-did.md: every process of the install runs on UTC,
// as the container did, whatever zone the shell or the machine has. The supervisor deletes every key that
// inheritedEnv does not return, and deleting TZ puts Node back on the machine's zone, so TZ must always be there.
// MUTATION: inherit the shell's TZ again (or drop the `out.TZ` line) → red.
describe("a process of this install runs on UTC, whatever the shell's zone", () => {
  for (const zone of ["Asia/Kolkata", "America/Los_Angeles", undefined]) {
    it(`gives TZ=UTC to the processes it starts and to the gateway (shell zone: ${zone ?? "none"})`, () => {
      const shell: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/home/someone" };
      if (zone) shell.TZ = zone;
      expect(inheritedEnv(shell).TZ).toBe("UTC");
      expect(gatewayEnv(shell, parseSettings("REST_PORT=40100\n", "f"), decided).TZ).toBe("UTC");
    });
  }
});
