// The pod helper's DevTools client (sandbox-image/helper/devtools.mjs)
// against a small DevTools server that answers as Lightpanda does.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

interface Page {
  url: string;
  status: number | null;
  value: unknown;
}
const { loadPage } = (await import(
  new URL("../../../../sandbox-image/helper/devtools.mjs", import.meta.url).href
)) as { loadPage: (o: Record<string, unknown>) => Promise<Page> };

type Emit = (method: string, params: object) => void;
type Navigate = (emit: Emit) => object | "hang" | "drop";

let server: Server;
let disposed: number;

async function browser(navigate: Navigate, evaluated?: object) {
  disposed = 0;
  server = createServer((_, res) => {
    const { port } = server.address() as AddressInfo;
    res.end(
      JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/` }),
    );
  });
  new WebSocketServer({ server }).on("connection", (ws) => {
    const emit: Emit = (method, params) =>
      ws.send(JSON.stringify({ method, params, sessionId: "S" }));
    ws.on("message", (raw) => {
      const { id, method } = JSON.parse(String(raw)) as {
        id: number;
        method: string;
      };
      let result: object = {};
      if (method === "Target.createBrowserContext")
        result = { browserContextId: "C" };
      if (method === "Target.createTarget") result = { targetId: "T" };
      if (method === "Target.attachToTarget") result = { sessionId: "S" };
      if (method === "Page.getFrameTree")
        result = { frameTree: { frame: { id: "F" } } };
      if (method === "Runtime.evaluate")
        result = evaluated ?? { result: { value: "read" } };
      if (method === "Target.disposeBrowserContext") disposed++;
      if (method === "Page.navigate") {
        const r = navigate(emit);
        if (r === "hang") return;
        if (r === "drop") return ws.terminate();
        result = r;
      }
      ws.send(JSON.stringify({ id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const load = (cdpUrl: string, o: object = {}) =>
  loadPage({
    cdpUrl,
    url: "http://a.example/",
    navMs: 2000,
    quietMs: 100,
    expression: "x",
    ...o,
  });
const lifecycle = (emit: Emit, name: string) =>
  emit("Page.lifecycleEvent", { frameId: "F", loaderId: "L", name });
const loaded: Navigate = (emit) => {
  const doc = (frameId: string, status: number) =>
    emit("Network.responseReceived", {
      type: "Document",
      frameId,
      response: { status },
    });
  doc("F", 404);
  emit("Page.frameNavigated", {
    frame: { id: "F", url: "https://b.example/" },
  });
  // A frame inside the page says nothing about the page itself.
  doc("inner", 200);
  emit("Page.frameNavigated", {
    frame: { id: "inner", parentId: "F", url: "https://ads.example/" },
  });
  lifecycle(emit, "DOMContentLoaded");
  lifecycle(emit, "networkIdle");
  return { frameId: "F", loaderId: "L" };
};

describe("the pod helper's page load", () => {
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  it("gives the page's own status and final address, and keeps nothing", async () => {
    const page = await load(await browser(loaded));
    expect(page).toEqual({
      url: "https://b.example/",
      status: 404,
      value: "read",
    });
    expect(disposed).toBe(1);
  });

  it("reads a page whose network never goes quiet", async () => {
    const url = await browser((emit) => {
      lifecycle(emit, "DOMContentLoaded");
      return { frameId: "F", loaderId: "L" };
    });
    await expect(load(url)).resolves.toMatchObject({ value: "read" });
  });

  it("gives no value when the page would not be read", async () => {
    const url = await browser(loaded, { result: {}, exceptionDetails: {} });
    await expect(load(url)).resolves.toMatchObject({ value: null });
  });

  it.each<[string, Navigate, string]>([
    [
      "a failed navigation",
      () => ({ frameId: "F", loaderId: "L", errorText: "CouldntResolveHost" }),
      "navigation_failed",
    ],
    ["a download", () => ({ frameId: "F" }), "navigation_failed"],
    ["a site that never answers", () => "hang", "timeout"],
    [
      "a document that never finishes",
      () => ({ frameId: "F", loaderId: "L" }),
      "timeout",
    ],
    ["a browser that dies", () => "drop", "sandbox_error"],
  ])("fails on %s", async (_, navigate, code) => {
    const url = await browser(navigate);
    await expect(load(url, { navMs: 300 })).rejects.toMatchObject({ code });
    expect(disposed).toBe(code === "sandbox_error" ? 0 : 1);
  });

  it("says so when no browser is there", async () => {
    const url = await browser(loaded);
    await new Promise((r) => server.close(r));
    await expect(load(url)).rejects.toMatchObject({ code: "sandbox_error" });
  });
});
