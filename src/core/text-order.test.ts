// The order of text that the gateway sorts itself does not depend on the machine's language
// (docs/specs/the-npm-install-behaves-as-the-container-did.md, acceptance 1). The container had no language,
// and Node then sorts as en-US.
//
// MUTATIONS: build the collator with no locale → the Swedish case goes red; put back a bare
// `a.localeCompare(b)` at any sort of src/ (src/connectors/homeassistant.ts, src/rest/finance-routes.ts,
// src/mcp/events.ts) → the guard goes red.

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TSX = import.meta.resolve("tsx");
const WORDS = ["z", "Å", "a", "ä", "b"];

function sortIn(lang: string, how: "compareText" | "bare"): string {
  const mod = pathToFileURL(path.join(ROOT, "src/core/text-order.ts")).href;
  const code = [
    `const { compareText } = await import(${JSON.stringify(mod)});`,
    `const words = ${JSON.stringify(WORDS)};`,
    how === "compareText"
      ? `console.log(words.sort(compareText).join(","));`
      : `console.log(words.sort((a, b) => a.localeCompare(b)).join(","));`,
  ].join("\n");
  const r = spawnSync(process.execPath, ["--import", TSX, "--input-type=module", "-e", code], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: lang, LC_ALL: lang },
    encoding: "utf8",
    timeout: 60_000,
  });
  if (r.status !== 0) throw new Error(`the child failed: ${r.stderr}`);
  return r.stdout.trim();
}

describe("the gateway's own sorts use the container's order, whatever the machine's language", () => {
  it("the guard: a Swedish machine sorts otherwise by default (so the next case can fail)", () => {
    expect(sortIn("sv_SE.UTF-8", "bare")).toBe("a,b,z,Å,ä");
  }, 90_000);

  it("on a Swedish machine, compareText sorts as en-US, as with no language", () => {
    expect(sortIn("sv_SE.UTF-8", "compareText")).toBe("a,Å,ä,b,z");
    expect(sortIn("C", "compareText")).toBe("a,Å,ä,b,z");
  }, 90_000);
});

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.ts$/.test(name) && !/\.test\.ts$|\.fixtures\.ts$/.test(name)) out.push(p);
  }
  return out;
}

describe("no sort in src/ takes the machine's language", () => {
  it("has no localeCompare without a locale, and no Intl.Collator without one", () => {
    const files = sources(path.join(ROOT, "src"));
    expect(files.length).toBeGreaterThan(100); // guard: the sources were found
    const found: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      // A call with one argument: no top-level comma inside its parentheses.
      for (const m of text.matchAll(/\.localeCompare\(((?:[^(),]|\([^()]*\))*)\)/g))
        found.push(`${path.relative(ROOT, f)}: localeCompare(${m[1]})`);
      for (const m of text.matchAll(/Intl\.Collator\(\s*(\)|undefined|\[\s*\])/g))
        found.push(`${path.relative(ROOT, f)}: Intl.Collator(${m[1]}`);
    }
    expect(found).toEqual([]);
  });
});
