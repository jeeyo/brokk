// The server and client against a sample integration, in process (no socket).
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ERROR_STATUS,
  IntegrationError,
  createIntegrationClient,
  createIntegrationServer,
  mediaRefFor,
  readMediaFile,
  writeMediaFile,
  type CapabilityDeclaration,
  type ErrorCode,
  type IntegrationServer,
  type LoginStatus,
} from "../src/index.js";
import {
  TEST_ACCOUNT,
  expectErrorBody,
  interfaceTests,
  request,
} from "./interface.js";

const TOKEN = "ab".repeat(32);
const A = `/v1/accounts/${TEST_ACCOUNT}`;
const OTHER = "11111111-1111-4111-8111-111111111111";

const DECLARATION: CapabilityDeclaration = {
  integration: "sample",
  title: "Sample",
  description: "A test integration.",
  interfaceVersion: 1,
  capabilities: ["events", "read", "action"],
  reads: [
    {
      name: "echo",
      input: {
        text: { type: "string", required: true, max: 10 },
        n: { type: "integer", required: false, max: 5 },
        flag: { type: "boolean", required: false },
        at: { type: "timestamp", required: false },
        day: { type: "date", required: false },
        kind: { type: "enum", required: false, values: ["group", "direct"] },
      },
      output: "json",
    },
    {
      name: "fetch_image",
      input: { mediaRef: { type: "string", required: true } },
      output: "binary",
    },
    {
      name: "fail",
      input: { code: { type: "string", required: true } },
      output: "json",
    },
  ],
  actions: [
    {
      name: "create_item",
      input: { title: { type: "string", required: true } },
      output: "json",
    },
  ],
  purge: true,
  login: "qr",
};

let mediaDir: string;
let server: IntegrationServer;
let login: LoginStatus;
const applied = new Set<string>();

function build(
  extra: Partial<Parameters<typeof createIntegrationServer>[0]> = {},
): IntegrationServer {
  return createIntegrationServer({
    declaration: DECLARATION,
    token: TOKEN,
    health: () => ({
      state: "listening",
      lastExchangeAt: null,
      blockedWrites: 0,
      startedAt: "2026-11-17T00:00:00.000Z",
    }),
    accountHealth: (account) => ({
      state: account === TEST_ACCOUNT ? "listening" : "needs_login",
      lastExchangeAt: null,
      blockedWrites: 0,
      startedAt: "2026-11-17T00:00:00.000Z",
    }),
    reads: {
      echo: (account, input) => ({ account, input }),
      fetch_image: (_account, input) =>
        readMediaFile(mediaDir, String(input["mediaRef"])),
      fail: (_account, input) => {
        const code = String(input["code"]);
        if (code === "crash") throw new Error("secret message text");
        throw new IntegrationError(code as ErrorCode);
      },
    },
    actions: {
      create_item: (_account, proposalId, fields) => {
        const outcome = applied.has(proposalId) ? "already_applied" : "done";
        applied.add(proposalId);
        return { outcome, item: { title: fields["title"] } };
      },
    },
    purge: async () => ({ deletedFiles: 0, deletedDays: 0 }),
    login: {
      start(account, replace) {
        if (account !== TEST_ACCOUNT)
          return { state: "qr", qrUrl: "other://qr", startedAt: "" };
        if (login.state === "qr")
          throw new IntegrationError("login_in_progress");
        if (login.state === "logged_in" && !replace) {
          throw new IntegrationError("already_logged_in");
        }
        login = {
          state: "qr",
          qrUrl: "sample://qr",
          startedAt: login.startedAt,
        };
        return login;
      },
      get: (account) =>
        account === TEST_ACCOUNT ? login : { state: "idle", startedAt: "" },
      cancel() {
        login = {
          state: "failed",
          error: "cancelled",
          startedAt: login.startedAt,
        };
        return login;
      },
    },
    ...extra,
  });
}

beforeAll(async () => {
  mediaDir = await mkdtemp(join(tmpdir(), "integration-api-"));
  login = { state: "idle", startedAt: "2026-11-17T00:00:00.000Z" };
  server = build();
});

afterAll(async () => {
  await rm(mediaDir, { recursive: true, force: true });
});

function post(path: string, body: unknown, token = TOKEN) {
  return server.handle(
    request(path, { method: "POST", token, body: JSON.stringify(body) }),
  );
}

interfaceTests("sample integration", () => ({
  handle: (r) => server.handle(r),
  token: TOKEN,
}));

