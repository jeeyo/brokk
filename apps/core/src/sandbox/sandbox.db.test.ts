// Phase 7 "Done when" lines of lane A against a real PostgreSQL 17, with the
// sandbox fake in process (no port), the in-process harness double and the
// real tool server, worker and sandbox manager, on the test clock.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { setupTelemetry } from "@brokk/telemetry";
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
  createSandboxFake,
  type SandboxFake,
} from "../../../../test/fakes/sandbox-fake.ts";
import { insertBot } from "../bots/store.js";
import { resetClock, setClock, TestClock } from "../clock.js";
import {
  RUNS_DEFAULTS,
  SANDBOX_DEFAULTS,
  type RunsConfig,
  type SandboxConfig,
} from "../config.js";
import { FakeHarness, type FakeStep } from "../harness/fake-harness.js";
import { createToolServer, type ToolServer } from "../harness/tool-server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import { createSandboxInstruments } from "../observe/sandbox-instruments.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { insertRun, requeueWaiting, runRow } from "../runs/queue.js";
import { RunWorker } from "../runs/worker.js";
import type { Services } from "../services.js";
import { shellRun } from "../tools/shell.js";
import type { ToolCall } from "../tools/types.js";
import { createClaimsClient } from "./claims.js";
import { tracedBackend } from "./backend.js";
import { createFakeBackend } from "./fake-backend.js";
import { stopIdle } from "./idle.js";
import { SandboxManager } from "./manager.js";
import { ScreenRelay } from "./screen-relay.js";
import { createSandboxService } from "./service.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const PAGE = "https://news.example.test/a";
const MIN = 60_000;

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

