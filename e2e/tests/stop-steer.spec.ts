// The chat's round button while the bot answers: Stop with an empty message
// box, Send with a text in it, which steers the answer that goes on.

import { expect } from "@playwright/test";
import {
  atBothWidths,
  createBot,
  expectNoSideScroll,
  prepare,
  setScript,
} from "./phase3.ts";

atBothWidths(
  "a message steers the answer that goes on, and Stop ends one and keeps its words",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    const box = page.getByRole("textbox", { name: "Message" });
    const send = page.getByRole("button", { name: "Send", exact: true });
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    const replies = page.getByTestId("turn-bot");

    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          { content: "Pasta. ", repeat: 8, chunkDelayMs: 500 },
          { content: "Rice then." },
        ],
      },
    });
    await page.goto(`/bots/${bot.id}`);
    await expect(send).toBeDisabled();
    await box.fill("Plan dinner");
    await send.click();
    await expect(page.getByTestId("streamed-text")).toContainText("Pasta.", {
      timeout: 60_000,
    });
    await expect(stop).toBeEnabled();
    await box.fill("No gluten");
    await expect(stop).toHaveCount(0);
    await send.click();
    await expect(page.getByTestId("turn-owner")).toHaveCount(2);
    await expect(box).toHaveValue("");
    await expect(stop).toBeVisible();
    await expect(replies).toHaveCount(1, { timeout: 60_000 });
    await expect(replies).toContainText("Pasta.");
    await expect(replies).toContainText("Rice then.");

    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [{ content: "Once upon. ", repeat: 100, chunkDelayMs: 300 }],
      },
    });
    await box.fill("Tell me a story");
    await send.click();
    await expect(page.getByTestId("streamed-text")).toContainText(
      "Once upon.",
      { timeout: 60_000 },
    );
    await expectNoSideScroll(page);
    await stop.click();
    await expect(page.getByTestId("turn-mark")).toHaveText(
      "You stopped this answer.",
      { timeout: 20_000 },
    );
    await expect(replies).toHaveCount(2);
    await expect(replies.last()).toContainText("Once upon.");
    await expect(send).toBeDisabled();
  },
);
