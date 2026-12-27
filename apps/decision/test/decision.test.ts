import { fileURLToPath } from "node:url";
import {
  instrumentNamesInSources,
  recordInstrumentNames,
} from "@brokk/telemetry";
import { describe, expect, it } from "vitest";
import { createDecisionApp, type DecisionAppDeps } from "../src/app.ts";
import { createDecisionInstruments } from "../src/instruments.ts";
import { loadSettings } from "../src/settings.ts";

const question = {
  state: "Ann writes: are you coming?",
  questions: {
    item: { type: "choice", criteria: { asks: null, talks: null } },
  },
};
const answer = {
  model: "laya",
  answers: { item: { probabilities: { asks: 0.9, talks: 0.1 } } },
  usage: { input_tokens: 40, output_tokens: 0 },
};

/** The app before a provider that answers with `give`, and what each saw. */
function setup(
  give: () => Response | Promise<Response>,
  more: Partial<DecisionAppDeps> = {},
) {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const outcomes: string[] = [];
  let tokens = 0;
  const app = createDecisionApp({
    providerUrl: "http://models.test",
    model: "laya",
    timeoutMs: 1000,
    fetch: async (url, init) => {
      sent.push({ url: String(url), init });
      return give();
    },
    instruments: {
      asked: (outcome) => outcomes.push(outcome),
      read: (n) => (tokens += n),
    },
    ...more,
  });
  const post = (body: unknown) =>
    app(
      new Request("http://decision.test/v1/systemone", {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  return { app, post, sent, outcomes, tokens: () => tokens };
}

describe("asking the provider", () => {
  it("passes the question on with its own model, and the answer back", async () => {
    const t = setup(() => Response.json(answer));
    const r = await t.post({ ...question, model: "not this one" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(answer);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.url).toBe("http://models.test/v1/systemone");
    expect(JSON.parse(String(t.sent[0]?.init?.body))).toEqual({
      ...question,
      model: "laya",
    });
    expect(
      new Headers(t.sent[0]?.init?.headers).get("authorization"),
    ).toBeNull();
    expect(t.outcomes).toEqual(["answered"]);
    expect(t.tokens()).toBe(40);
  });

  it("sends the key when there is one", async () => {
    const t = setup(() => Response.json(answer), { apiKey: "k" });
    await t.post(question);
    expect(new Headers(t.sent[0]?.init?.headers).get("authorization")).toBe(
      "Bearer k",
    );
  });

  it.each([400, 413, 422])("a provider's %i is refused", async (status) => {
    const t = setup(() => new Response("why", { status }));
    const r = await t.post(question);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "refused" });
    expect(t.outcomes).toEqual(["refused"]);
  });

  it.each([
    ["a wrong key", () => new Response("", { status: 401 })],
    ["an unknown model", () => new Response("", { status: 404 })],
    [
      "a model that is no decision model",
      () => new Response("", { status: 501 }),
    ],
    ["an answer that is not JSON", () => new Response("<html>")],
    ["an answer without answers", () => Response.json({ choices: [] })],
    ["no connection", () => Promise.reject(new TypeError("fetch failed"))],
  ])("%s is unavailable", async (_what, give) => {
    const t = setup(give);
    const r = await t.post(question);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "unavailable" });
    expect(t.outcomes).toEqual(["unavailable"]);
  });

  it("does not ask about what is no question", async () => {
    const t = setup(() => Response.json(answer));
    for (const body of ["{", "[]", { state: "s" }, { questions: {} }])
      expect((await t.post(body)).status).toBe(400);
    expect(t.sent).toEqual([]);
  });

  it("serves its health and nothing else", async () => {
    const t = setup(() => Response.json(answer));
    const get = (path: string) =>
      t.app(new Request(`http://decision.test${path}`));
    expect((await get("/healthz")).status).toBe(200);
    expect((await get("/v1/systemone")).status).toBe(404);
    expect((await get("/v1/models")).status).toBe(404);
  });
});

describe("settings", () => {
  const env = {
    BROKK_DECISION_PROVIDER_URL: "http://models.test:8080/v1/",
    BROKK_DECISION_PROVIDER_MODEL: "laya",
  };

  it("has defaults, and takes the address with or without /v1", () => {
    expect(loadSettings(env)).toEqual({
      providerUrl: "http://models.test:8080",
      model: "laya",
      apiKey: undefined,
      timeoutMs: 110_000,
      port: 8080,
      otlpEndpoint: undefined,
    });
  });

  it("names a setting that is missing or wrong, never its value", () => {
    expect(() =>
      loadSettings({ ...env, BROKK_DECISION_PROVIDER_MODEL: " " }),
    ).toThrow("BROKK_DECISION_PROVIDER_MODEL is required");
    expect(() =>
      loadSettings({ ...env, BROKK_DECISION_PROVIDER_URL: "ftp://secret" }),
    ).toThrow(/^BROKK_DECISION_PROVIDER_URL must be an http\(s\) address$/);
  });
});

// The catalogue, imported read-only (plain TypeScript, no imports).
const NAMES = new URL("../../../dashboards/names.ts", import.meta.url).href;
interface Names {
  metricsOf(process: string): readonly { name: string }[];
}

it("every metric is in dashboards/names.ts", async () => {
  const names = (await import(NAMES)) as Names;
  const catalogue = names.metricsOf("decision").map((m) => m.name);
  const used = recordInstrumentNames(() => void createDecisionInstruments());
  expect(used).toEqual([...catalogue].sort());
  const written = instrumentNamesInSources(
    fileURLToPath(new URL("../src", import.meta.url)),
  );
  expect(written.filter((n) => !used.includes(n))).toEqual([]);
});
