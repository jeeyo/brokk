// Phase 8 "Done when" lines of the run trace and the log filter, against a
// real PostgreSQL 17, the in-process harness double and the LINE fake
// (called in process through its fetch handler, so no port is opened):
//   - one run produces one trace holding run, run.queue_wait, run.session,
//     a tool.call and an integration.read continued in the LINE fake; the
//     run span starts at queued_at and carries run.status; the run page's
//     trace link holds that trace id;
//   - a known string from a message, a tool argument, a reply and an error
//     a tool throws is in no exported log record, span or metric attribute
//     of brokk-core or the LINE fake, and in no stdout or stderr line.
//
// A run that waited for a sandbox keeps its attempts in one trace:
// observe/run-trace.test.ts (the spans) and sandbox/sandbox.db.test.ts (the
// stored trace id across attempts).
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import {
  LINE_DECLARATION,
  LINE_INTEGRATION,
  createIntegrationClient,
} from "@brokk/integration-api";
import {
  injectTraceHeaders,
  setupTelemetry,
  type Telemetry,
} from "@brokk/telemetry";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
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
  createLineFake,
  type LineFake,
} from "../../../../test/fakes/line-fake.ts";
import { insertBot } from "../bots/store.js";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { FakeHarness, type FakeStep } from "../harness/fake-harness.js";
import { createToolServer } from "../harness/tool-server.js";
import { runLink } from "../http/routes/runs.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { LINE_CORE_READS, LineQueries } from "../integrations/line-queries.js";
import { Registry } from "../integrations/registry.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { insertRun } from "../runs/queue.js";
import { RunWorker } from "../runs/worker.js";
import { createInstruments } from "./instruments.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TOKEN = "ab".repeat(32);
const SECRET = "known-secret-phase8-ข้อความ-5521";

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

