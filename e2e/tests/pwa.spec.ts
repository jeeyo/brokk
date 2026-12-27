// brokk as an installed app (Phase 9): the manifest has what an install
// needs, the service worker caches the offline page and nothing else, and
// a page load without a network shows that page instead of a browser error.
// The chat fills the screen and its turns scroll inside it.

import { expect, test } from "@playwright/test";
import { createDb } from "@brokk/db";
import { databaseUrl } from "../env.ts";
import { api, prepare } from "./phase3.ts";

test("installs as an app: manifest, service worker, offline page", async ({
  page,
  request,
  context,
}) => {
  await prepare(page, request);

  const href = await page.locator('link[rel="manifest"]').getAttribute("href");
  const manifest = (await (await request.get(href ?? "")).json()) as {
    id: string;
    start_url: string;
    display: string;
    icons: { sizes: string; purpose: string }[];
  };
  expect(manifest).toMatchObject({
    id: "/",
    start_url: "/bots",
    display: "standalone",
  });
  expect(manifest.icons.map((i) => `${i.sizes} ${i.purpose}`)).toEqual(
    expect.arrayContaining(["192x192 any", "512x512 any", "512x512 maskable"]),
  );
  // The maskable icon is its own file, its art inside the safe zone (as
  // Samsung Internet and Android crop it), and it loads.
  const maskable = (manifest.icons as { src?: string; purpose: string }[]).find(
    (i) => i.purpose === "maskable",
  );
  expect(maskable?.src).toBe("/icon-maskable-512.png");
  expect(
    (await page.request.get(maskable?.src ?? "")).headers()["content-type"],
  ).toBe("image/png");

  // The worker is registered once logged in; it caches the offline page.
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const keys = await caches.keys();
          const cached = await Promise.all(
            keys.map(async (k) =>
              (await (await caches.open(k)).keys()).map(
                (r) => new URL(r.url).pathname,
              ),
            ),
          );
          return {
            active: !!(await navigator.serviceWorker.getRegistration("/"))
              ?.active,
            cached: cached.flat().sort(),
          };
        }),
      { timeout: 15_000 },
    )
    .toEqual({ active: true, cached: ["/icon-192.png", "/offline.html"] });

  // Offline: a page load shows the offline page; back online, brokk again.
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
    .toBe(true);
  await context.setOffline(true);
  await page.goto("/alerts").catch(() => undefined);
  await expect(
    page.getByRole("heading", { name: "brokk can't be reached" }),
  ).toBeVisible();
  await context.setOffline(false);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Alerts");
});

test("a long conversation scrolls inside the chat, not the page", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepare(page, request);
  const bot = await api<{ id: string; conversationId: string }>(
    page,
    "POST",
    "/api/bots",
    { name: `e2e-long-${Date.now()}`, instructions: "Be brief." },
  );
  await page.goto(`/bots/${bot.id}`);
  const box = page.getByTestId("turns-scroll");
  await expect(box).toBeVisible();
  // Eighty turns, written straight into the conversation (the API takes
  // one owner turn at a time, each waiting for its run).
  const db = createDb(databaseUrl, { max: 1, applicationName: "brokk-e2e" });
  try {
    await db.sql`
      insert into conversation_turns (conversation_id, seq, role, text)
      select ${bot.conversationId}, g, case when g % 2 = 1 then 'owner' else 'bot' end,
        'Message ' || g || ': a line long enough to wrap on a phone screen.'
      from generate_series(1, 80) g`;
  } finally {
    await db.close();
  }
  await page.reload();
  await expect(page.getByText("Message 80:")).toBeVisible();

  const layout = await box.evaluate((el) => ({
    pageScrolls: document.documentElement.scrollHeight > window.innerHeight + 1,
    boxScrolls: el.scrollHeight > el.clientHeight,
    atBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 4,
  }));
  expect(layout).toEqual({
    pageScrolls: false,
    boxScrolls: true,
    atBottom: true,
  });
  // The input stays on screen.
  const input = await page
    .getByRole("textbox", { name: "Message" })
    .boundingBox();
  // A chat has the whole phone screen: the tab bar steps aside, and the
  // message box sits at the bottom, on screen.
  await expect(page.getByTestId("nav")).toBeHidden();
  const height = page.viewportSize()?.height ?? 0;
  expect(input && input.y + input.height <= height).toBe(true);
});
