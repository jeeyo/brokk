import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED_FIELDS } from "@brokk/telemetry";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OidcLogin } from "../auth/oidc.js";
import { MemorySessionStore, Sessions } from "../auth/session.js";
import { buildTestApp, testConfig } from "../test-support.js";
import { buildServer } from "./server.js";

let webDist: string;

beforeAll(async () => {
  webDist = await mkdtemp(join(tmpdir(), "brokk-web-"));
  await mkdir(join(webDist, "assets"));
  await writeFile(
    join(webDist, "index.html"),
    "<!doctype html><title>brokk</title>",
  );
  await writeFile(join(webDist, "assets", "app-123.js"), "console.log(1)");
  await writeFile(
    join(webDist, "sw.js"),
    "self.addEventListener('push', () => {})",
  );
  await writeFile(join(webDist, "manifest.json"), '{"name":"brokk"}');
});

afterAll(async () => {
  await rm(webDist, { recursive: true, force: true });
});

function appWithWeb() {
  const t = buildTestApp();
  const sessions = new Sessions(testConfig.sessionKey, t.store);
  const app = buildServer({
    publicOrigin: testConfig.publicOrigin,
    sessions,
    login: new OidcLogin({ config: testConfig, sessions }),
    checkDatabase: async () => true,
    webDist,
  });
  return { app, sessionCookie: t.sessionCookie };
}

describe("serving the web UI", () => {
  it("serves built files without a session", async () => {
    const { app } = appWithWeb();
    const res = await app.inject({ method: "GET", url: "/assets/app-123.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/javascript");
    expect(res.headers["cache-control"]).toContain("immutable");
    await app.close();
  });

  it("serves sw.js with no-cache and Service-Worker-Allowed, and the manifest with its type", async () => {
    const { app } = appWithWeb();
    const sw = await app.inject({ method: "GET", url: "/sw.js" });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["cache-control"]).toBe("no-cache");
    expect(sw.headers["service-worker-allowed"]).toBe("/");
    expect(sw.headers["content-type"]).toContain("text/javascript");
    const manifest = await app.inject({
      method: "GET",
      url: "/manifest.json",
    });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers["content-type"]).toBe("application/manifest+json");
    expect(manifest.headers["service-worker-allowed"]).toBeUndefined();
    await app.close();
  });

  it("serves index.html for a page with a session", async () => {
    const { app, sessionCookie } = appWithWeb();
    const res = await app.inject({
      method: "GET",
      url: "/integrations",
      headers: { cookie: await sessionCookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<title>brokk</title>");
    await app.close();
  });

  it("sends a page with no session, including /, to log in", async () => {
    const { app } = appWithWeb();
    for (const url of ["/", "/index.html", "/feed"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(302);
      expect(res.headers.location).toBe(
        `/auth/login?returnTo=${encodeURIComponent(url)}`,
      );
    }
    await app.close();
  });

  it("does not serve files outside the built UI", async () => {
    const { app, sessionCookie } = appWithWeb();
    const cookie = await sessionCookie();
    for (const url of [
      "/../package.json",
      "/%2e%2e/%2e%2e/package.json",
      "/assets/../../x.js",
    ]) {
      const res = await app.inject({ method: "GET", url, headers: { cookie } });
      expect(res.body, url).not.toContain('"name"');
      expect([200, 302, 404], url).toContain(res.statusCode);
    }
    await app.close();
  });

  it("answers 404 for a missing file with an extension", async () => {
    const { app } = appWithWeb();
    const res = await app.inject({ method: "GET", url: "/assets/missing.js" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("GET /healthz", () => {
  function appWithDatabase(answers: () => Promise<boolean>) {
    const sessions = new Sessions(
      testConfig.sessionKey,
      new MemorySessionStore(),
    );
    return buildServer({
      publicOrigin: testConfig.publicOrigin,
      sessions,
      login: new OidcLogin({ config: testConfig, sessions }),
      checkDatabase: answers,
      webDist,
    });
  }

  it("returns 200 with no login when the database answers", async () => {
    const app = appWithDatabase(async () => true);
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("returns 503 when the database does not answer or the check throws", async () => {
    for (const answers of [
      async () => false,
      async () => {
        throw new Error("connection refused");
      },
    ]) {
      const app = appWithDatabase(answers);
      const res = await app.inject({ method: "GET", url: "/healthz" });
      expect(res.statusCode).toBe(503);
      await app.close();
    }
  });
});

describe("request log line", () => {
  it("has only allowed field names and no body or query text", async () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      });
    try {
      const store = new MemorySessionStore();
      const sessions = new Sessions(testConfig.sessionKey, store);
      const app = buildServer({
        publicOrigin: testConfig.publicOrigin,
        sessions,
        login: new OidcLogin({ config: testConfig, sessions }),
        checkDatabase: async () => true,
        webDist,
      });
      await app.inject({
        method: "POST",
        url: "/auth/logout?q=private-query-text",
        headers: {
          origin: testConfig.publicOrigin,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ message: "private-body-text" }),
      });
      await app.close();
    } finally {
      spy.mockRestore();
    }
    const records = lines
      .flatMap((l) => l.split("\n"))
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r["event"] === "http.request");
    expect(records).toHaveLength(1);
    const record = records[0] ?? {};
    expect(record["http.route"]).toBe("/auth/logout");
    expect(record["http.status_code"]).toBe(403);
    const envelope = [
      "time",
      "level",
      "service",
      "scope",
      "event",
      "trace_id",
      "span_id",
    ];
    for (const key of Object.keys(record)) {
      expect([...envelope, ...ALLOWED_FIELDS], key).toContain(key);
    }
    const text = lines.join("");
    expect(text).not.toContain("private-body-text");
    expect(text).not.toContain("private-query-text");
  });
});
