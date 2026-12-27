// The internal proxy's refusals and its accepted path, in process (no port):
// the CONNECT handler runs on an in-memory socket pair, with an in-memory
// view and upstream (Phase 7 addendum, "Done when").
import { duplexPair } from "node:stream";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { setupTelemetry } from "@brokk/telemetry";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createInternalProxy } from "./proxy.js";
import { createProxyInstruments } from "./instruments.js";
import {
  BOT,
  OTHER_TOKEN,
  TOKEN,
  basic,
  echoDial,
  failingDial,
  memoryLookup,
  readUntil,
} from "./test-support.js";

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

const UPSTREAM = { host: "traefik.example.test", port: 443 };
const lookup = () =>
  memoryLookup({ [TOKEN]: { botId: BOT, hostnames: ["home.example.test"] } });

async function connect(
  proxy: ReturnType<typeof createInternalProxy>,
  target: string,
  auth?: string,
) {
  const [client, peer] = duplexPair();
  const done = proxy.connect(
    { url: target, headers: auth ? { "proxy-authorization": auth } : {} },
    client,
    Buffer.alloc(0),
  );
  const head = await readUntil(peer, /\r\n\r\n/);
  await done;
  return { head, peer, client };
}

afterAll(() => vi.restoreAllMocks());

describe("internal proxy refusals", () => {
  const dial = echoDial();
  const proxy = createInternalProxy({
    lookup: lookup(),
    upstream: UPSTREAM,
    dial: dial.dial,
  });

  it("refuses a CONNECT with no token: 407 with Proxy-Authenticate", async () => {
    const { head } = await connect(proxy, "home.example.test:443");
    expect(head).toMatch(/^HTTP\/1\.1 407 /);
    expect(head).toContain('Proxy-Authenticate: Basic realm="brokk"');
    expect(head).toContain("Content-Length: 0");
  });

  it("refuses a token that is not sandbox:<64 hex> as no token", async () => {
    for (const auth of [
      basic("short"),
      basic(TOKEN, "other"),
      `Bearer ${TOKEN}`,
    ]) {
      const { head } = await connect(proxy, "home.example.test:443", auth);
      expect(head).toMatch(/^HTTP\/1\.1 407 /);
    }
  });

  it("refuses an unknown token (407)", async () => {
    const { head } = await connect(
      proxy,
      "home.example.test:443",
      basic(OTHER_TOKEN),
    );
    expect(head).toMatch(/^HTTP\/1\.1 407 /);
  });

  it("refuses a valid token for a hostname not on the bot's list (403)", async () => {
    const { head } = await connect(proxy, "nas.example.test:443", basic(TOKEN));
    expect(head).toMatch(/^HTTP\/1\.1 403 /);
  });

  it("refuses a port other than 443 (403), even with a valid token and listed host", async () => {
    for (const port of [80, 8443, 22]) {
      const { head } = await connect(
        proxy,
        `home.example.test:${port}`,
        basic(TOKEN),
      );
      expect(head).toMatch(/^HTTP\/1\.1 403 /);
    }
  });

  it("refuses an IP address or a bad hostname (400)", async () => {
    for (const t of [
      "10.0.0.1:443",
      "[::1]:443",
      "bad_host!:443",
      "noport",
      "",
    ]) {
      const { head } = await connect(proxy, t, basic(TOKEN));
      expect(`${t} ${head.slice(0, 12)}`).toBe(`${t} HTTP/1.1 400`);
    }
    expect(dial.dialed).toEqual([]);
  });

  it("answers 502 when the upstream cannot be reached", async () => {
    const p = createInternalProxy({
      lookup: lookup(),
      upstream: UPSTREAM,
      dial: failingDial(),
    });
    const { head } = await connect(p, "home.example.test:443", basic(TOKEN));
    expect(head).toMatch(/^HTTP\/1\.1 502 /);
  });

  it("refuses beyond the connections allowed per token (429)", async () => {
    const p = createInternalProxy({
      lookup: lookup(),
      upstream: UPSTREAM,
      dial: echoDial().dial,
      maxPerToken: 1,
    });
    const first = await connect(p, "home.example.test:443", basic(TOKEN));
    expect(first.head).toMatch(/^HTTP\/1\.1 200 /);
    const second = await connect(p, "home.example.test:443", basic(TOKEN));
    expect(second.head).toMatch(/^HTTP\/1\.1 429 /);
    first.peer.destroy();
  });
});

