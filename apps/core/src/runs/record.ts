// The run record written when the session ends (addendum, "Record").
// `run_tool_calls` rows are written by the tool server as each call ends.
// The model's reasoning text is not stored.

import { num, type Q } from "./sql.js";

export interface SessionRecord {
  prompt: string | null;
  output: string | null;
  tokens: { input: number; output: number; reasoning: number } | null;
  sessionMs: number | null;
}

export async function writeRecord(
  q: Q,
  runId: string,
  r: SessionRecord,
): Promise<{ toolMs: number; modelMs: number | null }> {
  const sums = await q<{ tool_ms: string | null; calls: string }[]>`
    select coalesce(sum(duration_ms), 0) as tool_ms, count(*) as calls from run_tool_calls where run_id = ${runId}`;
  const toolMs = num(sums[0]?.tool_ms);
  const modelMs =
    r.sessionMs === null ? null : Math.max(0, r.sessionMs - toolMs);
  await q`
    update runs set
      prompt = coalesce(${r.prompt}, prompt),
      output = ${r.output},
      message_count = (select count(distinct s) from run_reads x, unnest(x.event_seqs) s where x.run_id = ${runId}),
      tool_calls = greatest(tool_calls, ${num(sums[0]?.calls)}),
      tokens_in = ${r.tokens?.input ?? null},
      tokens_out = ${r.tokens?.output ?? null},
      tokens_reasoning = ${r.tokens?.reasoning ?? null},
      session_ms = ${r.sessionMs},
      tool_ms = ${toolMs},
      model_ms = ${modelMs}
    where id = ${runId}`;
  return { toolMs, modelMs };
}
