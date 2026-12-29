// Settings shared by the Playwright config, global setup and tests.
//
// By default the tests start the login fake, the LINE fake, the model fake,
// the push fake, brokk-harness, the sandbox fake, brokk-sandbox-internal-proxy and
// brokk-core on this machine (ports 19090, 18091, 19091, 19093, 14096 and
// 18090, 19094, 13128, 18080 with the tool server on 18081) against the
// PostgreSQL in E2E_DATABASE_URL, which `docker compose -f
// docker-compose.dev.yaml up postgres` provides. brokk-harness needs
// OpenCode 2.3.0 (`opencode` on the path, `npm install -g @opencode/cli@2.3.0`)
// and `pnpm build` (apps/harness/dist).
//
// To test a stack that is already running (for example the whole
// docker-compose.dev.yaml stack), set E2E_BASE_URL, E2E_OIDC_ISSUER,
// E2E_LINE_FAKE_URL (http://localhost:8091 there), E2E_MODEL_FAKE_URL
// (http://localhost:9091), E2E_PUSH_FAKE_URL (http://localhost:9093),
// E2E_SANDBOX_FAKE_URL (http://localhost:9094) and E2E_INTERNAL_PROXY_PORT
// (3128); the tests then start nothing.
//
// All values here are test values for the local stack only.

import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const external = Boolean(process.env["E2E_BASE_URL"]);

export const corePort = 18080;
export const fakePort = 19090;
export const lineFakePort = 18091;
/** Phase 10: the FreshRSS (Google Reader) fake and brokk-freshrss. */
export const greaderFakePort = 19095;
export const freshrssPort = 18094;
/** Phase 12: the Prometheus fake (also the weather exporter's /forecast) and brokk-prometheus. */
export const prometheusFakePort = 19096;
export const prometheusPort = 18095;
export const modelFakePort = 19091;
export const pushFakePort = 19093;
export const toolServerPort = 18081;
export const opencodePort = 14096;
export const workspacePort = 18090;
export const sandboxFakePort = 19094;
export const internalProxyPort = Number(
  process.env["E2E_INTERNAL_PROXY_PORT"] ?? 13128,
);

export const baseURL =
  process.env["E2E_BASE_URL"] ?? `http://localhost:${corePort}`;
export const oidcIssuer =
  process.env["E2E_OIDC_ISSUER"] ?? `http://localhost:${fakePort}`;

/** The LINE fake's address; its /fake/ control routes need no token. */
export const lineFakeUrl =
  process.env["E2E_LINE_FAKE_URL"] ?? `http://localhost:${lineFakePort}`;

/** The model fake's address; /script, /state and /reset need no token. */
export const modelFakeUrl =
  process.env["E2E_MODEL_FAKE_URL"] ?? `http://localhost:${modelFakePort}`;

/** The push fake's address; /fake/log, /fake/gone and /fake/reset. */
export const pushFakeUrl =
  process.env["E2E_PUSH_FAKE_URL"] ?? `http://localhost:${pushFakePort}`;

/** The sandbox fake's address; its /fake/ control routes need no token. */
export const sandboxFakeUrl =
  process.env["E2E_SANDBOX_FAKE_URL"] ?? `http://127.0.0.1:${sandboxFakePort}`;

/**
 * Radicale of the local stack (docker-compose.dev.yaml), read directly with
 * the owner's test account to see what brokk wrote.
 */
export const radicaleUrl =
  process.env["E2E_RADICALE_URL"] ?? "http://127.0.0.1:5232";
export const radicaleOwner = { user: "owner", password: "owner-dev-password" };

/** The test internal domain (never the owner's). */
export const internalDomain = "example.test";

/**
 * A VAPID key pair for the test stack only (made for these tests with
 * node:crypto, P-256, URL-safe base64), never used anywhere else.
 */
