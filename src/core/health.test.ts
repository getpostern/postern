// The health read's words when the vault key cannot be read (no database: the key is mocked away).

import { describe, it, expect, vi } from "vitest";

vi.mock("../secrets/key.js", () => ({
  purposeKey: () => {
    throw new Error("invented: no key file at an invented path");
  },
}));

const { decodeHealthCursor, HEALTH_CURSOR_CHARS } = await import("./health.js");
const { CursorKeyUnavailable } = await import("./errors.js");

describe("a health read with an unusable vault key", () => {
  // Mutation: the health read throws the get_changes words.
  it("says that reading the health of connections is unavailable, and nothing of the cause", () => {
    const sealed = Buffer.alloc(57);
    sealed[0] = 1; // a position's version: the read gets as far as the key
    const text = sealed.toString("base64url");
    expect(text).toHaveLength(HEALTH_CURSOR_CHARS);
    let thrown: unknown;
    try {
      decodeHealthCursor(text, "00000000-0000-0000-0000-000000000001");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CursorKeyUnavailable);
    expect((thrown as Error).message).toBe("Reading the health of connections is unavailable: Postern cannot read its vault key. Tell the person who runs Postern.");
    expect((thrown as Error).message).not.toMatch(/get_changes|invented/);
  });

  it("get_changes keeps its own words", () => {
    expect(new CursorKeyUnavailable().message).toBe("get_changes is unavailable: Postern cannot read its vault key. Tell the person who runs Postern.");
  });
});
