// The two log sinks outside the telemetry package stay closed (Phase 8
// addendum, "The log filter"): `no-console` is an error for every app and
// package source file, and every Fastify server is made with its logger off.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!["node_modules", "dist", "test", "coverage"].includes(name))
        sources(path, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

const files = ["apps", "packages", "test/fakes"].flatMap((d) =>
  sources(join(root, d)),
);

describe("log sinks", () => {
  it("no-console is an error for app and package sources", async () => {
    const eslint = new ESLint({ cwd: root });
    const samples = [
      "apps/core/src/main.ts",
      "apps/line/src/main.ts",
      "apps/caldav/src/main.ts",
      "apps/sandbox-internal-proxy/src/main.ts",
      "apps/harness/src/start.ts",
      "packages/telemetry/src/logger.ts",
      "packages/db/src/index.ts",
    ];
    for (const file of samples) {
      const config = (await eslint.calculateConfigForFile(
        join(root, file),
      )) as { rules?: Record<string, unknown> };
      const rule = config.rules?.["no-console"];
      const level = Array.isArray(rule) ? rule[0] : rule;
      expect([2, "error"], file).toContain(level);
    }
  });

  it("every Fastify server is made with logger: false", () => {
    const made: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/\b[Ff]astify\(\s*(\{[\s\S]*?\})?\s*\)/g)) {
        const where = `${relative(root, file)}: ${m[0].slice(0, 40)}`;
        made.push(where);
        expect(m[1] ?? "", where).toMatch(/\blogger:\s*false\b/);
      }
    }
    expect(made.length).toBeGreaterThan(0);
  });
});
