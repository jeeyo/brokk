// installCrashHandlers and the diagnostic logger (Phase 8 addendum, "The
// log filter"): a crash prints one `process.crashed` line with `error.type`
// and exits 1, and neither a crash nor an OpenTelemetry export error prints
// the error's text.
//
// The crash cases run in a child process that loads the built package
// (`dist/`, made by `pnpm -r build`), as every app does.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { diag } from "@opentelemetry/api";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setupTelemetry, type Telemetry } from "../src/index.js";

const SECRET = "known crash string 7f3a from a chat";
const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "brokk-crash-"));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runChild(body: string) {
  const file = join(dir, `child-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    file,
    `import { installCrashHandlers, setupTelemetry } from ${JSON.stringify(
      pathToFileURL(dist).href,
    )};\nconst SECRET = ${JSON.stringify(SECRET)};\n${body}\n`,
  );
  const env = { ...process.env };
  delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
  return spawnSync(process.execPath, [file], {
    encoding: "utf8",
    env,
    timeout: 20_000,
  });
}

function expectOneCrashLine(
  result: ReturnType<typeof runChild>,
  type: string,
): void {
  expect(result.status).toBe(1);
  expect(result.stdout).not.toContain(SECRET);
  expect(result.stderr).not.toContain(SECRET);
  expect(result.stderr).toBe("");
  const lines = result.stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  expect(line).toMatchObject({
    level: "error",
    event: "process.crashed",
    "error.type": type,
  });
  expect(Object.keys(line).sort()).toEqual(
    ["error.type", "event", "level", "scope", "service", "time"].sort(),
  );
}

describe("installCrashHandlers", () => {
  it("has the built package to load (run pnpm -r build first)", () => {
    expect(existsSync(dist)).toBe(true);
  });

  it("an uncaught error prints one process.crashed line and exits 1", () => {
    expectOneCrashLine(
      runChild(`installCrashHandlers();
setupTelemetry({ serviceName: "brokk-crash-test", endpoint: "" });
setTimeout(() => { throw new RangeError(SECRET); }, 0);`),
      "RangeError",
    );
  });

  it("an unhandled rejection does the same", () => {
    expectOneCrashLine(
      runChild(`installCrashHandlers();
setupTelemetry({ serviceName: "brokk-crash-test", endpoint: "" });
Promise.reject(Object.assign(new Error(SECRET), { code: "ECONNRESET" }));`),
      "ECONNRESET",
    );
  });

  it("works before telemetry is set up", () => {
    expectOneCrashLine(
      runChild(`installCrashHandlers();
throw new TypeError(SECRET);`),
      "TypeError",
    );
  });
});

describe("diagnostic logger", () => {
  let telemetry: Telemetry | undefined;
  afterEach(async () => {
    await telemetry?.shutdown();
    vi.restoreAllMocks();
  });

  it("writes telemetry.export_failed with error.type only, and nothing below ERROR", () => {
    telemetry = setupTelemetry({
      serviceName: "brokk-test",
      endpoint: "",
      console: false,
    });
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    diag.error(`export failed: ${SECRET}`, new SyntaxError(SECRET));
    diag.warn(`warning ${SECRET}`);
    diag.info(`info ${SECRET}`);
    diag.debug(`debug ${SECRET}`);
    vi.restoreAllMocks();

    expect(lines).toHaveLength(1);
    expect(lines.join("")).not.toContain(SECRET);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      level: "error",
      event: "telemetry.export_failed",
      "error.type": "SyntaxError",
    });
  });
});
