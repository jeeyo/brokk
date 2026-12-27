// Tools for owner conversations that ask for a change: timers, triggers,
// settings and hand-offs. Each checks its input, reads the current record for
// `before`, stores a `proposed` request with a card turn, and changes nothing
// else (addendum, "Rules inside the tools").

import { botUserId } from "../memory/pages.js";
import { CAPABILITIES } from "@brokk/integration-api";
import {
  BOT_INSTRUCTIONS_MAX,
  BOT_NAME_MAX,
  isBotName,
  botRow,
  grants as botGrants,
} from "../bots/store.js";
import { createRequest, type NewRequest } from "../requests/store.js";
import { checkTargetSetting } from "../requests/validate.js";
import { isUuid, type Q } from "../runs/sql.js";
import { DEFAULT_FILTER } from "../schedules/filter.js";
import {
  botTimers,
  botTriggers,
  checkTriggerIntegration,
  triggersOn,
  timerChanges,
  timerRow,
  timerValues,
  triggerChanges,
  triggerRow,
  triggerValues,
  valuesOfTimer,
  valuesOfTrigger,
} from "../schedules/store.js";
import {
  CHOICES_MAX,
  CHOICE_MAX_CHARS,
  OWNER_NAMES_MAX,
  OWNER_NAME_MAX_CHARS,
  WAKES_MAX,
  botWatches,
  mayWatch,
  valuesOfWatch,
  watchChanges,
  watchRow,
  watchValues,
} from "../watches/store.js";
import { watchAccess } from "../watches/access.js";
import { EVERY_MINUTES_MAX, watchTimings } from "../watches/timing.js";
import { capabilityFor } from "../watches/source.js";
import { INSTRUCTION_MAX, LABEL_MAX } from "../schedules/schedule.js";
import { ServiceError } from "../services.js";
import {
  ToolError,
  type JsonSchema,
  type ToolCall,
  type ToolDef,
  type ToolOutput,
} from "./types.js";

export const NOTHING_CHANGES =
  "Nothing changes until the owner confirms the card.";
/**
 * The note on a tool's answer when it made a card. The card is shown in the
 * chat with every change; the owner asked not to have it repeated in a
 * message after it.
 */
export const CARD_SHOWN =
  "The card is shown to the owner in the chat, with every change; nothing changes until they confirm it. Do not describe it in your reply. If you have nothing else to tell the owner, end with an empty reply.";
export const SETTING_NAMES = ["targetCalendar", "targetTaskList"] as const;

/** Runs a check from the schedule store; its ServiceError becomes a tool error. */
function checked<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ServiceError) {
      throw new ToolError(
        err.code === "not_found" ? "not_found" : "bad_input",
        err.field,
      );
    }
    throw err;
  }
}

async function relayConversation(
  q: Q,
  handoffRequestId: string | null,
): Promise<string | null> {
  if (!handoffRequestId) return null;
  const rows = await q<{ conversation_id: string | null }[]>`
    select conversation_id from requests where id = ${handoffRequestId}`;
  return rows[0]?.conversation_id ?? null;
}

/** How long trigger_create waits for an access card asked for in the same step. */
export const ACCESS_WAIT_MS = 2_000;

/**
 * Phase 9: a waiting access card of this bot that gives `capability` on the
 * integration. The model may ask for the access card and the trigger in
 * one step; OpenCode runs the two calls at once, so the card may commit a
 * moment after this check starts. Each query sees what has committed by
 * then, so it looks again for up to ACCESS_WAIT_MS.
 */
