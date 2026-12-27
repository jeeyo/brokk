// Phase 7 checks that need no database: the internal access rule, the helper's
// output, the claim calls, the fake backend against the sandbox fake in
// process, the settings, and the tool definitions.
import { describe, expect, it } from "vitest";
import { createSandboxFake } from "../../../../test/fakes/sandbox-fake.ts";
import { ConfigError, loadConfig, sandboxConfig } from "../config.js";
import { checkUrl, webFetch, webSearch } from "../tools/browser.js";
import { shellRun } from "../tools/shell.js";
import { ToolError } from "../tools/types.js";
import { helperCommand, READY_COMMAND } from "./backend.js";
import { claimBody, claimName, createClaimsClient } from "./claims.js";
import { createFakeBackend } from "./fake-backend.js";
import {
  INTERNAL_ACCESS_MAX,
  normalizeHostname,
  normalizeHostnames,
} from "./internal-access.js";
import { toolsOffered } from "./state.js";
import { helperResult } from "./tool-call.js";

const D = "example.test";

describe("tools offered", () => {
  it("is the browser alone on pod sandboxes, and only with its image", () => {
    const pod = (browserImage: string) => ({ backend: "pod", browserImage });
    expect(toolsOffered(pod("lightpanda"))).toEqual(["browser"]);
    expect(toolsOffered(pod(""))).toEqual([]);
  });

  it("is both on the other backends", () => {
    expect(toolsOffered({ backend: "opensandbox", browserImage: "" })).toEqual([
      "browser",
      "shell",
    ]);
  });
});

describe("internal access list", () => {
  it("accepts the domain and names under it, lower-cased and trimmed", () => {
    expect(normalizeHostname(" Home.Example.TEST ", D)).toBe(
      "home.example.test",
    );
    expect(normalizeHostname("example.test", D)).toBe("example.test");
    expect(normalizeHostname("a-b.c.example.test", D)).toBe(
      "a-b.c.example.test",
    );
  });

  it("refuses a wildcard, a port, a path, a scheme and a name outside the domain", () => {
    for (const bad of [
      "*.example.test",
      "home.example.test:443",
      "home.example.test/x",
      "https://home.example.test",
      "home.example.org",
      "badexample.test",
      "-a.example.test",
      `${"a".repeat(64)}.example.test`,
      "",
      42,
    ])
      expect(normalizeHostname(bad, D)).toBeNull();
  });

  it("refuses a 21st entry and removes duplicates", () => {
    const twenty = Array.from(
      { length: INTERNAL_ACCESS_MAX },
      (_, i) => `h${i}.example.test`,
    );
    expect(normalizeHostnames(twenty, D)).toHaveLength(20);
    expect(normalizeHostnames([...twenty, "h20.example.test"], D)).toBeNull();
    expect(normalizeHostnames(["a.example.test", "A.example.test"], D)).toEqual(
      ["a.example.test"],
    );
    expect(normalizeHostnames("a.example.test", D)).toBeNull();
  });
});

describe("helper output", () => {
  it("reads the last JSON line", () => {
    expect(helperResult('noise\n{"exitCode":0}\n\n')).toEqual({ exitCode: 0 });
  });
  it("turns an error line into its code, and anything unknown into sandbox_error", () => {
    const code = (out: string) => {
      try {
        helperResult(out);
        return "none";
      } catch (e) {
        return (e as ToolError).code;
      }
    };
    expect(code('{"error":"navigation_failed"}')).toBe("navigation_failed");
    expect(code('{"error":"Error: net::ERR something"}')).toBe("sandbox_error");
    expect(code("not json")).toBe("sandbox_error");
    expect(code("")).toBe("sandbox_error");
  });
  it("keeps every argument out of shell parsing", () => {
    const cmd = helperCommand("shell", {
      command: "rm -rf / ; echo $(id) 'x' \"y\"",
    });
    expect(cmd).toMatch(
      /^\/opt\/brokk\/bin\/brokk-sandbox shell --input [A-Za-z0-9+/=]+$/,
    );
    expect(READY_COMMAND).toBe("/opt/brokk/bin/brokk-sandbox ready");
  });
});

