// CUJ 10, asking a bot about the weather (Phase 12): the Weather instance of
// brokk-prometheus is on the Integrations page as a service with no sign-in.
// The owner grants a bot Weather (read) and asks in its chat whether it will
// rain in Chatuchak this afternoon. The scripted model calls
// read_weather_forecast and read_weather_now; the answers it was given come
// from the Prometheus fake (readings) and its /forecast (rain in three
// hours), in the instance's words. Every query brokk-prometheus sent named
// one of the instance's metrics, and nothing else.

import { expect, test } from "@playwright/test";
import { modelFakeUrl, prometheusFakeUrl } from "../env.ts";
import {
  api,
  atBothWidths,
  expectNoSideScroll,
  openIntegration,
  prepare,
  setScript,
  uniqueName,
} from "./phase3.ts";

const REPLY =
  "Rain is likely in Chatuchak around mid-afternoon; take an umbrella.";
const HOUR = 3_600_000;

atBothWidths(
  "a bot answers a weather question from the Weather instance",
  async ({ page, request }) => {
    await prepare(page, request);
    // Skipped when Prometheus is not switched on (the dev stack does not run it).
    const { integrations } = await api<{
      integrations: { name: string; title: string; login: string }[];
    }>(page, "GET", "/api/integrations");
    const weather = integrations.find((i) => i.name === "weather");
    test.skip(!weather, "prometheus is not switched on");
    expect(weather).toMatchObject({ title: "Weather", login: "none" });

    // On the Integrations page, as a service with no sign-in.
    await page.goto("/integrations");
    const card = await openIntegration(page, "weather");
    await expect(card).toContainText("Weather");
    await expect(card.getByTestId("sign-in")).toHaveCount(0);
    await expectNoSideScroll(page);

    // The forecast: dry now, rain in three hours. Times are the service's
    // own clock (brokk-prometheus does not follow brokk-core's test clock).
    expect(
      (await request.post(`${prometheusFakeUrl}/fake/reset`)).status(),
    ).toBe(200);
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    const rows = Array.from({ length: 30 }, (_, h) => ({
      time: new Date(hour + h * HOUR).toISOString(),
      temperature: 33 - (h === 3 ? 4 : 0),
      rain: h === 3 ? 85 : 5,
      rain_mm: h === 3 ? 6.5 : 0,
      weather_code: h === 3 ? 65 : 1,
      pm25: 41,
    }));
    expect(
      (
        await request.post(`${prometheusFakeUrl}/fake/forecast`, {
          data: { location: "chatuchak", rows },
        })
      ).status(),
    ).toBe(200);

    const bot = await api<{ id: string }>(page, "POST", "/api/bots", {
      name: uniqueName(),
      instructions: "Answer my questions about the weather.",
    });
    await api(page, "PUT", `/api/bots/${bot.id}/grants/weather`, {
      capabilities: ["read"],
    });
    await setScript(request, {
      replies: [],
      byAgent: {
        owner: [
          {
            tool_calls: [
              {
                name: "brokk_read_weather_forecast",
                arguments: { location: "chatuchak" },
              },
            ],
          },
          {
            tool_calls: [
              {
                name: "brokk_read_weather_now",
                arguments: { location: "chatuchak" },
              },
            ],
          },
          { content: REPLY },
        ],
      },
    });

    await page.goto(`/bots/${bot.id}`);
    await page
      .getByRole("textbox", { name: "Message" })
      .fill("Will it rain in Chatuchak this afternoon?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByTestId("turn-bot").or(page.getByTestId("live-reply")),
    ).toContainText(REPLY, { timeout: 120_000 });
    await expect(page.getByTestId("turn-bot")).toContainText(REPLY);
    await expectNoSideScroll(page);

    // The model was given the forecast and the readings, in the
    // instance's words, with times in Bangkok time.
    const requests = (await (
      await request.get(`${modelFakeUrl}/requests`)
    ).json()) as { agent: string | null; body: { messages: unknown } }[];
    const prompt = JSON.stringify(
      requests.filter((r) => r.agent === "owner").map((r) => r.body.messages),
    );
    expect(prompt).toContain("Heavy rain");
    expect(prompt).toContain("rain_chance");
    expect(prompt).toContain("Chatuchak, Bangkok");
    expect(prompt).toContain("31.4");
    expect(prompt).toContain("+07:00");
    // Modelled air quality is not offered (decision 5).
    expect(prompt).not.toMatch(/pm25_model|aqi_us/);

    // Every query named one of the instance's metrics, in the one shape.
    const state = (await (
      await request.get(`${prometheusFakeUrl}/fake/state`)
    ).json()) as { queries: string[]; forecastCalls: string[] };
    expect(state.forecastCalls).toEqual(["chatuchak"]);
    expect(state.queries.length).toBeGreaterThan(0);
    for (const q of state.queries)
      expect(q).toMatch(
        /^max without \(instance, pod, job, service\) \(outdoor_[a-z_0-9]+\{[^}]*location="chatuchak"[^}]*\}\)$/,
      );
  },
);
