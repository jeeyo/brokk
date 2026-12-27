// The sandbox calls (paths, methods, bodies, the 404 of a bot without a
// sandbox), the screen address, the internal access rule, and the remote view
// helpers.

import { describe, expect, it } from "vitest";
import { ApiError } from "./client";
import {
  closedText,
  createSandboxApi,
  INTERNAL_ACCESS_MAX,
  hostnameProblem,
  keysymFor,
  noLoginsWarning,
  normalizeHostname,
  screenUrl,
} from "./sandbox";

const BOT = "11111111-1111-4111-8111-111111111111";

function recorder(status = 200, body: unknown = {}) {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status });
  };
  return { seen, fetchFn };
}

describe("the warning against logging in", () => {
  it("is for a bot that reads LINE, whatever its name", () => {
    const line = { name: "Jeeves", grants: [{ integration: "line" }] };
    expect(noLoginsWarning(line)).toContain("Jeeves reads your LINE chats");
    const other = { name: "butler", grants: [{ integration: "freshrss" }] };
    expect(noLoginsWarning(other)).toBeUndefined();
    expect(noLoginsWarning(undefined)).toBeUndefined();
  });
});

describe("sandbox api", () => {
  it("calls each route with its method and no body where none is wanted", async () => {
    const r = recorder(200, { status: "starting" });
    const c = createSandboxApi(r.fetchFn);
    await c.config();
    await c.sandbox(BOT);
    await c.openView(BOT);
    await c.stop(BOT);
    await c.internalAccess(BOT);
    await c.putInternalAccess(BOT, ["home.example.test"]);
    expect(r.seen.map((s) => [s.init?.method, s.url])).toEqual([
      ["GET", "/api/sandbox/config"],
      ["GET", `/api/bots/${BOT}/sandbox`],
      ["POST", `/api/bots/${BOT}/sandbox/view`],
      ["POST", `/api/bots/${BOT}/sandbox/stop`],
      ["GET", `/api/bots/${BOT}/internal-access`],
      ["PUT", `/api/bots/${BOT}/internal-access`],
    ]);
    expect(r.seen[2]?.init?.body).toBeUndefined();
    expect(r.seen[5]?.init?.body).toBe(
      JSON.stringify({ hostnames: ["home.example.test"] }),
    );
    for (const s of r.seen) expect(s.init?.cache).toBe("no-store");
  });

  it("deletes the disk with 204, and answers null for a bot without a sandbox", async () => {
    const del = recorder(204);
    await createSandboxApi(del.fetchFn).deleteDisk(BOT);
    expect(del.seen[0]?.init?.method).toBe("DELETE");
    expect(del.seen[0]?.url).toBe(`/api/bots/${BOT}/sandbox/disk`);
    const none = recorder(404, { error: "not_found" });
    expect(await createSandboxApi(none.fetchFn).sandbox(BOT)).toBeNull();
  });

  it("passes a refusal's code and field on", async () => {
    const r = recorder(400, { error: "bad_input", field: "hostnames" });
    const err = await createSandboxApi(r.fetchFn)
      .putInternalAccess(BOT, ["*.example.test"])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).field).toBe("hostnames");
    const off = recorder(409, { error: "sandbox_disabled" });
    const e2 = await createSandboxApi(off.fetchFn)
      .openView(BOT)
      .catch((e: unknown) => e);
    expect((e2 as ApiError).code).toBe("sandbox_disabled");
  });
});

describe("screenUrl", () => {
  it("uses wss on https and ws on http, on the page's own host", () => {
    expect(
      screenUrl(BOT, { protocol: "https:", host: "brokk.example.test" }),
    ).toBe(`wss://brokk.example.test/api/bots/${BOT}/sandbox/screen`);
    expect(screenUrl(BOT, { protocol: "http:", host: "localhost:18080" })).toBe(
      `ws://localhost:18080/api/bots/${BOT}/sandbox/screen`,
    );
  });
});

describe("internal access rule", () => {
  const d = "example.test";
  it("accepts the domain and names under it, lower-cased and trimmed", () => {
    expect(normalizeHostname(" Home.Example.TEST ", d)).toBe(
      "home.example.test",
    );
    expect(normalizeHostname("example.test", d)).toBe("example.test");
    expect(normalizeHostname("a-b.c.example.test", d)).toBe(
      "a-b.c.example.test",
    );
  });

  it("refuses a wildcard, a port, a path, a scheme and other domains", () => {
    for (const bad of [
      "*.example.test",
      "home.example.test:443",
      "home.example.test/x",
      "https://home.example.test",
      "home.other.test",
      "evilexample.test",
      "-a.example.test",
      "a..example.test",
      `${"a".repeat(64)}.example.test`,
      "",
    ])
      expect(normalizeHostname(bad, d), bad).toBeNull();
  });

  it("says why a hostname cannot be added", () => {
    expect(hostnameProblem("*.example.test", d, [])).toBe(
      "Wildcards are not allowed.",
    );
    expect(hostnameProblem("home.example.test:8443", d, [])).toMatch(/port/);
    expect(hostnameProblem("home.other.test", d, [])).toBe(
      "Use a hostname under example.test.",
    );
    expect(hostnameProblem("a.example.test", d, ["a.example.test"])).toMatch(
      /already/,
    );
    const full = Array.from(
      { length: INTERNAL_ACCESS_MAX },
      (_, i) => `h${i}.example.test`,
    );
    expect(hostnameProblem("new.example.test", d, full)).toBe(
      "At most 20 hostnames.",
    );
    expect(hostnameProblem("new.example.test", d, [])).toBeUndefined();
  });
});

describe("remote view helpers", () => {
  it("makes keysyms for Latin-1 and other characters", () => {
    expect(keysymFor("a")).toBe(0x61);
    expect(keysymFor("é")).toBe(0xe9);
    expect(keysymFor("ก")).toBe(0x01000e01);
  });

  it("names a close by another tab", () => {
    expect(closedText(4001)).toBe("Opened in another tab.");
    expect(closedText(1000)).toBe("The screen closed.");
    expect(closedText(undefined)).toBe("The screen closed.");
  });
});
