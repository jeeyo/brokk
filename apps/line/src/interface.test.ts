// The shared interface tests (packages/integration-api/test/interface.ts),
// run against brokk-line's own server, as against the fake.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe } from "vitest";
import { interfaceTests } from "../../../packages/integration-api/test/interface.js";
import { createLineApp, type LineApp } from "./app.js";
import { ScriptedConnector, TEST_TOKEN } from "./test-support.js";

let dir: string;
let app: LineApp;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "brokk-line-if-"));
  app = createLineApp({
    settings: {
      apiToken: TEST_TOKEN,
      stateDir: join(dir, "state"),
      mediaDir: join(dir, "media"),
      mediaMaxBytes: 1_000_000,
      recover: "replay",
    },
    connectorFor: () => new ScriptedConnector(),
    insertEvent: async () => {},
    insertHeartbeat: async () => {},
    exit: () => {},
  });
  await app.start();
});

afterAll(async () => {
  await app.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("brokk-line interface", () => {
  interfaceTests("brokk-line", () => ({
    handle: (r) => app.server.handle(r),
    token: TEST_TOKEN,
  }));
});
