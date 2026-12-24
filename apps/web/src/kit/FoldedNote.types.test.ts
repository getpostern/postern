// A TYPE-LEVEL test (validated by `tsc --noEmit`, the typecheck gate), in the style of
// ZeroState.types.test.ts. A folded note must say what it explains to a screen reader: the default
// "Why?" mark needs `about`, or the mark needs a `label` that names itself. Neither is a compile
// error. If the props loosened to allow it, the expect-error directive below would go unused and
// typecheck would fail. (This comment avoids starting a line with the directive text.)
//
// MUTATION: make `about` optional in the first arm of FoldedNoteProps → the directive is unused →
// `npm run typecheck` fails.

import { describe, expect, it } from "vitest";
import { FoldedNote, type FoldedNoteProps } from "./FoldedNote";

const withAbout: FoldedNoteProps = { about: "the stream list", children: "proof" };
const withLabel: FoldedNoteProps = { label: "How wake-ups work", children: "proof" };

// @ts-expect-error — neither `about` nor `label`: ten such marks would be ten buttons named "Why?".
const neither: FoldedNoteProps = { children: "proof" };

void withAbout;
void withLabel;
void neither;

describe("FoldedNote types", () => {
  it("exports the component (the type assertions above are the real test, checked by tsc)", () => {
    expect(typeof FoldedNote).toBe("function");
  });
});
