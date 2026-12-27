import { defineConfig, devices } from "@playwright/test";
import {
  baseURL,
  coreEnv,
  external,
  fakePort,
  harnessEnv,
  internalProxyEnv,
  internalProxyPort,
  lineFakeEnv,
  lineFakeUrl,
  modelFakeEnv,
  modelFakeUrl,
  pushFakeEnv,
  pushFakeUrl,
  restrictedPasswords,
  sandboxFakeEnv,
  sandboxFakeUrl,
  workspacePort,
  freshrssEnv,
  freshrssPort,
  greaderFakeEnv,
  greaderFakeUrl,
  prometheusEnv,
  prometheusFakeEnv,
  prometheusFakeUrl,
  prometheusPort,
} from "./env.ts";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env["CI"]),
  retries: 0,
  reporter: [["list"]],
  globalSetup: "./global-setup.ts",
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  // channel "chromium": the full Chromium in new headless mode. The default
  // headless shell always reports notifications as denied, so push could
  // not be tested with it.
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], channel: "chromium" },
    },
  ],
  webServer: external
    ? undefined
    : [
        {
          command: "node ../test/fakes/oidc-fake.ts",
          url: `http://localhost:${fakePort}/healthz`,
          env: { OIDC_FAKE_PORT: String(fakePort) },
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Needs @brokk/db and @brokk/integration-api built (pnpm build).
          // It opens its database connection only when a test makes it
          // write, after global setup has created the event-source account.
          command: "node ../test/fakes/line-fake.ts",
          url: `${lineFakeUrl}/healthz`,
          env: lineFakeEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Phase 10: FreshRSS's Google Reader API.
          command: "node ../test/fakes/greader-fake.ts",
          url: `${greaderFakeUrl}/fake/state`,
          env: greaderFakeEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Phase 10: brokk-freshrss (needs pnpm build, apps/freshrss/dist),
          // polling the fake every 2 seconds. Its first heartbeat fails
          // until global setup has made the event-source account.
          command: "node ../apps/freshrss/dist/main.js",
          port: freshrssPort,
          env: freshrssEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Phase 12: Prometheus's HTTP API and the weather exporter's
          // /forecast.
          command: "node ../test/fakes/prometheus-fake.ts",
          url: `${prometheusFakeUrl}/-/ready`,
          env: prometheusFakeEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Phase 12: brokk-prometheus (needs pnpm build, apps/prometheus/dist).
          command: "node ../apps/prometheus/dist/main.js",
          url: `http://127.0.0.1:${prometheusPort}/healthz`,
          env: prometheusEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          command: "node ../test/fakes/model-fake.ts",
          url: `${modelFakeUrl}/v1/models`,
          env: modelFakeEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // The push service brokk-core delivers to in the tests.
          command: "node ../test/fakes/push-fake.ts",
          url: `${pushFakeUrl}/fake/log`,
          env: pushFakeEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Phase 7: stands in for OpenSandbox and the volume-claim calls.
          command: "node ../test/fakes/sandbox-fake.ts",
          url: `${sandboxFakeUrl}/fake/state`,
          env: sandboxFakeEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // Phase 7: the internal proxy (needs pnpm build, apps/sandbox-internal-proxy/dist).
          // Ready when its port listens: its /healthz asks the database
          // with its own account, which brokk-core's start-up step makes.
          command: "node ../apps/sandbox-internal-proxy/dist/main.js",
          port: internalProxyPort,
          env: internalProxyEnv,
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          // The real OpenCode 2.3.0 (`opencode` on the path) against the
          // model fake; ready once its start-up check has passed.
          command: "node ../apps/harness/dist/start.js",
          url: `http://127.0.0.1:${workspacePort}/healthz`,
          env: harnessEnv,
          reuseExistingServer: false,
          timeout: 60_000,
        },
        {
          // Migrations first: with `runs` on, core reads its tables at start,
          // and Playwright starts web servers before the global setup.
          command:
            "node ../packages/db/dist/migrate.js && node ../apps/core/dist/main.js",
          url: `${baseURL}/healthz`,
          env: {
            ...coreEnv,
            BROKK_DB_EVENT_SOURCE_PASSWORD: restrictedPasswords.eventSource,
            BROKK_DB_HOME_PROXY_PASSWORD: restrictedPasswords.homeProxy,
          },
          reuseExistingServer: false,
          timeout: 60_000,
        },
      ],
});
