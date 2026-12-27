// Sending on LINE: the owner lets a bot send to one chat on its About page,
// the bot proposes a message there, the card shows the chat and the whole
// text, and Send makes the LINE fake receive it exactly once.

import { expect, test } from "@playwright/test";
import { lineFakeUrl } from "../env.ts";
import {
  api,
  atBothWidths,
  createBot,
  expectNoSideScroll,
  newChat,
  playMessages,
  prepare,
  reloadUntil,
  setScript,
  uniqueName,
} from "./phase3.ts";

atBothWidths(
  "a message to a picked chat is sent once, after the owner approves it",
  async ({ page, request }) => {
    await prepare(page, request);
    // Signed in to LINE: nothing can be sent otherwise.
    await api(page, "POST", "/api/integrations/line/login", { replace: true });
    for (const step of ["scan", "confirm"])
      await request.post(`${lineFakeUrl}/fake/login/${step}`, { data: {} });
    const bot = await createBot(page);
    const chat = newChat(uniqueName("Dinner club"));
    const napat = `u${"1".repeat(32)}`;
    await playMessages(request, chat, [
      { sender: "Napat", senderId: napat, text: "Are you coming on Saturday?" },
    ]);

    const section = page.getByRole("region", { name: "Sending on LINE" });
    await reloadUntil(page, `/bots/${bot.id}/about`, async () => {
      await section.getByRole("button", { name: "Choose chats" }).click();
      await expect(
        section.getByRole("checkbox", { name: chat.name, exact: true }),
      ).toBeVisible({ timeout: 1_000 });
    });
    await section
      .getByRole("checkbox", { name: chat.name, exact: true })
      .click();
    await section.getByRole("button", { name: "Save" }).click();
    await expect(section.getByTestId("line-allowed")).toContainText(chat.name);
    await expectNoSideScroll(page);
    await test.info().attach("about", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });

    const text = `@Napat Yes, see you there! ${uniqueName()}`;
    // The model fake plays a script once.
    const script = () =>
      setScript(request, {
        replies: [],
        byAgent: {
          owner: [
            {
              tool_calls: [
                {
                  name: "brokk_line_send",
                  arguments: {
                    chatId: chat.id,
                    text,
                    basis: { ownerRequest: true },
                  },
                },
              ],
            },
            { content: "It is ready for you to send." },
          ],
        },
      });
    await script();
    const conversation = await api<{ id: string }>(
      page,
      "POST",
      `/api/bots/${bot.id}/conversations`,
    );
    await api(page, "POST", `/api/conversations/${conversation.id}/turns`, {
      text: "Tell the dinner club yes",
    });

    const messages = async () => {
      const res = await request.post(`${lineFakeUrl}/fake/sent`, {
        data: {},
      });
      const { messages } = (await res.json()) as {
        messages: { chatId: string; text: string; mentions: unknown }[];
      };
      return messages.filter((m) => m.text === text);
    };
    const sent = async () => (await messages()).map((m) => m.chatId);
    const card = page.getByTestId("approval-card").filter({ hasText: text });
    await reloadUntil(page, "/requests", async () => {
      await expect(card).toHaveCount(1, { timeout: 1_000 });
    });
    await expect(
      card.getByRole("heading", { name: "Send LINE message" }),
    ).toBeVisible();
    await expect(card.getByTestId("card-target")).toHaveText(
      `${chat.name} (group)`,
    );
    await expect(card.getByRole("row", { name: "Mentions" })).toContainText(
      "Napat",
    );
    await expectNoSideScroll(page);
    await test.info().attach("card", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    expect(await sent()).toEqual([]);

    await card.getByRole("button", { name: "Send", exact: true }).click();
    await expect(card.getByTestId("card-written")).toContainText(
      "Sent on LINE",
      {
        timeout: 30_000,
      },
    );
    expect(await messages()).toMatchObject([
      { chatId: chat.id, mentions: [{ start: 0, end: 6, userId: napat }] },
    ]);

    // The chat stops taking encrypted messages: nothing goes out until the
    // owner allows unencrypted ones there.
    await request.post(`${lineFakeUrl}/fake/sends`, {
      data: { plainOnly: true },
    });
    try {
      await script();
      await api(page, "POST", `/api/conversations/${conversation.id}/turns`, {
        text: "Tell them again",
      });
      const cards = page.getByTestId("approval-card").filter({ hasText: text });
      await reloadUntil(page, "/requests", async () => {
        await expect(cards).toHaveCount(2, { timeout: 1_000 });
      });
      const second = cards.first();
      await second.getByRole("button", { name: "Send", exact: true }).click();
      await expect(second.getByTestId("card-failure")).toContainText(
        "Nothing was sent",
        { timeout: 30_000 },
      );
      expect(await sent()).toEqual([chat.id]);

      await page.goto(`/bots/${bot.id}/about`);
      await section.getByRole("button", { name: "Choose chats" }).click();
      await section
        .getByRole("checkbox", { name: `Allow unencrypted in ${chat.name}` })
        .click();
      await expectNoSideScroll(page);
      await test.info().attach("allow-unencrypted", {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
      await section.getByRole("button", { name: "Save" }).click();
      await expect(section.getByTestId("line-allowed")).toContainText(
        "Unencrypted allowed",
      );

      await page.goto("/requests");
      const failed = cards.filter({
        has: page.getByRole("button", { name: "Retry", exact: true }),
      });
      await expect(failed.getByTestId("card-plain")).toBeVisible();
      await test.info().attach("card-unencrypted", {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
      await failed.getByRole("button", { name: "Retry" }).click();
      await expect.poll(sent, { timeout: 30_000 }).toEqual([chat.id, chat.id]);
      await expect(
        page.getByText("Sent on LINE without end-to-end encryption."),
      ).toHaveCount(1);
    } finally {
      await request.post(`${lineFakeUrl}/fake/sends`, {
        data: { plainOnly: false },
      });
    }
  },
);