export const testVapidKeys = {
  publicKey:
    "BFxC2MTLo0mxHjbRSdhotJ9TesALyy_3M2YL-DC6XAVanmxxqScesLGMJQ3dfD20bdKCja5dXX17PHKVGEti5Vc",
  privateKey: "j2DK22m6IO7hwFidP4C9yZv2lGfMi-RtBS95MDbmP_k",
};

/** The token brokk-core sends to the LINE fake. A test value. */
export const lineToken = "e2" + "e3".repeat(31);
export const freshrssToken = "f0e5".repeat(16);
export const prometheusToken = "a1b2".repeat(16);
/** brokk-caldav from docker-compose.dev.yaml, and its token there. */
export const caldavUrl =
  process.env["E2E_CALDAV_URL"] ?? "http://127.0.0.1:8092";
export const caldavToken = "ca1d".repeat(16);

export const databaseUrl =
  process.env["E2E_DATABASE_URL"] ??
  "postgres://brokk:brokk-dev-password@localhost:5432/brokk";

export const restrictedPasswords = {
  eventSource:
    process.env["BROKK_DB_EVENT_SOURCE_PASSWORD"] ??
    "e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0",
  homeProxy:
    process.env["BROKK_DB_HOME_PROXY_PASSWORD"] ??
    "e2e1e2e1e2e1e2e1e2e1e2e1e2e1e2e1",
};

/** Subjects of the login fake's accounts (test/fakes/oidc-fake.ts). */
export const ownerSubject = "fake-owner-subject";
export const strangerSubject = "fake-stranger-subject";

/** brokk-harness's password and workspace token. Test values. */
export const harnessPassword = "e2e-harness-password";
export const workspaceToken = "e4".repeat(32);

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const prometheusFakeUrl = `http://127.0.0.1:${prometheusFakePort}`;

/**
 * Phase 12: the weather instance as deployed (apps/prometheus's copy of the
 * ConfigMap), with its forecast read from the Prometheus fake. Written once
 * here, read by brokk-core and brokk-prometheus.
 */
export const prometheusInstancesFile = join(
  tmpdir(),
  "brokk-e2e-prometheus-instances.json",
);
{
  const instances = JSON.parse(
    readFileSync(join(repoRoot, "apps/prometheus/test/instances.json"), "utf8"),
  ) as { forecast?: { url: string } }[];
  for (const i of instances)
    if (i.forecast) i.forecast.url = `${prometheusFakeUrl}/forecast`;
  writeFileSync(prometheusInstancesFile, JSON.stringify(instances));
}
const harnessWork = join(tmpdir(), "brokk-e2e-harness");

export const modelFakeEnv: Record<string, string> = {
  MODEL_FAKE_PORT: String(modelFakePort),
  MODEL_FAKE_HOST: "127.0.0.1",
};

export const harnessEnv: Record<string, string> = {
  // E2E_MODEL_URL and E2E_MODEL_NAME point the harness at a real model
  // server instead of the fake (a hands-on try of the local stack; the
  // tests themselves need the fake's scripts).
  BROKK_MODEL_URL:
    process.env["E2E_MODEL_URL"] ?? `http://127.0.0.1:${modelFakePort}/v1`,
  BROKK_MODEL_NAME: process.env["E2E_MODEL_NAME"] ?? "fake-model",
  BROKK_TOOL_SERVER_URL: `http://127.0.0.1:${toolServerPort}/mcp`,
  OPENCODE_PASSWORD: harnessPassword,
  BROKK_HARNESS_WORKSPACE_TOKEN: workspaceToken,
  BROKK_HARNESS_WORK_DIR: harnessWork,
  BROKK_HARNESS_OPENCODE_HOME: join(harnessWork, "home"),
  BROKK_HARNESS_OPENCODE_PORT: String(opencodePort),
  BROKK_HARNESS_WORKSPACE_PORT: String(workspacePort),
  BROKK_HARNESS_HOST: "127.0.0.1",
  OPENCODE_LOG_LEVEL: process.env["E2E_OPENCODE_LOG_LEVEL"] ?? "warn",
};

