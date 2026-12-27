// Phase 6, views: an owner run's view is a `view` turn drawn in place in the
// conversation at 390 and 1280 pixels wide, with a link in a Text drawn as
// plain text and a wide table scrolling sideways inside the view; a refused
// view leaves the conversation working; a run without a conversation (a
// trigger run) shows its view on the run page and in the bot's view list.

import { expect, type Page } from "@playwright/test";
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

const LINK_TEXT = "See [site](https://example.test) for the menu.";
const BARE = "Or open https://example.test/plain directly.";

/** A view with a heading, two Texts holding links and a wide table. */
const EXPRESS = [
  "root = List([heading, linked, bare, plans])",
  'heading = Text("แผนสัปดาห์นี้", variant="heading")',
  `linked = Text(${JSON.stringify(LINK_TEXT)})`,
  `bare = Text(${JSON.stringify(BARE)})`,
  'plans = Table(columns=["วัน", "แผน", "ที่", "เวลา", "ใคร", "หมายเหตุ"], rows=[["เสาร์ 21 พ.ย.", "กินข้าวกับแม่", "บ้านแม่ที่นนทบุรี", "18:00 ถึง 20:00", "ทุกคนในบ้าน", "ซื้อผลไม้ไปด้วย"], ["อาทิตย์ 22 พ.ย.", "ตลาดนัด", "ตลาดนัดจตุจักร", "09:00 ถึง 12:00", "แม่กับน้อง", "เอาถุงผ้าไป"]])',
].join("\n");

const TITLE = "This week's plans";

async function openConversation(page: Page, botId: string): Promise<string> {
  const c = await api<{ id: string }>(
    page,
    "POST",
    `/api/bots/${botId}/conversations`,
    {},
  );
  await page.goto(`/conversations/${c.id}`);
  return c.id;
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole("textbox", { name: "Message" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

atBothWidths(
  "an owner run's view is drawn in place, links as plain text",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              {
                name: "brokk_view_render",
                arguments: { title: TITLE, express: EXPRESS },
              },
            ],
          },
          { content: "Here are your plans." },
        ],
      },
    });
    await openConversation(page, bot.id);
    await send(page, "show me this week's plans as a table");

    const view = page.getByTestId("view");
    await expect(view).toHaveCount(1, { timeout: 120_000 });
    await expect(page.getByTestId("turn-bot")).toContainText(
      "Here are your plans.",
      { timeout: 60_000 },
    );

    // The view stays after a reload: it is a stored `view` turn.
    await page.reload();
    await expect(view).toHaveCount(1);
    await expect(view.getByText(TITLE, { exact: true })).toBeVisible();
    await expect(
      view.getByRole("heading", { name: "แผนสัปดาห์นี้" }),
    ).toBeVisible();

    // Links are text: exactly as written, and no link element at all.
    await expect(view.getByText(LINK_TEXT, { exact: true })).toBeVisible();
    await expect(view.getByText(BARE, { exact: true })).toBeVisible();
    await expect(view.locator("a")).toHaveCount(0);
    await expect(view.getByRole("link")).toHaveCount(0);

    // The table, with its headings and cells.
    const table = view.getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader")).toHaveCount(6);
    await expect(table.getByRole("row")).toHaveCount(3);
    await expect(table.getByRole("cell", { name: "กินข้าวกับแม่" })).toBeVisible();

    // Nothing from the server is HTML: no image, input or button inside.
    await expect(view.locator("img, input, button, iframe")).toHaveCount(0);

    // A wide table scrolls inside the view; the page itself does not.
    await expectNoSideScroll(page);
    const width = page.viewportSize()?.width ?? 0;
    if (width < 500) {
      const scroller = view.locator("[data-slot=table-container]");
      const [scrollWidth, clientWidth] = await scroller.evaluate((el) => [
        el.scrollWidth,
        el.clientWidth,
      ]);
      expect(scrollWidth).toBeGreaterThan(clientWidth);
      const box = await view.boundingBox();
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
    }
  },
);

atBothWidths(
  "a refused view leaves the conversation working",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              {
                name: "brokk_view_render",
                arguments: { title: "Broken", express: "root = List([" },
              },
            ],
          },
          { content: "I could not draw that; here it is in text." },
          { content: "Second answer, still here." },
        ],
      },
    });
    const conversationId = await openConversation(page, bot.id);
    await send(page, "show it as a view");
    await expect(page.getByTestId("turn-bot")).toContainText(
      "here it is in text",
      { timeout: 120_000 },
    );
    await expect(page.getByTestId("view")).toHaveCount(0);

    // The conversation takes the next turn.
    await send(page, "thanks, one more question");
    await expect(page.getByTestId("turn-bot")).toHaveCount(2, {
      timeout: 120_000,
    });
    await expect(page.getByTestId("turn-bot").last()).toContainText(
      "Second answer, still here.",
    );

    // The run page keeps the refused call and its reason.
    const firstRun = page
      .getByTestId("turn-bot")
      .first()
      .getByRole("link", { name: "Run" });
    await firstRun.click();
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
    const call = page
      .getByTestId("tool-call")
      .filter({ hasText: "view_render" });
    await expect(call).toContainText("view_invalid");
    await expectNoSideScroll(page);

    // And back in the conversation nothing is broken.
    await page.goto(`/conversations/${conversationId}`);
    await expect(page.getByTestId("turn-bot")).toHaveCount(2);
    await expect(page.getByTestId("view")).toHaveCount(0);
  },
);

atBothWidths(
  "a view from a run without a conversation is on its run page and the bot's view list",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    const chat = newChat("Family");
    await createTrigger(page, bot.id, chat.id, "Show the plans as a view.");
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              {
                name: "brokk_view_render",
                arguments: { title: TITLE, express: EXPRESS },
              },
            ],
          },
          { content: "Drew one view." },
        ],
      },
    });
    await playMessages(request, chat, [
      { sender: "Mai", text: "Dinner on Saturday at 6?" },
    ]);

    // The bot's view list.
    const list = page.getByRole("region", { name: "Views" });
    const row = list.getByTestId("view-row").filter({ hasText: TITLE });
    await reloadUntil(page, `/bots/${bot.id}/about`, async () => {
      await expect(row).toHaveCount(1, { timeout: 2_000 });
    });
    await expectNoSideScroll(page);

    // Its run page draws it.
    await row.getByRole("link", { name: "Run" }).click();
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
    const view = page.getByTestId("view");
    await expect(view).toHaveCount(1);
    await expect(view.getByRole("table")).toBeVisible();
    await expect(view.getByText(LINK_TEXT, { exact: true })).toBeVisible();
    await expect(view.locator("a")).toHaveCount(0);
    await expectNoSideScroll(page);

    // Deleting it from the bot's list removes it.
    await page.goto(`/bots/${bot.id}/about`);
    await row.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Delete view" }).click();
    await expect(row).toHaveCount(0);
  },
);
