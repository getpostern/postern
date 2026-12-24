// The one writer of a saved request's position (src/wake/position.ts), held by reading the source: DB-free. Any
// statement in src/ that sets `wake_requests.position` outside that module, or a second statement that creates a row
// with one, turns this red. It reads SQL in template literals, where every statement of this codebase is written.

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Every template literal of a file that is a statement about saved requests or their deliveries. */
function statements(text: string): string[] {
  return [...text.matchAll(/`([^`]*)`/g)].map((m) => m[1]).filter((sql) => /\bwake_(requests|deliveries)\b/i.test(sql));
}

/** Does this statement write a position column (a request's `position`, a delivery's `position_to`), and how? */
function writesPosition(sql: string): "set" | "insert" | null {
  for (const m of sql.matchAll(/\bset\b([\s\S]*?)(?=\bwhere\b|\breturning\b|$)/gi)) if (/(^|[\s,])position(_to)?\s*=/i.test(m[1])) return "set";
  const ins = /\binsert\s+into\s+wake_(requests|deliveries)\s*\(([^)]*)\)/i.exec(sql);
  if (ins && /(^|[\s,])position(_to)?([\s,]|$)/i.test(ins[2])) return "insert";
  return null;
}

describe("a saved request's position has one writer", () => {
  // MUTATION: write the position in another statement (the sender's acceptance as it was, or a tick update) → red.
  it("no statement outside src/wake/position.ts sets one, and only subscribe and insertDelivery create a row with one", () => {
    const writers: string[] = [];
    for (const file of sources(SRC)) {
      for (const sql of statements(readFileSync(file, "utf8"))) {
        const how = writesPosition(sql);
        if (how) writers.push(`${relative(SRC, file)} ${how}`);
      }
    }
    expect(writers.sort()).toEqual(["wake/position.ts set", "wake/position.ts set", "wake/position.ts set", "wake/requests.ts insert", "wake/requests.ts insert"]);
  });

  it("the reader of statements sees what it must", () => {
    expect(writesPosition("update wake_requests set position = $2 where id = $1")).toBe("set");
    expect(writesPosition("update wake_requests set examined_to = $2, position = $3 where id = $1")).toBe("set");
    expect(writesPosition("update wake_requests set examined_to = $2 where id = $1 and position = $3")).toBeNull();
    expect(writesPosition("insert into wake_requests (id, position, examined_to) values ($1, $2, $2)")).toBe("insert");
    expect(writesPosition("update wake_deliveries set position_to = $2 where id = $1")).toBe("set");
    expect(writesPosition("delete from wake_deliveries where id = $1 returning position_to")).toBeNull();
  });
});
