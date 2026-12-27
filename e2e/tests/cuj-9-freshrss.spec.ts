// CUJ 9, a digest of the owner's feeds (Phase 10): the owner signs in to
// FreshRSS on the Integrations page (a wrong API password is refused and
// not kept; the right one connects). FreshRSS (the Google Reader fake) has
// three new articles in two feeds; brokk-freshrss stores them; the test clock
// passes a bot's 07:00 timer; the scripted model posts a digest, which
// arrives in the bot's chat with the stamp "FreshRSS, …, 3 articles in 2
// feeds". The run's prompt gave the articles as excerpts. brokk never wrote
// to FreshRSS.

import { randomUUID } from "node:crypto";
import { createDb } from "@brokk/db";
import { expect, test } from "@playwright/test";
import { databaseUrl, greaderFakeUrl } from "../env.ts";
import { bangkok, coreClock, resetCoreClock } from "./journeys.ts";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  prepare,
  reloadUntil,
  setScript,
  uniqueName,
  openIntegration,
} from "./phase3.ts";
import { modelFakeUrl } from "../env.ts";
import {
  GREADER_FAKE_PASSWORD,
  GREADER_FAKE_USER,
} from "../../test/fakes/greader-fake.ts";

const MINUTE = 60_000;

atBothWidths(
  "a timer digest of new FreshRSS articles arrives in the bot's chat with its stamp",
  async ({ page, request }) => {
    await prepare(page, request);
    // Skipped when FreshRSS is not switched on (the dev stack does not run it).
    const { integrations } = await api<{ integrations: { name: string }[] }>(
      page,
      "GET",
      "/api/integrations",
    );
    test.skip(
      !integrations.some((i) => i.name === "freshrss"),
      "freshrss is not switched on",
    );
    expect((await request.post(`${greaderFakeUrl}/fake/reset`)).status()).toBe(
      200,
    );

    // Sign in on the Integrations page. A sign-in kept from an earlier run
    // (the state directory) is signed out first.
    await page.goto("/integrations");
    const card = await openIntegration(page, "freshrss");
    const signIn = card.getByTestId("sign-in");
    await expect(signIn).toBeVisible();
    const signOut = signIn.getByRole("button", { name: "Sign out" });
    const userName = signIn.getByLabel("User name");
    // The saved state is read first: either signed in or the form.
    await expect(signOut.or(userName)).toBeVisible();
    if (await signOut.isVisible()) await signOut.click();
    await expect(userName).toBeVisible();
    await signIn.getByLabel("User name").fill(GREADER_FAKE_USER);
    await signIn.getByLabel("API password").fill("not-the-key");
    await signIn.getByRole("button", { name: "Sign in to FreshRSS" }).click();
    await expect(signIn.getByTestId("sign-in-result")).toHaveText(
      "FreshRSS refused that user name and password.",
    );
    // The typed password is cleared from the form once sent.
    await expect(signIn.getByLabel("API password")).toHaveValue("");
    await signIn.getByLabel("API password").fill(GREADER_FAKE_PASSWORD);
    await signIn.getByRole("button", { name: "Sign in to FreshRSS" }).click();
    await expect(signIn.getByTestId("signed-in-as")).toHaveText(
      `Signed in as ${GREADER_FAKE_USER}`,
    );
    await expectNoSideScroll(page);

    // FreshRSS is connected (brokk-freshrss polls the fake every 2 s).
    await reloadUntil(page, "/integrations", async () => {
      await openIntegration(page, "freshrss");
      await expect(card.getByTestId("connection")).toHaveText("Connected", {
        timeout: 2_000,
      });
    });

    const wide = (page.viewportSize()?.width ?? 0) > 800;
    const midnight = bangkok(wide ? 5 : 4, 0, 0);
    const at = (minutes: number) =>
      new Date(midnight.getTime() + minutes * MINUTE).toISOString();
    try {
      await coreClock(page, { set: midnight.toISOString() });
      const bot = await api<{ id: string; conversationId: string }>(
        page,
        "POST",
        "/api/bots",
        { name: uniqueName(), instructions: "Digest my feeds." },
      );
      await api(page, "PUT", `/api/bots/${bot.id}/grants/freshrss`, {
        capabilities: ["events", "read"],
      });
      await api(page, "POST", `/api/bots/${bot.id}/timers`, {
        label: "Feed digest",
        schedule: { times: ["07:00"], days: null },
        instruction: "Digest the new articles.",
        enabled: true,
      });
      await setScript(request, {
        replies: [],
        byAgent: {
          timer: [
            {
              tool_calls: [
                {
                  name: "brokk_feed_post",
                  arguments: {
                    text: "## Your feeds\n- **Postgres 18** is out.\n- Court booked for Saturday.",
                  },
                },
              ],
            },
            { content: "Posted the digest." },
          ],
        },
      });

      // Three articles in two feeds, after the timer's coverage mark. The
      // feed ids are this run's own, so earlier runs' articles are not counted.
      const run = randomUUID().slice(0, 8);
      const long = "Postgres 18 brings faster vacuum. ".repeat(100);
      const added = await request.post(`${greaderFakeUrl}/fake/articles`, {
        data: {
          articles: [
            {
              feedId: `feed/${run}-1`,
              feedTitle: "DB News",
              title: "Postgres 18 released",
              content: `<p>${long}</p>`,
              url: "https://example.test/pg18",
              published: at(60),
            },
            {
              feedId: `feed/${run}-1`,
              feedTitle: "DB News",
              title: "Indexes explained",
              content: "<p>B-trees.</p>",
              published: at(120),
            },
            {
              feedId: `feed/${run}-2`,
              feedTitle: "Badminton Club",
              title: "Court booked for Saturday",
              content: "<p>19:00 at Chamchuri.</p>",
              published: at(180),
            },
          ],
        },
      });
      expect(added.status()).toBe(200);
      const db = createDb(databaseUrl, {
        max: 1,
        applicationName: "brokk-e2e",
      });
      try {
        await expect
          .poll(
            async () =>
              (
                await db.sql<{ n: number }[]>`
                  select count(*)::int as n from events
                  where integration = 'freshrss' and chat_id like ${`feed/${run}-%`}`
              )[0]?.n,
            { timeout: 20_000 },
          )
          .toBe(3);
      } finally {
        await db.close();
      }

      // 07:00: the timer comes due; its post lands in the bot's chat.
      await coreClock(page, { set: at(7 * 60) });
      const post = page.getByTestId("turn-feed");
      await reloadUntil(page, `/bots/${bot.id}`, async () => {
        await expect(post).toHaveCount(1, { timeout: 2_000 });
      });
      await expect(post).toContainText("Postgres 18");
      await expect(post.getByTestId("coverage-stamp")).toContainText(
        "3 articles in 2 feeds",
      );
      await expect(post.getByTestId("coverage-stamp")).toContainText(
        "FreshRSS,",
      );
      await expectNoSideScroll(page);

      // The run was given the articles as excerpts.
      const requests = (await (
        await request.get(`${modelFakeUrl}/requests`)
      ).json()) as { agent: string | null; body: { messages: unknown } }[];
      const prompt = JSON.stringify(
        requests.find((r) => r.agent === "timer")?.body.messages ?? "",
      );
      expect(prompt).toContain("FreshRSS: 3 articles from 2 feeds");
      expect(prompt).toContain("Postgres 18 released");
      expect(prompt).toContain('\\"more\\":true');
      expect(prompt).not.toContain(long);

      // Read only: brokk sent FreshRSS no write.
      const state = (await (
        await request.get(`${greaderFakeUrl}/fake/state`)
      ).json()) as { writes: string[] };
      expect(state.writes).toEqual([]);
    } finally {
      await resetCoreClock(page);
    }
  },
);
