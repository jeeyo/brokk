// CUJ 2, reading a summary: the LINE fake plays 30 messages in 3 chats
// between 00:00 and 06:00, with heartbeats stopped from 02:10 to 02:25; the
// test clock passes 06:00; the timer run's scripted model posts to the
// feed; the feed shows the post with the stamp "LINE, 00:00 to 06:00, 30
// messages in 3 chats, disconnected 02:10 to 02:25" under it.
//
// The day is two (390 pixels) or three (1280 pixels) days ahead, so the two
// runs of this test and the other tests' heartbeats never share a window.
// brokk-core's test clock is set to 00:00 before the timer is made (its
// coverage mark starts there) and to 06:00 to make it due; the LINE fake
// writes the heartbeats with their own times.

import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { bangkok, coreClock, lineControl, resetCoreClock } from "./journeys.ts";
import {
  api,
  atBothWidths,
  createBot,
  expectNoSideScroll,
  newChat,
  prepare,
  reloadUntil,
  setScript,
} from "./phase3.ts";

const MINUTE = 60_000;

atBothWidths(
  "a timer summary on the feed carries its coverage stamp with the disconnection",
  async ({ page, request }) => {
    await prepare(page, request);
    const wide = (page.viewportSize()?.width ?? 0) > 800;
    const midnight = bangkok(wide ? 3 : 2, 0, 0);
    const at = (minutes: number) =>
      new Date(midnight.getTime() + minutes * MINUTE).toISOString();
    try {
      await coreClock(page, { set: midnight.toISOString() });
      const bot = await createBot(page);
      await api(page, "POST", `/api/bots/${bot.id}/timers`, {
        label: "Morning summary",
        schedule: { times: ["06:00"], days: null },
        instruction: "Summarize the night's messages.",
        enabled: true,
      });
      await setScript(request, {
        replies: [],
        byAgent: {
          timer: [
            {
              tool_calls: [
                {
                  name: "brokk_feed_post",
                  arguments: {
                    text: "## The night\n- **Family** planned Saturday's dinner.\n- The climbing club moved Sunday's trip.",
                  },
                },
              ],
            },
            { content: "Posted the summary." },
          ],
        },
      });

      // 30 messages, 10 in each of 3 chats, sent between 00:05 and 05:55.
      const chats = [
        newChat("Family"),
        newChat("Climbing club"),
        newChat("Work friends"),
      ];
      const events = Array.from({ length: 30 }, (_, i) => {
        const chat = chats[i % 3] ?? chats[0];
        return {
          externalId: `e2e-n-${randomUUID()}`,
          chatId: chat?.id,
          chatKind: "group",
          chatName: chat?.name,
          senderId: `sender-${i % 5}`,
          senderName: ["Mai", "Ton", "Nok", "Ploy", "Napat"][i % 5],
          kind: "text",
          body: `Night message ${i + 1}`,
          sentAt: at(5 + i * 12),
          fromOwner: false,
          mentionsOwner: false,
        };
      });
      // A heartbeat every minute from 23:55 the evening before to 02:10 and
      // from 02:25 to 06:10 (later ones lie past the run's start and are not
      // read). Starting before 00:00 keeps the gap since the last real
      // heartbeat, today, out of the window.
      const heartbeats: { at: string }[] = [];
      for (let m = -5; m <= 370; m++)
        if (m <= 130 || m >= 145) heartbeats.push({ at: at(m) });
      await lineControl(request, "events", { events, heartbeats });

      // The clock passes 06:00: the timer comes due and its run posts.
      await coreClock(page, { set: at(6 * 60) });
      const post = page.getByTestId("feed-post").filter({ hasText: bot.name });
      await reloadUntil(page, `/feed?bot=${bot.id}`, async () => {
        await expect(post).toHaveCount(1, { timeout: 2_000 });
      });

      await expect(
        post.getByRole("heading", { name: "The night" }),
      ).toBeVisible();
      await expect(post.locator("strong", { hasText: "Family" })).toBeVisible();
      const stamp = post.getByTestId("coverage-stamp");
      await expect(stamp).toHaveText(
        "LINE, 00:00 to 06:00, 30 messages in 3 chats, disconnected 02:10 to 02:25",
      );
      // The stamp sits under the text.
      const textBox = await post
        .getByText("planned Saturday's dinner")
        .boundingBox();
      const stampBox = await stamp.boundingBox();
      expect(stampBox && textBox && stampBox.y > textBox.y).toBe(true);
      await expect(post.getByTestId("run-link")).toBeVisible();
      await expectNoSideScroll(page);

      // Phase 9: the same post is in the bot's conversation, with its stamp,
      // and the bot shows one unread turn in the Bots list.
      await page.goto("/bots");
      const row = page.getByTestId("bot-row").filter({ hasText: bot.name });
      await expect(row.getByTestId("bot-unread")).toHaveText("1");
      await expect(row.getByTestId("bot-last-turn")).toContainText("The night");
      await page.goto(`/feed?bot=${bot.id}`);
      await post.getByTestId("chat-link").click();
      await expect(page).toHaveURL(new RegExp(`/bots/${bot.id}\\?turn=\\d+$`));
      const inChat = page.getByTestId("turn-feed");
      await expect(inChat).toHaveCount(1);
      await expect(inChat).toContainText("planned Saturday's dinner");
      await expect(inChat.getByTestId("coverage-stamp")).toHaveText(
        "LINE, 00:00 to 06:00, 30 messages in 3 chats, disconnected 02:10 to 02:25",
      );
      await expectNoSideScroll(page);
    } finally {
      await resetCoreClock(page);
    }
  },
);