describe("createIntegrationServer", () => {
  it("refuses a short or non-hex token and handlers that do not match the declaration", () => {
    const base = {
      declaration: {
        ...DECLARATION,
        reads: [],
        actions: [],
        purge: false,
        login: "none" as const,
      },
      health: () => ({
        state: "listening" as const,
        lastExchangeAt: null,
        blockedWrites: 0,
        startedAt: "",
      }),
      accountHealth: () => ({
        state: "needs_login" as const,
        lastExchangeAt: null,
        blockedWrites: 0,
        startedAt: "",
      }),
    };
    expect(() =>
      createIntegrationServer({ ...base, token: "ab".repeat(31) }),
    ).toThrow(/token/);
    expect(() =>
      createIntegrationServer({ ...base, token: "zz".repeat(32) }),
    ).toThrow(/token/);
    expect(() =>
      createIntegrationServer({ ...base, token: TOKEN }),
    ).not.toThrow();
    expect(() =>
      createIntegrationServer({
        ...base,
        token: TOKEN,
        reads: { extra: () => 1 },
      }),
    ).toThrow(/not declared/);
    expect(() =>
      createIntegrationServer({
        ...base,
        token: TOKEN,
        purge: async () => ({ deletedFiles: 0, deletedDays: 0 }),
      }),
    ).toThrow(/purge/);
  });

  it("answers a json read with {result} after checking the input", async () => {
    const res = await post(`${A}/reads/echo`, {
      input: {
        text: "hi",
        n: 5,
        flag: true,
        at: "2026-11-17T08:00:00+07:00",
        day: "2026-11-17",
        kind: "group",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      result: {
        account: TEST_ACCOUNT,
        input: {
          text: "hi",
          n: 5,
          flag: true,
          at: "2026-11-17T08:00:00+07:00",
          day: "2026-11-17",
          kind: "group",
        },
      },
    });
  });

  it.each([
    [{}, "text"],
    [{ text: 1 }, "text"],
    [{ text: "x".repeat(11) }, "text"],
    [{ text: "a", n: 6 }, "n"],
    [{ text: "a", n: 1.5 }, "n"],
    [{ text: "a", flag: "yes" }, "flag"],
    [{ text: "a", at: "2026-11-17T08:00:00" }, "at"],
    [{ text: "a", at: "yesterday" }, "at"],
    [{ text: "a", day: "2026-13-01" }, "day"],
    [{ text: "a", kind: "room" }, "kind"],
    [{ text: "a", extra: 1 }, "extra"],
  ])("answers 400 bad_input naming the field for %j", async (input, field) => {
    await expectErrorBody(
      await post(`${A}/reads/echo`, { input }),
      400,
      "bad_input",
      field,
    );
  });

  it("answers 400 bad_input for a body that is not JSON", async () => {
    const res = await server.handle(
      request(`${A}/reads/echo`, {
        method: "POST",
        token: TOKEN,
        body: "{not json",
      }),
    );
    await expectErrorBody(res, 400, "bad_input");
  });

  it("answers a binary read with the bytes, Content-Type and Content-Length", async () => {
    const ref = mediaRefFor("m-1", new Date("2026-11-17T10:00:00Z"));
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
    ]);
    await writeMediaFile(mediaDir, ref, png);
    const res = await post(`${A}/reads/fetch_image`, {
      input: { mediaRef: ref },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-length")).toBe(String(png.length));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });

  it("produces every error status in the table, with only error and field in the body", async () => {
    const produced = new Set<ErrorCode>();
    const check = async (res: Response, code: ErrorCode, field?: string) => {
      await expectErrorBody(res, ERROR_STATUS[code], code, field);
      produced.add(code);
    };
    await check(
      await post(`${A}/reads/echo`, { input: {} }),
      "bad_input",
      "text",
    );
    await check(await post("/v1/health", {}, "00".repeat(32)), "unauthorized");
    await check(await post(`${A}/reads/nope`, { input: {} }), "unknown_read");
    await check(
      await post(`${A}/actions/nope`, {
        proposalId: crypto.randomUUID(),
        fields: {},
      }),
      "unknown_action",
    );
    await check(
      await post(`${A}/reads/fetch_image`, {
        input: { mediaRef: `2020/01/01/${"0".repeat(64)}` },
      }),
      "media_missing",
    );
    await check(await post("/v1/nothing/here", {}), "not_found");
    for (const code of [
      "changed_since",
      "not_logged_in",
      "unconfirmed",
      "refused",
      "plain_only",
      "upstream_unavailable",
    ] as const) {
      await check(await post(`${A}/reads/fail`, { input: { code } }), code);
    }
    await check(
      await post(`${A}/reads/fail`, { input: { code: "crash" } }),
      "internal",
    );
    login = { state: "idle", startedAt: login.startedAt };
    expect((await post(`${A}/login`, { replace: false })).status).toBe(202);
    await check(await post(`${A}/login`, {}), "login_in_progress");
    login = { state: "logged_in", startedAt: login.startedAt };
    await check(await post(`${A}/login`, {}), "already_logged_in");
    expect([...produced].sort()).toEqual(Object.keys(ERROR_STATUS).sort());
  });

  it("checks an action's proposal id and fields", async () => {
    await expectErrorBody(
      await post(`${A}/actions/create_item`, {
        proposalId: "x",
        fields: { title: "a" },
      }),
      400,
      "bad_input",
      "proposalId",
    );
    await expectErrorBody(
      await post(`${A}/actions/create_item`, {
        proposalId: crypto.randomUUID(),
        fields: {},
      }),
      400,
      "bad_input",
      "title",
    );
  });
});

describe("createIntegrationClient", () => {
  const processClient = () =>
    createIntegrationClient({
      baseUrl: "http://integration.example.test/",
      token: TOKEN,
      integration: "sample",
      fetch: (url, init) => server.handle(new Request(url, init)),
    });
  const client = () => processClient().forAccount(TEST_ACCOUNT);

  it("calls every route", async () => {
    const p = processClient();
    const c = client();
    expect((await p.capabilities()).integration).toBe("sample");
    expect((await p.health()).state).toBe("listening");
    expect((await c.health()).state).toBe("listening");
    expect((await p.forAccount(OTHER).health()).state).toBe("needs_login");
    expect(await c.read("echo", { text: "hi" })).toEqual({
      account: TEST_ACCOUNT,
      input: { text: "hi" },
    });
    const id = crypto.randomUUID();
    expect(await c.action("create_item", id, { title: "t" })).toEqual({
      outcome: "done",
      item: { title: "t" },
    });
    expect((await c.action("create_item", id, { title: "t" })).outcome).toBe(
      "already_applied",
    );
    expect(await p.purge("2026-01-01")).toEqual({
      deletedFiles: 0,
      deletedDays: 0,
    });
    login = { state: "idle", startedAt: login.startedAt };
    expect((await c.startLogin()).state).toBe("qr");
    expect((await c.getLogin()).qrUrl).toBe("sample://qr");
    expect(await c.cancelLogin()).toMatchObject({
      state: "failed",
      error: "cancelled",
    });
    const ref = mediaRefFor("m-2", new Date("2026-11-17T10:00:00Z"));
    await writeMediaFile(mediaDir, ref, new Uint8Array([0xff, 0xd8, 0xff, 9]));
    const img = await c.readBinary("fetch_image", { mediaRef: ref });
    expect(img.contentType).toBe("image/jpeg");
    expect(img.bytes).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 9]));
  });

  it("turns each error into a typed IntegrationError", async () => {
    const c = client();
    await expect(c.read("echo", {})).rejects.toMatchObject({
      code: "bad_input",
      field: "text",
      status: 400,
    });
    await expect(c.read("nope", {})).rejects.toMatchObject({
      code: "unknown_read",
      status: 404,
    });
    await expect(
      c.read("fail", { code: "not_logged_in" }),
    ).rejects.toMatchObject({ code: "not_logged_in", status: 503 });
    const bad = createIntegrationClient({
      baseUrl: "http://integration.example.test",
      token: "00".repeat(32),
      integration: "sample",
      fetch: (url, init) => server.handle(new Request(url, init)),
    });
    await expect(bad.health()).rejects.toBeInstanceOf(IntegrationError);
    await expect(bad.health()).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("reports a network failure, a timeout or a foreign answer as unavailable", async () => {
    const failing = createIntegrationClient({
      baseUrl: "http://integration.example.test",
      token: TOKEN,
      integration: "sample",
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(failing.health()).rejects.toMatchObject({
      code: "unavailable",
      status: undefined,
    });

    const slow = createIntegrationClient({
      baseUrl: "http://integration.example.test",
      token: TOKEN,
      integration: "sample",
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    });
    await expect(
      slow.forAccount(TEST_ACCOUNT).read("echo", { text: "a" }),
    ).rejects.toMatchObject({
      code: "unavailable",
    });

    const foreign = createIntegrationClient({
      baseUrl: "http://integration.example.test",
      token: TOKEN,
      integration: "sample",
      fetch: async () =>
        new Response("<html>bad gateway</html>", { status: 502 }),
    });
    await expect(foreign.health()).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("uses a 10 s timeout for reads and 30 s for purge by default", async () => {
    const seen: number[] = [];
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      seen.push(ms);
      return new AbortController().signal;
    });
    try {
      await client().read("echo", { text: "a" });
      await processClient().purge("2026-01-01");
      expect(seen).toEqual([10_000, 30_000]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("accounts", () => {
  it("keeps each account's login apart and passes the account to every handler", async () => {
    login = { state: "idle", startedAt: login.startedAt };
    const other = await server.handle(
      request(`/v1/accounts/${OTHER}/login`, {
        method: "POST",
        token: TOKEN,
        body: "{}",
      }),
    );
    expect(await other.json()).toMatchObject({ qrUrl: "other://qr" });
    const mine = await server.handle(request(`${A}/login`, { token: TOKEN }));
    expect(await mine.json()).toMatchObject({ state: "idle" });
    const echo = await server.handle(
      request(`/v1/accounts/${OTHER}/reads/echo`, {
        method: "POST",
        token: TOKEN,
        body: JSON.stringify({ input: { text: "x" } }),
      }),
    );
    expect(await echo.json()).toEqual({
      result: { account: OTHER, input: { text: "x" } },
    });
  });

  it("has no unscoped read, action or login route", async () => {
    for (const path of [
      "/v1/reads/echo",
      "/v1/actions/create_item",
      "/v1/sample/login",
    ]) {
      await expectErrorBody(await post(path, {}), 404, "not_found");
    }
  });

  it("forgets an account: its own handler, or login cancel without one", async () => {
    const forgotten: string[] = [];
    const withForget = build({
      forget: (account) => {
        forgotten.push(account);
      },
    });
    const c = createIntegrationClient({
      baseUrl: "http://integration.example.test",
      token: TOKEN,
      integration: "sample",
      fetch: (url, init) => withForget.handle(new Request(url, init)),
    });
    await c.forAccount(OTHER).forget();
    expect(forgotten).toEqual([OTHER]);

    // Without forget, login cancel is called for the account.
    login = { state: "qr", qrUrl: "sample://qr", startedAt: login.startedAt };
    const res = await server.handle(
      request(A, { method: "DELETE", token: TOKEN }),
    );
    expect(await res.json()).toEqual({ forgotten: true });
    expect(login).toMatchObject({ state: "failed", error: "cancelled" });
    // A bad account is refused before any handler.
    await expectErrorBody(
      await server.handle(
        request("/v1/accounts/owner", { method: "DELETE", token: TOKEN }),
      ),
      400,
      "bad_input",
      "account",
    );
  });

  it("refuses an account that is not a uuid in the client before any call", () => {
    const c = createIntegrationClient({
      baseUrl: "http://integration.example.test",
      token: TOKEN,
      integration: "sample",
      fetch: () => Promise.reject(new Error("must not be called")),
    });
    expect(() => c.forAccount("../etc")).toThrow(IntegrationError);
    expect(() => c.forAccount("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA")).toThrow(
      IntegrationError,
    );
  });
});

describe("media files", () => {
  it("leaves no temporary file after a write", async () => {
    const ref = mediaRefFor("m-3", new Date("2026-11-18T00:00:00Z"));
    await writeMediaFile(mediaDir, ref, new Uint8Array([1]));
    const files = await readdir(join(mediaDir, "2026", "11", "18"));
    expect(files).toEqual([ref.split("/")[3]]);
  });
});

describe("a password login", () => {
  const given: { replace: boolean; user?: string; password?: string }[] = [];
  const server = createIntegrationServer({
    declaration: {
      ...DECLARATION,
      reads: [],
      actions: [],
      purge: false,
      login: "password",
    },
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
    login: {
      start: (_account, replace, credentials) => {
        given.push({ replace, ...credentials });
        return { state: "logged_in", startedAt: "" };
      },
      get: () => ({ state: "idle", startedAt: "" }),
      cancel: () => ({ state: "idle", startedAt: "" }),
    },
  });
  const c = createIntegrationClient({
    baseUrl: "http://sample.test",
    integration: "sample",
    token: TOKEN,
    fetch: (url, init) => server.handle(new Request(url, init)),
  }).forAccount(TEST_ACCOUNT);

  it("passes the user name (trimmed) and password to the handler", async () => {
    expect(
      (await c.startLogin(true, { user: " owner ", password: "k e y" })).state,
    ).toBe("logged_in");
    expect(given.at(-1)).toEqual({
      replace: true,
      user: "owner",
      password: "k e y",
    });
  });

  it("refuses a missing, empty or overlong credential, naming only the field", async () => {
    await expect(c.startLogin(false)).rejects.toMatchObject({
      code: "bad_input",
      field: "user",
    });
    await expect(
      c.startLogin(false, { user: "owner", password: "" }),
    ).rejects.toMatchObject({ code: "bad_input", field: "password" });
    await expect(
      c.startLogin(false, { user: "x".repeat(513), password: "p" }),
    ).rejects.toMatchObject({ code: "bad_input", field: "user" });
  });
});