export const coreEnv: Record<string, string> = {
  BROKK_DATABASE_URL: databaseUrl,
  BROKK_PUBLIC_URL: baseURL,
  BROKK_SESSION_KEY: "0123456789abcdef".repeat(4),
  BROKK_OIDC_ISSUER: oidcIssuer,
  BROKK_OIDC_CLIENT_ID: "brokk-dev",
  BROKK_OIDC_CLIENT_SECRET: "brokk-dev-secret",
  BROKK_OWNER_SUBJECT: ownerSubject,
  BROKK_PORT: String(corePort),
  BROKK_FEATURES: "line,runs,caldav,push,sandbox,freshrss,prometheus,watches",
  // No browser test has a watch judge anything: nothing asks this.
  BROKK_DECISION_URL: "http://127.0.0.1:9",
  BROKK_FRESHRSS_URL: `http://127.0.0.1:${freshrssPort}`,
  BROKK_FRESHRSS_API_TOKEN: freshrssToken,
  BROKK_PROMETHEUS_URL: `http://127.0.0.1:${prometheusPort}`,
  BROKK_PROMETHEUS_API_TOKEN: prometheusToken,
  BROKK_PROMETHEUS_INSTANCES_FILE: prometheusInstancesFile,
  BROKK_PUSH_VAPID_PUBLIC_KEY: testVapidKeys.publicKey,
  BROKK_PUSH_VAPID_PRIVATE_KEY: testVapidKeys.privateKey,
  // web-push needs an https: or mailto: subject; the test site is http:.
  BROKK_PUSH_SUBJECT: "mailto:owner@example.test",
  // Every push goes to the push fake, whatever the endpoint's host
  // (https://push.example.test/push/<id> in the tests).
  BROKK_PUSH_TEST_TRANSPORT_URL: `http://127.0.0.1:${pushFakePort}`,
  // brokk-caldav from docker-compose.dev.yaml, started before the tests:
  // docker compose -f docker-compose.dev.yaml up -d radicale slow-proxy brokk-caldav
  BROKK_CALDAV_URL: caldavUrl,
  BROKK_CALDAV_API_TOKEN: caldavToken,
  BROKK_PROPOSAL_RETRY_SECONDS: "1",
  BROKK_CALDAV_HEALTH_POLL_SECONDS: "5",
  BROKK_LINE_URL: lineFakeUrl,
  BROKK_LINE_API_TOKEN: lineToken,
  BROKK_TIME_ZONE: "Asia/Bangkok",
  BROKK_HARNESS_URL: `http://127.0.0.1:${opencodePort}`,
  BROKK_HARNESS_PASSWORD: harnessPassword,
  BROKK_HARNESS_WORKSPACE_URL: `http://127.0.0.1:${workspacePort}`,
  BROKK_HARNESS_WORKSPACE_TOKEN: workspaceToken,
  BROKK_TOOL_SERVER_PORT: String(toolServerPort),
  BROKK_TOOL_SERVER_URL: `http://127.0.0.1:${toolServerPort}/mcp`,
  BROKK_BOT_DEFAULTS_DIR: join(repoRoot, "bots"),
  // Phase 7: sandboxes through the sandbox fake, which also answers the
  // volume-claim calls.
  BROKK_SANDBOX_BACKEND: "fake",
  BROKK_SANDBOX_FAKE_URL: sandboxFakeUrl,
  BROKK_SANDBOX_CLAIMS_URL: sandboxFakeUrl,
  BROKK_SANDBOX_IMAGE: "brokk-sandbox:e2e",
  BROKK_INTERNAL_DOMAIN: internalDomain,
  BROKK_SANDBOX_INTERNAL_PROXY_URL: `http://127.0.0.1:${internalProxyPort}`,
  // Phase 8: the run page's trace link (cuj-7-wrong checks it). No logs
  // template is set, so the run page shows no Logs link.
  BROKK_TRACE_URL_TEMPLATE: "https://grafana.example.test/trace/{traceId}",
  // Phase 8: brokk-core's test clock control, POST /api/test/clock.
  // Test stack only.
  BROKK_TEST_CLOCK: "on",
  // The tests set the clock to a timer's time and expect it to start.
  BROKK_TIMER_SPREAD_SECONDS: "0",
  // The tests start runs from the LINE fake's messages with triggers.
  BROKK_LINE_TRIGGERS: "on",
};

