// Phase 6, push: the Alerts page subscribes this browser and removes the
// subscription again, lists and removes other devices, and sends a test; an
// alert with a title sends one push to the push fake; a push names the
// alert it opens; blocked notifications get a sentence on how to allow
// them; the service worker shows a pushed message and caches nothing.
//
// Chromium in the tests has no real push service, so an init script
// replaces PushManager's subscribe and getSubscription with a subscription
// whose endpoint is the push fake (https://push.example.test/push/<id>,
// delivered to the fake by brokk-core's test transport) and whose keys are
// a real P-256 key pair made here, so brokk-core can encrypt for it. A real
// notification on a phone is checked by hand.

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  api,
  createBot,
  createTrigger,
  expectNoSideScroll,
  newChat,
  playMessages,
  prepare,
  reloadUntil,
  setScript,
  WIDTHS,
} from "./phase3.ts";
import {
  blockNotifications,
  fakeSubscription,
  installFakePush,
  pushLog,
  resetPush,
  SWITCH,
  turnOn,
  type SubscriptionRow,
} from "./push-helpers.ts";

/** Every cached path, by cache: what the service worker keeps. */
async function cachedPaths(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const k of await caches.keys())
    out[k] = (await (await caches.open(k)).keys())
      .map((r) => new URL(r.url).pathname)
      .sort();
  return out;
}

const OFFLINE_ONLY = { "brokk-offline-v1": ["/icon-192.png", "/offline.html"] };

test.use({ permissions: ["notifications"] });

for (const w of WIDTHS) {
  test.describe(`at ${w.name}`, () => {
    test.use({ viewport: w.viewport });

    test("registering, testing and removing a push subscription", async ({
      page,
      request,
    }) => {
      test.setTimeout(120_000);
      await prepare(page, request);
      await resetPush(page, request);
      const sub = fakeSubscription();
      await page.addInitScript(installFakePush, sub);
      await page.goto("/alerts");

      // The service worker is registered for the whole site.
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const reg = await navigator.serviceWorker.getRegistration("/");
            return reg?.active?.scriptURL ?? null;
          }),
        )
        .toMatch(/\/sw\.js$/);

      const setup = page.getByTestId("push-setup");
      await expect(
        page.getByRole("region", { name: "Notifications", exact: true }),
      ).toBeVisible();
      const row = setup.getByTestId("push-switch-row");
      expect((await row.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      await turnOn(page, "Test phone");

      // The server has it, by label, and never answers with the endpoint.
      const rows = await api<SubscriptionRow[]>(
        page,
        "GET",
        "/api/push/subscriptions",
      );
      expect(rows.map((r) => r.label)).toEqual(["Test phone"]);
      expect(JSON.stringify(rows)).not.toContain("push.example.test");

      // Still on after a reload.
      await page.reload();
      await expect(setup.getByRole("switch", { name: SWITCH })).toBeChecked();

      // A test push reaches the push fake for this subscription.
      await setup.getByRole("button", { name: "Send a test" }).click();
      await expect(page.getByText("Test sent to 1 device.")).toBeVisible();
      await expect
        .poll(async () =>
          (await pushLog(request)).filter((r) => r.id === sub.pushId),
        )
        .toHaveLength(1);
      const [testPush] = (await pushLog(request)).filter(
        (r) => r.id === sub.pushId,
      );
      expect(String(testPush?.ttl)).toBe("3600");
      expect(testPush?.vapid).toBe(true);
      expect(testPush?.contentEncoding).toBe("aes128gcm");
      expect(testPush?.bodyBytes ?? 0).toBeGreaterThan(0);

      // Another device, listed with "Remove".
      const other = fakeSubscription();
      await api(page, "POST", "/api/push/subscriptions", {
        endpoint: other.endpoint,
        keys: { p256dh: other.p256dh, auth: other.auth },
        label: "Old tablet",
      });
      await page.reload();
      const device = setup
        .getByTestId("push-device")
        .filter({ hasText: "Old tablet" });
      await expect(device).toHaveCount(1);
      await expectNoSideScroll(page);
      await device.getByRole("button", { name: "Remove" }).click();
      await expect(device).toHaveCount(0);

      // Turning it off removes this browser's subscription everywhere.
      await setup.getByRole("switch", { name: SWITCH }).click();
      await expect(
        setup.getByRole("switch", { name: SWITCH }),
      ).not.toBeChecked();
      expect(
        await api<SubscriptionRow[]>(page, "GET", "/api/push/subscriptions"),
      ).toEqual([]);
      expect(
        await page.evaluate(async () => {
          const reg = await navigator.serviceWorker.ready;
          return (await reg.pushManager.getSubscription()) === null;
        }),
      ).toBe(true);

      // The service worker stored no data: its one cache holds only the
      // offline page and the icon (Phase 9).
      expect(await page.evaluate(cachedPaths)).toEqual(OFFLINE_ONLY);
      await expectNoSideScroll(page);
    });
  });
}

