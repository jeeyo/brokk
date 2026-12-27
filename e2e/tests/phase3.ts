// Helpers for the Phase 3 browser tests: brokk-core's API with the owner's
// session, the LINE fake's events and the model fake's script.
//
// Every test makes its own bot (named e2e-...), and before each test the
// bots of earlier tests are deleted and every other bot's timers and
// triggers are switched off, so no other run takes the model fake's replies.

import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { baseURL, lineFakeUrl, modelFakeUrl } from "../env.ts";

export const WIDTHS = [
  { name: "390 pixels wide", viewport: { width: 390, height: 844 } },
  { name: "1280 pixels wide", viewport: { width: 1280, height: 800 } },
] as const;

/** Runs `body` as one test at each width. */
export function atBothWidths(
  title: string,
  body: (args: { page: Page; request: APIRequestContext }) => Promise<void>,
): void {
  for (const w of WIDTHS) {
    test.describe(`at ${w.name}`, () => {
      test.use({ viewport: w.viewport });
      test(title, async ({ page, request }) => {
        test.setTimeout(180_000);
        await body({ page, request });
      });
    });
  }
}

/** Calls brokk-core with the page's session (log in first with page.goto). */
export async function api<T = unknown>(
  page: Page,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  data?: unknown,
): Promise<T> {
  const res = await page.request.fetch(path, {
    method,
    headers: { origin: new URL(baseURL).origin },
    ...(data !== undefined ? { data } : {}),
  });
  expect(res.status(), `${method} ${path}`).toBeLessThan(300);
  return (res.status() === 204 ? undefined : await res.json()) as T;
}

interface BotSummary {
  id: string;
  name: string;
}
interface Bot {
  id: string;
  name: string;
  timers: { id: string }[];
  triggers: { id: string }[];
}

export function uniqueName(prefix = "e2e"): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/** Logs in, resets the fakes and leaves no other schedule switched on. */
export async function prepare(
  page: Page,
  request: APIRequestContext,
): Promise<void> {
  await page.goto("/feed");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Feed");
  const reset = await request.post(`${lineFakeUrl}/fake/reset`, { data: {} });
  expect(reset.status()).toBe(200);
  await setScript(request, { replies: [] });

  for (const b of await api<BotSummary[]>(page, "GET", "/api/bots")) {
    if (b.name.startsWith("e2e-")) {
      await api(page, "DELETE", `/api/bots/${b.id}`);
      continue;
    }
    const bot = await api<Bot>(page, "GET", `/api/bots/${b.id}`);
    for (const t of bot.timers)
      await api(page, "PATCH", `/api/timers/${t.id}`, { enabled: false });
    for (const t of bot.triggers)
      await api(page, "PATCH", `/api/triggers/${t.id}`, { enabled: false });
  }
}

/** A bot granted LINE events and reads. */
export async function createBot(page: Page, name = uniqueName()) {
  const bot = await api<Bot>(page, "POST", "/api/bots", {
    name,
    instructions: "Summarize chats for the owner. Raise alerts for questions.",
  });
  await grantLine(page, bot.id);
  return bot;
}

export async function grantLine(page: Page, botId: string): Promise<void> {
  await api(page, "PUT", `/api/bots/${botId}/grants/line`, {
    capabilities: ["events", "read"],
  });
}

/** A trigger on one chat that starts its run at once (no collection period). */
export async function createTrigger(
  page: Page,
  botId: string,
  chatId: string,
  instruction: string,
  enabled = true,
) {
  return api<{ id: string }>(page, "POST", `/api/bots/${botId}/triggers`, {
    label: "Questions for the owner",
    integration: "line",
    filter: {
      chatKind: "group",
      chatIds: [chatId],
      excludeChatIds: null,
      fromOwner: false,
      mentionsOwner: null,
      kinds: null,
    },
    instruction,
    collectSeconds: 0,
    enabled,
  });
}

export interface Message {
  /** A LINE id, for someone to be mentioned. */
  senderId?: string;
  text: string;
  sender: string;
  externalId?: string;
  mentionsOwner?: boolean;
}

/** Writes group-chat text messages through the LINE fake; returns their ids. */
export async function playMessages(
  request: APIRequestContext,
  chat: { id: string; name: string },
  messages: Message[],
): Promise<string[]> {
  const ids = messages.map((m) => m.externalId ?? `e2e-${randomUUID()}`);
  const now = Date.now();
  const res = await request.post(`${lineFakeUrl}/fake/events`, {
    data: {
      events: messages.map((m, i) => ({
        externalId: ids[i],
        chatId: chat.id,
        chatKind: "group",
        chatName: chat.name,
        senderId: m.senderId ?? `sender-${m.sender.toLowerCase()}`,
        senderName: m.sender,
        kind: "text",
        body: m.text,
        sentAt: new Date(now - (messages.length - i) * 1000).toISOString(),
        fromOwner: false,
        mentionsOwner: m.mentionsOwner ?? false,
      })),
    },
  });
  expect(res.status(), "play events").toBe(200);
  return ids;
}

export interface ScriptedReply {
  content?: string;
  tool_calls?: { name: string; arguments: unknown }[];
  /** Stream `content` this many times, `chunkDelayMs` apart. */
  repeat?: number;
  chunkDelayMs?: number;
}

export async function setScript(
  request: APIRequestContext,
  script: {
    replies: ScriptedReply[];
    byAgent?: Record<string, ScriptedReply[]>;
  },
): Promise<void> {
  const res = await request.post(`${modelFakeUrl}/script`, {
    data: { model: "fake-model", ...script },
  });
  expect(res.status(), "model fake script").toBe(200);
}

/** Reloads `path` until `check` passes (a run finishing in the background). */
export async function reloadUntil(
  page: Page,
  path: string,
  check: () => Promise<void>,
  timeout = 120_000,
): Promise<void> {
  await expect(async () => {
    await page.goto(path);
    await check();
  }).toPass({ timeout, intervals: [1_000, 2_000, 3_000] });
}

/** The page has no horizontal scroll at this width. */
export async function expectNoSideScroll(page: Page): Promise<void> {
  const [scroll, width] = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    window.innerWidth,
  ]);
  expect(scroll).toBeLessThanOrEqual(width);
}

/** A unique chat for one test, so no other trigger matches its events. */
export function newChat(name: string): { id: string; name: string } {
  return { id: `c-e2e-${randomUUID().slice(0, 12)}`, name };
}

/** Opens an integration's card on the Integrations page (cards start collapsed). */
export async function openIntegration(
  page: Page,
  name: string,
): Promise<Locator> {
  const card = page.getByTestId(`integration-${name}`);
  const toggle = card.getByTestId("integration-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true")
    await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  return card;
}