async function accessWaiting(
  call: ToolCall,
  integration: string,
  capability: "events" | "read" = "events",
  waitMs = ACCESS_WAIT_MS,
): Promise<boolean> {
  const until = Date.now() + waitMs;
  for (;;) {
    const rows = await call.q`
      select 1 from requests
      where bot_id = ${call.run.botId} and subject = 'grant' and state = 'proposed'
        and after ->> 'integration' = ${integration}
        and (after -> 'capabilities') ? ${capability}
      limit 1`;
    if (rows.length > 0) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Phase 9: a trigger filter's `chatNames` turned into chat ids: for each
 * name, the chat of the integration that has carried it (case does not
 * matter, so a renamed chat is still found) with the newest message; the
 * card shows its latest name for the owner to check. The bot learns only whether a
 * chat of that name exists; no message and no chat list.
 */
async function withChatNames(
  q: Q,
  botId: string,
  integration: string,
  filter: unknown,
): Promise<unknown> {
  if (!filter || typeof filter !== "object" || Array.isArray(filter))
    return filter;
  const { chatNames, ...rest } = filter as Record<string, unknown>;
  if (chatNames === undefined || chatNames === null) return rest;
  if (
    !Array.isArray(chatNames) ||
    chatNames.length === 0 ||
    chatNames.length > 20 ||
    chatNames.some((n) => typeof n !== "string" || n.trim() === "")
  ) {
    throw new ToolError("bad_input", "chatNames");
  }
  const ids = new Set<string>(
    Array.isArray(rest["chatIds"]) ? (rest["chatIds"] as string[]) : [],
  );
  for (const name of chatNames as string[]) {
    // Several chats with the name (an old group, say): the one with the
    // newest message is the one the owner means.
    // Phase 11: among the bot's user's chats only.
    const rows = await q<{ chat_id: string }[]>`
      select chat_id from events
      where integration = ${integration} and lower(chat_name) = lower(${name.trim()})
        and account = (select user_id from bots where id = ${botId})
      group by chat_id order by max(sent_at) desc limit 1`;
    const found = rows[0];
    if (!found) throw new ToolError("unknown_chat");
    ids.add(found.chat_id);
  }
  return { ...rest, chatIds: [...ids] };
}

async function propose(
  call: ToolCall,
  r: Omit<
    NewRequest,
    "botId" | "runId" | "conversationId" | "relayConversationId"
  >,
): Promise<ToolOutput> {
  const { run, ctx, q } = call;
  const requestId = await createRequest(
    q,
    {
      ...r,
      botId: run.botId,
      runId: run.runId,
      conversationId: run.conversationId,
      relayConversationId: await relayConversation(q, run.handoffRequestId),
    },
    ctx.config.requestExpiryDays,
    ctx.bus,
  );
  return { items: [{ requestId, state: "proposed" }], note: CARD_SHOWN };
}

const scheduleSchema = {
  type: "object",
  properties: {
    times: {
      type: "array",
      items: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
      minItems: 1,
      maxItems: 24,
      description: "24-hour HH:MM times in the platform time zone",
    },
    days: {
      type: ["array", "null"],
      items: {
        type: "string",
        enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
      },
      minItems: 1,
      description: "null for every day",
    },
  },
  required: ["times", "days"],
  additionalProperties: false,
};

const filterSchema = {
  type: "object",
  properties: {
    chatKind: {
      type: ["string", "null"],
      enum: ["group", "direct", "feed", null],
      description:
        "group: ignore one-to-one chats. direct: only one-to-one chats. feed: FreshRSS (its default). null: every kind",
    },
    chatIds: {
      type: ["array", "null"],
      items: { type: "string" },
      minItems: 1,
      maxItems: 50,
    },
    // Phase 9: chats by name; brokk finds their ids (the bot needs no read
    // access to set up a trigger for one chat).
    chatNames: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 200 },
      minItems: 1,
      maxItems: 20,
      description:
        'Names of chats to watch, as the owner calls them (for example ["Badminton"]). brokk finds their ids; use instead of chatIds when you do not know them.',
    },
    excludeChatIds: { type: ["array", "null"], items: { type: "string" } },
    fromOwner: { type: ["boolean", "null"] },
    mentionsOwner: { type: ["boolean", "null"] },
    kinds: { type: ["array", "null"], items: { type: "string" } },
  },
  additionalProperties: false,
};

const label = { type: "string", minLength: 1, maxLength: LABEL_MAX };
const instruction = {
  type: "string",
  minLength: 1,
  maxLength: INSTRUCTION_MAX,
};
const uuid = { type: "string", format: "uuid" };
const collect = { type: "integer", minimum: 0, maximum: 3600 };

