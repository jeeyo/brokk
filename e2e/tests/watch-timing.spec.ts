// Phase 13: the admin sets how often watches check an integration, and in
// which hours, on the integration's card.

import { expect, test } from "@playwright/test";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  openIntegration,
  prepare,
} from "./phase3.ts";

atBothWidths(
  "the admin sets when watches check LINE",
  async ({ page, request }) => {
    await prepare(page, request);
    const usual = { everyMinutes: 15, hours: { from: "07:00", to: "23:00" } };
    await api(page, "PUT", "/api/watch-timing/line", usual);
    await page.goto("/integrations");
    const form = (await openIntegration(page, "line")).getByTestId(
      "watch-timing",
    );
    const every = form.getByLabel("Minutes between checks");
    const save = form.getByRole("button", { name: "Save times" });
    await expect(every).toHaveValue("15");
    await expect(form.getByLabel("From")).toHaveValue("07:00");

    await every.fill("0");
    await save.click();
    await expect(form.getByRole("alert")).toContainText("whole number");

    await every.fill("30");
    await form.getByLabel("To").fill("21:30");
    await expectNoSideScroll(page);
    await test.info().attach("timing", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await save.click();
    await expect(page.getByText("Saved when watches check.")).toBeVisible();

    await page.reload();
    await openIntegration(page, "line");
    await expect(every).toHaveValue("30");
    await expect(form.getByLabel("To")).toHaveValue("21:30");
    await form.getByLabel("All day and night").click();
    await expect(form.getByLabel("From")).toHaveCount(0);
    await save.click();
    await expect
      .poll(async () => {
        const all = (await api(page, "GET", "/api/watch-timing")) as {
          integration: string;
        }[];
        return all.find((t) => t.integration === "line");
      })
      .toMatchObject({ everyMinutes: 30, hours: null });
    await api(page, "PUT", "/api/watch-timing/line", usual);
  },
);
