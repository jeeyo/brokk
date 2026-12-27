// CUJ 4, approving a calendar event (Phase 5): in a conversation the bot
// proposes dinner on Saturday; the card shows the title, the date in full
// with the weekday and the Buddhist-era year, the time, the target calendar
// and what it came from; Approve sends only the id (an empty body, the id in
// the path) and the card shows "Written". A second card is dismissed. A
// proposal from a chat (a trigger run) fails while the calendar server
// refuses writes and is retried from the Requests page. The Integrations
// page shows the calendar server and its collections. At 390 and 1280
// pixels wide.
//
// Needs brokk-core with `caldav` in BROKK_FEATURES, brokk-caldav, Radicale
// and the slow proxy of the local stack, and BROKK_PROPOSAL_RETRY_SECONDS=1.
// Skipped when GET /api/integrations
// does not list `caldav`. The slow proxy's address is E2E_SLOW_PROXY_URL
// (default http://127.0.0.1:5233).

import { expect, test, type Page, type Request } from "@playwright/test";
import {
  atBothWidths,
  createTrigger,
  expectNoSideScroll,
  newChat,
  playMessages,
  prepare,
  reloadUntil,
  setScript,
  uniqueName,
  openIntegration,
} from "./phase3.ts";
import {
  botWithCalendar,
  caldavOn,
  dinner,
  MONTHS,
  nextSaturday,
  WEEKDAYS,
} from "./calendar-helpers.ts";

const slowProxyUrl =
  process.env["E2E_SLOW_PROXY_URL"] ?? "http://127.0.0.1:5233";

async function proxyRules(page: Page, rules: unknown[]): Promise<void> {
  const res = await page.request.post(`${slowProxyUrl}/__proxy/rules`, {
    data: rules,
  });
  expect(res.status(), "slow proxy rules").toBe(200);
}

atBothWidths(
  "approves a dinner card in a conversation with only its id, sees Written, and dismisses another",
  async ({ page, request }) => {
    await prepare(page, request);
    test.skip(!(await caldavOn(page)), "caldav is not switched on");
    await proxyRules(page, []);
    const bot = await botWithCalendar(page);
    const sat = nextSaturday();
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              dinner(sat.iso, { ownerRequest: true }, "Dinner with friends"),
            ],
          },
          {
            tool_calls: [
              dinner(sat.iso, { ownerRequest: true }, "Second dinner"),
            ],
          },
          { content: "Two cards are waiting for you." },
        ],
      },
    });

    await page.goto(`/bots/${bot.id}`);
    await page
      .getByRole("textbox", { name: "Message" })
      .fill("I agreed to dinner on Saturday at seven, please add it");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("turn-bot")).toContainText(
      "Two cards are waiting",
      { timeout: 120_000 },
    );

    const cards = page.getByTestId("approval-card");
    await expect(cards).toHaveCount(2);
    const card = cards.filter({ hasText: "Dinner with friends" });
    await expect(
      card.getByRole("heading", { name: "New event" }),
    ).toBeVisible();
    const english = `${WEEKDAYS[6]} ${sat.d} ${MONTHS[sat.m - 1]} ${sat.y}, 19:00 to 21:00 (Asia/Bangkok)`;
    await expect(card.getByTestId("when-text")).toHaveText(english);
    await expect(card.getByTestId("when-thai")).toContainText(
      `วันเสาร์ที่ ${sat.d}`,
    );
    await expect(card.getByTestId("when-thai")).toContainText(
      `พ.ศ. ${sat.y + 543}`,
    );
    await expect(card.getByTestId("card-target")).toHaveText("brokk events");
    await expect(card.getByTestId("source-owner")).toContainText(
      "I agreed to dinner on Saturday",
    );
    await expect(card.getByTestId("coverage-stamp")).toBeVisible();
    await expectNoSideScroll(page);

    // Approve sends only the id: the path holds it and the body is empty.
    const id = (await card.getAttribute("data-request-id")) ?? "";
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const sent = page.waitForRequest(
      (r: Request) => r.method() === "POST" && r.url().endsWith("/approve"),
    );
    await card.getByRole("button", { name: "Approve" }).click();
    const req = await sent;
    expect(new URL(req.url()).pathname).toBe(`/api/proposals/${id}/approve`);
    expect(req.postData()).toBeNull();
    await expect(card.getByTestId("card-written")).toContainText("Written", {
      timeout: 30_000,
    });
    await expect(card).toHaveAttribute("data-state", "done");

    // The other one is dismissed.
    const other = cards.filter({ hasText: "Second dinner" });
    await other.getByRole("button", { name: "Dismiss" }).click();
    await expect(other).toHaveAttribute("data-state", "dismissed");
    await expectNoSideScroll(page);
  },
);

