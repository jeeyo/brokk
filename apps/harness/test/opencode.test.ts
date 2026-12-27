// brokk-harness with the real OpenCode 2.3.0 (`opencode` on the path).
// Needs local ports, so it runs only with BROKK_TEST_OPENCODE=1 (the
// coordinator runs it; the agents' sandbox refuses binding ports).
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { startHarness, type RunningHarness } from "../src/harness.js";
import { env, memoryLog, removeDir, tempDir, TOKEN } from "./helpers.js";

const enabled = process.env["BROKK_TEST_OPENCODE"] === "1";

describe.skipIf(!enabled)("brokk-harness with OpenCode 2.3.0", () => {
  let work: string;
  let harness: RunningHarness;
  const log = memoryLog();

  beforeAll(async () => {
    work = await tempDir("oc");
    const config = loadConfig(
      env({
        BROKK_HARNESS_WORK_DIR: work,
        BROKK_HARNESS_HOST: "127.0.0.1",
        BROKK_HARNESS_OPENCODE_PORT: String(
          41000 + Math.floor(Math.random() * 2000),
        ),
        BROKK_HARNESS_WORKSPACE_PORT: "0",
      }),
    );
    harness = await startHarness(config, { log });
  }, 30_000);

  afterAll(async () => {
    await harness?.close();
    await removeDir(work);
  });

  it("passes the start-up check against OpenCode's effective rules and reports ready", async () => {
    expect(
      log.lines.filter((l) => l["event"] === "harness.start_check_failed"),
    ).toEqual([]);
    const r = await fetch(`${harness.workspaceUrl}/healthz`);
    expect(r.status).toBe(200);
    // The probe directory is gone again.
    expect(await readdir(path.join(work, "s"))).toEqual([]);
  });

  it("makes, checks and deletes a session directory over HTTP", async () => {
    const runId = randomUUID();
    const auth = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };
    const created = await fetch(`${harness.workspaceUrl}/v1/sessions`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ runId, conversation: "hello" }),
    });
    expect(created.status).toBe(201);
    const check = await fetch(
      `${harness.workspaceUrl}/v1/sessions/${runId}/check`,
      {
        method: "POST",
        headers: auth,
      },
    );
    expect(check.status).toBe(200);
    const del = await fetch(`${harness.workspaceUrl}/v1/sessions/${runId}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(del.status).toBe(204);
    expect(await readdir(path.join(work, "s"))).toEqual([]);
  });
});