function schema(
  properties: Record<string, unknown>,
  required: string[],
): JsonSchema {
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

async function ownTimer(call: ToolCall, id: unknown) {
  if (!isUuid(id)) throw new ToolError("bad_input", "timerId");
  const row = await timerRow(call.q, id);
  if (!row || row.bot_id !== call.run.botId) throw new ToolError("not_found");
  return row;
}

async function ownTrigger(call: ToolCall, id: unknown) {
  if (!isUuid(id)) throw new ToolError("bad_input", "triggerId");
  const row = await triggerRow(call.q, id);
  if (!row || row.bot_id !== call.run.botId) throw new ToolError("not_found");
  return row;
}

function nonEmpty(o: object, field: string): void {
  if (Object.keys(o).length === 0) throw new ToolError("bad_input", field);
}

export const schedulesList: ToolDef = {
  name: "schedules_list",
  description: "List this bot's timers, triggers and watches.",
  inputSchema: schema({}, []),
  async run(_args, { run, q }) {
    const [timers, triggers, watches] = await Promise.all([
      botTimers(q, run.botId),
      botTriggers(q, run.botId),
      botWatches(q, run.botId),
    ]);
    return {
      items: [
        ...timers.map((t) => ({
          kind: "timer",
          id: t.id,
          label: t.label,
          schedule: t.schedule,
          instruction: t.instruction,
          enabled: t.enabled,
          paused: t.paused_at !== null,
        })),
        ...triggers.map((t) => ({
          kind: "trigger",
          id: t.id,
          label: t.label,
          integration: t.integration,
          filter: t.filter,
          instruction: t.instruction,
          collectSeconds: t.collect_seconds,
          enabled: t.enabled,
          paused: t.paused_at !== null,
        })),
        ...watches.map((w) => ({
          kind: "watch",
          id: w.id,
          ...valuesOfWatch(w),
          paused: w.paused_at !== null,
        })),
      ],
    };
  },
};

export const timerCreate: ToolDef = {
  name: "timer_create",
  description:
    "Ask the owner to confirm a new timer: a run of this bot at set times. Nothing changes until the owner confirms the card.",
  inputSchema: schema({ label, schedule: scheduleSchema, instruction }, [
    "label",
    "schedule",
    "instruction",
  ]),
  async run(args, call) {
    const v = checked(() => timerValues(args));
    return propose(call, {
      subject: "timer",
      action: "create",
      targetId: null,
      targetVersion: null,
      before: null,
      after: { ...v },
    });
  },
};

export const timerEdit: ToolDef = {
  name: "timer_edit",
  description: "Ask the owner to confirm a change to one of this bot's timers.",
  inputSchema: schema(
    {
      timerId: uuid,
      label,
      schedule: scheduleSchema,
      instruction,
      enabled: { type: "boolean" },
    },
    ["timerId"],
  ),
  async run(args, call) {
    const row = await ownTimer(call, args["timerId"]);
    const changes = checked(() => timerChanges(args, "timerId"));
    nonEmpty(changes, "timerId");
    return propose(call, {
      subject: "timer",
      action: "edit",
      targetId: row.id,
      targetVersion: row.updated_at,
      before: { ...valuesOfTimer(row) },
      after: { ...changes },
    });
  },
};

export const timerDelete: ToolDef = {
  name: "timer_delete",
  description: "Ask the owner to confirm deleting one of this bot's timers.",
  inputSchema: schema({ timerId: uuid }, ["timerId"]),
  async run(args, call) {
    const row = await ownTimer(call, args["timerId"]);
    return propose(call, {
      subject: "timer",
      action: "delete",
      targetId: row.id,
      targetVersion: row.updated_at,
      before: { ...valuesOfTimer(row) },
      after: null,
    });
  },
};

export const triggerCreate: ToolDef = {
  name: "trigger_create",
  description:
    "Ask the owner to confirm a new trigger: a run of this bot when matching messages arrive. Not for LINE: LINE is read only when a timer runs or when you read it, so to follow LINE chats propose a watch or a timer. To watch particular chats, give filter.chatNames (the names the owner uses); unknown_chat means no chat has that name: ask the owner. Nothing changes until the owner confirms the card.",
  inputSchema: schema(
    {
      label,
      integration: { type: "string" },
      filter: filterSchema,
      instruction,
      collectSeconds: collect,
    },
    ["label", "integration", "filter", "instruction"],
  ),
  async run(args, call) {
    const integration =
      typeof args["integration"] === "string" ? args["integration"] : "";
    const named = (await withChatNames(
      call.q,
      call.run.botId,
      integration,
      args["filter"],
    )) as object | undefined;
    // Phase 10: a FreshRSS trigger watches feeds; LINE's default (group
    // chats, not the owner's own messages) would match no article.
    const defaults =
      integration === "freshrss"
        ? { ...DEFAULT_FILTER, chatKind: "feed", fromOwner: null }
        : DEFAULT_FILTER;
    const input = {
      ...args,
      filter: { ...defaults, ...(named ?? {}) },
    };
    const v = checked(() =>
      triggerValues(input, call.ctx.config.triggerCollectSeconds),
    );
    let waitsForAccess = false;
    if (!triggersOn(v.integration))
      throw new ToolError("bad_input", "integration");
    try {
      await checkTriggerIntegration(call.q, call.run.botId, v.integration);
    } catch {
      // Phase 9: an access card giving `events`, still waiting in this
      // bot's cards, is enough to propose; confirming checks again.
      if (!(await accessWaiting(call, v.integration)))
        throw new ToolError("bad_input", "integration");
      waitsForAccess = true;
    }
    const out = await propose(call, {
      subject: "trigger",
      action: "create",
      targetId: null,
      targetVersion: null,
      before: null,
      after: { ...v },
    });
    return waitsForAccess
      ? {
          ...out,
          note: `${CARD_SHOWN} The owner must confirm the access card before this one.`,
        }
      : out;
  },
};

export const triggerEdit: ToolDef = {
  name: "trigger_edit",
  description:
    "Ask the owner to confirm a change to one of this bot's triggers.",
  inputSchema: schema(
    {
      triggerId: uuid,
      label,
      filter: filterSchema,
      instruction,
      collectSeconds: collect,
      enabled: { type: "boolean" },
    },
    ["triggerId"],
  ),
  async run(args, call) {
    const row = await ownTrigger(call, args["triggerId"]);
    const edit =
      args["filter"] === undefined
        ? args
        : {
            ...args,
            filter: await withChatNames(
              call.q,
              call.run.botId,
              valuesOfTrigger(row).integration,
              args["filter"],
            ),
          };
    const changes = checked(() => triggerChanges(edit, "triggerId"));
    nonEmpty(changes, "triggerId");
    return propose(call, {
      subject: "trigger",
      action: "edit",
      targetId: row.id,
      targetVersion: row.updated_at,
      before: { ...valuesOfTrigger(row) },
      after: { ...changes },
    });
  },
};

export const triggerDelete: ToolDef = {
  name: "trigger_delete",
  description: "Ask the owner to confirm deleting one of this bot's triggers.",
  inputSchema: schema({ triggerId: uuid }, ["triggerId"]),
  async run(args, call) {
    const row = await ownTrigger(call, args["triggerId"]);
    return propose(call, {
      subject: "trigger",
      action: "delete",
      targetId: row.id,
      targetVersion: row.updated_at,
      before: { ...valuesOfTrigger(row) },
      after: null,
    });
  },
};

// --------------------------------------------------------------- Phase 13

const clockTime = { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" };

const watchProperties = {
  label,
  source: {
    type: "object",
    description:
      'What to look at, from the list of sources in your setup. kind "events": each new message or article; filter narrows it (every chat but the owner\'s own messages when left out). kind "read": the result of one read with a fixed input. A date or time in the input may move with the clock: "today", "today+7d", "now-6h".',
    properties: {
      kind: { type: "string", enum: ["events", "read"] },
      integration: { type: "string", minLength: 1, maxLength: 40 },
      filter: filterSchema,
      read: { type: "string", maxLength: 100 },
      input: { type: "object", additionalProperties: true },
    },
    required: ["kind", "integration"],
    additionalProperties: false,
  },
  choices: {
    type: "array",
    items: { type: "string", minLength: 1, maxLength: CHOICE_MAX_CHARS },
    minItems: 1,
    maxItems: CHOICES_MAX,
    description:
      'The kinds of item that start you, each a short name of 2 to 6 words with the owner\'s name in it: "invites Sam", "asks Sam a question".',
  },
  ownerNames: {
    type: "array",
    items: { type: "string", minLength: 1, maxLength: OWNER_NAME_MAX_CHARS },
    maxItems: OWNER_NAMES_MAX,
    description:
      "Every other name people call the owner, nicknames in any script included.",
  },
  sensitivity: {
    type: "string",
    enum: ["high", "normal", "low"],
    description:
      "high: rather tell me too often than miss one. normal: the default. low: only when very sure.",
  },
  instruction,
  everyMinutes: {
    type: "integer",
    minimum: 1,
    maximum: EVERY_MINUTES_MAX,
    description:
      "Minutes between checks. Leave it out for the integration's usual; it cannot be fewer than its fewestMinutes.",
  },
  hours: {
    type: ["object", "null"],
    description:
      "The daily hours to check in; null for all day and night. Leave it out for the integration's usual hours.",
    properties: { from: clockTime, to: clockTime },
    required: ["from", "to"],
    additionalProperties: false,
  },
  maxWakesPerDay: {
    type: "integer",
    minimum: 1,
    maximum: WAKES_MAX,
    description: "The most runs it may start in a day. Default 6.",
  },
};

/** A source from the tool's arguments: chat names become chat ids. */
async function namedSource(call: ToolCall, source: unknown): Promise<unknown> {
  if (!source || typeof source !== "object" || Array.isArray(source))
    return source;
  const s = source as Record<string, unknown>;
  if (s["kind"] !== "events" || s["filter"] === undefined) return source;
  return {
    ...s,
    filter:
      (await withChatNames(
        call.q,
        call.run.botId,
        String(s["integration"]),
        s["filter"],
      )) ?? {},
  };
}

/** Whether the bot holds what the source needs; false when its access card still waits. */
async function watchAllowed(
  call: ToolCall,
  source: Parameters<typeof mayWatch>[2],
): Promise<boolean> {
  if (await mayWatch(call.q, call.run.botId, source)) return true;
  if (await accessWaiting(call, source.integration, capabilityFor(source)))
    return false;
  throw new ToolError("not_granted");
}

const ACCESS_FIRST = `${CARD_SHOWN} The owner must confirm the access card before this one.`;

async function ownWatch(call: ToolCall, id: unknown) {
  if (!isUuid(id)) throw new ToolError("bad_input", "watchId");
  const row = await watchRow(call.q, id);
  if (!row || row.bot_id !== call.run.botId) throw new ToolError("not_found");
  return row;
}

export const watchCreate: ToolDef = {
  name: "watch_create",
  description:
    "Ask the owner to confirm a new watch: a small model keeps checking one source and starts a run of this bot only when an item is one of your choices. not_granted means you lack the capability on that integration: propose integration_access too. " +
    NOTHING_CHANGES,
  inputSchema: schema(watchProperties, [
    "label",
    "source",
    "choices",
    "instruction",
  ]),
  async run(args, call) {
    if (!watchAccess()) throw new ToolError("watches_off");
    const source = await namedSource(call, args["source"]);
    const timings = await watchTimings(call.q);
    const v = checked(() =>
      watchValues({ ...args, source }, call.ctx.config.timeZone, timings),
    );
    const allowed = await watchAllowed(call, v.source);
    const out = await propose(call, {
      subject: "watch",
      action: "create",
      targetId: null,
      targetVersion: null,
      before: null,
      after: { ...v },
    });
    return allowed ? out : { ...out, note: ACCESS_FIRST };
  },
};

export const watchEdit: ToolDef = {
  name: "watch_edit",
  description:
    "Ask the owner to confirm a change to one of this bot's watches. Give only what changes. A new source starts the watch afresh. " +
    NOTHING_CHANGES,
  inputSchema: schema(
    { watchId: uuid, ...watchProperties, enabled: { type: "boolean" } },
    ["watchId"],
  ),
  async run(args, call) {
    if (!watchAccess()) throw new ToolError("watches_off");
    const row = await ownWatch(call, args["watchId"]);
    const edit =
      args["source"] === undefined
        ? args
        : { ...args, source: await namedSource(call, args["source"]) };
    const changes = checked(() =>
      watchChanges(edit, call.ctx.config.timeZone, "watchId"),
    );
    nonEmpty(changes, "watchId");
    const allowed =
      !changes.source || (await watchAllowed(call, changes.source));
    const out = await propose(call, {
      subject: "watch",
      action: "edit",
      targetId: row.id,
      targetVersion: row.updated_at,
      before: { ...valuesOfWatch(row) },
      after: { ...changes },
    });
    return allowed ? out : { ...out, note: ACCESS_FIRST };
  },
};

export const watchDelete: ToolDef = {
  name: "watch_delete",
  description: "Ask the owner to confirm deleting one of this bot's watches.",
  inputSchema: schema({ watchId: uuid }, ["watchId"]),
  async run(args, call) {
    const row = await ownWatch(call, args["watchId"]);
    return propose(call, {
      subject: "watch",
      action: "delete",
      targetId: row.id,
      targetVersion: row.updated_at,
      before: { ...valuesOfWatch(row) },
      after: null,
    });
  },
};

export const settingChange: ToolDef = {
  name: "setting_change",
  description:
    "Ask the owner to confirm changing one of this bot's settings: targetCalendar or targetTaskList.",
  inputSchema: schema(
    {
      name: { type: "string", enum: [...SETTING_NAMES] },
      value: { type: ["string", "null"], maxLength: 200 },
    },
    ["name", "value"],
  ),
  async run(args, call) {
    for (const k of Object.keys(args))
      if (k !== "name" && k !== "value") throw new ToolError("bad_input", k);
    const name = args["name"];
    if (
      typeof name !== "string" ||
      !(SETTING_NAMES as readonly string[]).includes(name)
    ) {
      throw new ToolError("bad_input", "name");
    }
    const value = args["value"];
    if (
      value === undefined ||
      (value !== null && (typeof value !== "string" || value.length > 200))
    ) {
      throw new ToolError("bad_input", "value");
    }
    // Phase 5: a target must be one of brokk's writable collections of the
    // right kind (from list_collections), or null.
    await checkTargetSetting(
      call.ctx,
      (await botUserId(call.q, call.run.botId)) ?? "",
      name,
      value as string | null,
    );
    const rows = await call.q<
      { settings: Record<string, unknown>; updated_at: string }[]
    >`
      select settings, updated_at from bots where id = ${call.run.botId}`;
    const bot = rows[0];
    if (!bot) throw new ToolError("not_found");
    return propose(call, {
      subject: "setting",
      action: "change",
      targetId: call.run.botId,
      targetVersion: bot.updated_at,
      before: { name, value: bot.settings[name] ?? null },
      after: { name, value },
    });
  },
};

export const handoffRequest: ToolDef = {
  name: "handoff_request",
  description:
    "Ask the owner to confirm handing a task to another bot. Its result is posted to that bot's feed and shown in this conversation.",
  inputSchema: schema(
    {
      toBot: { type: "string", minLength: 1, maxLength: 40 },
      task: { type: "string", minLength: 1, maxLength: 2000 },
    },
    ["toBot", "task"],
  ),
  async run(args, call) {
    for (const k of Object.keys(args))
      if (k !== "toBot" && k !== "task") throw new ToolError("bad_input", k);
    const toBot = args["toBot"];
    const task = args["task"];
    if (typeof toBot !== "string" || toBot.length < 1 || toBot.length > 40)
      throw new ToolError("bad_input", "toBot");
    if (
      typeof task !== "string" ||
      task.trim().length < 1 ||
      task.length > 2000
    ) {
      throw new ToolError("bad_input", "task");
    }
    const rows = await call.q<
      { id: string; name: string }[]
    >`select id, name from bots where name = ${toBot}
      and user_id = (select user_id from bots where id = ${call.run.botId})`;
    const target = rows[0];
    if (!target) throw new ToolError("not_found");
    if (target.id === call.run.botId) throw new ToolError("bad_input", "toBot");
    return propose(call, {
      subject: "handoff",
      action: "handoff",
      targetId: target.id,
      targetVersion: null,
      before: null,
      after: { toBotId: target.id, toBotName: target.name, task },
    });
  },
};

// ---------------------------------------------------------------- Phase 9

/** Phase 9: tools a bot uses to change its own setup when the owner asks. */
export const instructionsChange: ToolDef = {
  name: "instructions_change",
  description:
    'Ask the owner to confirm new instructions for yourself. Use it whenever the owner asks you to change how you work, directly or as a lasting wish ("from now on ..."). Give the whole new text, keeping every part of the current instructions the owner did not ask to change. ' +
    NOTHING_CHANGES,
  inputSchema: schema(
    {
      instructions: {
        type: "string",
        minLength: 1,
        maxLength: BOT_INSTRUCTIONS_MAX,
      },
    },
    ["instructions"],
  ),
  async run(args, call) {
    for (const k of Object.keys(args))
      if (k !== "instructions") throw new ToolError("bad_input", k);
    const text = args["instructions"];
    if (
      typeof text !== "string" ||
      text.trim().length < 1 ||
      text.length > BOT_INSTRUCTIONS_MAX
    ) {
      throw new ToolError("bad_input", "instructions");
    }
    const bot = await botRow(call.q, call.run.botId);
    if (!bot) throw new ToolError("not_found");
    if (bot.instructions === text) throw new ToolError("no_change");
    return propose(call, {
      subject: "instructions",
      action: "change",
      targetId: bot.id,
      targetVersion: bot.updated_at,
      before: { instructions: bot.instructions },
      after: { instructions: text },
    });
  },
};

export const botRename: ToolDef = {
  name: "bot_rename",
  description:
    "Ask the owner to confirm a new name for yourself: 1 to 40 characters, starting with a letter or digit; letters in any language, digits, single spaces, - _ and . (no quotes). " +
    NOTHING_CHANGES,
  inputSchema: schema(
    { name: { type: "string", minLength: 1, maxLength: BOT_NAME_MAX } },
    ["name"],
  ),
  async run(args, call) {
    for (const k of Object.keys(args))
      if (k !== "name") throw new ToolError("bad_input", k);
    const name = args["name"];
    if (!isBotName(name)) throw new ToolError("bad_input", "name");
    const bot = await botRow(call.q, call.run.botId);
    if (!bot) throw new ToolError("not_found");
    if (bot.name === name) throw new ToolError("no_change");
    const taken = await call.q`select 1 from bots where name = ${name}
      and user_id = (select user_id from bots where id = ${call.run.botId})`;
    if (taken.length > 0) throw new ToolError("name_taken");
    return propose(call, {
      subject: "name",
      action: "change",
      targetId: bot.id,
      targetVersion: bot.updated_at,
      before: { name: bot.name },
      after: { name },
    });
  },
};

export const integrationAccess: ToolDef = {
  name: "integration_access",
  description:
    "Ask the owner to confirm what you may do with an integration: the full list of capabilities you should hold afterwards (an empty list removes your access). " +
    "read: read its data when you need it. events: be given its new messages in timer, trigger and watch runs (needed for triggers and for watches on messages). action: propose changes, each approved by the owner. use: a skill, which runs in your sandbox; needs_shell means the owner must first turn on Shell for you (About, Sandbox), so tell them. " +
    NOTHING_CHANGES,
  inputSchema: schema(
    {
      integration: { type: "string", minLength: 1, maxLength: 40 },
      capabilities: {
        type: "array",
        items: { type: "string", enum: [...CAPABILITIES, "use"] },
        maxItems: CAPABILITIES.length + 1,
      },
    },
    ["integration", "capabilities"],
  ),
  async run(args, call) {
    for (const k of Object.keys(args))
      if (k !== "integration" && k !== "capabilities")
        throw new ToolError("bad_input", k);
    const integration = args["integration"];
    const caps = args["capabilities"];
    if (
      typeof integration !== "string" ||
      !call.ctx.integrations().includes(integration)
    ) {
      throw new ToolError("not_found");
    }
    const offered = await call.q<
      { capabilities: string[]; requires_sandbox: boolean }[]
    >`
      select capabilities, requires_sandbox from integrations where name = ${integration}`;
    if (!offered[0]) throw new ToolError("not_found");
    if (
      !Array.isArray(caps) ||
      caps.some(
        (c) =>
          typeof c !== "string" ||
          !(offered[0] as { capabilities: string[] }).capabilities.includes(c),
      )
    ) {
      throw new ToolError("bad_input", "capabilities");
    }
    const wanted = [...new Set(caps as string[])].sort();
    if (wanted.length > 0 && offered[0].requires_sandbox) {
      const [b] = await call.q<{ tool_grants: string[] }[]>`
        select tool_grants from bots where id = ${call.run.botId}`;
      if (!b?.tool_grants.includes("shell")) throw new ToolError("needs_shell");
    }
    const current =
      (await botGrants(call.q, call.run.botId)).find(
        (g) => g.integration === integration,
      )?.capabilities ?? [];
    const had = [...current].sort();
    if (had.join(",") === wanted.join(",")) throw new ToolError("no_change");
    return propose(call, {
      subject: "grant",
      action: "change",
      targetId: call.run.botId,
      targetVersion: null,
      before: { integration, capabilities: had },
      after: { integration, capabilities: wanted },
    });
  },
};

export const REQUEST_TOOLS: readonly ToolDef[] = [
  schedulesList,
  timerCreate,
  timerEdit,
  timerDelete,
  triggerCreate,
  triggerEdit,
  triggerDelete,
  watchCreate,
  watchEdit,
  watchDelete,
  settingChange,
  handoffRequest,
  instructionsChange,
  botRename,
  integrationAccess,
];
