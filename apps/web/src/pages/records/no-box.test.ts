// The Console's words name no "box": on the npm install the gateway runs on the person's own computer, and there is
// no box and no container to act on (docs/specs/the-npm-install-behaves-as-the-container-did.md, acceptance 12;
// review point 9). Every person-facing string these modules export is read, nested ones too. The words of the
// private callback origins belong to another change and are left out here.
//
// MUTATION: put "on the box" back into any of them → red.

import { describe, it, expect } from "vitest";
import * as settings from "./settings";
import * as exposure from "../../api/exposure";

function strings(v: unknown, at: string, out: Array<[string, string]>, depth = 0): void {
  if (typeof v === "string") out.push([at, v]);
  else if (typeof v === "function") {
    if ((v as (...a: unknown[]) => unknown).length <= 2) {
      try {
        const r = (v as (...a: unknown[]) => unknown)("https://invented.example", "invented");
        if (typeof r === "string") out.push([`${at}()`, r]);
      } catch {
        // a function that needs other arguments says nothing here
      }
    }
  } else if (v && typeof v === "object" && depth < 3) {
    for (const [k, x] of Object.entries(v)) strings(x, `${at}.${k}`, out, depth + 1);
  }
}

describe("no person-facing word of the Console names a box", () => {
  it("in the Settings record and the exposure words", () => {
    const found: Array<[string, string]> = [];
    for (const [name, mod] of [
      ["settings", settings],
      ["exposure", exposure],
    ] as const) {
      for (const [k, v] of Object.entries(mod)) {
        if (k.startsWith("PRIVATE_ORIGIN")) continue;
        strings(v, `${name}.${k}`, found);
      }
    }
    expect(found.length).toBeGreaterThan(20); // guard: the words were read
    expect(found.filter(([, text]) => /\bbox\b|box’s|box's/i.test(text))).toEqual([]);
  });
});
