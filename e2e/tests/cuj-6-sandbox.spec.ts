// CUJ 6, a bot with a sandbox, against the sandbox fake: the owner creates a
// bot with instructions, gives it the browser and shell tools on its page
// and adds home.example.test to its internal access; no sandbox runs. The owner
// opens the screen, waits through "Starting" and sees the fake's still
// picture. A run of that bot that calls web_fetch meanwhile shows "Waiting
// for the sandbox". Closing the screen lets the run start again; it writes a
// file with shell_run and posts. The owner asks for a morning timer and
// confirms its card. The test clock passes 10 idle minutes and the sandbox
// shows stopped; the next morning's timer run starts it again, and its
// shell_run reads the file the first run wrote (the fake keeps files per
// volume claim).
//
// Skipped when GET /api/sandbox/config answers 404 or `enabled: false`
// (Phase 7 not built or `sandbox` off).

import { expect, test } from "@playwright/test";
import { sandboxFakeUrl } from "../env.ts";
import {
  coreClock,
  expectStillPicture,
  nextBangkok,
  resetCoreClock,
  runsOf,
} from "./journeys.ts";
import {
  api,
  atBothWidths,
  createTrigger,
  expectNoSideScroll,
  grantLine,
  newChat,
  playMessages,
  prepare,
  reloadUntil,
  setScript,
  uniqueName,
} from "./phase3.ts";

interface Bot {
  id: string;
  name: string;
  toolGrants: string[];
}
interface Sandbox {
  status: string;
  inView: boolean;
}
interface RunDetail {
  status: string;
  toolCallList: { tool: string; result: unknown }[];
}

const PAGE = "https://shop.example.test/opening-hours";
const NOTE = "The shop opens at nine on Saturdays.";

