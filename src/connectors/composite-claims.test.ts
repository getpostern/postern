// The claims a composite connector declares are its parts' (composite-claims.ts). Pure.

import { describe, it, expect } from "vitest";
import type { SyncPolicy } from "./types.js";
import { partClaims, withPartClaims } from "./composite-claims.js";

const POLL: SyncPolicy = { mode: "poll", defaultIntervalSec: 600, supportsIncremental: true };
const part = (claims?: SyncPolicy["claims"]) => ({ policy: { ...POLL, ...(claims ? { claims } : {}) } });

describe("a composite declares its parts' claims", () => {
  it("per object, from the part that declares it; none when no part declares any", () => {
    expect(partClaims([part(), part()])).toBeUndefined();
    expect(partClaims([part({ message: { removed: "a" } }), part(), part({ calendar_event: { appeared: "b" } })])).toEqual({
      message: { removed: "a" },
      calendar_event: { appeared: "b" },
    });
  });

  // Mutation: the second declaration overwrites the first.
  it("refuses two parts that declare one object", () => {
    expect(() => partClaims([part({ contact: { appeared: "a" } }), part({ contact: { removed: "b" } })])).toThrow(/two parts/);
  });

  it("keeps the base policy and replaces its claims with the parts' (a base claim no part makes is dropped)", () => {
    const base: SyncPolicy = { ...POLL, minIntervalSec: 300, claims: { message: { appeared: "stale" } } };
    expect(withPartClaims(base, [part({ calendar_event: { appeared: "b" } })])).toEqual({
      ...POLL,
      minIntervalSec: 300,
      claims: { calendar_event: { appeared: "b" } },
    });
    expect(withPartClaims(base, [part()])).toEqual({ ...POLL, minIntervalSec: 300 });
  });
});