describe("claims", () => {
  it("builds the claim with the storage class, size, access mode and labels", () => {
    const body = claimBody("bot-x", "x", {
      storageClass: "brokk-sandbox",
      size: "8Gi",
      labelPrefix: "brokk.example.test",
    });
    expect(body).toEqual({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: {
        name: "bot-x",
        labels: {
          "app.kubernetes.io/part-of": "brokk-sandbox",
          "brokk.example.test/bot": "x",
        },
      },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: "brokk-sandbox",
        resources: { requests: { storage: "8Gi" } },
      },
    });
  });

  it("treats 409 on create and 404 on delete as success, against the fake", async () => {
    const fake = createSandboxFake();
    const claims = createClaimsClient({
      namespace: "brokk-sandboxes",
      storageClass: "brokk-sandbox",
      size: "8Gi",
      labelPrefix: "brokk.example.test",
      request: async (method, path, body) =>
        (
          await fake.handle(
            new Request(`http://fake.example.test${path}`, {
              method,
              ...(body ? { body: JSON.stringify(body) } : {}),
            }),
          )
        ).status,
    });
    const name = claimName("11111111-1111-4111-8111-111111111111");
    expect(name).toBe("bot-11111111-1111-4111-8111-111111111111");
    await claims.create(name, "b");
    await claims.create(name, "b");
    expect(await claims.exists(name)).toBe(true);
    await claims.remove(name);
    await claims.remove(name);
    expect(await claims.exists(name)).toBe(false);
  });
});

describe("fake backend against the sandbox fake", () => {
  it("creates, execs, lists and kills; files outlast a stop and a start; no claim is refused", async () => {
    const fake = createSandboxFake({ startDelayMs: 20 });
    const backend = createFakeBackend({
      url: "http://fake.example.test",
      pollMs: 5,
      fetch: (r) => fake.handle(r),
    });
    const input = {
      botId: "b1",
      claimName: "bot-b1",
      image: "brokk-sandbox:test",
      browserImage: "",
      env: { BROKK_SANDBOX_INTERNAL_PROXY_TOKEN: "t" },
      cpu: "1",
      memory: "2Gi",
      timeoutSeconds: 60,
      readyTimeoutSeconds: 5,
    };
    await expect(backend.create(input)).rejects.toMatchObject({
      code: "create_failed",
    });
    fake.claims.add("bot-b1");
    const { id } = await backend.create(input);
    expect(await backend.status(id)).toBe("ready");
    expect(await backend.listOwned()).toEqual([{ id, botId: "b1" }]);
    expect((await backend.exec(id, READY_COMMAND, 1000)).exitCode).toBe(0);
    const w = await backend.exec(
      id,
      helperCommand("shell", { command: "write notes.txt kept" }),
      1000,
    );
    expect(helperResult(w.stdout)).toMatchObject({ exitCode: 0 });
    const page = helperResult(
      (
        await backend.exec(
          id,
          helperCommand("fetch", { url: "https://a.example.test/" }),
          1000,
        )
      ).stdout,
    );
    expect(page).toEqual({
      url: "https://a.example.test/",
      status: 200,
      title: "Fake page",
      text: "Fake page for https://a.example.test/",
      links: [],
    });
    expect((await backend.screen(id)).url).toBe(
      `ws://fake.example.test/v1/sandboxes/${id}/screen`,
    );
    await backend.kill(id);
    await backend.kill(id);
    expect(await backend.status(id)).toBe("gone");
    const again = await backend.create(input);
    const r = await backend.exec(
      again.id,
      helperCommand("shell", { command: "read notes.txt" }),
      1000,
    );
    expect(helperResult(r.stdout)).toMatchObject({
      exitCode: 0,
      stdout: "kept",
    });
    // The fake's log has operations and ids only.
    expect(JSON.stringify(fake.log)).not.toContain("notes.txt");
    expect(JSON.stringify(fake.log)).not.toContain("a.example.test");
  });
});

