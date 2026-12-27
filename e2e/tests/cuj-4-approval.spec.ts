// CUJ 4, approving a calendar event: a chat message agrees to dinner on
// Saturday; the trigger run proposes create_event; the card on the
// Requests page shows the title, the date written out with the weekday,
// the time, the target calendar and the quoted message; Approve; Radicale
// holds exactly one event with that title; the card shows done.
//
// Needs `caldav` on (the local stack's Radicale, slow proxy and
// brokk-caldav); skipped when GET /api/integrations does not list it.
// Radicale is read directly with the owner's test account
// (E2E_RADICALE_URL, default http://127.0.0.1:5232).

import { expect, test } from "@playwright/test";
import {
  botWithCalendar,
  caldavOn,
  dinner,
  MONTHS,
  nextSaturday,
  WEEKDAYS,
} from "./calendar-helpers.ts";
import { radicaleEvents } from "./journeys.ts";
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
} from "./phase3.ts";

atBothWidths(
  "a dinner agreed in a chat becomes one approved event in the calendar",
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
    const title = `Dinner with Napat ${uniqueName("e2e")}`;
    const messageId = `e2e-dinner-${uniqueName()}`;
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          { tool_calls: [dinner(sat.iso, { messageIds: [messageId] }, title)] },
          { content: "Proposed one event." },
        ],
      },
    });
    await playMessages(request, chat, [
      {
        sender: "Napat",
        text: "Dinner on Saturday at 7? You said yes, see you there!",
        externalId: messageId,
      },
    ]);

    const card = page.getByTestId("approval-card").filter({ hasText: title });
    await reloadUntil(page, "/requests", async () => {
      await expect(card).toHaveCount(1, { timeout: 1_000 });
    });
    await expect(
      card.getByRole("heading", { name: "New event" }),
    ).toBeVisible();
    await expect(card.getByTestId("when-text")).toHaveText(
      `${WEEKDAYS[6]} ${sat.d} ${MONTHS[sat.m - 1]} ${sat.y}, 19:00 to 21:00 (Asia/Bangkok)`,
    );
    await expect(card.getByTestId("card-target")).toHaveText("brokk events");
    const source = card.getByTestId("source-message");
    await expect(source).toContainText("Dinner on Saturday at 7?");
    await expect(source).toContainText("Napat");
    await expect(source).toContainText("Dinner club");
    await expectNoSideScroll(page);
    expect(await radicaleEvents(request, title)).toHaveLength(0);

    await card.getByRole("button", { name: "Approve" }).click();
    await expect(card.getByTestId("card-written")).toContainText("Written", {
      timeout: 30_000,
    });
    await expect(card).toHaveAttribute("data-state", "done");

    // Radicale holds exactly one event with that title, on that Saturday.
    const events = await radicaleEvents(request, title);
    expect(events).toHaveLength(1);
    expect(events[0]).toContain(sat.iso.replaceAll("-", ""));
    await expectNoSideScroll(page);
  },
);
