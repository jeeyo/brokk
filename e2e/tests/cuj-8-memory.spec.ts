// CUJ 8, a wrong memory (journey test cuj-8-memory): a trigger run writes a page saying a friend moved
// to Chiang Mai, which is not true. The owner opens the bot's Memory page
// from the bot, searches a Thai phrase, opens the page about that friend,
// sees which messages and which run it was written from (a trigger run that
// had read chat messages, so the page is marked), and corrects the text.
// Then deletes another page. Against the model fake: the trigger run (no
// collection period) is scripted to call memory_write twice.

import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { baseURL } from "../env.ts";
import {
  api,
  atBothWidths,
  createBot,
  createTrigger,
  expectNoSideScroll,
  newChat,
  playMessages,
  prepare,
  reloadUntil,
  setScript,
} from "./phase3.ts";

const WRONG = "Somchai moved to Chiang Mai last month.";
const RIGHT = "Somchai still lives in Bangkok; his sister moved to Chiang Mai.";
const THAI_TITLE = "ตลาดนัดวันเสาร์";
const THAI_TEXT = "เจอกันที่ตลาดนัดจตุจักรวันเสาร์นี้ตอนเก้าโมงเช้า";
const THAI_PHRASE = "ตลาดนัดจตุจักร";

interface PageView {
  id: string;
  title: string;
  text: string;
  version: number;
  marked: boolean;
  writtenBy: string;
  runOrigin: string | null;
  source: { runId: string | null; eventCount: number };
}

atBothWidths(
  "a wrong memory is found, traced to its run and corrected",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    const chat = newChat("Old friends");
    await createTrigger(page, bot.id, chat.id, "Remember what friends say.");
    const [first, second, third] = [
      `e2e-m-${randomUUID()}`,
      `e2e-m-${randomUUID()}`,
      `e2e-m-${randomUUID()}`,
    ];
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              {
                name: "brokk_memory_write",
                arguments: {
                  title: "Somchai",
                  text: WRONG,
                  sourceMessageIds: [first, second],
                },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_memory_write",
                arguments: {
                  title: THAI_TITLE,
                  text: THAI_TEXT,
                  sourceMessageIds: [third],
                },
              },
            ],
          },
          { content: "Wrote two memory pages." },
        ],
      },
    });
    await playMessages(request, chat, [
      {
        sender: "Nok",
        text: "Somchai's family moved to Chiang Mai.",
        externalId: first,
      },
      {
        sender: "Ploy",
        text: "His sister, you mean? He is still here.",
        externalId: second,
      },
      { sender: "Nok", text: THAI_TEXT, externalId: third },
    ]);

    // The run wrote both pages.
    const memoryPath = `/bots/${bot.id}/memory`;
    const rows = page.getByTestId("memory-row");
    await reloadUntil(page, memoryPath, async () => {
      await expect(rows).toHaveCount(2, { timeout: 2_000 });
    });

    // The bot's About page links to its Memory page, with the count.
    await page.goto(`/bots/${bot.id}/about`);
    const link = page.getByTestId("memory-link");
    await expect(link).toContainText("Memory");
    await expect(page.getByTestId("memory-count")).toHaveText("(2 pages)");
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${memoryPath}$`));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Memory");
    await expect(rows).toHaveCount(2);

    // Search a Thai phrase: only the Thai page matches.
    const box = page.getByRole("searchbox", { name: "Search memory" });
    await box.fill(THAI_PHRASE);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(THAI_TITLE);
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(rows).toHaveCount(2);

    // Find the wrong page; it is marked in the list.
    const wrongRow = rows.filter({ hasText: "Somchai" });
    await expect(wrongRow.getByTestId("memory-row-mark")).toHaveText(
      "From chat",
    );
    await wrongRow.getByRole("link", { name: "Somchai" }).click();
    await expect(page).toHaveURL(
      new RegExp(`${memoryPath}\\?page=[0-9a-f-]{36}$`),
    );
    const view = page.getByTestId("memory-page-view");
    await expect(view.getByTestId("memory-text")).toHaveText(WRONG);
    await expect(view.getByTestId("memory-mark-text")).toContainText(
      "Written by a trigger run that had read chat messages.",
    );

    // Where it came from: the two messages, the run and its origin.
    const source = view.getByTestId("memory-source");
    await expect(source.getByTestId("memory-source-origin")).toHaveText(
      "Trigger run",
    );
    const messages = source.getByTestId("memory-source-message");
    await expect(messages).toHaveCount(2);
    await expect(messages.nth(0)).toContainText(
      "Somchai's family moved to Chiang Mai.",
    );
    await expect(messages.nth(0)).toContainText("Nok");
    await expect(messages.nth(0)).toContainText("Old friends");
    await expect(messages.nth(1)).toContainText("He is still here.");
    await expect(source).not.toContainText(THAI_TEXT);
    const runLink = source.getByTestId("memory-source-run");
    const runHref = (await runLink.getAttribute("href")) ?? "";
    expect(runHref).toMatch(/^\/runs\/[0-9a-f-]{36}$/);
    const pageId = (await view.getAttribute("data-id")) ?? "";
    const before = await api<PageView>(page, "GET", `/api/memory/${pageId}`);
    expect(before).toMatchObject({
      marked: true,
      writtenBy: "run",
      runOrigin: "trigger",
      source: { runId: runHref.slice("/runs/".length), eventCount: 2 },
    });

    // The run link opens the run that wrote it; back returns to the page.
    await runLink.click();
    await expect(page).toHaveURL(new RegExp(`${runHref}$`));
    await expect(page.getByTestId("run-origin")).toHaveText("Trigger");
    await page.goBack();
    await expect(view.getByTestId("memory-text")).toHaveText(WRONG);

    // Correct the text. The mark goes.
    await view.getByRole("button", { name: "Edit" }).click();
    await view.getByRole("textbox", { name: "Text", exact: true }).fill(RIGHT);
    await view.getByRole("button", { name: "Save" }).click();
    await expect(view.getByTestId("memory-text")).toHaveText(RIGHT);
    await expect(view.getByTestId("memory-mark")).toHaveCount(0);
    await expect(source.getByTestId("memory-source-origin")).toHaveText(
      "You, on this page",
    );
    const after = await api<PageView>(page, "GET", `/api/memory/${pageId}`);
    expect(after).toMatchObject({
      text: RIGHT,
      marked: false,
      writtenBy: "owner",
      runOrigin: null,
      version: before.version + 1,
    });

    // A correction sent with the old version is refused.
    const stale = await page.request.fetch(`/api/memory/${pageId}`, {
      method: "PATCH",
      headers: { origin: new URL(baseURL).origin },
      data: { text: WRONG, version: before.version },
    });
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toEqual({ error: "conflict" });

    // Still corrected after a reload.
    await page.reload();
    await expect(view.getByTestId("memory-text")).toHaveText(RIGHT);
    await expectNoSideScroll(page);

    // Delete the other page, with the confirmation step.
    await page.getByRole("link", { name: "All pages" }).click();
    await rows
      .filter({ hasText: THAI_TITLE })
      .getByRole("link", { name: THAI_TITLE })
      .click();
    await expect(view.getByTestId("memory-text")).toHaveText(THAI_TEXT);
    await view.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Delete page" }).click();
    await expect(page).toHaveURL(new RegExp(`${memoryPath}$`));
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Somchai");
    await page.reload();
    await expect(rows).toHaveCount(1);
    await expectNoSideScroll(page);
  },
);
