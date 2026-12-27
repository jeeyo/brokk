// A known string as an event title, location and notes, and the item path,
// collection and account names leave no trace in brokk-caldav's exported
// logs, spans or metrics (in-memory exporters).
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  FIRST_ACCOUNT,
  createIntegrationClient,
  type CaldavActionItem,
} from "@brokk/integration-api";
import { setupTelemetry } from "@brokk/telemetry";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCaldavApp } from "./app.js";
import {
  FakeRadicale,
  OWNER_PRINCIPAL,
  SETTINGS,
  TEST_TOKEN,
} from "./test-support.js";

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

const SECRET = "secret-dinner-at-grandmas";
const P = "44444444-4444-4444-8444-444444444444";

afterAll(() => {
  vi.restoreAllMocks();
});

describe("telemetry", () => {
  it("carries no title, location, notes, path, collection or account name", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const spans = new InMemorySpanExporter();
    const logs = new InMemoryLogRecordExporter();
    const reader = new TestMetricReader();
    const telemetry = setupTelemetry({
      serviceName: "brokk-caldav",
      endpoint: "",
      console: false,
      spanExporter: spans,
      logExporter: logs,
      metricReader: reader,
    });
    const radicale = new FakeRadicale();
    const app = createCaldavApp({
      principalOf: OWNER_PRINCIPAL,
      settings: SETTINGS,
      credentials: { user: "brokk", password: SECRET },
      fetch: radicale.fetch,
    });
    const client = createIntegrationClient({
      baseUrl: "http://caldav.example.test",
      token: TEST_TOKEN,
      integration: "caldav",
      fetch: (url, init) => app.server.handle(new Request(url, init)),
    }).forAccount(FIRST_ACCOUNT);
    await app.check();
    const made = await client.action<CaldavActionItem>("create_event", P, {
      collection: "owner/brokk-events",
      title: SECRET,
      allDay: false,
      start: "2026-11-21T19:00:00+07:00",
      end: "2026-11-21T21:00:00+07:00",
      location: SECRET,
      notes: SECRET,
    });
    await client.action("change_event", P, {
      itemRef: made.item.itemRef,
      ifMatch: made.item.version,
      title: `${SECRET} moved`,
    });
    await client.read("events_between", {
      from: "2026-11-20",
      to: "2026-11-22",
    });
    await client.read("get_item", { itemRef: made.item.itemRef });
    radicale.down = true;
    await app.check();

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
    await telemetry.shutdown();
    expect(exported).toContain("caldav.request");
    expect(exported).toContain("brokk.caldav.requests");
    expect(exported).toContain("caldav.collections_created");
    expect(exported).toContain("caldav.radicale_unreachable");
    for (const secret of [
      SECRET,
      "grandma",
      P,
      "brokk-events",
      "owner/",
      "radicale.example.test",
      "Basic ",
    ]) {
      expect(exported, secret).not.toContain(secret);
    }
  });
});
