// Phase 7, the sandbox screen against the sandbox fake: a second viewer
// closes the first ("Opened in another tab"), and the screen's upgrade is
// refused (403) from another origin or without the session. CUJ 6 itself
// (the browser grant, the screen, a waiting run, the idle stop and the next
// morning's run) is cuj-6-sandbox.spec.ts.

import { request as httpRequest } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { baseURL, sandboxFakeUrl } from "../env.ts";
import { expectStillPicture } from "./journeys.ts";
import { api, prepare, uniqueName } from "./phase3.ts";

interface Bot {
  id: string;
  name: string;
  toolGrants: string[];
}
interface Sandbox {
  status: string;
  inView: boolean;
}

async function browserBot(page: Page): Promise<Bot> {
  const bot = await api<Bot>(page, "POST", "/api/bots", {
    name: uniqueName(),
    instructions: "Check the owner's websites when asked.",
  });
  return api<Bot>(page, "PATCH", `/api/bots/${bot.id}`, {
    toolGrants: ["browser"],
  });
}

test.beforeEach(async ({ request }) => {
  // A start takes long enough to see "Starting".
  const res = await request.post(`${sandboxFakeUrl}/fake/delay`, {
    data: { startDelayMs: 1500 },
  });
  expect(res.status()).toBeLessThan(300);
});

test("a second viewer closes the first with 'Opened in another tab'", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await prepare(page, request);
  const bot = await browserBot(page);
  await page.goto(`/bots/${bot.id}/screen`);
  await expectStillPicture(page);

  const second = await page.context().newPage();
  await second.goto(`/bots/${bot.id}/screen`);
  await expectStillPicture(second);
  await expect(page.getByTestId("screen-closed")).toHaveText(
    "Opened in another tab.",
    { timeout: 15_000 },
  );
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeVisible();
  await second.getByRole("button", { name: "Close" }).click();
  await second.close();
});

/** The status of an Upgrade request to the screen, without a browser. */
function upgradeStatus(
  path: string,
  headers: Record<string, string>,
): Promise<number> {
  const url = new URL(path, baseURL);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("e2e-screen-key-1").toString("base64"),
        "sec-websocket-protocol": "binary",
        ...headers,
      },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on("error", reject);
    req.end();
  });
}

test("the screen upgrade is refused from another origin or without the session", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await prepare(page, request);
  const bot = await browserBot(page);
  // Start it and wait until ready, so only the checks can refuse.
  await api(page, "POST", `/api/bots/${bot.id}/sandbox/view`);
  await expect(async () => {
    const s = await api<Sandbox>(page, "GET", `/api/bots/${bot.id}/sandbox`);
    expect(s.status).toBe("ready");
  }).toPass({ timeout: 30_000 });

  const cookies = await page.context().cookies(baseURL);
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const origin = new URL(baseURL).origin;
  const path = `/api/bots/${bot.id}/sandbox/screen`;

  expect(
    await upgradeStatus(path, {
      origin: "https://elsewhere.example.test",
      cookie,
    }),
  ).toBe(403);
  expect(await upgradeStatus(path, { cookie })).toBe(403);
  expect(await upgradeStatus(path, { origin })).toBe(403);
  // The owner, from the web UI's origin, is upgraded.
  expect(await upgradeStatus(path, { origin, cookie })).toBe(101);
  await api(page, "POST", `/api/bots/${bot.id}/sandbox/stop`);
});
