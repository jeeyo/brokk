// "Done when": the shell shows bottom navigation at 390 pixels wide and side
// navigation at 1280. Controls are at least 44 pixels tall.

import { expect, test, type Locator, type Page } from "@playwright/test";
import { pageTitles } from "./shell.ts";

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("element has no box");
  return box;
}

async function openShell(page: Page) {
  await page.goto("/");
  await expect(page).toHaveURL(/\/bots$/);
  const nav = page.getByTestId("nav");
  await expect(nav).toBeVisible();
  return nav;
}

async function expectTouchSizedControls(page: Page) {
  const nav = page.getByRole("navigation", { name: "Main" });
  for (const title of pageTitles) {
    const box = await boxOf(nav.getByRole("link", { name: title }));
    expect(box.height, `${title} height`).toBeGreaterThanOrEqual(44);
  }
  const account = page.getByRole("button", { name: "Account" });
  expect((await boxOf(account)).height).toBeGreaterThanOrEqual(44);
  await account.click();
  // Its own height: the sheet may still be scaling in.
  const logout = page.getByRole("button", { name: "Log out" });
  await expect(logout).toBeVisible();
  expect(
    await logout.evaluate((el) => (el as HTMLElement).offsetHeight),
  ).toBeGreaterThanOrEqual(44);
  await page.keyboard.press("Escape");
}

test.describe("at 390 pixels wide", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("navigation is fixed at the bottom across the full width", async ({
    page,
  }) => {
    const nav = await openShell(page);
    const box = await boxOf(nav);
    expect(box.x).toBe(0);
    expect(box.width).toBe(390);
    expect(Math.round(box.y + box.height)).toBe(844);
    expect(box.height).toBeLessThan(120);

    // Links sit side by side in one row.
    const links = nav.getByRole("link");
    const first = await boxOf(links.first());
    const last = await boxOf(links.last());
    expect(Math.round(first.y)).toBe(Math.round(last.y));
    expect(last.x).toBeGreaterThan(first.x);

    // It stays at the bottom when the page scrolls.
    expect(await nav.evaluate((el) => getComputedStyle(el).position)).toBe(
      "fixed",
    );
    await expectTouchSizedControls(page);
  });

  // Phone Back (Android's gesture or button, a browser's Back) walks the
  // pages opened in a tab; switching tabs adds nothing to it. At the top of
  // a tab it goes to Bots, the home tab, then leaves brokk.
  test("Back does not walk back through tab switches", async ({ page }) => {
    const nav = await openShell(page);
    await nav.getByRole("link", { name: "Feed" }).click();
    await expect(page).toHaveURL(/\/feed$/);
    await nav.getByRole("link", { name: "Alerts" }).click();
    await expect(page).toHaveURL(/\/alerts$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/bots$/);
    await expect(nav.getByRole("link", { name: "Bots" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // Bots was opened at `/`, which it replaced: Back leaves brokk.
    await page.goBack();
    await expect.poll(() => page.url()).toBe("about:blank");
  });
});

test.describe("at 1280 pixels wide", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("the side column collapses to icons, keeps each link's name, and stays collapsed after a reload", async ({
    page,
  }) => {
    const nav = await openShell(page);
    const open = (await boxOf(nav)).width;
    await nav.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect(nav).toHaveAttribute("data-collapsed", "true");
    await expect.poll(async () => (await boxOf(nav)).width).toBeLessThan(100);
    expect(open).toBeGreaterThan(150);
    // Icons only, but every link still has its name (for screen readers),
    // shown as a tooltip on hover.
    for (const title of pageTitles)
      await expect(nav.getByRole("link", { name: title })).toBeVisible();
    await nav.getByRole("link", { name: pageTitles[1] ?? "" }).hover();
    await expect(page.getByRole("tooltip")).toHaveText(pageTitles[1] ?? "");
    const main = await boxOf(page.getByRole("main"));
    expect(main.x).toBeLessThan(open);
    await expectTouchSizedControls(page);

    await page.reload();
    await expect(page.getByTestId("nav")).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(page.getByTestId("nav")).toHaveAttribute(
      "data-collapsed",
      "false",
    );
  });

  test("navigation is a side column", async ({ page }) => {
    const nav = await openShell(page);
    const box = await boxOf(nav);
    expect(box.x).toBe(0);
    expect(box.y).toBe(0);
    expect(box.width).toBeLessThan(400);
    expect(Math.round(box.height)).toBe(800);

    // Links are stacked in one column.
    const links = nav.getByRole("link");
    const first = await boxOf(links.first());
    const last = await boxOf(links.last());
    expect(Math.round(first.x)).toBe(Math.round(last.x));
    expect(last.y).toBeGreaterThan(first.y);

    // The page content is to the right of the navigation.
    const main = await boxOf(page.getByRole("main"));
    expect(main.x).toBeGreaterThanOrEqual(box.x + box.width - 1);
    await expectTouchSizedControls(page);
  });
});

test.describe("at 800 pixels wide (an unfolded foldable)", () => {
  test.use({ viewport: { width: 800, height: 880 } });

  test("navigation is a collapsed side column and the page fits", async ({
    page,
  }) => {
    // A fresh browser: no saved choice (cleared once, not on the reload).
    await page.addInitScript(() => {
      try {
        if (!sessionStorage.getItem("cleared")) {
          localStorage.removeItem("brokk-nav-collapsed");
          sessionStorage.setItem("cleared", "1");
        }
      } catch {
        // No storage: the default applies anyway.
      }
    });
    const nav = await openShell(page);
    await expect(nav).toHaveAttribute("data-collapsed", "true");
    const box = await boxOf(nav);
    expect(box.x).toBe(0);
    expect(box.width).toBeLessThan(100);
    expect(Math.round(box.height)).toBe(880);
    const main = await boxOf(page.getByRole("main"));
    expect(main.x).toBeGreaterThanOrEqual(box.x + box.width - 1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await expectTouchSizedControls(page);
    // Expanding it is kept, as at any width.
    await nav.getByRole("button", { name: "Expand sidebar" }).click();
    await page.reload();
    await expect(page.getByTestId("nav")).toHaveAttribute(
      "data-collapsed",
      "false",
    );
  });
});
