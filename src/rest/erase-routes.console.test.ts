// The Console's erase body against the erase route's own token check (review S4). Until
// after-an-erase-a-bank-is-told-truly.md, the Console sent the word the person types ("ERASE") and the route
// answered every erase with a 400, while each side's tests passed on their own. This sends the body the Console
// builds (`eraseBodyFrom`, apps/web/src/pages/records/erase.ts) through `eraseRoute`, for each scope. DB-free: the
// erase itself is replaced; only the route's validation and token check run.
//
// The Console module is loaded by a computed path on purpose: the backend typecheck (NodeNext, rootDir src)
// does not follow it, and vitest loads it as it loads the Console's own tests.

import { describe, it, expect, vi } from "vitest";
import type { ServerResponse } from "node:http";
import type { RouteContext } from "./router.js";

const erased: Array<{ scope: string; connectionId?: string; sector?: string }> = [];
vi.mock("../core/erase.js", () => ({
  eraseData: async (_ctx: unknown, opts: { scope: string; connectionId?: string; sector?: string }) => {
    erased.push(opts);
    return { scope: opts.scope, deleted: {}, total: 0, plaid: [] };
  },
}));

type ConsoleErase = {
  eraseBodyFrom: (scope: "connection" | "sector" | "all", t: { connectionId?: string; sector?: string }) => Record<string, unknown>;
};
const CONSOLE_ERASE = new URL("../../apps/web/src/pages/records/erase.ts", import.meta.url).href;

function ctx(): { ctx: RouteContext; status: () => number } {
  let status = 0;
  const res = { headersSent: false, writeHead: (s: number) => ((status = s), res), setHeader() {}, end() {} };
  return { ctx: { res: res as unknown as ServerResponse } as RouteContext, status: () => status };
}

describe("the erase route accepts the body the Console sends, for every scope", () => {
  // MUTATION: put `confirm: ERASE_TOKEN` back in the Console's eraseBodyFrom → every scope reads 400 → red.
  it.each([
    ["connection", { connectionId: "3f1c2a7e-0000-4000-8000-00000000c0de" }],
    ["sector", { sector: "finance" }],
    ["all", {}],
  ] as const)("scope %s: the route runs the erase with the Console's own target", async (scope, target) => {
    const { eraseBodyFrom } = (await import(/* @vite-ignore */ CONSOLE_ERASE)) as ConsoleErase;
    const { eraseRoute } = await import("./erase-routes.js");
    erased.length = 0;
    const c = ctx();
    const outcome = await eraseRoute(c.ctx, eraseBodyFrom(scope, target), () => undefined).then(
      () => c.status(),
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    expect(outcome).toBe(200);
    expect(erased).toEqual([{ scope, ...target }]);
  });
});
