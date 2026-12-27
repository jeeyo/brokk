// CUJ 7, something looks wrong: the owner marks a feed post wrong and opens
// its run. The run page lists the messages the run read, the model's output,
// the tools it called with the time each took, the wrong mark, and (Phase 8)
// a trace link built from BROKK_TRACE_URL_TEMPLATE, set in the test stack to
// https://grafana.example.test/trace/{traceId}, holding the run's trace id.

import { expect } from "@playwright/test";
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

atBothWidths(
  "a summary marked wrong shows on its run with what the run read",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await createBot(page);
    const chat = newChat("Weekend plans");
    await createTrigger(page, bot.id, chat.id, "Summarize the batch.");
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              {
                name: "brokk_feed_post",
                arguments: { text: "The Saturday picnic was cancelled." },
              },
            ],
          },
          { content: "Posted one summary." },
        ],
      },
    });
    await playMessages(request, chat, [
      { sender: "Mai", text: "Picnic moved to Sunday, not cancelled!" },
    ]);

    const post = page.getByTestId("feed-post").filter({ hasText: bot.name });
    await reloadUntil(page, `/feed?bot=${bot.id}`, async () => {
      await expect(post).toHaveCount(1, { timeout: 2_000 });
    });

    // Mark it wrong, with a note.
    await post.getByRole("button", { name: "Wrong" }).click();
    await post
      .getByLabel("What is wrong (optional)")
      .fill("It was moved, not cancelled.");
    await post.getByRole("button", { name: "Mark wrong" }).click();
    await expect(post.getByTestId("wrong-mark")).toHaveText("Marked wrong");

    // The mark is stored on the run.
    const runLink = post.getByTestId("run-link");
    const href = (await runLink.getAttribute("href")) ?? "";
    expect(href).toMatch(/^\/runs\/[0-9a-f-]{36}$/);
    const run = await api<{
      wrong: { targetKind: string; note: string }[];
      traceId: string | null;
      traceUrl: string | null;
      logsUrl: string | null;
    }>(page, "GET", `/api${href}`);
    expect(run.wrong).toEqual([
      expect.objectContaining({
        targetKind: "feed_post",
        note: "It was moved, not cancelled.",
      }),
    ]);

    // Still marked after a reload.
    await page.reload();
    await expect(post.getByTestId("wrong-mark")).toBeVisible();

    // Open the run.
    await post.getByTestId("run-link").click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    const page_ = page.getByTestId("run");
    await expect(page_.getByTestId("run-origin")).toHaveText("Trigger");
    await expect(page_.getByTestId("run-status")).toContainText("Succeeded");
    await expect(page_.getByTestId("wrong-mark-row")).toContainText(
      "It was moved, not cancelled.",
    );
    await expect(page_.getByTestId("run-read")).toContainText(
      "Picnic moved to Sunday, not cancelled!",
    );
    const call = page_
      .getByTestId("tool-call")
      .filter({ hasText: "feed_post" });
    await expect(call).toHaveCount(1);
    await expect(call).toContainText(/\d+(\.\d)? (ms|s)/);
    await expect(page_.getByTestId("run-output")).toHaveText(
      "Posted one summary.",
    );
    await expect(page_.getByTestId("run-stamp")).toHaveText(/^LINE, /);

    // The trace link holds the run's trace id; no logs template is set.
    expect(run.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(run.traceUrl).toBe(
      `https://grafana.example.test/trace/${run.traceId ?? ""}`,
    );
    expect(run.logsUrl).toBeNull();
    const trace = page_.getByTestId("trace-link");
    await expect(trace).toHaveText("Trace");
    await expect(trace).toHaveAttribute("href", run.traceUrl ?? "");
    await expect(trace).toHaveAttribute("target", "_blank");
    await expect(page_.getByTestId("logs-link")).toHaveCount(0);
    await expectNoSideScroll(page);
  },
);
