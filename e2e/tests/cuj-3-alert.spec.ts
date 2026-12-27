// CUJ 3, an alert: a friend writes in a group chat, addressed to the owner,
// that the owner might know a good dentist. The trigger collects for five
// minutes; the test clock passes that period; the trigger run raises an
// alert with a title and a draft reply; the push fake receives one push for
// this browser; opening /alerts?focus=<id> shows that alert with the quoted
// message and the draft, whose copy button puts it on the clipboard.

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { coreClock, resetCoreClock } from "./journeys.ts";
import {
  api,
  atBothWidths,
  createBot,
  expectNoSideScroll,
  newChat,
  playMessages,
  prepare,
  reloadUntil,
  setScript,
} from "./phase3.ts";
import {
  fakeSubscription,
  installFakePush,
  pushLog,
  resetPush,
  turnOn,
} from "./push-helpers.ts";

test.use({
  permissions: ["clipboard-read", "clipboard-write", "notifications"],
});

const TITLE = "Dentist question";
const DRAFT = "Dr. Somchai at the clinic near the market is good.";

atBothWidths(
  "an alert after the collection period pushes once and opens with its source and draft",
  async ({ page, request }) => {
    const sub = fakeSubscription();
    await page.addInitScript(installFakePush, sub);
    await prepare(page, request);
    await resetPush(page, request);
    await page.goto("/alerts");
    await turnOn(page, "Phone");

    const bot = await createBot(page);
    const chat = newChat("Climbing club");
    await api(page, "POST", `/api/bots/${bot.id}/triggers`, {
      label: "Questions for the owner",
      integration: "line",
      filter: {
        chatKind: "group",
        chatIds: [chat.id],
        excludeChatIds: null,
        fromOwner: false,
        mentionsOwner: true,
        kinds: null,
      },
      instruction: "Raise an alert when someone asks the owner something.",
      collectSeconds: 300,
      enabled: true,
    });
    const questionId = `e2e-q-${randomUUID()}`;
    await setScript(request, {
      replies: [],
      byAgent: {
        trigger: [
          {
            tool_calls: [
              {
                name: "brokk_alert_raise",
                arguments: {
                  title: TITLE,
                  text: "Ploy says you might know a good dentist.",
                  sourceMessageIds: [questionId],
                  draftReply: DRAFT,
                },
              },
            ],
          },
          { content: "Raised one alert." },
        ],
      },
    });
    await playMessages(request, chat, [
      { sender: "Nok", text: "My tooth hurts again." },
      {
        sender: "Ploy",
        text: "Does anyone know a good dentist? Maybe the owner knows one.",
        externalId: questionId,
        mentionsOwner: true,
      },
    ]);

    const alert = page.getByTestId("alert").filter({ hasText: bot.name });
    try {
      // Nothing before the collection period has passed.
      await page.goto(`/alerts?bot=${bot.id}`);
      await expect(alert).toHaveCount(0);
      // The period starts when the trigger's scan first sees the message, so
      // the clock passes it on every try: a message stored after one advance
      // is collected and closed by the next.
      await reloadUntil(page, `/alerts?bot=${bot.id}`, async () => {
        await coreClock(page, { advanceMs: 6 * 60_000 });
        await expect(alert).toHaveCount(1, { timeout: 2_000 });
      });
    } finally {
      await resetCoreClock(page);
    }
    const id = (await alert.getAttribute("data-id")) ?? "";
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    // One alert push for this browser. The clock advances past the
    // disconnect threshold, so a `line-disconnect` push may also arrive; it
    // carries the `line-disconnect` topic, the alert push has none.
    await expect
      .poll(async () =>
        (await pushLog(request)).filter(
          (r) => r.id === sub.pushId && r.topic !== "line-disconnect",
        ),
      )
      .toHaveLength(1);

    // Opening the alert from the push's address.
    await page.goto(`/alerts?focus=${id}`);
    const focused = page.locator(`[data-testid="alert"][data-id="${id}"]`);
    await expect(focused).toHaveAttribute("data-focused", "true");
    await expect(focused).toContainText(TITLE);
    await expect(
      focused.getByText("you might know a good dentist"),
    ).toBeVisible();
    const sources = focused.getByTestId("alert-sources");
    await expect(sources).toContainText("Does anyone know a good dentist?");
    await expect(sources).toContainText("Ploy");
    await expect(sources).toContainText("Climbing club");
    await expect(sources).not.toContainText("My tooth hurts");

    const draft = focused.getByTestId("draft-reply");
    await expect(draft).toContainText(DRAFT);
    await draft.getByRole("button", { name: "Copy reply" }).click();
    await expect(draft.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      DRAFT,
    );
    await expect(focused.getByTestId("coverage-stamp")).toHaveText(/^LINE, /);
    await expectNoSideScroll(page);
    await resetPush(page, request);
  },
);
