// "Done when": the local stack answers GET /healthz with 200; a browser test
// logs in as `owner` and sees the shell; as `stranger` it is refused and no
// session row exists.

import { createDb, type DbClient } from "@brokk/db";
import { expect, test } from "@playwright/test";
import {
  databaseUrl,
  oidcIssuer,
  ownerSubject,
  strangerSubject,
} from "../env.ts";
import { pageTitles } from "./shell.ts";

let db: DbClient;

test.beforeAll(() => {
  db = createDb(databaseUrl, { max: 1, applicationName: "brokk-e2e" });
});

test.afterAll(async () => {
  await db.close();
});

async function sessionIds(): Promise<string[]> {
  const rows = await db.sql<
    { id: string }[]
  >`select id::text as id from sessions order by id`;
  return rows.map((r) => r.id);
}

async function sessionCount(subject?: string): Promise<number> {
  const rows =
    subject === undefined
      ? await db.sql<{ n: number }[]>`select count(*)::int as n from sessions`
      : await db.sql<
          { n: number }[]
        >`select count(*)::int as n from sessions where subject = ${subject}`;
  return rows[0]?.n ?? 0;
}

test("GET /healthz returns 200 with no login", async ({ request }) => {
  const res = await request.get("/healthz");
  expect(res.status()).toBe(200);
});

test("with no session, a page sends the browser to log in", async ({
  request,
}) => {
  const res = await request.get("/bots", { maxRedirects: 0 });
  expect(res.status()).toBe(302);
  expect(res.headers()["location"]).toBe("/auth/login?returnTo=%2Fbots");
});

test("the owner logs in and sees the shell", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/bots$/);
  // The name is in the account sheet, opened from the avatar.
  await page.getByRole("button", { name: "Account" }).click();
  await expect(page.getByTestId("display-name")).toHaveText("Owner");
  await page.keyboard.press("Escape");
  const nav = page.getByRole("navigation", { name: "Main" });
  for (const title of pageTitles) {
    await expect(nav.getByRole("link", { name: title })).toBeVisible();
  }
  await nav.getByRole("link", { name: "Bots" }).click();
  await expect(page).toHaveURL(/\/bots$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Bots");
});

test.describe("the stranger", () => {
  // Choose the login fake's account for the next login through its control
  // endpoint. (A page.route on /authorize does not work: the browser reaches
  // it by a redirect from /auth/login, and Playwright does not run route
  // handlers on redirected requests, so the fake fell back to `owner`.)
  test.beforeEach(async ({ request }) => {
    const reset = await request.post(`${oidcIssuer}/control/reset`);
    expect(reset.status()).toBe(204);
    const next = await request.post(`${oidcIssuer}/control/next-account`, {
      data: { account: "stranger" },
    });
    expect(next.status()).toBe(204);
  });

  test.afterEach(async ({ request }) => {
    await request.post(`${oidcIssuer}/control/reset`);
  });

  test("is refused and no session row is created", async ({
    page,
    request,
  }) => {
    const before = await sessionIds();
    const ownerBefore = await sessionCount(ownerSubject);

    const callback = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/auth/callback",
    );
    await page.goto("/auth/login");
    const callbackResponse = await callback;

    // The fake really logged in as the stranger, not the owner.
    const last = await request.get(`${oidcIssuer}/control/last-account`);
    expect(await last.json()).toEqual({ account: "stranger" });

    expect(callbackResponse.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "Not allowed" }),
    ).toBeVisible();

    // No new row for any subject, the owner included.
    expect(await sessionIds()).toEqual(before);
    expect(await sessionCount(strangerSubject)).toBe(0);
    expect(await sessionCount(ownerSubject)).toBe(ownerBefore);
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === "brokk_session")).toBeUndefined();

    // And the API still refuses this browser.
    const me = await page.request.get("/api/me");
    expect(me.status()).toBe(401);
  });
});
