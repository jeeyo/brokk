// A read through the client produces one trace: the client span is the
// parent of the integration's server span. Nothing secret is on a span.
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setupTelemetry, type Telemetry } from "@brokk/telemetry";
import {
  createIntegrationClient,
  createIntegrationServer,
  type CapabilityDeclaration,
} from "../src/index.js";
import { TEST_ACCOUNT } from "./interface.js";

const TOKEN = "cd".repeat(32);
const SECRET = "secret message text";

const declaration: CapabilityDeclaration = {
  integration: "sample",
  title: "Sample",
  description: "A test integration.",
  interfaceVersion: 1,
  capabilities: ["read"],
  reads: [
    {
      name: "echo",
      input: { text: { type: "string", required: true } },
      output: "json",
    },
  ],
  actions: [],
  purge: false,
  login: "none",
};

let spans: InMemorySpanExporter;
let telemetry: Telemetry;

beforeAll(() => {
  spans = new InMemorySpanExporter();
  telemetry = setupTelemetry({
    serviceName: "brokk-test",
    endpoint: "",
    console: false,
    spanExporter: spans,
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await telemetry.shutdown();
});

it("continues the client's trace in the server span", async () => {
  const server = createIntegrationServer({
    declaration,
    token: TOKEN,
    health: () => ({
      state: "listening",
      lastExchangeAt: null,
      blockedWrites: 0,
      startedAt: new Date().toISOString(),
    }),
    accountHealth: () => ({
      state: "listening",
      lastExchangeAt: null,
      blockedWrites: 0,
      startedAt: new Date().toISOString(),
    }),
    reads: { echo: (_account, input) => input["text"] },
  });
  // The default fetch is tracedFetch, which calls the global fetch.
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    server.handle(new Request(url, init)),
  );
  const client = createIntegrationClient({
    baseUrl: "http://integration.example.test",
    token: TOKEN,
    integration: "sample",
  });
  expect(
    await client.forAccount(TEST_ACCOUNT).read("echo", { text: SECRET }),
  ).toBe(SECRET);
  await telemetry.flush();

  const finished = spans.getFinishedSpans();
  const clientSpan = finished.find((s) => s.name === "HTTP POST");
  const serverSpan = finished.find((s) => s.name === "integration.read echo");
  expect(clientSpan).toBeDefined();
  expect(serverSpan).toBeDefined();
  expect(serverSpan?.spanContext().traceId).toBe(
    clientSpan?.spanContext().traceId,
  );
  expect(serverSpan?.parentSpanContext?.spanId).toBe(
    clientSpan?.spanContext().spanId,
  );
  expect(serverSpan?.attributes).toMatchObject({
    integration: "sample",
    "user.id": TEST_ACCOUNT,
    "read.name": "echo",
    "http.status_code": 200,
    outcome: "ok",
  });
  const exported = JSON.stringify(
    finished.map((s) => ({ name: s.name, attributes: s.attributes })),
  );
  expect(exported).not.toContain(SECRET);
  expect(exported).not.toContain(TOKEN);
  expect(exported).not.toContain("example.test");
});