test.describe("at 390 pixels wide", () => {
  test.use({ viewport: WIDTHS[0].viewport });

  test("an alert with a title sends one push that opens that alert", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await prepare(page, request);
    await resetPush(page, request);
    const sub = fakeSubscription();
    await page.addInitScript(installFakePush, sub);
    await page.goto("/alerts");
    await turnOn(page, "Phone");

    const bot = await createBot(page);
    const chat = newChat("Climbing club");
    await createTrigger(page, bot.id, chat.id, "Raise an alert for questions.");
    const questionId = `e2e-q-${randomUUID()}`;
    const ALERT_TEXT = "Ploy asks whether you know a good dentist nearby.";
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              {
                name: "brokk_alert_raise",
                arguments: {
                  title: "Dentist question",
                  text: ALERT_TEXT,
                  sourceMessageIds: [questionId],
                },
              },
            ],
          },
          { content: "Raised one alert." },
        ],
      },
    });
    await playMessages(request, chat, [
      {
        sender: "Ploy",
        text: "Does the owner know a good dentist?",
        externalId: questionId,
        mentionsOwner: true,
      },
    ]);

    // One push for the alert: high urgency, a day to live, encrypted.
    await expect
      .poll(
        async () =>
          (await pushLog(request)).filter((r) => r.id === sub.pushId).length,
        { timeout: 120_000 },
      )
      .toBe(1);
    const [push] = (await pushLog(request)).filter((r) => r.id === sub.pushId);
    expect(String(push?.ttl)).toBe("86400");
    expect(push?.urgency).toBe("high");
    expect(push?.vapid).toBe(true);
    expect(push?.contentEncoding).toBe("aes128gcm");
    // The fake keeps no body, so no alert text can be in its records.
    expect(JSON.stringify(await pushLog(request))).not.toContain("dentist");

    // The push opens /alerts?focus=<id>: that alert, scrolled to and marked.
    const [alert] = await api<{ id: string; title: string | null }[]>(
      page,
      "GET",
      `/api/alerts?botId=${bot.id}`,
    );
    expect(alert?.title).toBe("Dentist question");
    await page.goto(`/alerts?focus=${alert?.id}`);
    const focused = page.locator(`[data-testid=alert][data-id="${alert?.id}"]`);
    await expect(focused).toHaveAttribute("data-focused", "true");
    await expect(focused.getByTestId("alert-title")).toHaveText(
      "Dentist question",
    );
    await expect(focused).toContainText(ALERT_TEXT);
    await expect(focused).toBeInViewport();
    await expectNoSideScroll(page);

    // Still exactly one push a little later.
    await reloadUntil(page, "/alerts", async () => {
      expect(
        (await pushLog(request)).filter((r) => r.id === sub.pushId),
      ).toHaveLength(1);
    });
  });

  test("blocked notifications say how to allow them", async ({
    page,
    request,
  }) => {
    await prepare(page, request);
    await page.addInitScript(blockNotifications);
    await page.goto("/alerts");
    const blocked = page.getByTestId("push-blocked");
    await expect(blocked).toContainText("Notifications are blocked");
    await expect(blocked).toContainText("Allow");
    await expect(page.getByRole("switch", { name: SWITCH })).toHaveCount(0);
    await expectNoSideScroll(page);
  });

  test("the service worker shows a push and falls back on bad data", async ({
    page,
    request,
  }) => {
    await prepare(page, request);
    await page.goto("/alerts");
    const scope = new URL("/", page.url()).href;
    const cdp = await page.context().newCDPSession(page);
    const registrationId = new Promise<string>((resolve) => {
      cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => {
        const reg = e.registrations.find(
          (r) => r.scopeURL === scope && !r.isDeleted,
        );
        if (reg) resolve(reg.registrationId);
      });
    });
    await cdp.send("ServiceWorker.enable");
    await page.evaluate(() => navigator.serviceWorker.ready);
    const id = await registrationId;
    const origin = new URL(page.url()).origin;

    const shown = () =>
      page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        return (await reg.getNotifications()).map((n) => ({
          title: n.title,
          body: n.body,
          tag: n.tag,
          url: (n.data as { url?: string } | null)?.url ?? null,
        }));
      });

    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin,
      registrationId: id,
      data: JSON.stringify({
        kind: "alert",
        title: "Dentist question",
        body: "From digester. Open brokk to read it.",
        url: "/alerts?focus=11111111-1111-4111-8111-111111111111",
        tag: "alert-11111111-1111-4111-8111-111111111111",
      }),
    });
    await expect.poll(shown).toContainEqual({
      title: "Dentist question",
      body: "From digester. Open brokk to read it.",
      tag: "alert-11111111-1111-4111-8111-111111111111",
      url: "/alerts?focus=11111111-1111-4111-8111-111111111111",
    });

    // Not JSON, and an address outside brokk: the fallback, opening /alerts.
    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin,
      registrationId: id,
      data: "not json",
    });
    await expect.poll(shown).toContainEqual({
      title: "brokk",
      body: "Open brokk.",
      tag: "",
      url: "/alerts",
    });
    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin,
      registrationId: id,
      data: JSON.stringify({
        title: "Elsewhere",
        body: "x",
        url: "https://example.test/",
        tag: "elsewhere",
      }),
    });
    await expect
      .poll(async () => (await shown()).find((n) => n.tag === "elsewhere"))
      .toMatchObject({ title: "Elsewhere", url: "/alerts" });

    // It caches no data: only the offline page and the icon (Phase 9).
    expect(await page.evaluate(cachedPaths)).toEqual(OFFLINE_ONLY);
  });
});

