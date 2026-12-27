// Helpers for the eight journey tests (cuj-1-setup ... cuj-8-memory): the
// test clocks, Bangkok wall-clock times, Radicale's stored events, the
// sandbox screen and the LINE fake's controls.

import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { baseURL, lineFakeUrl, radicaleOwner, radicaleUrl } from "../env.ts";

const BANGKOK_MS = 7 * 3_600_000;

/** A Bangkok wall-clock time on the day `daysAhead` after today, as a Date. */
export function bangkok(daysAhead: number, hh: number, mm = 0): Date {
  const local = new Date(Date.now() + BANGKOK_MS);
  return new Date(
    Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate() + daysAhead,
      hh,
      mm,
    ) - BANGKOK_MS,
  );
}

/** The next Bangkok `hh:mm` strictly after `after`. */
export function nextBangkok(after: Date, hh: number, mm = 0): Date {
  for (let d = -1; d < 3; d++) {
    const local = new Date(after.getTime() + BANGKOK_MS);
    const t = new Date(
      Date.UTC(
        local.getUTCFullYear(),
        local.getUTCMonth(),
        local.getUTCDate() + d,
        hh,
        mm,
      ) - BANGKOK_MS,
    );
    if (t.getTime() > after.getTime()) return t;
  }
  throw new Error("no next time");
}

const NO_CLOCK = "brokk-core has no test clock";

/**
 * brokk-core's test clock (BROKK_TEST_CLOCK=on): sets or moves it, runs the
 * scheduler's checks once, and answers the new time. Log in first.
 */
export async function coreClock(
  page: Page,
  body: { set: string } | { advanceMs: number } | { reset: true },
): Promise<Date> {
  const res = await page.request.post("/api/test/clock", {
    headers: { origin: new URL(baseURL).origin },
    data: body,
  });
  expect(res.status(), NO_CLOCK).toBe(200);
  const { now } = (await res.json()) as { now: string };
  return new Date(now);
}

/** Back to the real time, ignoring a missing control (after a failed test). */
export async function resetCoreClock(page: Page): Promise<void> {
  await page.request
    .post("/api/test/clock", {
      headers: { origin: new URL(baseURL).origin },
      data: { reset: true },
    })
    .catch(() => undefined);
}

/** The LINE fake's control routes (no token). */
export async function lineControl(
  request: APIRequestContext,
  path: string,
  data: unknown = {},
): Promise<unknown> {
  const res = await request.post(`${lineFakeUrl}/fake/${path}`, { data });
  expect(res.status(), `LINE fake ${path}`).toBe(200);
  return res.json();
}

/** The VEVENTs in the owner's `brokk-events` collection whose SUMMARY is `title`. */
export async function radicaleEvents(
  request: APIRequestContext,
  title: string,
): Promise<string[]> {
  const auth = Buffer.from(
    `${radicaleOwner.user}:${radicaleOwner.password}`,
  ).toString("base64");
  const res = await request.fetch(
    `${radicaleUrl}/${radicaleOwner.user}/brokk-events/`,
    {
      method: "REPORT",
      headers: {
        authorization: `Basic ${auth}`,
        depth: "1",
        "content-type": "application/xml; charset=utf-8",
      },
      data:
        '<?xml version="1.0" encoding="utf-8"?>' +
        '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        "<D:prop><C:calendar-data/></D:prop>" +
        '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>' +
        "</C:calendar-query>",
    },
  );
  expect(res.status(), "Radicale REPORT").toBe(207);
  const xml = (await res.text())
    .replace(/&#13;/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  const events = xml.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) ?? [];
  // Unfold folded lines before matching the summary.
  return events.filter((e) =>
    e.replace(/\r?\n[ \t]/g, "").includes(`SUMMARY:${title}`),
  );
}

/** The sandbox fake's framebuffer colour, #2f6fdf. */
export const FAKE_SCREEN = [0x2f, 0x6f, 0xdf];

/** The colour of the screen canvas's middle pixel, or null before it draws. */
export async function screenPixel(page: Page): Promise<number[] | null> {
  return page.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>(
      '[data-testid="sandbox-screen"] canvas',
    );
    if (!c || c.width === 0 || c.height === 0) return null;
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    const d = ctx.getImageData(
      Math.floor(c.width / 2),
      Math.floor(c.height / 2),
      1,
      1,
    ).data;
    return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0];
  });
}

/** The screen page shows Ready and the fake's still picture. */
export async function expectStillPicture(page: Page): Promise<void> {
  await expect(page.getByTestId("sandbox-state")).toHaveText("Ready", {
    timeout: 30_000,
  });
  await expect(async () => {
    expect(await screenPixel(page)).toEqual(FAKE_SCREEN);
  }).toPass({ timeout: 20_000 });
}

export interface RunRow {
  id: string;
  status: string;
  origin: string;
}

/** The bot's runs, newest first. */
export async function runsOf(page: Page, botId: string): Promise<RunRow[]> {
  const res = await page.request.get(`/api/runs?botId=${botId}`);
  expect(res.status(), "GET /api/runs").toBe(200);
  const body = (await res.json()) as RunRow[] | { items: RunRow[] };
  return Array.isArray(body) ? body : body.items;
}
