// Deleting feed posts, alerts, views (Phase 6) and conversations (addendum,
// "Deleting").
// Deleting a conversation also removes its turns and checkpoints (cascade)
// and empties the content columns of its runs, keeping their times, counts
// and outcome.

import { now } from "../clock.js";
import { iso, type Q, type Sql } from "../runs/sql.js";
import { ServiceError } from "../services.js";

async function removeOne(
  q: Q,
  table: "feed_posts" | "alerts",
  id: string,
): Promise<void> {
  const rows = await q`delete from ${q(table)} where id = ${id} returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
  await q`delete from wrong_marks where target_kind = ${table === "feed_posts" ? "feed_post" : "alert"}
    and target_id = ${id}`;
}

export const deleteFeedPost = (q: Q, id: string) =>
  removeOne(q, "feed_posts", id);
export const deleteAlert = (q: Q, id: string) => removeOne(q, "alerts", id);

/** Phase 6: deletes one view; its conversation turn stays, with `view_id` null. */
export async function deleteView(q: Q, id: string): Promise<void> {
  const rows = await q`delete from views where id = ${id} returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

/** Empties the content of the given runs: prompt, output, instruction, tool call arguments and results. */
export async function emptyRunContent(
  q: Q,
  runIds: readonly string[],
): Promise<void> {
  if (runIds.length === 0) return;
  const ids = [...runIds];
  await q`
    update runs set prompt = null, output = null, instruction = null,
      content_emptied_at = ${iso(now())}::timestamptz
    where id = any(${ids}::uuid[])`;
  await q`update run_tool_calls set arguments = null, result = null where run_id = any(${ids}::uuid[])`;
}

export async function deleteConversation(sql: Sql, id: string): Promise<void> {
  await sql.begin(async (tx) => {
    const runs = await tx<
      { id: string }[]
    >`select id from runs where conversation_id = ${id}`;
    const gone =
      await tx`delete from conversations where id = ${id} returning id`;
    if (gone.length === 0) throw new ServiceError("not_found");
    await emptyRunContent(
      tx,
      runs.map((r) => r.id),
    );
  });
}
