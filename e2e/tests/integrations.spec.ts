// Phase 2 "Done when": the Integrations page against the LINE fake.
//   - A QR login shows the QR code, then the PIN, then "connected".
//   - With heartbeats arriving, LINE shows connected and no banner shows.
//   - With heartbeats stopped for three minutes, /api/integrations reports
//     `disconnected` and the banner shows on every page.
//
// The fake's control routes (/fake/...) stand in for the owner's phone.

import { openIntegration } from "./phase3.ts";
import { createDb, type DbClient } from "@brokk/db";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { databaseUrl, lineFakeUrl } from "../env.ts";

let db: DbClient;

test.beforeAll(() => {
  db = createDb(databaseUrl, { max: 1, applicationName: "brokk-e2e" });
});

test.afterAll(async () => {
  await db.close();
});

async function control(
  request: APIRequestContext,
  path: string,
  data: unknown = {},
): Promise<unknown> {
  const res = await request.post(`${lineFakeUrl}/fake/${path}`, { data });
  expect(res.status(), path).toBe(200);
  return res.json();
}

test.beforeEach(async ({ request }) => {
  await control(request, "reset");
  await db.sql`delete from heartbeats where integration = 'line'`;
});

test.afterEach(async ({ request }) => {
  await control(request, "reset");
});

test("a QR login shows the QR code, then the PIN, then connected", async ({
  page,
  request,
}) => {
  await page.goto("/integrations");
  const banner = page.getByTestId("status-banner");
  await expect(banner).toHaveText("LINE is not set up");

  const card = await openIntegration(page, "line");
  await expect(card.getByTestId("connection")).toHaveText("Never connected");
  await card.getByRole("button", { name: "Log in to LINE" }).click();

  const qr = card.getByTestId("line-qr");
  await expect(qr).toBeVisible();
  // Drawn from the matrix: the address is not in the page as text.
  expect(await page.content()).not.toContain("line-fake://");

  await control(request, "login/scan");
  const pin = card.getByTestId("line-pin");
  await expect(pin).toHaveText("123456");
  await expect(qr).toBeHidden();

  // Confirming logs in and writes the first heartbeat at once.
  await control(request, "login/confirm");
  await expect(pin).toBeHidden();
  await expect(card.getByTestId("connection")).toHaveText("Connected");
  await expect(card.getByTestId("login-result")).toHaveText(
    "Logged in. LINE is connected.",
  );
  await expect(card.getByTestId("service-state")).toHaveText("Listening");
  // The banner reads every 30 seconds; a new page reads at once.
  await page.goto("/feed");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Feed");
  await expect(banner).toHaveCount(0);

  // A second login replaces the session and asks first. The question is a
  // dialog over the page (drawn outside the card).
  await page.goto("/integrations");
  await openIntegration(page, "line");
  await card.getByRole("button", { name: "Log in again" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("replaces the current LINE session");
  await dialog.getByRole("button", { name: "Keep current session" }).click();
  await expect(dialog).toHaveCount(0);
});

test("with heartbeats arriving, LINE is connected and no banner shows", async ({
  page,
  request,
}) => {
  await control(request, "heartbeats", { on: true });
  await page.goto("/integrations");
  const card = await openIntegration(page, "line");
  await expect(card.getByTestId("connection")).toHaveText("Connected");
  await expect(card.getByText("No disconnected periods.")).toBeVisible();
  await expect(page.getByTestId("status-banner")).toHaveCount(0);
  await control(request, "heartbeats", { on: false });
});

test("with heartbeats stopped for three minutes, the banner shows on every page", async ({
  page,
  request,
}) => {
  // Heartbeats from 13 to 3 minutes ago, then none.
  const start = new Date(Date.now() - 13 * 60_000);
  await control(request, "clock", { set: start.toISOString() });
  await control(request, "heartbeats", { on: true });
  await control(request, "clock", { advanceMs: 10 * 60_000 });
  await control(request, "heartbeats", { on: false });

  // Logs in (the login fake signs in as the owner), so page.request has
  // the session cookie.
  await page.goto("/feed");
  const res = await page.request.get("/api/integrations");
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    integrations: { name: string; connection: string; periods: unknown[] }[];
  };
  const line = body.integrations.find((i) => i.name === "line");
  expect(line?.connection).toBe("disconnected");
  expect(line?.periods.length).toBeGreaterThanOrEqual(1);

  for (const path of ["/feed", "/bots", "/integrations"]) {
    await page.goto(path);
    const banner = page.getByTestId("status-banner");
    await expect(banner, path).toHaveText(
      /^LINE disconnected since \d{2}:\d{2}$/,
    );
  }

  // The banner links to the Integrations page, which lists the period.
  await page.goto("/feed");
  await page.getByTestId("status-banner").getByRole("link").click();
  await expect(page).toHaveURL(/\/integrations$/);
  const card = await openIntegration(page, "line");
  await expect(card.getByTestId("connection")).toContainText("Disconnected");
  await expect(card.getByTestId("periods")).toContainText("ongoing");
});
