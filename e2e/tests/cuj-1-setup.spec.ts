// CUJ 1, setting up: the owner logs in through the login fake, logs in to
// LINE on the Integrations page (QR code, the fake scans and asks for the
// PIN, the page shows it, the fake confirms, LINE shows connected), sees the
// calendar server connected, asks `digester` which calendars exist (the
// scripted model calls read_caldav_list_collections, then setting_change
// twice, then answers), confirms both cards, sees the targets on the bot's
// page, and turns on notifications, which registers this browser with the
// push fake (a test push reaches it).
//
// Needs `caldav` on (the local stack's Radicale and brokk-caldav); skipped
// when GET /api/integrations does not list it.

import { expect, test, type Page } from "@playwright/test";
import { lineControl } from "./journeys.ts";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  prepare,
  setScript,
  openIntegration,
} from "./phase3.ts";
import {
  fakeSubscription,
  installFakePush,
  pushLog,
  resetPush,
  turnOn,
} from "./push-helpers.ts";

test.use({ permissions: ["notifications"] });

const ANSWER =
  "Your calendar server has brokk events and brokk tasks. I asked to use them as my targets.";

interface BotSummary {
  id: string;
  name: string;
}

async function caldavOn(page: Page): Promise<boolean> {
  const { integrations } = await api<{ integrations: { name: string }[] }>(
    page,
    "GET",
    "/api/integrations",
  );
  return integrations.some((i) => i.name === "caldav");
}

atBothWidths(
  "logs in, connects LINE and the calendar, sets digester's targets and turns on notifications",
  async ({ page, request }) => {
    const sub = fakeSubscription();
    await page.addInitScript(installFakePush, sub);

    // The login fake signs in as the owner: the first page is Bots.
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Bots");
    await prepare(page, request);
    test.skip(!(await caldavOn(page)), "caldav is not switched on");
    await resetPush(page, request);

    // LINE: the QR code, then the PIN, then connected.
    await page.goto("/integrations");
    const line = await openIntegration(page, "line");
    await line.getByRole("button", { name: "Log in to LINE" }).click();
    await expect(line.getByTestId("line-qr")).toBeVisible();
    await expectNoSideScroll(page);
    await lineControl(request, "login/scan");
    await expect(line.getByTestId("line-pin")).toHaveText("123456");
    await expectNoSideScroll(page);
    await lineControl(request, "login/confirm");
    await expect(line.getByTestId("connection")).toHaveText("Connected");

    // The calendar server is connected too.
    const caldav = await openIntegration(page, "caldav");
    await expect(caldav.getByTestId("caldav-reachable")).toHaveText(
      "Reachable",
      { timeout: 60_000 },
    );
    await expectNoSideScroll(page);

    // digester, with the calendar granted and no targets yet.
    const bots = await api<BotSummary[]>(page, "GET", "/api/bots");
    const digester = bots.find((b) => b.name === "digester");
    expect(digester, "the digester seed bot").toBeDefined();
    const id = digester?.id ?? "";
    await api(page, "PUT", `/api/bots/${id}/grants/caldav`, {
      capabilities: ["read", "action"],
    });
    await api(page, "PATCH", `/api/bots/${id}`, {
      settings: { targetCalendar: null, targetTaskList: null },
    });
    // Phase 9: digester has one conversation; start this journey with it
    // empty (deleting it leaves the bot a new, empty one).
    const conv = await api<{ id: string }>(
      page,
      "POST",
      `/api/bots/${id}/conversations`,
      {},
    );
    await api(page, "DELETE", `/api/conversations/${conv.id}`);
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              { name: "brokk_read_caldav_list_collections", arguments: {} },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_setting_change",
                arguments: {
                  name: "targetCalendar",
                  value: "owner/brokk-events",
                },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_setting_change",
                arguments: {
                  name: "targetTaskList",
                  value: "owner/brokk-tasks",
                },
              },
            ],
          },
          { content: ANSWER },
        ],
      },
    });

    // Ask it: the bot's page is its conversation (Phase 9).
    await page.goto(`/bots/${id}`);
    await page
      .getByRole("textbox", { name: "Message" })
      .fill("what calendars exist?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("turn-bot").last()).toContainText(ANSWER, {
      timeout: 120_000,
    });

    // Two confirmation cards; confirm each.
    const cards = page.getByTestId("confirm-card");
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: "owner/brokk-events" })).toHaveCount(
      1,
    );
    await expect(cards.filter({ hasText: "owner/brokk-tasks" })).toHaveCount(1);
    await expectNoSideScroll(page);
    for (const card of await cards.all()) {
      await card.getByRole("button", { name: "Confirm" }).click();
      await expect(card.getByTestId("card-state")).toHaveText("Done");
    }

    // The bot's About page shows the targets.
    await page.goto(`/bots/${id}/about`);
    const settings = page.getByRole("region", { name: "Settings" });
    await expect(settings).toContainText("owner/brokk-events");
    await expect(settings).toContainText("owner/brokk-tasks");
    await expectNoSideScroll(page);

    // Turn on notifications: this browser is registered, and a test push
    // reaches the push fake for it.
    await page.goto("/alerts");
    await turnOn(page, "Phone");
    const setup = page.getByTestId("push-setup");
    await setup.getByRole("button", { name: "Send a test" }).click();
    await expect
      .poll(async () =>
        (await pushLog(request)).filter((r) => r.id === sub.pushId),
      )
      .toHaveLength(1);
    await expectNoSideScroll(page);
    await resetPush(page, request);
  },
);
