// brokk-decision (Phase 13): the one place brokk asks a decision model.
//
//   GET  /healthz       200; says nothing of the provider
//   POST /v1/systemone  a SystemOne request ({ state, questions }) without
//                       its model -> the provider's answer as it is
//
// The provider is anything that serves the SystemOne API: llama-server, a
// llama-swap in front of it, or a hosted one. Its address, model and key are
// settings here, so brokk-core knows none of them.
//
// Errors are of two kinds, which brokk-core treats differently:
//   400 refused      this request will never be answered (too long)
//   503 unavailable  anything else; worth asking again later
//
// The state holds people's messages: neither it nor an answer is logged.

import type { FetchLike } from "@brokk/integration-api";
import { getLogger } from "@brokk/telemetry";
import {
  noInstruments,
  type DecisionInstruments,
  type Outcome,
} from "./instruments.js";

export interface DecisionAppDeps {
  providerUrl: string;
  model: string;
  apiKey?: string | undefined;
  timeoutMs: number;
  fetch: FetchLike;
  instruments?: DecisionInstruments;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const reply = (status: number, body: unknown) =>
  Response.json(body, { status });

export function createDecisionApp(
  deps: DecisionAppDeps,
): (request: Request) => Promise<Response> {
  const instruments = deps.instruments ?? noInstruments;
  const log = getLogger("decision");

  async function ask(
    body: Json,
  ): Promise<{ outcome: Outcome; status?: number; answer?: Json }> {
    try {
      const r = await deps.fetch(`${deps.providerUrl}/v1/systemone`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(deps.apiKey ? { authorization: `Bearer ${deps.apiKey}` } : {}),
        },
        body: JSON.stringify({ ...body, model: deps.model }),
        // Never carry the messages or the key to another address.
        redirect: "error",
        signal: AbortSignal.timeout(deps.timeoutMs),
      });
      if (!r.ok) {
        await r.body?.cancel();
        const refused = [400, 413, 422].includes(r.status);
        return {
          outcome: refused ? "refused" : "unavailable",
          status: r.status,
        };
      }
      const answer: unknown = await r.json();
      return isObject(answer) && isObject(answer["answers"])
        ? { outcome: "answered", answer }
        : { outcome: "unavailable", status: r.status };
    } catch {
      return { outcome: "unavailable" };
    }
  }

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz" && request.method === "GET")
      return reply(200, { ok: true });
    if (pathname !== "/v1/systemone" || request.method !== "POST")
      return reply(404, { error: "not_found" });

    const body: unknown = await request.json().catch(() => undefined);
    if (!isObject(body) || !("state" in body) || !isObject(body["questions"]))
      return reply(400, { error: "bad_input" });

    const started = performance.now();
    const { outcome, status, answer } = await ask(body);
    const ms = performance.now() - started;
    instruments.asked(outcome, ms);
    if (answer) {
      const usage = answer["usage"];
      const tokens = isObject(usage) ? usage["input_tokens"] : undefined;
      if (typeof tokens === "number" && tokens > 0) instruments.read(tokens);
      return reply(200, answer);
    }
    log.warn("decision.failed", {
      outcome,
      duration_ms: Math.round(ms),
      ...(status === undefined ? {} : { "http.status_code": status }),
    });
    return reply(outcome === "refused" ? 400 : 503, { error: outcome });
  };
}
