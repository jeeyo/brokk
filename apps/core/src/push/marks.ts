// push_marks: one row per system push, so each sends once however often the
// job runs, including after a restart (Phase 6 addendum, "System pushes").

import { now } from "../clock.js";
import { iso, type Q } from "../runs/sql.js";

export const MARK_KEEP_DAYS = 30;

/** Inserts the mark; true only when this call added it (the push may send). */
export async function claimMark(q: Q, key: string): Promise<boolean> {
  const rows = await q<{ key: string }[]>`
    insert into push_marks (key, sent_at) values (${key}, ${iso(now())}::timestamptz)
    on conflict (key) do nothing returning key`;
  return rows.length === 1;
}

/** Deletes marks older than 30 days; answers how many. */
export async function deleteOldMarks(q: Q): Promise<number> {
  const before = new Date(now().getTime() - MARK_KEEP_DAYS * 86_400_000);
  const rows = await q`
    delete from push_marks where sent_at < ${iso(before)}::timestamptz returning key`;
  return rows.length;
}

/** Phase 11: per account, since each user's sign-in disconnects on its own. */
export function disconnectMark(
  integration: string,
  account: string,
  start: Date,
): string {
  return `disconnect:${integration}:${account}:${start.toISOString()}`;
}

export function pauseMark(
  kind: "timer" | "trigger" | "watch",
  id: string,
  pausedAt: Date,
): string {
  return `pause:${kind}:${id}:${pausedAt.toISOString()}`;
}
