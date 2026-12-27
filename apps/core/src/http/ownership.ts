// Phase 11: whose is the thing a route's `:id` names. Every route with an id
// checks it against the session's user before the handler runs; someone
// else's id answers 404 not_found, as an id that does not exist (never 403,
// which would say it exists). The admin is no exception: an admin cannot
// see other users' bots or conversations either (decision 8).

import type { Sql } from "postgres";

export type OwnedKind =
  | "bot"
  | "conversation"
  | "request"
  | "run"
  | "timer"
  | "trigger"
  | "watch"
  | "feed"
  | "alert"
  | "memory"
  | "view"
  | "push"
  | "wrong";

/** The kind a route pattern's `:id` names, from the pattern's start. */
const PATTERNS: readonly [RegExp, OwnedKind][] = [
  [/^\/api\/bots\/:id(\/|$)/, "bot"],
  [/^\/api\/conversations\/:id(\/|$)/, "conversation"],
  [/^\/api\/requests\/:id(\/|$)/, "request"],
  [/^\/api\/proposals\/:id(\/|$)/, "request"],
  [/^\/api\/runs\/:id(\/|$)/, "run"],
  [/^\/api\/timers\/:id(\/|$)/, "timer"],
  [/^\/api\/triggers\/:id(\/|$)/, "trigger"],
  [/^\/api\/watches\/:id(\/|$)/, "watch"],
  [/^\/api\/feed\/:id(\/|$)/, "feed"],
  [/^\/api\/alerts\/:id(\/|$)/, "alert"],
  [/^\/api\/memory\/:id(\/|$)/, "memory"],
  [/^\/api\/views\/:id(\/|$)/, "view"],
  [/^\/api\/push\/subscriptions\/:id(\/|$)/, "push"],
  [/^\/api\/wrong\/:id(\/|$)/, "wrong"],
];

export function ownedKind(pattern: string): OwnedKind | undefined {
  return PATTERNS.find(([re]) => re.test(pattern))?.[1];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The user an id of a kind belongs to, or undefined when there is none. */
export async function ownerOf(
  sql: Sql,
  kind: OwnedKind,
  id: string,
): Promise<string | undefined> {
  if (!UUID.test(id)) return undefined;
  type R = { user_id: string }[];
  let rows: R;
  switch (kind) {
    case "bot":
      rows = await sql<R>`select user_id from bots where id = ${id}`;
      break;
    case "conversation":
      rows = await sql<R>`select b.user_id from conversations c
        join bots b on b.id = c.bot_id where c.id = ${id}`;
      break;
    case "request":
      rows = await sql<R>`select b.user_id from requests r
        join bots b on b.id = r.bot_id where r.id = ${id}`;
      break;
    case "run":
      rows = await sql<R>`select b.user_id from runs r
        join bots b on b.id = r.bot_id where r.id = ${id}`;
      break;
    case "timer":
      rows = await sql<R>`select b.user_id from timers t
        join bots b on b.id = t.bot_id where t.id = ${id}`;
      break;
    case "trigger":
      rows = await sql<R>`select b.user_id from triggers t
        join bots b on b.id = t.bot_id where t.id = ${id}`;
      break;
    case "watch":
      rows = await sql<R>`select b.user_id from watches w
        join bots b on b.id = w.bot_id where w.id = ${id}`;
      break;
    case "feed":
      rows = await sql<R>`select b.user_id from feed_posts p
        join bots b on b.id = p.bot_id where p.id = ${id}`;
      break;
    case "alert":
      rows = await sql<R>`select b.user_id from alerts a
        join bots b on b.id = a.bot_id where a.id = ${id}`;
      break;
    case "memory":
      rows = await sql<R>`select user_id from memory_pages where id = ${id}`;
      break;
    case "view":
      rows = await sql<R>`select b.user_id from views v
        join bots b on b.id = v.bot_id where v.id = ${id}`;
      break;
    case "push":
      rows =
        await sql<R>`select user_id from push_subscriptions where id = ${id}`;
      break;
    case "wrong":
      rows = await sql<R>`select b.user_id from wrong_marks w
        join runs r on r.id = w.run_id join bots b on b.id = r.bot_id
        where w.id = ${id}`;
      break;
  }
  return rows[0]?.user_id;
}