atBothWidths(
  "a sandboxed bot waits while the screen is open, stops when idle and finds its file the next morning",
  async ({ page, request }) => {
    await prepare(page, request);
    const config = await page.request.get("/api/sandbox/config");
    test.skip(config.status() === 404, "Phase 7 is not built");
    const { enabled } = (await config.json()) as { enabled?: boolean };
    test.skip(!enabled, "sandbox is switched off");
    const fake = await request.post(`${sandboxFakeUrl}/fake/delay`, {
      data: { startDelayMs: 1500 },
    });
    expect(fake.status()).toBeLessThan(300);

    try {
      // A bot with instructions, the browser and shell tools and one internal host.
      const bot = await api<Bot>(page, "POST", "/api/bots", {
        name: uniqueName(),
        instructions:
          "Check the shop's page when a friend asks, and keep notes in notes.txt.",
      });
      await grantLine(page, bot.id);
      await page.goto(`/bots/${bot.id}/about`);
      const card = page.getByRole("region", { name: "Sandbox" });
      await card.getByRole("switch", { name: /Browser/ }).click();
      await card.getByRole("switch", { name: /Shell/ }).click();
      await expect(async () => {
        const saved = await api<Bot>(page, "GET", `/api/bots/${bot.id}`);
        expect([...saved.toolGrants].sort()).toEqual(["browser", "shell"]);
      }).toPass({ timeout: 10_000 });
      await card.getByLabel("Hostname to add").fill("home.example.test");
      await card.getByRole("button", { name: "Add", exact: true }).click();
      await expect(card.getByTestId("internal-host")).toHaveText([
        "home.example.test",
      ]);
      // No sandbox runs yet.
      await expect(card.getByTestId("sandbox-status")).toHaveText("Stopped");
      await expectNoSideScroll(page);

      // The first run: a web_fetch (it waits while the screen is open; the
      // second copy is for the attempt after the wait), then a file and a
      // post.
      const chat = newChat("Shopping");
      await createTrigger(
        page,
        bot.id,
        chat.id,
        "Answer questions about the shop.",
      );
      await setScript(request, {
        replies: [],
        byAgent: {
          trigger: [
            {
              tool_calls: [
                { name: "brokk_web_fetch", arguments: { url: PAGE } },
              ],
            },
            {
              tool_calls: [
                { name: "brokk_web_fetch", arguments: { url: PAGE } },
              ],
            },
            {
              tool_calls: [
                {
                  name: "brokk_shell_run",
                  arguments: { command: `write notes.txt ${NOTE}` },
                },
              ],
            },
            {
              tool_calls: [
                {
                  name: "brokk_feed_post",
                  arguments: { text: "Checked the shop's opening hours." },
                },
              ],
            },
            { content: "Checked the page and wrote a note." },
          ],
          owner: [
            {
              tool_calls: [
                {
                  name: "brokk_timer_create",
                  arguments: {
                    label: "Morning notes",
                    schedule: { times: ["07:00"], days: null },
                    instruction: "Read notes.txt and post what it says.",
                  },
                },
              ],
            },
            { content: "I asked for a timer at 07:00 every day." },
          ],
          timer: [
            {
              tool_calls: [
                {
                  name: "brokk_shell_run",
                  arguments: { command: "read notes.txt" },
                },
              ],
            },
            {
              tool_calls: [
                {
                  name: "brokk_shell_run",
                  arguments: { command: "read notes.txt" },
                },
              ],
            },
            {
              tool_calls: [
                {
                  name: "brokk_feed_post",
                  arguments: { text: `Notes: ${NOTE}` },
                },
              ],
            },
            { content: "Posted the notes." },
          ],
        },
      });

      // The screen: starting, then the still picture.
      await card.getByRole("button", { name: "Open screen" }).click();
      await expect(page).toHaveURL(new RegExp(`/bots/${bot.id}/screen$`));
      await expect(
        page.getByText(
          "Starting the sandbox. This can take a few minutes the first time.",
        ),
      ).toBeVisible();
      await expectStillPicture(page);
      await expectNoSideScroll(page);

      // A run that calls web_fetch now waits.
      await playMessages(request, chat, [
        { sender: "Mai", text: "When does the shop open on Saturday?" },
      ]);
      const runPage = await page.context().newPage();
      let runId = "";
      await expect(async () => {
        const [run] = await runsOf(runPage, bot.id);
        expect(run?.status).toBe("waiting_sandbox");
        runId = run?.id ?? "";
      }).toPass({ timeout: 120_000, intervals: [1_000, 2_000] });
      await runPage.goto(`/runs/${runId}`);
      await expect(runPage.getByTestId("run-status")).toContainText(
        "Waiting for the sandbox",
      );
      await expectNoSideScroll(runPage);
      await runPage.close();

      // Close the screen: the run starts again and posts.
      await page.getByRole("button", { name: "Close" }).click();
      await expect(page).toHaveURL(new RegExp(`/bots/${bot.id}/about$`));
      const posts = page.getByTestId("feed-post").filter({ hasText: bot.name });
      await reloadUntil(page, `/feed?bot=${bot.id}`, async () => {
        await coreClock(page, { advanceMs: 0 });
        await expect(posts).toHaveCount(1, { timeout: 2_000 });
      });
      const first = await api<RunDetail>(page, "GET", `/api/runs/${runId}`);
      expect(first.status).toBe("succeeded");
      expect(first.toolCallList.some((c) => c.tool.endsWith("shell_run"))).toBe(
        true,
      );

      // Ask for a morning timer and confirm its card.
      await page.goto(`/bots/${bot.id}`);
      await page
        .getByRole("textbox", { name: "Message" })
        .fill("check my notes every morning at seven");
      await page.getByRole("button", { name: "Send" }).click();
      const timerCard = page.getByTestId("confirm-card");
      await expect(timerCard).toHaveCount(1, { timeout: 120_000 });
      await expect(timerCard).toContainText("07:00");
      await timerCard.getByRole("button", { name: "Confirm" }).click();
      await expect(timerCard.getByTestId("card-state")).toHaveText("Done");
      await expectNoSideScroll(page);

      // Ten idle minutes later the sandbox is stopped; its disk is kept.
      await coreClock(page, { advanceMs: 11 * 60_000 });
      await expect(async () => {
        const s = await api<Sandbox>(
          page,
          "GET",
          `/api/bots/${bot.id}/sandbox`,
        );
        expect(s.status).toBe("stopped");
      }).toPass({ timeout: 30_000 });
      await page.goto(`/bots/${bot.id}/about`);
      await expect(
        page
          .getByRole("region", { name: "Sandbox" })
          .getByTestId("sandbox-status"),
      ).toHaveText("Stopped");

      // The next morning: the timer run starts the sandbox again and reads
      // the file the first run wrote.
      const now = await coreClock(page, { advanceMs: 0 });
      const morning = nextBangkok(now, 7, 0);
      await coreClock(page, {
        set: new Date(morning.getTime() + 5_000).toISOString(),
      });
      await reloadUntil(page, `/feed?bot=${bot.id}`, async () => {
        await coreClock(page, { advanceMs: 0 });
        await expect(posts).toHaveCount(2, { timeout: 2_000 });
      });
      await expect(posts.filter({ hasText: NOTE })).toHaveCount(1);
      const timerRun = (await runsOf(page, bot.id)).find(
        (r) => r.origin === "timer",
      );
      expect(timerRun?.status).toBe("succeeded");
      const second = await api<RunDetail>(
        page,
        "GET",
        `/api/runs/${timerRun?.id ?? ""}`,
      );
      const read = second.toolCallList.filter((c) =>
        c.tool.endsWith("shell_run"),
      );
      expect(JSON.stringify(read.at(-1)?.result ?? null)).toContain(NOTE);
      await page.goto(`/runs/${timerRun?.id ?? ""}`);
      await expect(page.getByTestId("run-origin")).toHaveText("Timer");
      await expectNoSideScroll(page);
      await api(page, "POST", `/api/bots/${bot.id}/sandbox/stop`);
    } finally {
      await resetCoreClock(page);
    }
  },
);
