// A message with a known text, a QR address and a PIN leave no trace in
// brokk-line's exported logs, spans or metrics (in-memory exporters).

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { FIRST_ACCOUNT } from "@brokk/integration-api";
import { setupTelemetry } from "@brokk/telemetry";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLineApp } from "./app.js";
import {
  GROUP_MID,
  PNG,
  ScriptedConnector,
  TEST_TOKEN,
  UNDECRYPTABLE,
  receive,
  settle,
  textMessage,
} from "./test-support.js";

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

const SECRET = "dinner at the secret place on friday";
const CHAT_NAME = "Secret Family Chat";
const SENDER = "Secret Sender Name";
const QR = "line://au/q/secret-qr-address";
const PIN = "987654";

const spans = new InMemorySpanExporter();
const logs = new InMemoryLogRecordExporter();
const reader = new TestMetricReader();
let dir: string;

beforeAll(async () => {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  dir = await mkdtemp(join(tmpdir(), "brokk-line-otel-"));
});

afterAll(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("telemetry", () => {
  it("carries no message text, name, id, QR address or PIN", async () => {
    const telemetry = setupTelemetry({
      serviceName: "brokk-line",
      endpoint: "",
      console: false,
      spanExporter: spans,
      logExporter: logs,
      metricReader: reader,
    });
    const stateDir = join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const connector = new ScriptedConnector();
    const s = connector.session;
    s.chats.set(GROUP_MID, CHAT_NAME);
    s.contacts.set(textMessage("x").from, SENDER);
    s.images.set("2", PNG);
    const stored: unknown[] = [];
    const app = createLineApp({
      settings: {
        apiToken: TEST_TOKEN,
        stateDir,
        mediaDir: join(dir, "media"),
        mediaMaxBytes: 1_000_000,
        recover: "replay",
      },
      connectorFor: () => connector,
      insertEvent: async (e) => {
        stored.push(e);
      },
      insertHeartbeat: async () => {},
      exit: () => {},
      mediaRetryDelayMs: 1,
    });
    const auth = { authorization: `Bearer ${TEST_TOKEN}` };
    const call = (path: string, init: RequestInit = {}) =>
      app.server.handle(
        new Request(`http://brokk-line.test${path}`, {
          ...init,
          headers: auth,
        }),
      );

    // QR login with an address and a PIN.
    await app.start();
    await call(`/v1/accounts/${FIRST_ACCOUNT}/login`, {
      method: "POST",
      body: "{}",
    });
    connector.showQr(QR);
    expect(
      await (await call(`/v1/accounts/${FIRST_ACCOUNT}/login`)).text(),
    ).toContain(QR);
    connector.showPin(PIN);
    expect(
      await (await call(`/v1/accounts/${FIRST_ACCOUNT}/login`)).text(),
    ).toContain(PIN);
    connector.confirm("token-value");
    for (let i = 0; i < 100 && app.sessions.health !== "listening"; i++) {
      await settle();
    }

    // A text, an image, an edit and an unreadable message.
    const group = { to: GROUP_MID, toType: "GROUP" };
    s.push(
      receive(textMessage("1", { ...group, text: SECRET }), 1),
      receive(
        textMessage("2", { ...group, contentType: "IMAGE", text: "" }),
        2,
      ),
      receive(
        textMessage("1", {
          ...group,
          text: `${SECRET} edited`,
          contentMetadata: { UPDATED_TIME: "1763366500000" },
        }),
        3,
        "NOTIFIED_EDIT_MESSAGE",
      ),
      receive(
        textMessage("3", {
          ...group,
          text: SECRET,
          contentMetadata: { [UNDECRYPTABLE]: "1" },
        }),
        4,
      ),
    );
    s.emitLog(`[LEGY/PUSH] request ${SECRET}`);
    for (let i = 0; i < 200 && stored.length < 4; i++) await settle();
    expect(stored.length).toBe(4);
    // The image is downloaded in the background after its event is stored,
    // and writing the file takes real time (the file system's thread pool),
    // not a number of event-loop turns: wait for its span, up to 5 s, before
    // stopping. A fixed settle() passed on a laptop and failed in CI.
    await vi.waitFor(
      () =>
        expect(spans.getFinishedSpans().map((sp) => sp.name)).toContain(
          "line.media.download",
        ),
      { timeout: 5000, interval: 10 },
    );

    await app.stop();
    await telemetry.flush();
    const metrics = await reader.collect();

    const exported = JSON.stringify(
      {
        spans: spans.getFinishedSpans().map((sp) => ({
          name: sp.name,
          attributes: sp.attributes,
          events: sp.events,
          status: sp.status,
        })),
        logs: logs.getFinishedLogRecords().map((l) => ({
          body: l.body,
          attributes: l.attributes,
        })),
        metrics: metrics.resourceMetrics,
      },
      (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
    );
    expect(exported).toContain("line.message");
    const names = spans.getFinishedSpans().map((sp) => sp.name);
    await telemetry.shutdown();
    expect(names).toContain("line.media.download");
    expect(names).toContain("line.login");
    for (const secret of [
      SECRET,
      "dinner",
      CHAT_NAME,
      SENDER,
      GROUP_MID,
      QR,
      PIN,
      "token-value",
    ]) {
      expect(exported, secret).not.toContain(secret);
    }
  });
});
