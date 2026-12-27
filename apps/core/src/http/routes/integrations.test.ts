// The integration routes and the registry against the LINE fake, called in
// process (no socket). The QR address and PIN pass through to the browser
// and appear in no log record, span or stdout line.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIRST_ACCOUNT,
  CALDAV_DECLARATION,
  CALDAV_INTEGRATION,
  FETCH_IMAGE,
  FRESHRSS_DECLARATION,
  FRESHRSS_INTEGRATION,
  IntegrationError,
  SUBSCRIPTIONS,
  createIntegrationServer,
  LINE_DECLARATION,
  LINE_INTEGRATION,
  createIntegrationClient,
  mediaRefFor,
  writeMediaFile,
  type FetchLike,
} from "@brokk/integration-api";
import {
  getTracer,
  setupTelemetry,
  withSpan,
  type Telemetry,
} from "@brokk/telemetry";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  FAKE_PIN,
  FAKE_PNG,
  FAKE_QR_URL,
  createLineFake,
  type LineFake,
} from "../../../../../test/fakes/line-fake.ts";
import { resetClock, setClock, TestClock } from "../../clock.js";
import type { HeartbeatReader } from "../../integrations/connection.js";
import { FRESHRSS_CORE_READS } from "../../integrations/freshrss-queries.js";
import { LINE_CORE_READS } from "../../integrations/line-queries.js";
import { Registry } from "../../integrations/registry.js";
import { buildTestApp, testConfig } from "../../test-support.js";

const TOKEN = "ab".repeat(32);

type TelemetryOptions = Parameters<typeof setupTelemetry>[0];
type SpanExporterLike = NonNullable<TelemetryOptions["spanExporter"]>;
type LogExporterLike = NonNullable<TelemetryOptions["logExporter"]>;
type ExportedSpan = Parameters<SpanExporterLike["export"]>[0][number];
type ExportedLog = Parameters<LogExporterLike["export"]>[0][number];

const spans: ExportedSpan[] = [];
const logRecords: ExportedLog[] = [];
const stdout: string[] = [];
let telemetry: Telemetry;

const spanExporter: SpanExporterLike = {
  export(batch, done) {
    spans.push(...batch);
    done({ code: 0 });
  },
  shutdown: async () => {},
};
const logExporter: LogExporterLike = {
  export(batch, done) {
    logRecords.push(...batch);
    done({ code: 0 });
  },
  forceFlush: async () => {},
  shutdown: async () => {},
};

/** Everything exported, as text: span names, attributes, events; log bodies and attributes. */
function exportedText(): string {
  return JSON.stringify({
    spans: spans.map((s) => ({
      name: s.name,
      attributes: s.attributes,
      events: s.events,
      status: s.status,
    })),
    logs: logRecords.map((l) => ({ body: l.body, attributes: l.attributes })),
    stdout,
  });
}

let mediaDir: string;
let fake: LineFake;
let heartbeatTimes: Date[];

/** The session's user: the first admin. The heartbeats are that account's. */
const A = FIRST_ACCOUNT;
const heartbeats: HeartbeatReader = {
  async between(_i, account, from, to) {
    if (account !== A) return [];
    return heartbeatTimes.filter((t) => t >= from && t <= to);
  },
  async latestAtOrBefore(_i, account, at) {
    if (account !== A) return undefined;
    return heartbeatTimes.filter((t) => t <= at).at(-1);
  },
  async latestPerAccount(_i, at) {
    const last = heartbeatTimes.filter((t) => t <= at).at(-1);
    return new Map(last ? [[A, last]] : []);
  },
};

const toFake: FetchLike = (url, init) =>
  fake.handle(new Request(url, init as RequestInit));

function registryWith(
  fetch: FetchLike | null = toFake,
  expected = LINE_DECLARATION,
  token = TOKEN,
): Registry {
  return new Registry({
    integrations: [
      {
        name: LINE_INTEGRATION,
        expected,
        coreReads: LINE_CORE_READS,
        client: createIntegrationClient({
          baseUrl: "http://brokk-line.example.test:8080",
          token,
          integration: LINE_INTEGRATION,
          ...(fetch !== null ? { fetch } : {}),
        }),
      },
    ],
    heartbeats,
  });
}

const origin = { origin: testConfig.publicOrigin };

beforeAll(async () => {
  telemetry = setupTelemetry({
    serviceName: "brokk-core",
    spanExporter,
    logExporter,
    console: true,
  });
  mediaDir = await mkdtemp(join(tmpdir(), "brokk-core-media-"));
});

afterAll(async () => {
  await telemetry.shutdown();
  await rm(mediaDir, { recursive: true, force: true });
});

