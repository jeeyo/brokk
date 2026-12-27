// What the owner sees of a bot at work: what it says before it asks for a
// change stands above the card, while the run goes on and after; the Bots
// list shows which bots are working; and a bot can be muted.

import { expect } from "@playwright/test";
import {
  atBothWidths,
  createBot,
  expectNoSideScroll,
  prepare,
  setScript,
} from "./phase3.ts";

const SAID = "Adding an evening timer.";

atBothWidths(
  "a bot's words stand above its card, the list shows it working, and it can be muted",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            content: SAID,
            tool_calls: [
              {
                name: "brokk_timer_create",
                arguments: {
                  label: "Evening",
                  schedule: { times: ["21:00"], days: null },
                  instruction: "Look at the day.",
                },
              },
            ],
          },
          // Blank, and slow: the run goes on for a while after the card.
          { content: " ", repeat: 12, chunkDelayMs: 1_000 },
        ],
      },
    });

    await page.goto(`/bots/${bot.id}`);
    await page.getByRole("textbox", { name: "Message" }).fill("add a timer");
    await page.getByRole("button", { name: "Send" }).click();
    const card = page.getByTestId("confirm-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    const above = async (id: string) => {
      const said = page.getByTestId(id).filter({ hasText: SAID });
      await expect(said).toHaveCount(1);
      const a = await said.boundingBox();
      const b = await card.boundingBox();
      expect(a && b && a.y < b.y).toBe(true);
    };
    await above("live-lead");

    await page.goto("/bots");
    const row = page.getByTestId("bot-row").filter({ hasText: bot.name });
    await expect(row.getByTestId("bot-activity")).toHaveText("Working");
    await expect(page.getByTestId("bots-activity")).toContainText("1 working");
    await expectNoSideScroll(page);
    await expect(row.getByTestId("bot-activity")).toHaveCount(0, {
      timeout: 60_000,
    });

    await page.goto(`/bots/${bot.id}`);
    await expect(card).toBeVisible();
    await above("turn-bot");

    await page.goto(`/bots/${bot.id}/about`);
    const mute = page.getByRole("switch", { name: "Mute this bot" });
    await mute.click();
    await expect(mute).toBeChecked();
    await expectNoSideScroll(page);
    await page.goto("/bots");
    await expect(row.getByTestId("bot-muted")).toBeVisible();
  },
);

atBothWidths(
  "words written after the card was made still stand above it, live and stored",
  async ({ page, request }) => {
    const AFTER = "It waits for your yes.";
    await prepare(page, request);
    const bot = await createBot(page);
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              {
                name: "brokk_timer_create",
                arguments: {
                  label: "Evening",
                  schedule: { times: ["21:00"], days: null },
                  instruction: "Look at the day.",
                },
              },
            ],
          },
          { content: `${AFTER} `, repeat: 6, chunkDelayMs: 1_000 },
        ],
      },
    });
    await page.goto(`/bots/${bot.id}`);
    await page.getByRole("textbox", { name: "Message" }).fill("add a timer");
    await page.getByRole("button", { name: "Send" }).click();
    const card = page.getByTestId("confirm-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    for (const id of ["live-lead", "turn-bot"]) {
      const said = page.getByTestId(id).filter({ hasText: AFTER });
      await expect(said).toHaveCount(1, { timeout: 60_000 });
      const a = await said.boundingBox();
      const b = await card.boundingBox();
      expect(a && b && a.y < b.y).toBe(true);
    }
  },
);
