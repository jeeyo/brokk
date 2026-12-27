// Calendar helpers shared by proposals.spec.ts and cuj-4-approval: the next
// Saturday, the card's wording of a date, a bot granted the calendar, and a
// scripted create_event proposal.

import type { Page } from "@playwright/test";
import { api, grantLine, uniqueName } from "./phase3.ts";

export const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
export const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The next Saturday at least two days ahead, as a Bangkok calendar day. */
export function nextSaturday(): {
  y: number;
  m: number;
  d: number;
  iso: string;
} {
  const bkk = new Date(Date.now() + 7 * 3_600_000);
  let t = Date.UTC(bkk.getUTCFullYear(), bkk.getUTCMonth(), bkk.getUTCDate());
  t += 2 * 86_400_000;
  while (new Date(t).getUTCDay() !== 6) t += 86_400_000;
  const day = new Date(t);
  const y = day.getUTCFullYear();
  const m = day.getUTCMonth() + 1;
  const d = day.getUTCDate();
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { y, m, d, iso };
}

export async function caldavOn(page: Page): Promise<boolean> {
  const { integrations } = await api<{ integrations: { name: string }[] }>(
    page,
    "GET",
    "/api/integrations",
  );
  return integrations.some((i) => i.name === "caldav");
}

export async function botWithCalendar(page: Page): Promise<{ id: string }> {
  const bot = await api<{ id: string }>(page, "POST", "/api/bots", {
    name: uniqueName(),
    instructions: "Propose calendar events when the owner agrees to a plan.",
  });
  await grantLine(page, bot.id);
  await api(page, "PUT", `/api/bots/${bot.id}/grants/caldav`, {
    capabilities: ["read", "action"],
  });
  return bot;
}

export function dinner(
  day: string,
  basis: Record<string, unknown>,
  title: string,
) {
  return {
    name: "brokk_propose_action",
    arguments: {
      integration: "caldav",
      action: "create_event",
      fields: {
        title,
        allDay: false,
        start: `${day}T19:00:00+07:00`,
        end: `${day}T21:00:00+07:00`,
        location: "Soi Ari",
      },
      basis,
    },
  };
}
