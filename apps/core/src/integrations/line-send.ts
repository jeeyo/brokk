// Which LINE chats a bot may send to, and which messages brokk sent.
//
// The owner picks the chats on the bot's page. No tool writes this list: a
// bot reads untrusted chat text, so it may not even ask for a chat.

import { LINE_INTEGRATION } from "@brokk/integration-api";
import type { Q } from "../runs/sql.js";
import type { LinePerson } from "../tools/line-mentions.js";
import { ServiceError, type LineChatChoice } from "../services.js";

/** The most recent chats offered, besides those already allowed. */
export const CHATS_OFFERED = 200;

/** The user's LINE chats with stored messages, newest first, and every allowed one. */
export async function chatChoices(
  q: Q,
  botId: string,
): Promise<LineChatChoice[]> {
  const rows = await q<
    {
      id: string;
      name: string | null;
      kind: string | null;
      allowed: boolean;
      allow_plain: boolean;
    }[]
  >`
    with latest as (
      select distinct on (e.chat_id) e.chat_id, e.chat_name, e.chat_kind, e.seq
      from events e join bots b on b.user_id = e.account
      where b.id = ${botId} and e.integration = ${LINE_INTEGRATION}
      order by e.chat_id, e.seq desc),
    allowed as (select chat_id, allow_plain from bot_line_send_chats where bot_id = ${botId})
    select coalesce(l.chat_id, a.chat_id) as id, l.chat_name as name,
           l.chat_kind as kind, a.chat_id is not null as allowed,
           coalesce(a.allow_plain, false) as allow_plain
    from latest l full join allowed a on a.chat_id = l.chat_id
    order by (a.chat_id is not null) desc, l.seq desc nulls last
    limit ${CHATS_OFFERED}`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind ?? (r.id.startsWith("u") ? "direct" : "group"),
    allowed: r.allowed,
    allowPlain: r.allow_plain,
  }));
}

/** The chats the bot may send to. */
export async function allowedChats(
  q: Q,
  botId: string,
): Promise<LineChatChoice[]> {
  return (await chatChoices(q, botId)).filter((c) => c.allowed);
}

/**
 * Who can be mentioned in each group: the people brokk has a message from,
 * by their latest name. Not the owner.
 */
export async function peopleIn(
  q: Q,
  botId: string,
  chatIds: readonly string[],
): Promise<Map<string, LinePerson[]>> {
  const rows = await q<
    { chat_id: string; id: string; name: string | null; owner: boolean }[]
  >`
    select distinct on (e.chat_id, e.sender_id) e.chat_id, e.sender_id as id,
           trim(e.sender_name) as name, e.from_owner as owner
    from events e join bots b on b.user_id = e.account
    where b.id = ${botId} and e.integration = ${LINE_INTEGRATION}
      and e.chat_id = any(${chatIds as string[]}::text[])
      and e.chat_kind = 'group' and e.sender_id ~ '^u[0-9a-f]{32}$'
    order by e.chat_id, e.sender_id, (e.sender_name is null), e.seq desc`;
  const out = new Map<string, LinePerson[]>();
  for (const r of rows)
    if (r.name && !r.owner)
      out.set(r.chat_id, [
        ...(out.get(r.chat_id) ?? []),
        { id: r.id, name: r.name },
      ]);
  return out;
}

/** Replaces the list. Only chats of the bot's own user, or already on it. */
export async function putChats(
  q: Q,
  botId: string,
  input: unknown,
): Promise<void> {
  const { chatIds: ids, plainChatIds: plain = [] } = (input ?? {}) as {
    chatIds?: unknown;
    plainChatIds?: unknown;
  };
  if (
    !Array.isArray(ids) ||
    ids.length > CHATS_OFFERED ||
    ids.some((i) => typeof i !== "string")
  )
    throw new ServiceError("bad_input", "chatIds");
  const wanted = [...new Set(ids as string[])];
  if (!Array.isArray(plain) || plain.some((i) => !wanted.includes(i as string)))
    throw new ServiceError("bad_input", "plainChatIds");
  // Two saves at once would otherwise mix their lists.
  await q`select 1 from bots where id = ${botId} for update`;
  const known = await q<{ chat_id: string }[]>`
    select e.chat_id from events e join bots b on b.user_id = e.account
    where b.id = ${botId} and e.integration = ${LINE_INTEGRATION}
      and e.chat_id = any(${wanted}::text[])
    union
    select chat_id from bot_line_send_chats
    where bot_id = ${botId} and chat_id = any(${wanted}::text[])`;
  if (known.length !== wanted.length)
    throw new ServiceError("bad_input", "chatIds");
  await q`
    delete from bot_line_send_chats
    where bot_id = ${botId} and chat_id <> all(${wanted}::text[])`;
  await q`
    insert into bot_line_send_chats (bot_id, chat_id, allow_plain)
    select ${botId}, c, c = any(${plain as string[]}::text[])
    from unnest(${wanted}::text[]) c
    on conflict (bot_id, chat_id) do update set allow_plain = excluded.allow_plain`;
}

/** Undefined when the bot may not send to the chat. */
export async function maySend(
  q: Q,
  botId: string,
  chatId: string,
): Promise<{ allowPlain: boolean } | undefined> {
  const [row] = await q<{ allow_plain: boolean }[]>`
    select allow_plain from bot_line_send_chats
    where bot_id = ${botId} and chat_id = ${chatId}`;
  return row && { allowPlain: row.allow_plain };
}

export async function maySendAnywhere(q: Q, botId: string): Promise<boolean> {
  const rows = await q`
    select 1 from bot_line_send_chats where bot_id = ${botId} limit 1`;
  return rows.length > 0;
}

/** Remembers a sent message, so its synced copy is not taken for the owner's words. */
export async function recordSent(
  q: Q,
  account: string,
  messageId: string,
  botId: string,
): Promise<void> {
  await q`
    insert into line_sent_messages (account, external_id, bot_id)
    values (${account}, ${messageId}, ${botId})
    on conflict do nothing`;
}
