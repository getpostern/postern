import { readFileSync } from "node:fs";

let cached: string | null = null;

/** The installed package's version, read from its package.json (two folders above src/local or dist/local). */
export function packageVersion(): string {
  cached ??= (
    JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
  ).version;
  return cached;
}
