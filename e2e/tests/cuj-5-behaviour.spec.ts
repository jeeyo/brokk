// CUJ 5, changing behaviour (journey test cuj-5-behaviour), Phase 9: the
// owner creates a bot by name only and lands in its conversation, which asks
// what it should do. The owner asks it, in one message, to summarise their
// chats, to stop the midnight summary and to alert about the family group
// only. The reply streams in; three confirmation cards appear in place (the
// instructions as a line diff, the timer and the trigger with old and new
// values); the owner confirms them (each Confirm sends only the request id);
// the About page shows the new instructions, timer and trigger, read-only.

import { expect, type Request } from "@playwright/test";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  grantLine,
  newChat,
  playMessages,
  prepare,
  setScript,
  uniqueName,
} from "./phase3.ts";

const REPLY =
  "I proposed two changes: the summary timer without 00:00, and the trigger for the Family group only.";

atBothWidths(
  "a new bot is set up by asking it: instructions, timer and trigger cards",
  async ({ page, request }) => {
    await prepare(page, request);

    // Create the bot in the web UI, by name only: its conversation opens
    // and asks what it should do.
    await page.goto("/bots");
    // Phase 11 step 5: + offers "New bot" or "From the registry".
    await page.getByRole("button", { name: "Add a bot" }).click();
    await page.getByRole("button", { name: "New bot" }).click();
    const name = uniqueName();
    const form = page.getByRole("form", { name: "New bot" });
    await form.getByLabel("Name").fill(name);
    await form.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await expect(page.getByTestId("turn-mark")).toContainText(
      "Tell me what you want me to do",
    );
    const botId = new URL(page.url()).pathname.split("/").pop() ?? "";
    expect(botId).toMatch(/^[0-9a-f-]{36}$/);

    // Its timer and trigger, switched off so they start no run here.
    await grantLine(page, botId);
    const timer = await api<{ id: string }>(
      page,
      "POST",
      `/api/bots/${botId}/timers`,
      {
        label: "Summaries",
        schedule: { times: ["00:00", "06:00", "12:00", "18:00"], days: null },
        instruction: "Summarize the new messages.",
        enabled: false,
      },
    );
    const trigger = await api<{ id: string }>(
      page,
      "POST",
      `/api/bots/${botId}/triggers`,
      {
        label: "Questions for the owner",
        integration: "line",
        filter: {
          chatKind: "group",
          chatIds: null,
          excludeChatIds: null,
          fromOwner: false,
          mentionsOwner: null,
          kinds: null,
        },
        instruction: "Alert me about questions to me.",
        collectSeconds: 300,
        enabled: false,
      },
    );
    // A stored message gives the family chat its name.
    const family = newChat("Family");
    await playMessages(request, family, [{ sender: "Mai", text: "Hello!" }]);

    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              {
                name: "brokk_instructions_change",
                arguments: { instructions: "Summarize my chats." },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_timer_edit",
                arguments: {
                  timerId: timer.id,
                  schedule: { times: ["06:00", "12:00", "18:00"], days: null },
                },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_trigger_edit",
                arguments: {
                  triggerId: trigger.id,
                  filter: {
                    chatKind: "group",
                    chatIds: [family.id],
                    excludeChatIds: null,
                    fromOwner: false,
                    mentionsOwner: null,
                    kinds: null,
                  },
                },
              },
            ],
          },
          { content: REPLY },
        ],
      },
    });

    // Talk to it.
    await page.reload();
    await page
      .getByRole("textbox", { name: "Message" })
      .fill(
        "summarise my chats; stop the midnight summary, and alert me about the family group only",
      );
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("turn-owner")).toContainText(
      "stop the midnight summary",
    );

    // The reply streams in, then stays as the bot's turn.
    await expect(
      page.getByTestId("turn-bot").or(page.getByTestId("live-reply")),
    ).toContainText(REPLY, { timeout: 120_000 });
    await expect(page.getByTestId("turn-bot")).toContainText(REPLY);

    // Three cards in place: the instructions as a diff, the timer and the
    // trigger with old and new values.
    const cards = page.getByTestId("confirm-card");
    await expect(cards).toHaveCount(3);
    const instructionsCard = cards.filter({ hasText: "Change instructions" });
    await expect(instructionsCard.getByTestId("diff-added")).toHaveText(
      /Summarize my chats\./,
    );
    // The timer card has the Schedule row; the trigger card names the chat.
    const timerFound = cards.filter({
      has: page.getByRole("row", { name: /^Schedule/ }),
    });
    await expect(timerFound).toHaveCount(1);
    // By its id from here on: a confirmed card folds, hiding its rows.
    const timerCard = page.locator(
      `[data-request-id="${await timerFound.getAttribute("data-request-id")}"]`,
    );
    const scheduleRow = timerCard.getByRole("row", { name: /^Schedule/ });
    await expect(scheduleRow.getByTestId("card-old")).toContainText("00:00");
    await expect(scheduleRow.getByTestId("card-new")).toContainText("06:00");
    await expect(scheduleRow.getByTestId("card-new")).not.toContainText(
      /\b00:00/,
    );
    await expect(timerCard).toContainText(name);
    const triggerCard = cards.filter({ hasText: "Family" });
    await expect(triggerCard).toHaveCount(1);
    await expectNoSideScroll(page);

    // Confirm both; each sends only the id.
    const confirms: Request[] = [];
    page.on("request", (r) => {
      if (
        r.method() === "POST" &&
        /\/api\/requests\/[^/]+\/confirm$/.test(r.url())
      )
        confirms.push(r);
    });
    for (const card of [instructionsCard, timerCard, triggerCard]) {
      await card.getByRole("button", { name: "Confirm" }).click();
      await expect(card.getByTestId("card-state")).toHaveText("Done");
      await expect(card.getByRole("button", { name: "Confirm" })).toHaveCount(
        0,
      );
      // Answered: folded to its heading and state; a tap opens it.
      const toggle = card.getByTestId("card-toggle");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    }
    await timerCard.getByTestId("card-toggle").click();
    await expect(
      timerCard.getByRole("row", { name: /^Schedule/ }),
    ).toBeVisible();
    expect(confirms).toHaveLength(3);
    for (const r of confirms) expect(r.postData() ?? "").toBe("");

    // The About page shows the new setup, read-only.
    await page.getByTestId("about-link").click();
    await expect(page).toHaveURL(new RegExp(`/bots/${botId}/about$`));
    await expect(page.getByTestId("instructions")).toHaveText(
      "Summarize my chats.",
    );
    const timerRecord = page.getByTestId("timer");
    await expect(timerRecord).toHaveCount(1);
    await expect(timerRecord).toContainText("06:00");
    await expect(timerRecord).not.toContainText(/\b00:00/);
    await expect(timerRecord).toContainText("Summaries");
    await expect(page.getByRole("button", { name: "Save timer" })).toHaveCount(
      0,
    );
    await expect(page.getByTestId("trigger")).toContainText("Family");
    await expectNoSideScroll(page);

    // Exactly one timer exists, with the confirmed schedule.
    const timers = await api<{ schedule: { times: string[] } }[]>(
      page,
      "GET",
      `/api/bots/${botId}/timers`,
    );
    expect(timers.map((t) => t.schedule.times)).toEqual([
      ["06:00", "12:00", "18:00"],
    ]);
  },
);