export const sandboxFakeEnv: Record<string, string> = {
  SANDBOX_FAKE_PORT: String(sandboxFakePort),
  SANDBOX_FAKE_HOST: "127.0.0.1",
};

/** The database address with the internal proxy's own account. */
function internalProxyDatabaseUrl(): string {
  const u = new URL(databaseUrl);
  u.username = "brokk_home_proxy";
  u.password = restrictedPasswords.homeProxy;
  return u.toString();
}

/**
 * brokk-sandbox-internal-proxy, with the sandbox fake as its upstream: the browser
 * tests use it for the refusal path only (the accepted path is in
 * apps/sandbox-internal-proxy's own tests).
 */
export const internalProxyEnv: Record<string, string> = {
  BROKK_SANDBOX_INTERNAL_PROXY_DATABASE_URL: internalProxyDatabaseUrl(),
  BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM: `127.0.0.1:${sandboxFakePort}`,
  BROKK_SANDBOX_INTERNAL_PROXY_PORT: String(internalProxyPort),
};

export const pushFakeEnv: Record<string, string> = {
  PUSH_FAKE_PORT: String(pushFakePort),
  PUSH_FAKE_HOST: "127.0.0.1",
};

export const greaderFakeUrl = `http://127.0.0.1:${greaderFakePort}`;

export const greaderFakeEnv: Record<string, string> = {
  GREADER_FAKE_PORT: String(greaderFakePort),
  GREADER_FAKE_HOST: "127.0.0.1",
};

/** The database address with no user or password, for brokk-freshrss. */
function bareDatabaseUrl(): string {
  const u = new URL(databaseUrl);
  u.username = "";
  u.password = "";
  return u.toString();
}

/** brokk-freshrss (needs pnpm build, apps/freshrss/dist) against the fake, polling every 2 seconds. */
export const freshrssEnv: Record<string, string> = {
  BROKK_FRESHRSS_DATABASE_URL: bareDatabaseUrl(),
  BROKK_DB_EVENT_SOURCE_PASSWORD: restrictedPasswords.eventSource,
  BROKK_FRESHRSS_API_TOKEN: freshrssToken,
  BROKK_FRESHRSS_GREADER_URL: `${greaderFakeUrl}/api/greader.php`,
  BROKK_FRESHRSS_STATE_DIR: join(tmpdir(), "brokk-e2e-freshrss"),
  BROKK_FRESHRSS_POLL_SECONDS: "2",
  BROKK_PORT: String(freshrssPort),
};

export const lineFakeEnv: Record<string, string> = {
  LINE_FAKE_TOKEN: lineToken,
  LINE_FAKE_PORT: String(lineFakePort),
  LINE_FAKE_HOST: "127.0.0.1",
  BROKK_DATABASE_URL: databaseUrl,
  BROKK_DB_EVENT_SOURCE_PASSWORD: restrictedPasswords.eventSource,
};

export const prometheusFakeEnv: Record<string, string> = {
  PROMETHEUS_FAKE_PORT: String(prometheusFakePort),
  PROMETHEUS_FAKE_HOST: "127.0.0.1",
};

/** brokk-prometheus (needs pnpm build, apps/prometheus/dist) against the fake. */
export const prometheusEnv: Record<string, string> = {
  BROKK_PROMETHEUS_API_TOKEN: prometheusToken,
  BROKK_PROMETHEUS_SERVER_URL: prometheusFakeUrl,
  BROKK_PROMETHEUS_INSTANCES_FILE: prometheusInstancesFile,
  BROKK_PORT: String(prometheusPort),
};