test("the install manifest and service worker are served", async ({ page }) => {
  await page.goto("/feed");
  const href = await page.locator('link[rel="manifest"]').getAttribute("href");
  expect(href).toBe("/manifest.json");
  const manifest = await page.request.get("/manifest.json");
  expect(manifest.status()).toBe(200);
  const m = (await manifest.json()) as {
    name: string;
    start_url: string;
    display: string;
    icons: { src: string; sizes: string }[];
  };
  expect(m.name).toBe("brokk");
  // Phase 9: the installed app opens on the bots (their chats).
  expect(m.start_url).toBe("/bots");
  expect(m.display).toBe("standalone");
  for (const icon of m.icons) {
    const res = await page.request.get(icon.src);
    expect(res.status(), icon.src).toBe(200);
    expect(res.headers()["content-type"]).toBe("image/png");
  }
  const sw = await page.request.get("/sw.js");
  expect(sw.status()).toBe(200);
  expect(sw.headers()["cache-control"]).toBe("no-cache");
  expect(sw.headers()["service-worker-allowed"]).toBe("/");
  // Answers from /api are never kept (Phase 6). Phase 9: the worker caches
  // two fixed files at install, the offline page and the icon, and never
  // stores a response it fetched (no cache.put); its fetch handler answers
  // page loads only, and only from that cache when the network fails.
  const source = await sw.text();
  expect(source).not.toMatch(/\.put\(/);
  expect(source.match(/addAll\(\[[^\]]*\]\)/g)).toEqual([
    'addAll([OFFLINE_URL, "/icon-192.png"])',
  ]);
  expect(source).toMatch(/request\.mode !== "navigate"/);
});