describe("settings", () => {
  const base = {
    BROKK_DATABASE_URL: "postgres://u:p@db.example.test/brokk",
    BROKK_PUBLIC_URL: "https://brokk.example.test",
    BROKK_SESSION_KEY: "ab".repeat(32),
    BROKK_OIDC_ISSUER: "https://login.example.test",
    BROKK_OIDC_CLIENT_ID: "c",
    BROKK_OIDC_CLIENT_SECRET: "s",
    BROKK_OWNER_SUBJECT: "o",
  };
  const sandbox = {
    BROKK_FEATURES: "sandbox",
    BROKK_SANDBOX_IMAGE:
      "ghcr.io/example/brokk-sandbox:sha-1@sha256:" + "0".repeat(64),
    BROKK_INTERNAL_DOMAIN: "example.test",
    BROKK_SANDBOX_INTERNAL_PROXY_URL:
      "http://brokk-sandbox-internal-proxy.brokk.svc.cluster.local:3128",
  };

  it("starts without any sandbox setting when sandbox is off", () => {
    expect(sandboxConfig(loadConfig(base))).toBeUndefined();
  });

  it("needs the OpenSandbox address and key for the opensandbox backend, the fake's for the fake", () => {
    expect(() => loadConfig({ ...base, ...sandbox })).toThrow(
      /BROKK_OPENSANDBOX_URL/,
    );
    expect(() =>
      loadConfig({
        ...base,
        ...sandbox,
        BROKK_OPENSANDBOX_URL: "http://osb.example.test",
      }),
    ).toThrow(/BROKK_OPENSANDBOX_API_KEY/);
    expect(() =>
      loadConfig({ ...base, ...sandbox, BROKK_SANDBOX_BACKEND: "fake" }),
    ).toThrow(/BROKK_SANDBOX_FAKE_URL/);
    expect(() =>
      loadConfig({ ...base, ...sandbox, BROKK_SANDBOX_BACKEND: "kube" }),
    ).toThrow(ConfigError);
    const { BROKK_INTERNAL_DOMAIN: _d, ...noDomain } = sandbox;
    expect(() =>
      loadConfig({
        ...base,
        ...noDomain,
        BROKK_SANDBOX_BACKEND: "fake",
        BROKK_SANDBOX_FAKE_URL: "http://f.example.test",
      }),
    ).toThrow(/BROKK_INTERNAL_DOMAIN/);
  });

  it("has the addendum's defaults", () => {
    const c = sandboxConfig(
      loadConfig({
        ...base,
        ...sandbox,
        BROKK_SANDBOX_BACKEND: "fake",
        BROKK_SANDBOX_FAKE_URL: "http://f.example.test",
      }),
    );
    expect(c).toMatchObject({
      backend: "fake",
      namespace: "brokk-sandboxes",
      storageClass: "brokk-sandbox",
      volumeSize: "2Gi",
      labelPrefix: "brokk.example.test",
      cpu: "1",
      memory: "2Gi",
      maxRunning: 2,
      idleMinutes: 10,
      startTimeoutSeconds: 300,
      timeoutSeconds: 43_200,
      maxWaits: 3,
      waitMaxMinutes: 60,
      searchUrl: "https://html.duckduckgo.com/html/?q={q}",
      pageMaxChars: 40_000,
      navTimeoutSeconds: 30,
      shellOutputMaxChars: 20_000,
      internalDomain: "example.test",
    });
    expect(c?.claimsUrl).toBeUndefined();
    expect(c?.tavilyApiKey).toBeUndefined();
  });
});

describe("sandbox tools", () => {
  it("need their grant, run outside a transaction, and take only their inputs", () => {
    expect(webSearch.toolGrant).toBe("browser");
    expect(webFetch.toolGrant).toBe("browser");
    expect(shellRun.toolGrant).toBe("shell");
    for (const t of [webSearch, webFetch, shellRun])
      expect(t.outsideTransaction).toBe(true);
    expect(Object.keys(webSearch.inputSchema.properties)).toEqual(["query"]);
    expect(Object.keys(webFetch.inputSchema.properties)).toEqual(["url"]);
    expect(Object.keys(shellRun.inputSchema.properties)).toEqual([
      "command",
      "timeoutSeconds",
    ]);
  });

  it("refuses an address that is not http or https", () => {
    expect(checkUrl("https://a.example.test/x")).toBe(
      "https://a.example.test/x",
    );
    for (const [u, code] of [
      ["file:///etc/passwd", "bad_url"],
      ["javascript:alert(1)", "bad_url"],
      ["not a url", "bad_url"],
      ["", "bad_input"],
      ["https://a.example.test/" + "x".repeat(2000), "bad_input"],
      // Loopback: the browser's own DevTools port and the split proxy.
      ["http://127.0.0.1:9222/json/version", "bad_url"],
      ["http://localhost:3128/", "bad_url"],
      ["http://LOCALHOST./", "bad_url"],
      ["http://app.localhost/", "bad_url"],
      ["http://2130706433/", "bad_url"],
      ["http://0x7f.1/", "bad_url"],
      ["http://[::1]:9222/", "bad_url"],
      ["http://[::ffff:127.0.0.1]/", "bad_url"],
      ["http://0.0.0.0:9222/", "bad_url"],
    ] as const) {
      expect(() => checkUrl(u)).toThrow(ToolError);
      try {
        checkUrl(u);
      } catch (e) {
        expect((e as ToolError).code).toBe(code);
      }
    }
  });
});
