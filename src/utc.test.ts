// Every entry of the program runs on UTC before any of its modules makes a date
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 1, acceptance 1).
//
// A child process gets the environment of the login entry (the PATH that the entry writes, POSTERN_SERVICE=1,
// no language), plus a zone east or west of UTC, as a machine in that zone gives it. It imports an entry of the
// program and then makes a date from a time without a zone, in plain JavaScript and in a dependency (ical.js
// `toJSDate`, the call that stored all-day events a day early). Both must be UTC midnight.
//
// MUTATIONS: remove `import "../utc.js"` from src/cli/main.ts, or `import "./utc.js"` from src/index.ts → the
// behaviour cases go red; put any other import, or an `export … from`, above it → the order cases go red.

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX = import.meta.resolve("tsx");
const ENTRIES = {
  "the postern command (src/cli/main.ts)": "src/cli/main.ts",
  "the gateway (src/index.ts)": "src/index.ts",
} as const;

/** The environment that a login entry gives (src/local/autostart.ts servicePath), with a machine zone. */
function loginEnv(zone: string): NodeJS.ProcessEnv {
  return {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: tmpdir(),
    POSTERN_SERVICE: "1",
    TZ: zone,
  };
}

function datesAfterImport(entry: string, zone: string): { plain: string; dependency: string; zone: string } {
  const code = [
    `await import(${JSON.stringify(pathToFileURL(path.join(ROOT, entry)).href)});`,
    `const ICAL = (await import("ical.js")).default;`,
    `console.log(JSON.stringify({`,
    `  plain: new Date(2026, 2, 10).toISOString(),`,
    `  dependency: ICAL.Time.fromDateString("2026-03-10").toJSDate().toISOString(),`,
    `  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,`,
    `}));`,
    `process.exit(0);`,
  ].join("\n");
  const r = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "-e", code], {
    cwd: ROOT,
    env: loginEnv(zone),
    encoding: "utf8",
    timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(`the child failed (${r.status}): ${r.stderr}`);
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as { plain: string; dependency: string; zone: string };
}

describe("every entry of the program runs on UTC, in the login entry's environment", () => {
  for (const [name, entry] of Object.entries(ENTRIES)) {
    for (const zone of ["Asia/Kolkata", "America/Los_Angeles"]) {
      it(`${name}, on a machine in ${zone}`, () => {
        const got = datesAfterImport(entry, zone);
        expect(got).toEqual({
          plain: "2026-03-10T00:00:00.000Z",
          dependency: "2026-03-10T00:00:00.000Z",
          zone: "UTC",
        });
      }, 90_000);
    }
  }

  it("the guard: without an entry, the same child is in the machine's zone (so the cases above can fail)", () => {
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", "console.log(new Date(2026, 2, 10).toISOString())"],
      { cwd: ROOT, env: loginEnv("Asia/Kolkata"), encoding: "utf8" },
    );
    expect(r.stdout.trim()).toBe("2026-03-09T18:30:00.000Z");
  });
});

/**
 * The module specifiers of a file's static imports AND re-exports (`export … from`), in order: a re-export loads
 * its module as an import does, and one above the zone import would run first.
 */
function importsOf(file: string): string[] {
  const text = readFileSync(path.join(ROOT, file), "utf8");
  return [...text.matchAll(/^(?:import|export)\s+(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gms)].map(
    (m) => m[1],
  );
}

describe("the zone module is the FIRST import of each entry (a later merge must not put one above it)", () => {
  it("src/cli/main.ts", () => {
    const imports = importsOf("src/cli/main.ts");
    expect(imports.length).toBeGreaterThan(3); // guard: the imports were found
    expect(imports[0]).toBe("../utc.js");
  });

  it("src/index.ts", () => {
    const imports = importsOf("src/index.ts");
    expect(imports.length).toBeGreaterThan(5); // guard: the imports were found
    expect(imports[0]).toBe("./utc.js");
  });
});
