// Phase 6, images: a trigger run looks at an image message with
// `view_image`; the next model request carries the picture as an
// `image_url` part of type image/png, and the run page shows the call with
// the image's type and size, never the picture itself.

import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { modelFakeUrl, lineFakeUrl } from "../env.ts";
import {
  atBothWidths,
  createBot,
  createTrigger,
  expectNoSideScroll,
  newChat,
  prepare,
  reloadUntil,
  setScript,
} from "./phase3.ts";

/** One record from the model fake's GET /requests. */
interface ModelRequest {
  agent: string | null;
  images?: string[];
}

atBothWidths(
  "a view_image call shows the type and size, not the picture",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    const chat = newChat("Climbing club");
    await createTrigger(page, bot.id, chat.id, "Read the address.");
    const imageId = `e2e-img-${randomUUID()}`;
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              { name: "brokk_view_image", arguments: { messageId: imageId } },
            ],
          },
          { content: "Looked at the photo." },
        ],
      },
    });
    const now = Date.now();
    const base = {
      chatId: chat.id,
      chatKind: "group",
      chatName: chat.name,
      senderId: "sender-ploy",
      senderName: "Ploy",
      fromOwner: false,
      mentionsOwner: false,
    };
    const res = await request.post(`${lineFakeUrl}/fake/events`, {
      data: {
        events: [
          {
            ...base,
            externalId: `e2e-${randomUUID()}`,
            kind: "text",
            body: "See the photo for the address.",
            sentAt: new Date(now - 2000).toISOString(),
          },
          {
            ...base,
            externalId: imageId,
            kind: "image",
            sentAt: new Date(now - 1000).toISOString(),
          },
        ],
      },
    });
    expect(res.status(), "play events").toBe(200);

    // The run finishes; open it from the bot's About page.
    const runLink = page
      .getByRole("region", { name: "Recent runs" })
      .getByRole("link")
      .first();
    await reloadUntil(page, `/bots/${bot.id}/about`, async () => {
      await expect(runLink).toContainText("Succeeded", { timeout: 2_000 });
    });
    await runLink.click();
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);

    const call = page
      .getByTestId("tool-call")
      .filter({ hasText: "view_image" });
    await expect(call).toHaveCount(1);
    await expect(call.getByTestId("tool-call-image")).toHaveText(
      /^Image: image\/png, \d+ bytes?$/,
    );
    // The picture is not on the page, and its data is not in the record.
    await expect(page.locator("img")).toHaveCount(0);
    await expect(page.getByTestId("run")).not.toContainText("base64");
    await expect(page.getByTestId("run")).not.toContainText("iVBORw0KGgo");
    await expectNoSideScroll(page);

    // The model saw it: the request after the call carried an image_url part.
    const records = (await (
      await request.get(`${modelFakeUrl}/requests`)
    ).json()) as ModelRequest[];
    const trigger = records.filter((r) => r.agent === "trigger");
    expect(trigger.some((r) => (r.images ?? []).includes("image/png"))).toBe(
      true,
    );
  },
);
