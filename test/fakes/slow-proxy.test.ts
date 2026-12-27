// The slow proxy's rules, and (where this machine may open local ports) its
// forwarding, drops and control routes over real sockets.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { RuleSet, createSlowProxy, parseRules } from "./slow-proxy.ts";

describe("rules", () => {
  it("checks a rule list", () => {
    expect(
      parseRules([{ method: "put", action: "drop_reply", times: 1 }]),
    ).toEqual([{ method: "PUT", action: "drop_reply", times: 1 }]);
    expect(parseRules({})).toBeNull();
    expect(parseRules([{ action: "explode" }])).toBeNull();
    expect(parseRules([{ action: "status" }])).toBeNull();
    expect(parseRules([{ action: "pass", path: "(" }])).toBeNull();
    expect(parseRules([{ action: "pass", times: 0 }])).toBeNull();
    expect(parseRules([{ action: "pass", body: "x" }])).toBeNull();
  });

  it("applies the first matching rule with uses left", () => {
    const set = new RuleSet();
    set.set([
      { method: "PUT", path: "^/owner/", action: "drop_reply", times: 1 },
      { action: "delay", delayMs: 5 },
    ]);
    expect(set.take("PUT", "/owner/x.ics")?.action).toBe("drop_reply");
    expect(set.take("PUT", "/owner/x.ics")?.action).toBe("delay");
    expect(set.take("GET", "/other")?.action).toBe("delay");
    set.set([]);
    expect(set.take("PUT", "/owner/x.ics")).toBeUndefined();
  });
});

describe("over sockets", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))),
    );
  });

  async function start(): Promise<{ proxy: string; stored: string[] } | null> {
    const stored: string[] = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        stored.push(`${req.method} ${req.url} ${Buffer.concat(chunks)}`);
        res.writeHead(req.method === "PUT" ? 201 : 200, { etag: '"1"' });
        res.end("upstream body");
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        upstream.once("error", reject);
        upstream.listen(0, "127.0.0.1", () => resolve());
      });
    } catch {
      return null; // local ports are not allowed here
    }
    servers.push(upstream);
    const port = (upstream.address() as AddressInfo).port;
    const proxy = await createSlowProxy({
      upstream: `http://127.0.0.1:${port}`,
    }).listen(0, "127.0.0.1");
    servers.push(proxy);
    return {
      proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      stored,
    };
  }

  it("forwards, drops the reply after the upstream stored it, and logs no body", async (ctx) => {
    const s = await start();
    if (!s) return ctx.skip();
    const ok = await fetch(`${s.proxy}/owner/a.ics`, {
      method: "PUT",
      body: "BEGIN:VCALENDAR",
    });
    expect(ok.status).toBe(201);
    expect(ok.headers.get("etag")).toBe('"1"');
    expect(await ok.text()).toBe("upstream body");

    const set = await fetch(`${s.proxy}/__proxy/rules`, {
      method: "POST",
      body: JSON.stringify([{ method: "PUT", action: "drop_reply", times: 1 }]),
    });
    expect(await set.json()).toEqual({ ok: true });
    await expect(
      fetch(`${s.proxy}/owner/b.ics`, { method: "PUT", body: "secret text" }),
    ).rejects.toThrow();
    expect(s.stored.at(-1)).toBe("PUT /owner/b.ics secret text");
    // times: 1 used up.
    expect(
      (await fetch(`${s.proxy}/owner/c.ics`, { method: "PUT", body: "x" }))
        .status,
    ).toBe(201);

    await fetch(`${s.proxy}/__proxy/rules`, {
      method: "POST",
      body: JSON.stringify([{ action: "status", status: 503, times: 1 }]),
    });
    expect((await fetch(`${s.proxy}/owner/`)).status).toBe(503);
    await fetch(`${s.proxy}/__proxy/rules`, {
      method: "POST",
      body: JSON.stringify([{ action: "drop_request", times: 1 }]),
    });
    await expect(fetch(`${s.proxy}/owner/d.ics`)).rejects.toThrow();
    expect(s.stored.some((l) => l.includes("d.ics"))).toBe(false);

    const log = (await (await fetch(`${s.proxy}/__proxy/log`)).json()) as {
      action: string;
      upstreamStatus: number | null;
    }[];
    expect(log.map((e) => [e.action, e.upstreamStatus])).toEqual([
      ["pass", 201],
      ["drop_reply", 201],
      ["pass", 201],
      ["status", null],
      ["drop_request", null],
    ]);
    expect(JSON.stringify(log)).not.toContain("secret");
    expect(
      (
        await fetch(`${s.proxy}/__proxy/rules`, {
          method: "POST",
          body: "[{}]",
        })
      ).status,
    ).toBe(400);
    await fetch(`${s.proxy}/__proxy/reset`, { method: "POST" });
    expect(await (await fetch(`${s.proxy}/__proxy/log`)).json()).toEqual([]);
  });
});