beforeEach(() => {
  fake = createLineFake({ token: TOKEN, mediaDir, heartbeatIntervalMs: 0 });
  heartbeatTimes = [];
  const write = process.stdout.write.bind(process.stdout);
  vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: unknown,
    ...rest: unknown[]
  ) => {
    stdout.push(String(chunk));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write);
});

afterEach(() => {
  fake.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetClock();
});

describe("GET /api/integrations", () => {
  it("answers 401 without a session", async () => {
    const { app } = buildTestApp(testConfig, undefined, registryWith());
    const res = await app.inject({ method: "GET", url: "/api/integrations" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("lists nothing with every feature off", async () => {
    const { app, sessionCookie } = buildTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/integrations",
      headers: { cookie: await sessionCookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ integrations: [] });
    await app.close();
  });

  it("reports LINE as never connected before any heartbeat, with the service state", async () => {
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      registryWith(),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/integrations",
      headers: { cookie: await sessionCookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const [line] = res.json().integrations;
    expect(line).toMatchObject({
      name: "line",
      capabilities: ["events", "read", "action"],
      connection: "never_connected",
      disconnectedSince: null,
      lastHeartbeatAt: null,
      service: "needs_login",
    });
    expect(line.periods).toHaveLength(1);
    await app.close();
  });

  it("reports disconnected after three minutes without a heartbeat, with that period", async () => {
    const clock = new TestClock("2026-11-17T08:00:00Z");
    setClock(clock);
    const t = (m: number) =>
      new Date(Date.parse("2026-11-17T08:00:00Z") + m * 60_000);
    // Connected for 10 minutes, then heartbeats stop for three minutes.
    heartbeatTimes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(t);
    clock.set(t(13));
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      registryWith(),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/integrations",
      headers: { cookie: await sessionCookie() },
    });
    const [line] = res.json().integrations;
    expect(line.connection).toBe("disconnected");
    expect(line.disconnectedSince).toBe(t(10).toISOString());
    expect(line.lastHeartbeatAt).toBe(t(10).toISOString());
    expect(line.periods).toEqual([
      { from: t(10).toISOString(), to: t(13).toISOString(), ongoing: true },
    ]);
    await app.close();
  });

  it("reports the service as unreachable while connection still comes from heartbeats", async () => {
    setClock(new TestClock("2026-11-17T08:01:00Z"));
    heartbeatTimes = [new Date("2026-11-17T08:00:30Z")];
    const down: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      registryWith(down),
    );
    const res = await app.inject({
      method: "GET",
      url: "/api/integrations",
      headers: { cookie: await sessionCookie() },
    });
    const [line] = res.json().integrations;
    expect(line.service).toBe("unreachable");
    expect(line.connection).toBe("connected");
    await app.close();
  });
});

describe("LINE login routes", () => {
  it("runs a login through the fake: QR, then PIN; QR address and PIN are not logged", async () => {
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      registryWith(),
    );
    const cookie = await sessionCookie();

    const start = await app.inject({
      method: "POST",
      url: "/api/integrations/line/login",
      headers: { cookie, ...origin },
      payload: { replace: false },
    });
    expect(start.statusCode).toBe(202);
    expect(start.headers["cache-control"]).toBe("no-store");
    expect(start.json()).toMatchObject({ state: "qr", qrUrl: FAKE_QR_URL });

    const again = await app.inject({
      method: "POST",
      url: "/api/integrations/line/login",
      headers: { cookie, ...origin },
      payload: {},
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: "login_in_progress" });

    await fake.handle(
      new Request("http://fake/fake/login/scan", { method: "POST" }),
    );
    const state = await app.inject({
      method: "GET",
      url: "/api/integrations/line/login",
      headers: { cookie },
    });
    expect(state.statusCode).toBe(200);
    expect(state.headers["cache-control"]).toBe("no-store");
    expect(state.json()).toMatchObject({ state: "pin", pin: FAKE_PIN });

    const cancel = await app.inject({
      method: "POST",
      url: "/api/integrations/line/login/cancel",
      headers: { cookie, ...origin },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toMatchObject({
      state: "failed",
      error: "cancelled",
    });

    await app.close();
    await telemetry.flush();
    const text = exportedText();
    expect(text).toContain("integration.login_started");
    expect(text).not.toContain(FAKE_QR_URL);
    expect(text).not.toContain("line-fake://");
    expect(text).not.toContain(FAKE_PIN);
  });

  it("refuses a login start from another origin or without a session", async () => {
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      registryWith(),
    );
    const cookie = await sessionCookie();
    const wrongOrigin = await app.inject({
      method: "POST",
      url: "/api/integrations/line/login",
      headers: { cookie, origin: "https://elsewhere.example.test" },
      payload: {},
    });
    expect(wrongOrigin.statusCode).toBe(403);
    const noSession = await app.inject({
      method: "POST",
      url: "/api/integrations/line/login",
      headers: origin,
      payload: {},
    });
    expect(noSession.statusCode).toBe(403);
    const getNoSession = await app.inject({
      method: "GET",
      url: "/api/integrations/line/login",
    });
    expect(getNoSession.statusCode).toBe(401);
    expect(
      (
        await fake.handle(
          new Request(`http://fake/v1/accounts/${A}/login`, {
            headers: { authorization: `Bearer ${TOKEN}` },
          }),
        )
      ).status,
    ).toBe(200);
    await app.close();
  });

  it("refuses a replace value that is not a boolean", async () => {
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      registryWith(),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/integrations/line/login",
      headers: { cookie: await sessionCookie(), ...origin },
      payload: { replace: "yes" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bad_input", field: "replace" });
    await app.close();
  });

  it("answers 503, not 401, when brokk-line refuses the token or is down", async () => {
    for (const registry of [
      registryWith(toFake, LINE_DECLARATION, "cd".repeat(32)),
      registryWith(async () => {
        throw new TypeError("fetch failed");
      }),
    ]) {
      const { app, sessionCookie } = buildTestApp(
        testConfig,
        undefined,
        registry,
      );
      const res = await app.inject({
        method: "GET",
        url: "/api/integrations/line/login",
        headers: { cookie: await sessionCookie() },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: "unavailable" });
      await app.close();
    }
  });

  it("answers 404 when LINE is switched off", async () => {
    const { app, sessionCookie } = buildTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/integrations/line/login",
      headers: { cookie: await sessionCookie() },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("a password sign-in (FreshRSS)", () => {
  const SECRET_KEY = "fr-api-key-7d1c9e";
  function passwordRegistry(given: object[]) {
    const server = createIntegrationServer({
      declaration: FRESHRSS_DECLARATION,
      token: TOKEN,
      health: () => ({
        state: "needs_login",
        lastExchangeAt: null,
        blockedWrites: 0,
        startedAt: "",
      }),
      accountHealth: () => ({
        state: "needs_login",
        lastExchangeAt: null,
        blockedWrites: 0,
        startedAt: "",
      }),
      reads: { [SUBSCRIPTIONS]: () => ({ subscriptions: [] }) },
      login: {
        start: (_account, replace, c) => {
          given.push({ replace, ...c });
          return c?.password === SECRET_KEY
            ? { state: "logged_in", startedAt: "", user: c.user }
            : { state: "failed", startedAt: "", error: "refused" };
        },
        get: () => ({ state: "idle", startedAt: "" }),
        cancel: () => ({ state: "idle", startedAt: "" }),
      },
    });
    return new Registry({
      integrations: [
        {
          name: FRESHRSS_INTEGRATION,
          expected: FRESHRSS_DECLARATION,
          coreReads: FRESHRSS_CORE_READS,
          client: createIntegrationClient({
            baseUrl: "http://brokk-freshrss.example.test:8080",
            token: TOKEN,
            integration: FRESHRSS_INTEGRATION,
            fetch: (url, init) =>
              server.handle(new Request(url, init as RequestInit)),
          }),
        },
      ],
      heartbeats,
    });
  }

  it("passes the user name and key to the integration once, shows the outcome, and logs neither", async () => {
    const given: object[] = [];
    const { app, sessionCookie } = buildTestApp(
      testConfig,
      undefined,
      passwordRegistry(given),
    );
    const cookie = await sessionCookie();
    const list = await app.inject({
      method: "GET",
      url: "/api/integrations",
      headers: { cookie },
    });
    expect(list.json().integrations[0]).toMatchObject({
      name: "freshrss",
      login: "password",
    });

    const post = (payload: object) =>
      app.inject({
        method: "POST",
        url: "/api/integrations/freshrss/login",
        headers: { cookie, ...origin },
        payload,
      });
    const missing = await post({ user: "owner" });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({ error: "bad_input", field: "password" });

    const wrong = await post({ user: "owner", password: "nope" });
    expect(wrong.statusCode).toBe(202);
    expect(wrong.json()).toMatchObject({ state: "failed", error: "refused" });

    const ok = await post({
      user: " owner ",
      password: SECRET_KEY,
      replace: true,
    });
    expect(ok.statusCode).toBe(202);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json()).toMatchObject({ state: "logged_in", user: "owner" });
    expect(given.at(-1)).toEqual({
      replace: true,
      user: "owner",
      password: SECRET_KEY,
    });

    const out = await app.inject({
      method: "POST",
      url: "/api/integrations/freshrss/login/cancel",
      headers: { cookie, ...origin },
    });
    expect(out.json()).toMatchObject({ state: "idle" });

    // An integration with no login has no login routes.
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/integrations/caldav/login",
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);

    await app.close();
    await telemetry.flush();
    const text = exportedText();
    expect(text).toContain("integration.login_started");
    expect(text).not.toContain(SECRET_KEY);
  });
});

describe("the calendar server's state after a sign-in", () => {
  it("is read again at once, not at the next health poll", async () => {
    let signedIn = false;
    const server = createIntegrationServer({
      declaration: CALDAV_DECLARATION,
      token: TOKEN,
      health: () => ({
        state: "listening",
        lastExchangeAt: null,
        blockedWrites: 0,
        startedAt: "",
      }),
      accountHealth: () => ({
        state: signedIn ? "listening" : "needs_login",
        lastExchangeAt: null,
        blockedWrites: 0,
        startedAt: "",
      }),
      reads: Object.fromEntries(
        CALDAV_DECLARATION.reads.map((r) => [r.name, () => ({})]),
      ),
      actions: Object.fromEntries(
        CALDAV_DECLARATION.actions.map((a) => [
          a.name,
          () => ({ outcome: "done" as const, item: {} }),
        ]),
      ),
      login: {
        start: () => {
          signedIn = true;
          return { state: "logged_in", startedAt: "", user: "owner" };
        },
        get: () => ({ state: "idle", startedAt: "" }),
        cancel: () => {
          signedIn = false;
          return { state: "idle", startedAt: "" };
        },
      },
    });
    const registry = new Registry({
      integrations: [
        {
          name: CALDAV_INTEGRATION,
          expected: CALDAV_DECLARATION,
          coreReads: [],
          client: createIntegrationClient({
            baseUrl: "http://brokk-caldav.example.test:8080",
            token: TOKEN,
            integration: CALDAV_INTEGRATION,
            fetch: (url, init) =>
              server.handle(new Request(url, init as RequestInit)),
          }),
        },
      ],
      heartbeats,
    });
    expect(await registry.service(CALDAV_INTEGRATION, A)).toBe("needs_login");
    await registry.startLogin(CALDAV_INTEGRATION, A, false, {
      user: "owner",
      password: "pw",
    });
    expect(await registry.service(CALDAV_INTEGRATION, A)).toBe("listening");
    await registry.cancelLogin(CALDAV_INTEGRATION, A);
    expect(await registry.service(CALDAV_INTEGRATION, A)).toBe("needs_login");
  });
});

describe("registry", () => {
  it("serves fetch_image from brokk-line when the declaration matches", async () => {
    const ref = mediaRefFor("m-image-1", new Date("2026-11-17T01:00:00Z"));
    await writeMediaFile(mediaDir, ref, FAKE_PNG);
    const registry = registryWith();
    await registry.checkDeclarations();
    expect(registry.declarationState("line")).toBe("matches");
    const image = await registry.readBinary("line", A, FETCH_IMAGE, {
      mediaRef: ref,
    });
    expect(Buffer.from(image.bytes)).toEqual(Buffer.from(FAKE_PNG));
    expect(image.contentType).toBe("image/png");
  });

  it("treats LINE as unavailable for reads on a declaration mismatch, and logs it", async () => {
    const registry = registryWith(toFake, {
      ...LINE_DECLARATION,
      reads: [],
    });
    await registry.checkDeclarations();
    expect(registry.declarationState("line")).toBe("mismatch");
    const err = await registry
      .readBinary("line", A, FETCH_IMAGE, { mediaRef: "x" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrationError);
    expect((err as IntegrationError).code).toBe("unavailable");
    await telemetry.flush();
    expect(exportedText()).toContain("integration.declaration_mismatch");
  });

  it("makes one trace: the core client span is the parent of the fake's server span", async () => {
    const ref = mediaRefFor("m-image-2", new Date("2026-11-17T01:00:00Z"));
    await writeMediaFile(mediaDir, ref, FAKE_PNG);
    // Default client fetch (tracedFetch); the global fetch reaches the fake.
    vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
      fake.handle(new Request(url, init)),
    );
    const registry = registryWith(null);
    await registry.checkDeclarations();
    spans.length = 0;
    await withSpan(getTracer("test"), "test.root", {}, () =>
      registry.readBinary("line", A, FETCH_IMAGE, { mediaRef: ref }),
    );
    await telemetry.flush();
    const server = spans.find(
      (s) => s.name === `integration.read ${FETCH_IMAGE}`,
    );
    const root = spans.find((s) => s.name === "test.root");
    expect(server).toBeDefined();
    expect(root).toBeDefined();
    const traceId = root?.spanContext().traceId;
    expect(server?.spanContext().traceId).toBe(traceId);
    const parentId = server?.parentSpanContext?.spanId;
    const client = spans.find((s) => s.spanContext().spanId === parentId);
    expect(client?.name).toMatch(/^HTTP POST/);
    expect(client?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
  });
});
