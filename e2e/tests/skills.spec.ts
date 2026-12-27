// Skills (sandbox notes): the Activity analysis skill shows on the
// Integrations page as a skill that needs the sandbox; it is refused to a
// bot without the shell and granted with it; the bot's shell then cannot
// be turned off while it holds the skill, and the page says why.
//
// Skipped when sandboxes are off.

import { expect, test } from "@playwright/test";
import { api, openIntegration, prepare, uniqueName } from "./phase3.ts";

interface Bot {
  id: string;
}

test("a skill needs the bot's shell, and keeps it on while held", async ({
  page,
  request,
}) => {
  await prepare(page, request);
  const config = (await (
    await page.request.get("/api/sandbox/config")
  ).json()) as { enabled?: boolean };
  test.skip(config.enabled !== true, "sandboxes are off");

  await page.goto("/integrations");
  const card = page.getByTestId("integration-activity-analysis");
  await expect(card.getByTestId("integration-status")).toHaveText(
    "Needs sandbox",
  );
  await expect(card.getByTestId("integration-description")).toContainText(
    "GPX and FIT",
  );
  await openIntegration(page, "activity-analysis");
  await expect(card.getByTestId("skill-details")).toContainText(
    "turn on the bot's shell",
  );

  const bot = await api<Bot>(page, "POST", "/api/bots", {
    name: uniqueName(),
    instructions: "Analyse my runs.",
  });
  const grant = (capabilities: string[]) =>
    page.request.put(`/api/bots/${bot.id}/grants/activity-analysis`, {
      data: { capabilities },
      headers: { origin: new URL(page.url()).origin },
    });
  const refused = await grant(["use"]);
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: "needs_shell",
    field: "activity-analysis",
  });

  await api(page, "PATCH", `/api/bots/${bot.id}`, { toolGrants: ["shell"] });
  expect((await grant(["use"])).status()).toBe(200);

  // The shell switch on the About page is refused, with the reason.
  await page.goto(`/bots/${bot.id}/about`);
  await page.getByRole("switch", { name: /Shell/ }).click();
  await expect(page.getByText(/uses Activity analysis/)).toBeVisible();
  await expect(page.getByRole("switch", { name: /Shell/ })).toBeChecked();
});
