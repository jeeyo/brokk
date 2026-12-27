// The bot's conversation stays in sync with the backend: a trigger run
// posts an alert turn into the conversation, and the open chat shows it
// without a reload (the page polls for the bot's new turns).

import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import {
  atBothWidths,
  createBot,
  createTrigger,
  expectNoSideScroll,
  newChat,
  prepare,
  playMessages,
  setScript,
} from "./phase3.ts";

const TITLE = "A message arrived";

atBothWidths(
  "an alert from a trigger run appears in the open chat without a reload",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    const chat = newChat("Sync check");
    // Unique per run: a repeat of the same externalId is ignored by the
    // event source, and the two widths share the database.
    const messageId = `e2e-sync-${randomUUID()}`;
    await createTrigger(
      page,
      bot.id,
      chat.id,
      "Raise an alert when someone writes.",
    );
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              {
                name: "brokk_alert_raise",
                arguments: {
                  title: TITLE,
                  text: "Nok wrote in the group chat.",
                  sourceMessageIds: [messageId],
                },
              },
            ],
          },
          { content: "Raised one alert." },
        ],
      },
    });

    // The chat is open and idle when the run posts its alert.
    await page.goto(`/bots/${bot.id}`);
    await expect(page.getByTestId("turns")).toBeVisible();
    await playMessages(request, chat, [
      { sender: "Nok", text: "Hello?", externalId: messageId },
    ]);

    // No reload: the page's poll brings the alert turn in.
    const alert = page.getByTestId("turn-alert");
    await expect(alert).toContainText(TITLE, { timeout: 30_000 });
    await expect(alert.getByTestId("coverage-stamp")).toBeVisible();
    await expectNoSideScroll(page);
  },
);
