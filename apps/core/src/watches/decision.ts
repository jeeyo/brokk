// The decision model (Phase 13): a small model that says which of a few short
// choices fits an item best, with a probability for each. It is asked through
// brokk-decision (apps/decision), which knows the provider and the model.

import { tracedFetch } from "@brokk/telemetry";
import type { FetchLike } from "@brokk/integration-api";

export interface DecisionConfig {
  /** brokk-decision, for example http://brokk-decision:8080. */
  url: string;
  timeoutMs: number;
}

/** `refused`: this request will never be answered (too long). */
export class DecisionError extends Error {
  readonly code: "unavailable" | "refused";
  constructor(code: "unavailable" | "refused") {
    super(code);
    this.name = "DecisionError";
    this.code = code;
  }
}

export interface DecisionQuestion {
  instructions: string;
  /** The kinds of item that wake the bot. */
  wake: readonly string[];
  /** What everything else is. */
  rest: readonly string[];
}

export interface DecisionModel {
  /** The probability that the state is one of the `wake` choices. */
  ask(state: string, question: DecisionQuestion): Promise<number>;
}

const isProbability = (p: unknown): p is number =>
  typeof p === "number" && p >= 0 && p <= 1;

export function createDecisionModel(
  c: DecisionConfig,
  doFetch: FetchLike = tracedFetch,
): DecisionModel {
  const base = c.url.replace(/\/+$/, "");

  return {
    async ask(state, { instructions, wake, rest }) {
      const choices = [...new Set([...wake, ...rest])];
      let r: Response;
      try {
        r = await doFetch(`${base}/v1/systemone`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            state,
            questions: {
              item: {
                type: "choice",
                instructions,
                criteria: Object.fromEntries(choices.map((x) => [x, null])),
              },
            },
          }),
          signal: AbortSignal.timeout(c.timeoutMs),
        });
      } catch {
        throw new DecisionError("unavailable");
      }
      if (!r.ok) {
        const refused =
          r.status === 400 || r.status === 413 || r.status === 422;
        throw new DecisionError(refused ? "refused" : "unavailable");
      }
      const body = (await r.json().catch(() => null)) as {
        answers?: { item?: { probabilities?: Record<string, unknown> } };
      } | null;
      const given = body?.answers?.item?.probabilities;
      if (!given || !choices.every((x) => isProbability(given[x])))
        throw new DecisionError("unavailable");
      const p = wake.reduce((sum, x) => sum + (given[x] as number), 0);
      return Math.min(p, 1);
    },
  };
}
