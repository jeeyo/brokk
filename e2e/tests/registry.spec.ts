// The registry carries a bot's watches: the owner publishes a bot that keeps
// an eye on LINE, reads on the publish sheet and the listing what is shared
// (their name is not), and installs a copy that watches for the installer.

import { expect, test } from "@playwright/test";
import {
  api,
  atBothWidths,
  createBot,
  expectNoSideScroll,
  grantLine,
  prepare,
} from "./phase3.ts";

atBothWidths(
  "an installed bot comes with its watch",
  async ({ page, request }) => {
    await prepare(page, request);
    const { displayName } = await api<{ displayName: string }>(
      page,
      "GET",
      "/api/me",
    );
    const source = await createBot(page);
    await grantLine(page, source.id);
    await api(page, "POST", `/api/bots/${source.id}/watches`, {
      label: "Needs you",
      source: {
        kind: "events",
        integration: "line",
        filter: { chatIds: null },
      },
      choices: [`asks ${displayName} a question`],
      instruction: "Tell the owner who asks.",
      // Never checked while the test runs.
      enabled: false,
    });

    await page.goto(`/bots/${source.id}/about`);
    await page.getByRole("button", { name: "Publish to the registry" }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByTestId("registry-watches")).toContainText(
      "asks (your name) a question",
    );
    await sheet.getByLabel("Description").fill("Watches LINE.");
    await expectNoSideScroll(page);
    await sheet.getByRole("button", { name: "Publish version 1" }).click();
    await expect(page.getByText("Published version 1.")).toBeVisible();

    await page.getByRole("link", { name: source.name }).last().click();
    const watches = page.getByTestId("registry-watches");
    await expect(watches).toContainText("Needs you");
    await watches.scrollIntoViewIfNeeded();
    await expectNoSideScroll(page);
    await test.info().attach("listing", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await page.getByTestId("install").click();
    for (const need of ["LINE: events", "LINE: read"])
      await page.getByRole("dialog").getByLabel(need).check();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Install" })
      .click();
    await expect(page.getByText(/^Installed as /)).toBeVisible();
    await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}$/);

    const copy = new URL(page.url()).pathname.split("/").pop() ?? "";
    expect(copy).not.toBe(source.id);
    const bot = await api<{ watches: { choices: string[] }[] }>(
      page,
      "GET",
      `/api/bots/${copy}`,
    );
    expect(bot.watches.map((w) => w.choices)).toEqual([
      [`asks ${displayName} a question`],
    ]);

    // The listing outlives its bot; take it off again.
    const list = await api<{ id: string; name: string }[]>(
      page,
      "GET",
      "/api/registry",
    );
    for (const r of list.filter((x) => x.name === source.name))
      await api(page, "DELETE", `/api/registry/bots/${r.id}`);
  },
);