atBothWidths(
  "retries a proposal from a chat on the Requests page after the calendar server refused it",
  async ({ page, request }) => {
    await prepare(page, request);
    test.skip(!(await caldavOn(page)), "caldav is not switched on");
    const bot = await botWithCalendar(page);
    const chat = newChat("Dinner club");
    await createTrigger(
      page,
      bot.id,
      chat.id,
      "If the owner agreed to a plan with a date, propose one calendar event for it.",
    );
    const sat = nextSaturday();
    const ids = [`e2e-dinner-${uniqueName()}`];
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              dinner(sat.iso, { messageIds: ids }, "Dinner club on Saturday"),
            ],
          },
          { content: "Proposed." },
        ],
      },
    });
    await playMessages(request, chat, [
      {
        sender: "Napat",
        text: "Dinner on Saturday at 7? You in?",
        externalId: ids[0],
      },
    ]);

    // Wait for the card on the Requests page.
    await reloadUntil(page, "/requests", async () => {
      await expect(
        page
          .getByTestId("approval-card")
          .filter({ hasText: "Dinner club on Saturday" }),
      ).toHaveCount(1, { timeout: 1_000 });
    });
    const card = page
      .getByTestId("approval-card")
      .filter({ hasText: "Dinner club on Saturday" });
    await expect(card.getByTestId("source-message")).toContainText(
      "Dinner on Saturday at 7? You in?",
    );
    await expect(card.getByTestId("source-message")).toContainText(
      "Dinner club",
    );

    // Every write refused: three attempts, then failed.
    await proxyRules(page, [{ method: "PUT", action: "status", status: 503 }]);
    try {
      await card.getByRole("button", { name: "Approve" }).click();
      await expect(card).toHaveAttribute("data-state", "failed", {
        timeout: 60_000,
      });
      await expect(card.getByTestId("card-failure")).toContainText(
        "three attempts",
      );
    } finally {
      await proxyRules(page, []);
    }
    await expectNoSideScroll(page);
    await card.getByRole("button", { name: "Retry" }).click();
    await expect(card.getByTestId("card-written")).toContainText("Written", {
      timeout: 30_000,
    });
  },
);

atBothWidths(
  "shows the calendar server and its collections on the Integrations page, and leads the old proposals address to Requests",
  async ({ page, request }) => {
    await prepare(page, request);
    test.skip(!(await caldavOn(page)), "caldav is not switched on");
    await page.goto("/integrations");
    const region = await openIntegration(page, "caldav");
    await expect(region.getByTestId("caldav-reachable")).toHaveText(
      "Reachable",
      { timeout: 60_000 },
    );
    const events = region
      .getByTestId("collection")
      .filter({ hasText: "brokk events" });
    await expect(events).toContainText("brokk");
    await expect(events).toContainText("writable");
    await expect(
      region.getByTestId("collection").filter({ hasText: "brokk tasks" }),
    ).toContainText("writable");
    // Signed in (by the global setup) as the owner's Radicale account.
    await expect(region.getByTestId("signed-in-as")).toHaveText(
      "Signed in as owner",
    );
    await expect(
      region.getByRole("button", { name: "Change sign-in" }),
    ).toBeVisible();
    // Other tests may leave LINE disconnected, so only the calendar
    // server's banner is ruled out here.
    await expect(
      page
        .getByTestId("status-banner")
        .filter({ hasText: "The calendar server cannot be reached." }),
    ).toHaveCount(0);
    await expectNoSideScroll(page);

    await page.goto("/proposals");
    await expect(page).toHaveURL(/\/requests$/);
    await expect(
      page.getByRole("heading", { name: "Waiting for you" }),
    ).toBeVisible();
    await expectNoSideScroll(page);
  },
);
