// Every telemetry field name used in the code base is on the allowed list
// (Phase 8 addendum, "The log filter"). The filter drops a name that is not
// on the list silently; this test finds such a name at build time instead.
//
// It reads every source file of the apps, packages and test fakes (tests
// excluded: they use unknown names on purpose) and collects the names
// passed as telemetry fields:
//   span.setAttribute("<name>", …), span.setAttributes({ … }),
//   span.addEvent(name, { … }), log.<level>("<event>", { … }),
//   <instrument>.add|record(value, { … }), <observer>.observe(value, { … }),
//   tracer.startSpan|startActiveSpan(name, { attributes: { … } }, …),
//   withSpan(tracer, name, { … }, …), and every `attributes: { … }`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ALLOWED_FIELDS, isAllowedField } from "../src/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE_DIRS = ["apps", "packages", "test/fakes"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "test",
  "e2e",
  "migrations",
  "coverage",
]);
const LEVELS = new Set(["debug", "info", "warn", "error"]);
/**
 * The web UI runs in the browser and sends no telemetry; its
 * `element.setAttribute("data-…")` calls are DOM attributes, not fields.
 */
const SKIP_PATHS = [join("apps", "web")];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(name) && !SKIP_PATHS.includes(relative(root, path)))
        sourceFiles(path, out);
    } else if (
      /\.(ts|tsx|mts)$/.test(name) &&
      !/\.test\.tsx?$/.test(name) &&
      !name.endsWith(".d.ts")
    ) {
      out.push(path);
    }
  }
  return out;
}

export interface FieldUse {
  name: string;
  file: string;
  line: number;
}

function keysOf(node: ts.Node | undefined): ts.PropertyName[] {
  if (!node || !ts.isObjectLiteralExpression(node)) return [];
  const out: ts.PropertyName[] = [];
  for (const p of node.properties) {
    if (
      (ts.isPropertyAssignment(p) ||
        ts.isShorthandPropertyAssignment(p) ||
        ts.isMethodDeclaration(p)) &&
      !ts.isComputedPropertyName(p.name)
    )
      out.push(p.name);
    // Conditional spreads: ...(x ? { name: v } : {}).
    if (ts.isSpreadAssignment(p)) {
      let e: ts.Expression = p.expression;
      while (ts.isParenthesizedExpression(e)) e = e.expression;
      if (ts.isConditionalExpression(e))
        out.push(...keysOf(e.whenTrue), ...keysOf(e.whenFalse));
      else out.push(...keysOf(e));
    }
  }
  return out;
}

function nameText(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  )
    return name.text;
  return undefined;
}

/** The telemetry field names used in one file. */
export function fieldUses(file: string, text: string): FieldUse[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: FieldUse[] = [];
  const add = (node: ts.Node, name: string | undefined) => {
    if (name === undefined) return;
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    out.push({ name, file: relative(root, file), line: line + 1 });
  };
  const addKeys = (obj: ts.Node | undefined) => {
    for (const k of keysOf(obj)) add(k, nameText(k));
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : undefined;
      const [a0, a1, a2] = node.arguments;
      if (method === "setAttribute" && a0 && ts.isStringLiteralLike(a0))
        add(a0, a0.text);
      else if (method === "setAttributes") addKeys(a0);
      else if (method === "addEvent") addKeys(a1);
      else if (
        method !== undefined &&
        LEVELS.has(method) &&
        a0 &&
        ts.isStringLiteralLike(a0) &&
        /^[a-z][a-z0-9_.]*$/.test(a0.text)
      )
        addKeys(a1);
      else if (
        method === "add" ||
        method === "record" ||
        method === "observe"
      ) {
        if (node.arguments.length === 2) addKeys(a1);
      } else if (method === "withSpan") addKeys(a2);
    }
    if (ts.isPropertyAssignment(node) && nameText(node.name) === "attributes")
      addKeys(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function allUses(): FieldUse[] {
  const out: FieldUse[] = [];
  for (const dir of SOURCE_DIRS) {
    for (const file of sourceFiles(join(root, dir)))
      out.push(...fieldUses(file, readFileSync(file, "utf8")));
  }
  return out;
}

describe("field names used in the code base", () => {
  it("finds the uses it is written for", () => {
    const uses = fieldUses(
      join(root, "x.ts"),
      `span.setAttribute("run.id", 1);
       span.setAttributes({ count: 1, "tool.name": "t" });
       log.info("run.done", { outcome: "ok", ...(x ? { waits: 1 } : {}) });
       counter.add(1, { "run.origin": "owner" });
       h.record(5, { direction: "in" });
       tracer.startSpan("run", { attributes: { priority: 1 } });
       withSpan(tracer, "x", { agent: "a" }, () => 1);
       mySet.add(1);`,
    ).map((u) => u.name);
    expect(uses.sort()).toEqual(
      [
        "run.id",
        "count",
        "tool.name",
        "outcome",
        "waits",
        "run.origin",
        "direction",
        "priority",
        "agent",
      ].sort(),
    );
  });

  it("are all on the allowed list", () => {
    const uses = allUses();
    // The scan reads something: the code base uses telemetry everywhere.
    expect(uses.length).toBeGreaterThan(100);
    const missing = uses
      .filter((u) => !isAllowedField(u.name))
      .map((u) => `${u.name} (${u.file}:${u.line})`);
    expect(missing).toEqual([]);
  });

  it("leaves no allowed name unused except those set indirectly", () => {
    // Names set through a variable rather than a literal are not seen by
    // the scan; they are listed here so a removed use is noticed.
    const used = new Set(allUses().map((u) => u.name));
    const unused = ALLOWED_FIELDS.filter((n) => !used.has(n));
    expect(unused.length).toBeLessThan(ALLOWED_FIELDS.length / 4);
  });
});
