// Every sweep takes its fence from sweepFence() (src/sync/fence.ts). A fence taken any other way, such as a
// plain `new Date()`, ties with a row an earlier run wrote in the same millisecond, and the sweep then keeps
// a row the source no longer has (src/sync/sweep-fence.db.test.ts shows it through the runner). Nothing in
// the types stops a caller from doing that, so this reads the sources: it finds every call of
// reconcileObjectSnapshot in product code by itself, so a new connector is covered without an edit here,
// and checks where each call's fence comes from. A fence it cannot trace to sweepFence() fails the test.

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FENCE_ARG = 4; // reconcileObjectSnapshot(connectionId, sector, object, liveSourceIds, startedAt, window?)

function productFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...productFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts"))
      out.push(full);
  }
  return out;
}

const calleeName = (call: ts.CallExpression): string | null =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : null;

const isSweepFenceCall = (node: ts.Node | undefined): boolean =>
  node != null &&
  ts.isCallExpression(node) &&
  calleeName(node) === "sweepFence" &&
  node.arguments.length === 0;

/** Every value given to `name` inside `scope`: its declarations' initializers and the right side of each assignment. */
function valuesOf(name: string, scope: ts.Node): { declared: number; values: (ts.Expression | undefined)[] } {
  let declared = 0;
  const values: (ts.Expression | undefined)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      declared++;
      values.push(node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      ts.isIdentifier(node.left) &&
      node.left.text === name &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      values.push(node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return { declared, values };
}

function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | null {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) if (ts.isFunctionLike(n)) return n;
  return null;
}

interface Site {
  file: string;
  line: number;
  problem: string | null;
}

/** Each call of reconcileObjectSnapshot in one file, with what is wrong with its fence (null: sweepFence()). */
function sitesIn(file: string): Site[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const sites: Site[] = [];
  const where = (node: ts.Node) => ({
    file: path.relative(SRC, file),
    line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
  });
  const check = (call: ts.CallExpression): string | null => {
    const fence = call.arguments[FENCE_ARG];
    if (fence == null) return "no fence argument";
    if (isSweepFenceCall(fence)) return null;
    if (!ts.isIdentifier(fence)) return `the fence is \`${fence.getText(source)}\`, not sweepFence()`;
    const fn = enclosingFunction(call);
    if (fn == null) return `cannot find the function that holds \`${fence.text}\``;
    if (fn.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === fence.text)) {
      return `the fence \`${fence.text}\` is a parameter; take sweepFence() where the read starts`;
    }
    const { declared, values } = valuesOf(fence.text, fn);
    if (declared === 0) return `\`${fence.text}\` is not declared in the calling function`;
    const wrong = values.find((v) => !isSweepFenceCall(v));
    if (wrong !== undefined)
      return `\`${fence.text}\` is set to \`${wrong.getText(source)}\`, not sweepFence()`;
    if (values.some((v) => v == null)) return `\`${fence.text}\` is declared without sweepFence()`;
    return null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeName(node) === "reconcileObjectSnapshot") {
      sites.push({ ...where(node), problem: check(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

describe("every sweep takes its fence from sweepFence()", () => {
  const sites = productFiles(SRC).flatMap(sitesIn);

  it("finds the callers by itself (a floor: the five connectors that sweep today)", () => {
    const files = new Set(sites.map((s) => s.file));
    for (const f of ["gmail", "icloud-mail", "microsoft", "plaid", "simplefin"]) {
      expect(files, `no reconcileObjectSnapshot call found in connectors/${f}.ts`).toContain(
        path.join("connectors", `${f}.ts`),
      );
    }
    expect(sites.length).toBeGreaterThanOrEqual(7);
  });

  it("each caller's fence is sweepFence(), at every place the fence is set", () => {
    const wrong = sites.filter((s) => s.problem != null).map((s) => `${s.file}:${s.line}: ${s.problem}`);
    expect(wrong).toEqual([]);
  });
});
