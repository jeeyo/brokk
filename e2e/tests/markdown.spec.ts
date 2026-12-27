// Markdown in a bot's reply: a GitHub-style table is drawn as a table (a
// wide one scrolls inside its own box on a phone, never the page), with a
// quote and a rule. The same renderer draws feed posts, alerts, a bot's
// instructions and memory pages.

import { expect } from "@playwright/test";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  prepare,
  setScript,
  uniqueName,
} from "./phase3.ts";

const REPLY = [
  "## This week",
  "",
  "| Day | Distance | Moving pace | Climb | Note |",
  "| :-- | ---: | ---: | ---: | :-- |",
  "| Mon | 6.64 km | 17:07 /km | +583 m | Trail run up to the viewpoint, long stops on the way down |",
  "| Wed | 5.20 km | 6:45 /km | +12 m | Easy |",
  "",
  "> Heart rate was in zone 4 for over an hour.",
  "",
  "---",
  "",
  "Next: an easy recovery run.",
].join("\n");

atBothWidths(
  "a Markdown table in a bot's reply is drawn as a table",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await api<{ id: string }>(page, "POST", "/api/bots", {
      name: uniqueName(),
      instructions: "Coach my running.",
    });
    await setScript(request, {
      replies: [],
      byAgent: { owner: [{ content: REPLY }] },
    });
    await page.goto(`/bots/${bot.id}`);
    await page.getByRole("textbox", { name: "Message" }).fill("My week?");
    await page.getByRole("button", { name: "Send" }).click();

    const reply = page.getByTestId("turn-bot").last();
    const table = reply.getByTestId("md-table");
    await expect(table).toBeVisible({ timeout: 30_000 });
    await expect(table.getByRole("columnheader")).toHaveText([
      "Day",
      "Distance",
      "Moving pace",
      "Climb",
      "Note",
    ]);
    await expect(table.getByRole("row")).toHaveCount(3);
    await expect(
      table.getByRole("row").nth(1).getByRole("cell").nth(1),
    ).toHaveText("6.64 km");
    await expect(reply.locator("blockquote")).toContainText("zone 4");
    await expect(reply.locator("hr")).toHaveCount(1);
    await expect(reply).not.toContainText("| Day |");
    await expectNoSideScroll(page);
  },
);