describe.skipIf(!adminUrl)("Phase 7 sandboxes on PostgreSQL 17", () => {
  const database = `brokk_coretest_sbx_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let config: RunsConfig;
  let sbxConfig: SandboxConfig;
  let ctx: RunsContext;
  let tools: ToolServer;
  let harness: FakeHarness;
  let worker: RunWorker;
  let services: Services;
  let clock: TestClock;
  let fake: SandboxFake;
  let manager: SandboxManager;
  let relay: ScreenRelay;
  let scripts: Record<string, FakeStep[][]> = {};

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), {
      max: 8,
      applicationName: "brokk-core-sandbox-test",
    });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  function build(
    o: { sandbox: boolean; maxRunning?: number; keepFake?: boolean } = {
      sandbox: true,
    },
  ) {
    if (!o.keepFake) fake = createSandboxFake({ startDelayMs: 10 });
    sbxConfig = {
      ...SANDBOX_DEFAULTS,
      backend: "fake",
      kubeUrl: undefined,
      node: "",
      opensandboxUrl: undefined,
      opensandboxApiKey: undefined,
      tavilyApiKey: undefined,
      fakeUrl: "http://sandbox-fake.example.test",
      image: "brokk-sandbox:test",
      browserImage: "",
      claimsUrl: undefined,
      internalDomain: "example.test",
      internalProxyUrl: "http://brokk-sandbox-internal-proxy.example.test:3128",
      maxRunning: o.maxRunning ?? 2,
    };
    config = {
      ...RUNS_DEFAULTS,
      harnessUrl: "",
      harnessPassword: "",
      workspaceUrl: "",
      workspaceToken: "",
      toolServerUrl: "",
      timeZone: "Asia/Bangkok",
      deadlineSeconds: 5,
      checkpointDeadlineSeconds: 2,
    };
    const bus = new RunEventBus();
    manager = new SandboxManager({
      sql: core.sql,
      config: sbxConfig,
      // Wrapped as main.ts wraps it, so the traced calls are tested too.
      backend: tracedBackend(
        createFakeBackend({
          url: sbxConfig.fakeUrl as string,
          pollMs: 5,
          fetch: (r) => fake.handle(r),
        }),
        () => {},
      ),
      claims: createClaimsClient({
        namespace: sbxConfig.namespace,
        storageClass: sbxConfig.storageClass,
        size: sbxConfig.volumeSize,
        labelPrefix: sbxConfig.labelPrefix,
        request: async (method, path, body) =>
          (
            await fake.handle(
              new Request(`http://k8s.example.test${path}`, {
                method,
                ...(body ? { body: JSON.stringify(body) } : {}),
              }),
            )
          ).status,
      }),
      instruments: createSandboxInstruments(),
      bus,
      pauseAfterFailures: 3,
      timeZone: "Asia/Bangkok",
      timerSpreadSeconds: 0,
      readyPollMs: 5,
    });
    relay = new ScreenRelay(manager);
    const grants = dbGrantReader(core.sql);
    ctx = {
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants,
      line: undefined,
      integrations: () => [],
      instruments: noRunInstruments,
      bus,
      sandbox: o.sandbox ? manager : undefined,
    };
    tools = createToolServer(ctx);
    harness = new FakeHarness({
      toolServer: (r) => tools.handle(r),
      script: (agent) => scripts[agent]?.shift() ?? [{ text: "done" }],
    });
    worker = new RunWorker({
      ...ctx,
      harness,
      toolServer: tools,
      streamMs: 20,
    });
    services = createServices({
      ...ctx,
      sandboxService: createSandboxService({
        sql: core.sql,
        manager: o.sandbox ? manager : undefined,
        relay: o.sandbox ? relay : undefined,
        config: o.sandbox ? sbxConfig : undefined,
      }),
    });
  }

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state, sandboxes cascade`;
    clock = new TestClock("2026-11-19T03:00:00Z");
    setClock(clock);
    scripts = {};
    build();
  });

  afterEach(() => resetClock());

  // ------------------------------------------------------------ helpers

  let n = 0;
  async function bot(grants: string[] = ["browser"]): Promise<string> {
    const id = await insertBot(core.sql, {
      name: `sbx-${n++}`,
      instructions: "x",
    });
    await core.sql`update bots set tool_grants = ${grants}::text[] where id = ${id}`;
    return id;
  }

  async function startReady(botId: string): Promise<void> {
    await manager.ensureStarted(botId, "run");
    await manager.settled(botId);
    expect(await status(botId)).toBe("ready");
  }

  /** The sandbox ready with the view flag set (as an open remote view leaves it). */
  async function holdInView(botId: string): Promise<void> {
    await startReady(botId);
    await core.sql`update sandboxes set view_since = now() where bot_id = ${botId}`;
  }

  async function status(botId: string): Promise<string | undefined> {
    const r = await core.sql<
      { status: string }[]
    >`select status from sandboxes where bot_id = ${botId}`;
    return r[0]?.status;
  }

  /** A trigger run without a batch; queued one second after the last, so the order is fixed. */
  async function run(botId: string): Promise<string> {
    clock.advance(1000);
    return insertRun(core.sql, { botId, origin: "trigger" });
  }

  async function runState(id: string) {
    const r = await runRow(core.sql, id);
    if (!r) throw new Error("no run");
    return r;
  }

  function callFor(botId: string): ToolCall {
    return {
      run: {
        runId: "00000000-0000-4000-8000-000000000000",
        botId,
        mode: "owner",
        sessionId: null,
        conversationId: null,
        handoffRequestId: null,
      },
      ctx,
      q: core.sql,
    };
  }

  // ------------------------------------------------------------ the waiting run

  it("a run calling web_fetch while the sandbox is stopped gets sandbox_not_ready, waits with no failure, and starts again from the beginning when the fake reports ready", async () => {
    const b = await bot();
    const id = await run(b);
    const statuses: string[] = [];
    ctx.bus.on(id, (e) => {
      if (e.type === "status") statuses.push(e.status);
    });
    scripts["trigger"] = [
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "first" }],
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "second" }],
    ];
    await worker.tick();
    expect(statuses).toContain("waiting_sandbox");
    expect(statuses).not.toContain("failed");
    const first = harness.history[0];
    expect(first?.toolResults[0]).toMatchObject({
      tool: "web_fetch",
      isError: true,
      text: "sandbox_not_ready",
    });
    let r = await runState(id);
    // The fake may already be ready, in which case it is queued again at once.
    expect(["waiting_sandbox", "queued"]).toContain(r.status);
    expect(r.failure).toBeNull();
    expect(r.sandbox_waits).toBe(1);
    expect(r.waiting_since).not.toBeNull();
    expect(r.prompt).toBeNull();
    expect(r.output).toBeNull();
    expect(
      Number(
        (
          await core.sql`select count(*) from run_tool_calls where run_id = ${id}`
        )[0]?.["count"],
      ),
    ).toBe(0);
    const firstTrace = r.trace_id;
    expect(r.trace_parent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

    await manager.settled(b);
    r = await runState(id);
    expect(r.status).toBe("queued");
    expect(await status(b)).toBe("ready");

    await worker.tick();
    const second = harness.history[1];
    expect(second?.id).not.toBe(first?.id);
    expect(second?.toolResults[0]?.isError).toBe(false);
    expect(second?.toolResults[0]?.text).toContain(`Fake page for ${PAGE}`);
    r = await runState(id);
    expect(r.status).toBe("succeeded");
    expect(r.output).toBe("second");
    expect(r.trace_id).toBe(firstTrace);
    // The sandbox was given the token and the settings, never logged.
    const sbx = [...fake.sandboxes.values()][0];
    expect(Object.keys(sbx?.env ?? {}).sort()).toEqual([
      "BROKK_INTERNAL_DOMAIN",
      "BROKK_SANDBOX_INTERNAL_PROXY_TOKEN",
      "BROKK_SANDBOX_INTERNAL_PROXY_URL",
      "BROKK_SCREEN_SIZE",
      "BROKK_VNC_PASSWORD",
    ]);
    expect(sbx?.env["BROKK_SANDBOX_INTERNAL_PROXY_TOKEN"]).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it("a run that waits three times fails with sandbox_unavailable", async () => {
    const b = await bot();
    // Remote view is open the whole test: every attempt waits, and
    // nothing starts or requeues it by itself.
    await holdInView(b);
    const id = await run(b);
    scripts["trigger"] = [0, 1, 2].map(() => [
      { tool: "web_fetch", args: { url: PAGE } },
      { text: "x" },
    ]);
    for (let i = 1; i <= 3; i++) {
      await worker.tick();
      const r = await runState(id);
      if (i < 3) {
        expect(r.status).toBe("waiting_sandbox");
        expect(r.sandbox_waits).toBe(i);
        await requeueWaiting(core.sql, b);
      } else {
        expect(r.status).toBe("failed");
        expect(r.failure).toBe("sandbox_unavailable");
      }
    }
  });

  it("a run that waited 60 minutes fails with sandbox_unavailable at the minute check", async () => {
    const b = await bot();
    // Remote view is open the whole test: every attempt waits, and
    // nothing starts or requeues it by itself.
    await holdInView(b);
    const id = await run(b);
    scripts["trigger"] = [
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "x" }],
    ];
    await worker.tick();
    expect((await runState(id)).status).toBe("waiting_sandbox");
    clock.advance(59 * MIN);
    await manager.checkWaiting();
    expect((await runState(id)).status).toBe("waiting_sandbox");
    clock.advance(2 * MIN);
    await manager.checkWaiting();
    const r = await runState(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toBe("sandbox_unavailable");
  });

  it("a run whose sandbox start fails ends with sandbox_unavailable", async () => {
    const b = await bot();
    await fake.handle(
      new Request("http://f.example.test/fake/fail-next-start", {
        method: "POST",
      }),
    );
    const id = await run(b);
    scripts["trigger"] = [
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "x" }],
    ];
    await worker.tick();
    await manager.settled(b);
    await manager.checkWaiting();
    expect(await status(b)).toBe("failed");
    const r = await runState(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toBe("sandbox_unavailable");
  });

  it("another bot's run and a run of the same bot that calls no sandbox tool go ahead", async () => {
    const b = await bot();
    const other = await bot();
    const waiting = await run(b);
    const plain = await run(b);
    const others = await run(other);
    scripts["trigger"] = [
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "x" }],
      [{ text: "no sandbox needed" }],
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "other bot" }],
    ];
    // Remote view is open the whole test: every attempt waits, and
    // nothing starts or requeues it by itself.
    await holdInView(b);
    await startReady(other);
    await worker.tick();
    await worker.tick();
    await worker.tick();
    expect((await runState(waiting)).status).toBe("waiting_sandbox");
    expect((await runState(plain)).status).toBe("succeeded");
    expect((await runState(others)).status).toBe("succeeded");
  });

  // ------------------------------------------------------------ remote view

  it("with remote view open a run calling web_fetch waits; closing the view lets it start", async () => {
    const b = await bot();
    await startReady(b);
    await core.sql`update sandboxes set view_since = now() where bot_id = ${b}`;
    const id = await run(b);
    scripts["trigger"] = [
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "x" }],
      [{ tool: "web_fetch", args: { url: PAGE } }, { text: "after the view" }],
    ];
    await worker.tick();
    expect((await runState(id)).status).toBe("waiting_sandbox");
    // In view, no start is asked for and nothing requeues it.
    await manager.checkWaiting();
    expect((await runState(id)).status).toBe("waiting_sandbox");
    // What the relay's finally step does when the view closes.
    await core.sql`update sandboxes set view_since = null, last_used_at = now() where bot_id = ${b}`;
    await manager.available(b);
    expect((await runState(id)).status).toBe("queued");
    await worker.tick();
    expect((await runState(id)).status).toBe("succeeded");
  });

  // ------------------------------------------------------------ idle stop

  it("stops an idle sandbox after 10 minutes of test clock and keeps its claim; with the view open it is not stopped after 30 minutes, and is 10 minutes after it closes", async () => {
    const b = await bot();
    await startReady(b);
    clock.advance(9 * MIN);
    expect(await stopIdle(manager)).toEqual([]);
    clock.advance(1 * MIN);
    expect(await stopIdle(manager)).toEqual([b]);
    const row = (
      await core.sql`select status, stop_reason, claim_state from sandboxes where bot_id = ${b}`
    )[0];
    expect(row).toMatchObject({
      status: "stopped",
      stop_reason: "idle",
      claim_state: "present",
    });
    expect(fake.sandboxes.size).toBe(0);
    expect(fake.claims.has(`bot-${b}`)).toBe(true);

    await startReady(b);
    await core.sql`update sandboxes set view_since = ${clock.now().toISOString()}::timestamptz where bot_id = ${b}`;
    clock.advance(30 * MIN);
    expect(await stopIdle(manager)).toEqual([]);
    await core.sql`update sandboxes set view_since = null, last_used_at = ${clock.now().toISOString()}::timestamptz where bot_id = ${b}`;
    clock.advance(9 * MIN);
    expect(await stopIdle(manager)).toEqual([]);
    clock.advance(1 * MIN);
    expect(await stopIdle(manager)).toEqual([b]);
  });

  it("does not stop a sandbox with a tool call in progress", async () => {
    const b = await bot();
    await startReady(b);
    clock.advance(11 * MIN);
    manager.beginUse(b);
    expect(await stopIdle(manager)).toEqual([]);
    manager.endUse(b);
    expect(await stopIdle(manager)).toEqual([b]);
  });

  // ------------------------------------------------------------ slots

  it("a third bot's start with two running stops the idlest one not in view; with both in view it waits for a slot", async () => {
    const a = await bot();
    const b = await bot();
    const c = await bot();
    await startReady(a);
    clock.advance(MIN);
    await startReady(b);
    await manager.touch(b);
    expect(await manager.ensureStarted(c, "run")).toBe("starting");
    await manager.settled(c);
    expect(await status(a)).toBe("stopped");
    expect(
      (
        await core.sql`select stop_reason from sandboxes where bot_id = ${a}`
      )[0]?.["stop_reason"],
    ).toBe("slot");
    expect(await status(c)).toBe("ready");

    // b and c in view: a cannot start, and records waiting_for_slot.
    await core.sql`update sandboxes set view_since = now() where bot_id in (${b}, ${c})`;
    expect(await manager.ensureStarted(a, "run")).toBe("stopped");
    expect(
      (
        await core.sql`select waiting_for_slot from sandboxes where bot_id = ${a}`
      )[0]?.["waiting_for_slot"],
    ).toBe(true);

    // In use by a tool call counts the same as in view.
    await core.sql`update sandboxes set view_since = null where bot_id in (${b}, ${c})`;
    manager.beginUse(b);
    manager.beginUse(c);
    expect(await manager.ensureStarted(a, "run")).toBe("stopped");
    manager.endUse(b);
    manager.endUse(c);
  });

  it("does not take the sandbox of a run that goes on; the bot that waits gets it when the run ends", async () => {
    const [a, b, c] = [await bot(), await bot(), await bot()];
    await startReady(a);
    await startReady(b);
    const fetchPage = { tool: "web_fetch", args: { url: PAGE } };
    scripts["trigger"] = [
      [fetchPage, { waitMs: 1000 }, { text: "a" }],
      [fetchPage, { waitMs: 1000 }, { text: "b" }],
      [fetchPage, { text: "c, too early" }],
      [fetchPage, { text: "c" }],
    ];
    const [ra, rb] = [await run(a), await run(b)];
    const going = [worker.tick(), worker.tick()];
    await expect
      .poll(async () =>
        Number(
          (await core.sql`select count(*) from run_tool_calls`)[0]?.["count"],
        ),
      )
      .toBe(2);
    // Idle for longer than the idle stop, and still needed.
    await core.sql`update sandboxes set last_used_at = now() - interval '1 day'`;
    expect(await stopIdle(manager)).toEqual([]);
    const rc = await run(c);
    await worker.tick();
    expect((await runState(rc)).status).toBe("waiting_sandbox");
    expect([await status(a), await status(b)]).toEqual(["ready", "ready"]);

    await Promise.all(going);
    await expect.poll(async () => (await runState(rc)).status).toBe("queued");
    await worker.tick();
    expect(await runState(rc)).toMatchObject({
      status: "succeeded",
      sandbox_waits: 1,
    });
    expect((await runState(ra)).status).toBe("succeeded");
    expect((await runState(rb)).status).toBe("succeeded");
  });

  // ------------------------------------------------------------ restart, files, deletion

  it("a restart kills every sandbox the fake lists, marks rows stopped with restart, and clears the view flag", async () => {
    const a = await bot();
    const b = await bot();
    await startReady(a);
    await startReady(b);
    await core.sql`update sandboxes set view_since = now() where bot_id = ${a}`;
    expect(fake.sandboxes.size).toBe(2);
    build({ sandbox: true, keepFake: true });
    await manager.recover();
    expect(fake.sandboxes.size).toBe(0);
    const rows = await core.sql<
      {
        status: string;
        stop_reason: string;
        view_since: string | null;
        token_hash: Buffer | null;
      }[]
    >`
      select status, stop_reason, view_since, token_hash from sandboxes`;
    for (const r of rows)
      expect(r).toEqual({
        status: "stopped",
        stop_reason: "restart",
        view_since: null,
        token_hash: null,
      });
  });

  it("files written with the fake shell before a stop are read after the next start", async () => {
    const b = await bot(["shell"]);
    await startReady(b);
    const w = await shellRun.run(
      { command: "write notes.txt kept across starts" },
      callFor(b),
    );
    expect(w.items[0]).toMatchObject({ exitCode: 0 });
    await manager.stop(b, "owner");
    await startReady(b);
    const r = await shellRun.run({ command: "read notes.txt" }, callFor(b));
    expect(r.items[0]).toMatchObject({
      exitCode: 0,
      stdout: "kept across starts",
      timedOut: false,
    });
    const missing = await shellRun.run(
      { command: "read other.txt" },
      callFor(b),
    );
    expect(missing.items[0]).toMatchObject({ exitCode: 1 });
  });

  it("deleting a bot kills its sandbox and deletes its claim in the fake, then the row", async () => {
    const b = await bot();
    await startReady(b);
    expect(fake.claims.has(`bot-${b}`)).toBe(true);
    await services.bots.remove(b);
    expect(fake.sandboxes.size).toBe(0);
    expect(fake.claims.has(`bot-${b}`)).toBe(false);
    expect(
      (await core.sql`select count(*)::int as n from sandboxes`)[0]?.["n"],
    ).toBe(0);
  });

  it("starts with a full storage quota: an existing claim is not created again", async () => {
    const b = await bot();
    await startReady(b);
    await manager.stop(b, "idle");
    // As Kubernetes does once the namespace's storage quota is full: a
    // claim create is refused with 403, even for a claim that exists.
    const real = fake.handle;
    let creates = 0;
    fake.handle = async (r) => {
      if (
        r.method === "POST" &&
        new URL(r.url).pathname.endsWith("/persistentvolumeclaims")
      ) {
        creates++;
        return new Response(JSON.stringify({ code: 403 }), { status: 403 });
      }
      return real(r);
    };
    try {
      await startReady(b);
      expect(creates).toBe(0);
    } finally {
      fake.handle = real;
    }
  });

  it("a failed claim delete keeps the row as deleting with bot_id null; the sweep removes it", async () => {
    const b = await bot();
    await startReady(b);
    const real = fake.handle;
    fake.handle = async (r) =>
      r.method === "DELETE" &&
      new URL(r.url).pathname.includes("persistentvolumeclaims")
        ? new Response(null, { status: 500 })
        : real(r);
    await services.bots.remove(b);
    let rows = await core.sql`select bot_id, claim_state from sandboxes`;
    expect(rows).toEqual([{ bot_id: null, claim_state: "deleting" }]);
    fake.handle = real;
    await manager.sweepClaims();
    rows = await core.sql`select bot_id from sandboxes`;
    expect(rows).toEqual([]);
    expect(fake.claims.size).toBe(0);
  });

  // ------------------------------------------------------------ grants and offering

  it("offers web_search and web_fetch only with browser, shell_run only with shell, and none with sandbox off", async () => {
    const browser = await bot(["browser"]);
    const both = await bot(["browser", "shell"]);
    const none = await bot([]);
    for (const b of [browser, both, none]) await run(b);
    await worker.tick();
    await worker.tick();
    await worker.tick();
    const offered = harness.history.map((s) =>
      s.offered.filter((t) => /web_|shell_/.test(t)).sort(),
    );
    expect(offered).toEqual([
      ["brokk_web_fetch", "brokk_web_search"],
      ["brokk_shell_run", "brokk_web_fetch", "brokk_web_search"],
      [],
    ]);
    // A forced call without the grant is refused.
    scripts["trigger"] = [
      [{ tool: "shell_run", args: { command: "id" }, force: true }],
    ];
    await run(browser);
    await worker.tick();
    expect(harness.history[3]?.toolResults[0]?.text).toBe("not_granted");
    expect(harness.history[3]?.toolResults[0]?.offered).toBe(false);

    build({ sandbox: false });
    await run(both);
    await worker.tick();
    expect(
      harness.history[0]?.offered.filter((t) => /web_|shell_/.test(t)),
    ).toEqual([]);
  });

  it("an owner conversation of a bot holding browser is offered the browser tools", async () => {
    const b = await bot(["browser"]);
    const conv = await services.conversations.create(b);
    await services.conversations.addTurn(conv.id, {
      text: "look something up",
    });
    await worker.tick();
    expect(harness.history[0]?.agent).toBe("owner");
    expect(harness.history[0]?.offered).toContain("brokk_web_search");
  });

  it("PATCH toolGrants accepts browser and shell only with sandbox on, and creates the claim", async () => {
    const b = await bot([]);
    await services.bots.update(b, { toolGrants: ["browser"] });
    expect(fake.claims.has(`bot-${b}`)).toBe(true);
    expect(
      (
        await core.sql`select claim_state from sandboxes where bot_id = ${b}`
      )[0]?.["claim_state"],
    ).toBe("present");
    await expect(
      services.bots.update(b, { toolGrants: ["root"] }),
    ).rejects.toMatchObject({ code: "bad_input", field: "toolGrants" });
    // Removing the grant keeps the claim.
    await services.bots.update(b, { toolGrants: [] });
    expect(fake.claims.has(`bot-${b}`)).toBe(true);
    build({ sandbox: false });
    await expect(
      services.bots.update(b, { toolGrants: ["shell"] }),
    ).rejects.toMatchObject({ code: "bad_input", field: "toolGrants" });
  });

  // ------------------------------------------------------------ the service

  it("the sandbox service answers state, opens the view with a password once ready, stops, and deletes the disk", async () => {
    const b = await bot();
    expect(services.sandbox.config()).toEqual({
      enabled: true,
      tools: ["browser", "shell"],
      screen: true,
      internalDomain: "example.test",
      idleMinutes: 10,
    });
    const first = await services.sandbox.openView(b);
    expect(first.status).toBe("starting");
    expect(first.vncPassword).toBeUndefined();
    await manager.settled(b);
    const open = await services.sandbox.openView(b);
    expect(open.status).toBe("ready");
    expect(open.vncPassword).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await services.sandbox.checkScreen(b);
    const v = await services.sandbox.get(b);
    expect(v).toMatchObject({
      status: "ready",
      inView: false,
      claim: { name: `bot-${b}`, state: "present", size: "2Gi" },
      waitingRuns: 0,
    });
    expect(await services.sandbox.stop(b)).toEqual({ status: "stopped" });
    await expect(services.sandbox.checkScreen(b)).rejects.toMatchObject({
      code: "conflict",
    });
    await services.sandbox.deleteDisk(b);
    expect(fake.claims.has(`bot-${b}`)).toBe(false);
    expect((await services.sandbox.get(b)).claim.state).toBe("none");
    const other = await bot([]);
    await expect(services.sandbox.get(other)).rejects.toMatchObject({
      code: "not_found",
    });
    // A fresh process has lost the password: no view until a new start.
    expect(manager.vncPassword(b)).toBeUndefined();
  });

  it("the internal access editor refuses a wildcard, a port, a name outside example.test and a 21st entry", async () => {
    const b = await bot();
    for (const hostnames of [
      ["*.example.test"],
      ["home.example.test:443"],
      ["home.example.org"],
      Array.from({ length: 21 }, (_, i) => `h${i}.example.test`),
    ])
      await expect(
        services.sandbox.putInternalAccess(b, { hostnames }),
      ).rejects.toMatchObject({ code: "bad_input", field: "hostnames" });
    expect(
      await services.sandbox.putInternalAccess(b, {
        hostnames: [" Home.Example.test "],
      }),
    ).toEqual({ hostnames: ["home.example.test"], allowed: null });
    // The admin's bot: any hostname under the internal domain (allowed null).
    expect(await services.sandbox.getInternalAccess(b)).toEqual({
      hostnames: ["home.example.test"],
      allowed: null,
    });
    // The view the proxy reads shows the list once the sandbox runs.
    await startReady(b);
    const rows =
      await core.sql`select home_access from home_proxy_access where bot_id = ${b}`;
    expect(rows).toEqual([{ home_access: ["home.example.test"] }]);
    await manager.stop(b, "owner");
    expect(
      await core.sql`select 1 from home_proxy_access where bot_id = ${b}`,
    ).toEqual([]);
    build({ sandbox: false });
    await expect(services.sandbox.openView(b)).rejects.toMatchObject({
      code: "sandbox_disabled",
    });
    await expect(
      services.sandbox.putInternalAccess(b, { hostnames: [] }),
    ).rejects.toMatchObject({ code: "sandbox_disabled" });
    expect(services.sandbox.config().enabled).toBe(false);
  });

  // ------------------------------------------------------------ telemetry

  it("a known string as page text, a search query, a shell command and its output is in no exported log, span or metric", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const spans = new InMemorySpanExporter();
    const logs = new InMemoryLogRecordExporter();
    const reader = new TestMetricReader();
    const telemetry = setupTelemetry({
      serviceName: "brokk-core",
      endpoint: "",
      console: false,
      spanExporter: spans,
      logExporter: logs,
      metricReader: reader,
    });
    try {
      build();
      const SECRET = "secret-ข้อความ-7731";
      const b = await bot(["browser", "shell"]);
      fake.script = {
        fetch: { [PAGE]: { title: SECRET, text: SECRET } },
        shell: { [`echo ${SECRET}`]: { stdout: SECRET, stderr: SECRET } },
      };
      await startReady(b);
      const id = await run(b);
      scripts["trigger"] = [
        [
          { tool: "web_fetch", args: { url: PAGE } },
          { tool: "web_search", args: { query: SECRET } },
          { tool: "shell_run", args: { command: `echo ${SECRET}` } },
          { text: "done" },
        ],
      ];
      await worker.tick();
      expect((await runState(id)).status).toBe("succeeded");
      expect(harness.history[0]?.toolResults[0]?.text).toContain(SECRET);
      expect(harness.history[0]?.toolResults[2]?.text).toContain(SECRET);
      await telemetry.flush();
      const metrics = await reader.collect();
      const exported = JSON.stringify({
        spans: spans.getFinishedSpans().map((s) => ({
          name: s.name,
          attributes: s.attributes,
          events: s.events,
        })),
        logs: logs
          .getFinishedLogRecords()
          .map((l) => ({ body: l.body, attributes: l.attributes })),
        metrics: metrics.resourceMetrics,
      });
      expect(exported).toContain("opensandbox.call");
      expect(exported).toContain("sandbox.start");
      for (const needle of [
        SECRET,
        encodeURIComponent(SECRET),
        PAGE,
        "news.example.test",
      ])
        expect(exported).not.toContain(needle);

      // All attempts of a waited run share one trace: the second `run` span
      // is a child of the first.
      spans.reset();
      await manager.stop(b, "owner");
      const waited = await run(b);
      scripts["trigger"] = [
        [{ tool: "web_fetch", args: { url: PAGE } }, { text: "x" }],
        [{ tool: "web_fetch", args: { url: PAGE } }, { text: "y" }],
      ];
      await worker.tick();
      await manager.settled(b);
      await manager.available(b);
      await worker.tick();
      expect((await runState(waited)).status).toBe("succeeded");
      await telemetry.flush();
      const runSpans = spans.getFinishedSpans().filter((s) => s.name === "run");
      expect(runSpans).toHaveLength(2);
      const [one, two] = runSpans;
      expect(two?.spanContext().traceId).toBe(one?.spanContext().traceId);
      expect(two?.parentSpanContext?.spanId).toBe(one?.spanContext().spanId);
      expect((await runState(waited)).trace_id).toBe(
        one?.spanContext().traceId,
      );
    } finally {
      vi.restoreAllMocks();
      await telemetry.shutdown();
    }
  });

  // ------------------------------------------------------------ the relay, over sockets

  describe.skipIf(!canListen())("screen relay over local sockets", () => {
    let fakeServer: Server;
    let browserSide: Server;
    let port = 0;

    beforeEach(async () => {
      fakeServer = await fake.listen(0, "127.0.0.1");
      const fakeUrl = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;
      manager = new SandboxManager({
        ...manager.d,
        backend: createFakeBackend({
          url: fakeUrl,
          pollMs: 5,
          fetch: (r) => fake.handle(r),
        }),
      });
      relay = new ScreenRelay(manager, { pingMs: 50, pongTimeoutMs: 200 });
      const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: (p) => (p.has("binary") ? "binary" : false),
      });
      browserSide = createServer();
      browserSide.on("upgrade", (req, socket, head) => {
        const botId =
          new URL(req.url ?? "/", "http://x").searchParams.get("bot") ?? "";
        wss.handleUpgrade(
          req,
          socket,
          head,
          (ws) => void relay.open(botId, ws),
        );
      });
      await new Promise<void>((r) =>
        browserSide.listen(0, "127.0.0.1", () => r()),
      );
      port = (browserSide.address() as AddressInfo).port;
    });

    afterEach(async () => {
      relay.closeAll();
      await new Promise((r) => browserSide.close(r));
      await new Promise((r) => fakeServer.close(r));
    });

    function viewer(
      botId: string,
    ): Promise<{ ws: WebSocket; greeting: string; closed: Promise<number> }> {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/?bot=${botId}`,
          "binary",
        );
        const closed = new Promise<number>((r) =>
          ws.once("close", (code) => r(code)),
        );
        ws.once("message", (d) =>
          resolve({ ws, greeting: d.toString(), closed }),
        );
        ws.once("error", reject);
      });
    }

    async function viewSince(botId: string): Promise<string | null> {
      const r = await core.sql<
        { view_since: string | null }[]
      >`select view_since from sandboxes where bot_id = ${botId}`;
      return r[0]?.view_since ?? null;
    }

    async function until(check: () => Promise<boolean>): Promise<void> {
      for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("timed out");
    }

    it("relays the fake's RFB screen, marks the view, closes the first viewer with 4001, and clears the mark on close", async () => {
      const b = await bot();
      await startReady(b);
      const one = await viewer(b);
      expect(one.greeting).toBe("RFB 003.008\n");
      await until(async () => (await viewSince(b)) !== null);
      const two = await viewer(b);
      expect(await one.closed).toBe(4001);
      await until(async () => (await viewSince(b)) !== null);
      expect(relay.openCount()).toBe(1);
      two.ws.close();
      await until(async () => (await viewSince(b)) === null);
      expect(relay.openCount()).toBe(0);
    });

    it("closing the view lets a waiting run start; so does killing the connection without a close frame", async () => {
      const b = await bot();
      await startReady(b);
      for (const kill of [false, true]) {
        const v = await viewer(b);
        await until(async () => (await viewSince(b)) !== null);
        const id = await run(b);
        scripts["trigger"] = [
          [{ tool: "web_fetch", args: { url: PAGE } }, { text: "x" }],
        ];
        await worker.tick();
        expect((await runState(id)).status).toBe("waiting_sandbox");
        if (kill) v.ws.terminate();
        else v.ws.close();
        await until(async () => (await runState(id)).status === "queued");
        expect(await viewSince(b)).toBeNull();
        scripts["trigger"] = [
          [{ tool: "web_fetch", args: { url: PAGE } }, { text: "y" }],
        ];
        await worker.tick();
        expect((await runState(id)).status).toBe("succeeded");
      }
    });

    it("stopping the sandbox closes the view", async () => {
      const b = await bot();
      await startReady(b);
      const v = await viewer(b);
      await until(async () => (await viewSince(b)) !== null);
      await manager.stop(b, "owner");
      expect(await v.closed).toBe(1000);
      await until(async () => (await viewSince(b)) === null);
    });
  });
});

/** Local ports are allowed here (the lanes' sandbox blocks them; the coordinator runs these). */
function canListen(): boolean {
  try {
    execFileSync(process.execPath, [
      "-e",
      'const s=require("net").createServer().listen(0,"127.0.0.1",()=>s.close()).on("error",()=>process.exit(3))',
    ]);
    return true;
  } catch {
    return false;
  }
}