describe.skipIf(!adminUrl)("Phase 8 run trace and log filter", () => {
  const database = `brokk_coretest_p8_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let mediaDir: string;
  let fake: LineFake;
  let throwOnImage: boolean;
  let telemetry: Telemetry;
  let spans: InMemorySpanExporter;
  let logRecords: InMemoryLogRecordExporter;
  let reader: TestMetricReader;
  let ctx: RunsContext;
  let worker: RunWorker;
  let scripts: Record<string, FakeStep[][]>;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), {
      max: 6,
      applicationName: "brokk-core-p8-test",
    });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state cascade`;
    spans = new InMemorySpanExporter();
    logRecords = new InMemoryLogRecordExporter();
    reader = new TestMetricReader();
    telemetry = setupTelemetry({
      serviceName: "brokk-core",
      endpoint: "",
      console: true,
      spanExporter: spans,
      logExporter: logRecords,
      metricReader: reader,
    });
    setClock(new TestClock(new Date()));
    mediaDir = await mkdtemp(join(tmpdir(), "brokk-coretest-p8-"));
    fake = createLineFake({
      token: TOKEN,
      mediaDir,
      db: core,
      heartbeatIntervalMs: 0,
    });
    throwOnImage = false;
    const registry = new Registry({
      integrations: [
        {
          name: LINE_INTEGRATION,
          expected: LINE_DECLARATION,
          coreReads: LINE_CORE_READS,
          client: createIntegrationClient({
            baseUrl: "http://brokk-line.example.test:8080",
            token: TOKEN,
            integration: LINE_INTEGRATION,
            // As tracedFetch does: the trace headers go with the call.
            fetch: async (u, init) => {
              if (throwOnImage && String(u).includes("fetch_image"))
                throw new Error(`connection reset while sending ${SECRET}`);
              const headers = new Headers(init?.headers);
              for (const [k, v] of Object.entries(injectTraceHeaders()))
                headers.set(k, v);
              return fake.handle(new Request(u, { ...init, headers }));
            },
          }),
        },
      ],
      heartbeats: dbHeartbeatReader(core.sql),
    });
    const config: RunsConfig = {
      ...RUNS_DEFAULTS,
      harnessUrl: "",
      harnessPassword: "",
      workspaceUrl: "",
      workspaceToken: "",
      toolServerUrl: "",
      timeZone: "Asia/Bangkok",
      deadlineSeconds: 5,
      checkpointDeadlineSeconds: 5,
    };
    const grants = dbGrantReader(core.sql);
    ctx = {
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants,
      line: new LineQueries({
        sql: core.sql,
        grants,
        fetchImage: (account, mediaRef) =>
          registry.readBinary(LINE_INTEGRATION, account, "fetch_image", {
            mediaRef,
          }),
      }),
      integrations: () => registry.names(),
      instruments: createInstruments(),
      bus: new RunEventBus(),
    };
    const tools = createToolServer(ctx);
    scripts = {};
    worker = new RunWorker({
      ...ctx,
      harness: new FakeHarness({
        toolServer: (r) => tools.handle(r),
        script: (agent) => scripts[agent]?.shift() ?? [{ text: "done" }],
      }),
      toolServer: tools,
      streamMs: 20,
    });
  });

  afterEach(async () => {
    fake.close();
    resetClock();
    await telemetry.shutdown();
    await rm(mediaDir, { recursive: true, force: true });
  });

  async function botAndImage(text: string) {
    const bot = await insertBot(core.sql, { name: "p8", instructions: "x" });
    await core.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${bot}, 'line', '{events,read}')`;
    const sent = new Date(Date.now() - 60_000).toISOString();
    await fake.play({
      events: [
        {
          externalId: "p8-text",
          chatId: "chat-a",
          chatKind: "group",
          senderId: "s1",
          kind: "text",
          body: text,
          sentAt: sent,
        },
        {
          externalId: "p8-image",
          chatId: "chat-a",
          chatKind: "group",
          senderId: "s1",
          kind: "image",
          sentAt: sent,
        },
      ],
    });
    return bot;
  }

  function readAndView(reply: string, post: string): FakeStep[] {
    return [
      {
        tool: "read_line_messages_in_window",
        args: {
          from: new Date(Date.now() - 3_600_000).toISOString(),
          to: new Date(Date.now() + 60_000).toISOString(),
          limit: 50,
        },
      },
      { tool: "view_image", args: { messageId: "p8-image" } },
      { tool: "feed_post", args: { text: post } },
      { text: reply },
    ];
  }

  it("puts one run into one trace, continued in the LINE fake, from queued_at", async () => {
    const bot = await botAndImage("hello");
    const runId = await insertRun(core.sql, { botId: bot, origin: "timer" });
    scripts["timer"] = [readAndView("done", "summary")];
    await worker.tick();
    await telemetry.flush();

    const row = (
      await core.sql<
        { status: string; trace_id: string; queued_at: string }[]
      >`select status, trace_id, queued_at from runs where id = ${runId}`
    )[0];
    expect(row?.status).toBe("succeeded");
    const traceId = row?.trace_id as string;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);

    const all = spans
      .getFinishedSpans()
      .filter((s) => s.spanContext().traceId === traceId);
    const named = (prefix: string) =>
      all.filter((s) => s.name === prefix || s.name.startsWith(`${prefix} `));
    const [run] = named("run");
    const [session] = named("run.session");
    expect(named("run.queue_wait")).toHaveLength(1);
    expect(session?.parentSpanContext?.spanId).toBe(run?.spanContext().spanId);
    const toolCalls = named("tool.call");
    expect(toolCalls.map((s) => s.name).sort()).toEqual([
      "tool.call feed_post",
      "tool.call read_line_messages_in_window",
      "tool.call view_image",
    ]);
    for (const t of toolCalls)
      expect(t.parentSpanContext?.spanId).toBe(session?.spanContext().spanId);
    // The LINE fake's own server span continues the trace, under the call.
    const [read] = named("integration.read");
    expect(read?.name).toBe("integration.read fetch_image");
    expect(read?.instrumentationScope.name).toBe("@brokk/integration-api");
    const viewCall = toolCalls.find((s) => s.name === "tool.call view_image");
    expect(read?.parentSpanContext?.spanId).toBe(
      viewCall?.spanContext().spanId,
    );

    const ms = (t: [number, number]) => t[0] * 1000 + Math.floor(t[1] / 1e6);
    expect(ms(run?.startTime ?? [0, 0])).toBe(
      Math.floor(new Date(row?.queued_at as string).getTime()),
    );
    expect(run?.attributes["run.status"]).toBe("succeeded");
    expect(typeof session?.attributes["model_ms"]).toBe("number");

    // The run page's trace link holds the trace id.
    const view = await createServices(ctx).runs.get(runId);
    expect(view.traceId).toBe(traceId);
    expect(
      runLink("https://grafana.example.test/trace/{traceId}", view.traceId),
    ).toBe(`https://grafana.example.test/trace/${traceId}`);
  });

  it("leaves a known string in no exported log, span or metric, nor stdout or stderr, also when a tool throws holding it", async () => {
    const printed: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      vi.spyOn(stream, "write").mockImplementation(((
        chunk: unknown,
        ...rest: unknown[]
      ) => {
        printed.push(String(chunk));
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write);
    }
    try {
      const bot = await botAndImage(SECRET);
      throwOnImage = true;
      await insertRun(core.sql, {
        botId: bot,
        origin: "timer",
        instruction: SECRET,
      });
      scripts["timer"] = [readAndView(SECRET, SECRET)];
      await worker.tick();
      const calls = await core.sql<{ tool: string; outcome: string }[]>`
        select tool, outcome from run_tool_calls order by id`;
      // The image tool failed on the thrown error; the others ran.
      expect(calls.find((c) => c.tool === "view_image")?.outcome).toBe("error");
      expect(calls.find((c) => c.tool === "feed_post")?.outcome).toBe("ok");
      await telemetry.flush();
    } finally {
      vi.restoreAllMocks();
    }
    const exported = [
      ...spans.getFinishedSpans().map((s) =>
        JSON.stringify({
          name: s.name,
          attributes: s.attributes,
          events: s.events,
          status: s.status,
          links: s.links,
        }),
      ),
      ...logRecords.getFinishedLogRecords().map((l) =>
        JSON.stringify({
          body: l.body,
          eventName: l.eventName,
          attributes: l.attributes,
        }),
      ),
      JSON.stringify(
        (await reader.collect()).resourceMetrics.scopeMetrics.flatMap((s) =>
          s.metrics.flatMap((m) => m.dataPoints.map((p) => p.attributes)),
        ),
      ),
    ];
    expect(spans.getFinishedSpans().length).toBeGreaterThan(5);
    expect(exported.join("\n")).not.toContain(SECRET);
    expect(printed.join("")).not.toContain(SECRET);
  });
});