describe("internal proxy accepted path", () => {
  it("accepts a listed hostname (case-insensitive), dials only the upstream and pipes bytes both ways", async () => {
    const dial = echoDial();
    const proxy = createInternalProxy({
      lookup: lookup(),
      upstream: UPSTREAM,
      dial: dial.dial,
    });
    const { head, peer, client } = await connect(
      proxy,
      "HOME.example.test:443",
      basic(TOKEN),
    );
    expect(head).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
    // The requested hostname is never dialed or resolved: only the upstream.
    expect(dial.dialed).toEqual([UPSTREAM]);
    expect(proxy.open()).toBe(1);
    peer.write("hello");
    expect(await readUntil(peer, /up:hello/)).toContain("up:hello");
    // The sandbox closes its connection.
    client.destroy();
    await new Promise((r) => setTimeout(r, 20));
    expect(proxy.open()).toBe(0);
  });

  it("reads the list on every CONNECT, so a change applies to the next one", async () => {
    const l = lookup();
    const proxy = createInternalProxy({
      lookup: l,
      upstream: UPSTREAM,
      dial: echoDial().dial,
    });
    expect(
      (await connect(proxy, "nas.example.test:443", basic(TOKEN))).head,
    ).toMatch(/ 403 /);
    l.rows[TOKEN] = {
      botId: BOT,
      hostnames: ["home.example.test", "nas.example.test"],
    };
    const ok = await connect(proxy, "nas.example.test:443", basic(TOKEN));
    expect(ok.head).toMatch(/ 200 /);
    ok.peer.destroy();
  });
});

describe("internal proxy telemetry", () => {
  it("never exports a hostname or a token, for refused or allowed connections", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const spans = new InMemorySpanExporter();
    const logs = new InMemoryLogRecordExporter();
    const reader = new TestMetricReader();
    const telemetry = setupTelemetry({
      serviceName: "brokk-sandbox-internal-proxy",
      endpoint: "",
      console: false,
      spanExporter: spans,
      logExporter: logs,
      metricReader: reader,
    });
    const host = "chatsecret-4471-qq.example.test";
    const proxy = createInternalProxy({
      lookup: lookup(),
      upstream: UPSTREAM,
      dial: echoDial().dial,
      instruments: createProxyInstruments(),
    });
    await connect(proxy, `${host}:443`, basic(TOKEN));
    await connect(proxy, `${host}:80`, basic(TOKEN));
    await connect(proxy, `${host}:443`);
    const ok = await connect(proxy, "home.example.test:443", basic(TOKEN));
    ok.peer.destroy();
    await telemetry.flush();
    const metrics = await reader.collect();
    const exported = JSON.stringify({
      spans: spans
        .getFinishedSpans()
        .map((s) => ({ name: s.name, attributes: s.attributes })),
      logs: logs
        .getFinishedLogRecords()
        .map((l) => ({ body: l.body, attributes: l.attributes })),
      metrics: metrics.resourceMetrics,
    });
    const writes = (
      process.stdout.write as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls
      .map((c) => String(c[0]))
      .join("");
    for (const needle of [host, "chatsecret", "home.example.test", TOKEN]) {
      expect(exported).not.toContain(needle);
      expect(writes).not.toContain(needle);
    }
    expect(exported).toContain("not_listed");
    expect(exported).toContain("bad_port");
    expect(exported).toContain("no_token");
    expect(exported).toContain("allowed");
    expect(exported).toContain(BOT);
    await telemetry.shutdown();
  });
});
