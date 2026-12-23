// Every act of the person that makes a connection deliver again stamps `activated_at` (migration 0027; design
// note docs/specs/when-a-source-goes-quiet.design.md, 1.4), in every path, today's and any added later: a
// reconnect is an upsert of a connector on (credential_id, sector), the end of a hold clears `refused_at`, and a
// resume flips 'paused' to 'active'. A path that misses the stamp tells the person's own act as a fault: the
// connection reads overdue from the moment it is reconnected until its first run ends.
//
// This reads the SQL of the shipped source, so a new reconnect path that forgets the stamp fails here. The
// database tests (src/core/person-acts.db.test.ts and the route tests) show that the statements do what they say.

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Every template literal of the source that writes connectors, with where it is. */
function statements(): { where: string; sql: string }[] {
  const out: { where: string; sql: string }[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/`([^`]*)`/g)) {
      const sql = m[1].replace(/\s+/g, " ");
      if (/\b(insert into|update) connectors\b/i.test(sql)) out.push({ where: path.relative(SRC, file), sql });
    }
  }
  return out;
}

const RECONNECT = /on conflict \(credential_id, sector\) do update/i;
const HOLD_ENDS = /set refused_at = null/i;
const RESUME = /update connectors set status = 'active'.*status = 'paused'/i;
// The moment of the write, not the transaction's start: a run that ends between a reconnect's begin and its write
// must not count as a run after the act.
const STAMP = /activated_at = clock_timestamp\(\)/i;

describe("every act of the person that makes a connection deliver again stamps activated_at", () => {
  const all = statements();
  const acts = all.filter((s) => RECONNECT.test(s.sql) || HOLD_ENDS.test(s.sql) || RESUME.test(s.sql));

  it("finds the paths it guards (a scan that finds none proves nothing)", () => {
    // Reconnects: a credential pasted again (two shapes), Apple, Gmail, an OAuth consent, a Plaid link. Holds that
    // end: a bank re-approval, an OAuth app set again. And the resume.
    expect(acts.length).toBeGreaterThanOrEqual(9);
    const files = new Set(acts.map((s) => s.where));
    for (const f of ["core/lifecycle.ts", "rest/admin.ts", "rest/google-onboard.ts", "rest/oauth-routes.ts", "rest/plaid-routes.ts", "connectors/plaid.ts"]) {
      expect(files).toContain(f);
    }
  });

  it("each of them stamps it", () => {
    const missing = acts.filter((s) => !STAMP.test(s.sql)).map((s) => `${s.where}: ${s.sql.slice(0, 120)}`);
    expect(missing).toEqual([]);
  });

  it("a write that is not the person's act never stamps it (a run, a pause, a revoke, a push start)", () => {
    const others = all.filter((s) => !acts.includes(s) && STAMP.test(s.sql)).map((s) => `${s.where}: ${s.sql.slice(0, 120)}`);
    expect(others).toEqual([]);
  });
});
