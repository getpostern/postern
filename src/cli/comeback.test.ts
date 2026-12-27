// `start` says what brings Postern back after a crash or a restart of the computer, and what does not, and
// names the command that does (docs/specs/the-npm-install-behaves-as-the-container-did.md, item 4,
// acceptance 5). src/local/lifecycle.programs.test.ts finds the words in a real start's output.
//
// MUTATION: say nothing for a state, or drop the home hint from the command → red.

import { describe, it, expect } from "vitest";
import { comebackLines } from "./commands.js";

describe("what start says about coming back", () => {
  it("with no login entry: nothing brings it back, and the command that would", () => {
    const text = comebackLines("off", " --home /tmp/invented-home").join("\n");
    expect(text).toContain("Nothing starts it again after a crash or a restart of this computer.");
    expect(text).toContain("postern autostart on --home /tmp/invented-home");
  });

  it("with a login entry: it starts at login, and a start by hand is not restarted after a crash", () => {
    const text = comebackLines("on", "").join("\n");
    expect(text).toContain("It starts again when you log in.");
    expect(text).toContain("nothing restarts it after a crash");
  });

  it("with a broken login entry: the command that makes it again", () => {
    const text = comebackLines("broken", " --home /tmp/invented-home").join("\n");
    expect(text).toContain("broken");
    expect(text).toContain("postern autostart on --home /tmp/invented-home");
  });
});
