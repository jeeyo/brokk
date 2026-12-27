// Attaching files (sandbox notes): the owner attaches a GPX file in a bot's
// chat. Without the shell the chat says what to turn on; with it the file
// uploads, the message tells the bot where the file is, and the bot's
// shell_run finds the file in its sandbox (the sandbox fake keeps files per
// volume claim; `read` prints one). The reply arrives in the chat.
//
// Skipped when sandboxes are off.

import { expect, test } from "@playwright/test";
import { modelFakeUrl } from "../env.ts";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  prepare,
  setScript,
  uniqueName,
} from "./phase3.ts";

interface Bot {
  id: string;
}

const GPX = `<?xml version="1.0"?>
<gpx version="1.1"><trk><name>Morning ride</name><trkseg>
<trkpt lat="13.7563" lon="100.5018"><ele>2</ele><time>2026-11-22T06:00:00Z</time></trkpt>
<trkpt lat="13.7600" lon="100.5100"><ele>4</ele><time>2026-11-22T06:05:00Z</time></trkpt>
</trkseg></trk></gpx>`;
const REPLY = "Your morning ride was about 1 km.";

atBothWidths(
  "a GPX file attached in the chat reaches the bot's sandbox",
  async ({ page, request }) => {
    await prepare(page, request);
    const config = (await (
      await page.request.get("/api/sandbox/config")
    ).json()) as { enabled?: boolean };
    test.skip(config.enabled !== true, "sandboxes are off");

    const bot = await api<Bot>(page, "POST", "/api/bots", {
      name: uniqueName(),
      instructions: "Analyse my rides.",
    });
    await page.goto(`/bots/${bot.id}`);
    const input = page.getByTestId("attach-input");
    const file = {
      name: "ride.gpx",
      mimeType: "application/gpx+xml",
      buffer: Buffer.from(GPX),
    };

    // Without the shell: refused, with what to do.
    await input.setInputFiles(file);
    await expect(page.getByTestId("attachment")).toContainText(
      "needs the shell",
    );
    await page.getByRole("button", { name: "Remove ride.gpx" }).click();

    await api(page, "PATCH", `/api/bots/${bot.id}`, { toolGrants: ["shell"] });
    await setScript(request, {
      replies: [],
      byAgent: {
        // The first call may find the sandbox starting; the run is started
        // again once it is ready and calls again.
        owner: [
          {
            tool_calls: [
              {
                name: "brokk_shell_run",
                arguments: { command: "read uploads/ride.gpx" },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_shell_run",
                arguments: { command: "read uploads/ride.gpx" },
              },
            ],
          },
          { content: REPLY },
        ],
      },
    });
    await page.reload();
    await input.setInputFiles(file);
    const chip = page.getByTestId("attachment");
    await expect(chip).toContainText("ride.gpx");
    await expect(chip).not.toContainText("Uploading");
    await expectNoSideScroll(page);
    await page
      .getByRole("textbox", { name: "Message" })
      .fill("How was my ride?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByTestId("attachments")).toHaveCount(0);
    await expect(page.getByTestId("turn-owner").last()).toContainText(
      "uploads/ride.gpx",
    );
    await expect(page.getByTestId("turn-bot").last()).toContainText(REPLY, {
      timeout: 60_000,
    });

    // The bot's shell read the file from its sandbox.
    const requests = (await (
      await request.get(`${modelFakeUrl}/requests`)
    ).json()) as { agent: string | null; body: { messages: unknown } }[];
    const seen = JSON.stringify(
      requests.filter((r) => r.agent === "owner").map((r) => r.body.messages),
    );
    expect(seen).toContain("Morning ride");
    expect(seen).toContain("13.7563");
  },
);

atBothWidths(
  "a long file name is cut short, and Send stays on the screen",
  async ({ page, request }) => {
    await prepare(page, request);
    const config = (await (
      await page.request.get("/api/sandbox/config")
    ).json()) as { enabled?: boolean };
    test.skip(config.enabled !== true, "sandboxes are off");

    const bot = await api<Bot>(page, "POST", "/api/bots", {
      name: uniqueName(),
      instructions: "Look at files.",
    });
    const name = `Screenshot_2026-12-25-11-32-48-36_${"94c3c0214f41e855".repeat(8)}.jpg`;
    const attach = () =>
      page.getByTestId("attach-input").setInputFiles({
        name,
        mimeType: "image/jpeg",
        buffer: Buffer.from("x"),
      });
    // The page hides what is too wide, so its scroll width says nothing.
    const reachable = async () => {
      for (const button of ["Send", `Remove ${name}`])
        await expect(
          page.getByRole("button", { name: button, exact: true }),
        ).toBeInViewport({ ratio: 1 });
      await expectNoSideScroll(page);
    };
    const chip = page.getByTestId("attachment");

    await page.goto(`/bots/${bot.id}`);
    await attach();
    await expect(chip).toContainText("needs the shell");
    await reachable();
    await test.info().attach("refused", {
      body: await page.screenshot(),
      contentType: "image/png",
    });

    await api(page, "PATCH", `/api/bots/${bot.id}`, { toolGrants: ["shell"] });
    await page.reload();
    await attach();
    await expect(chip).not.toContainText("Uploading");
    await reachable();
    await test.info().attach("attached", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  },
);

test("the chat offers no attaching where sandboxes have no shell", async ({
  page,
  request,
}) => {
  await prepare(page, request);
  const bot = await api<Bot>(page, "POST", "/api/bots", {
    name: uniqueName(),
    instructions: "Look at pages.",
  });
  await page.route("**/api/sandbox/config", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        tools: ["browser"],
        screen: false,
        internalDomain: null,
        idleMinutes: 10,
      },
    }),
  );
  const read = page.waitForResponse("**/api/sandbox/config");
  await page.goto(`/bots/${bot.id}`);
  await read;
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Attach files" })).toHaveCount(
    0,
  );
});
