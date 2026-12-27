// Read tools, generated from the registry: `read_<integration>_<query>` for
// every JSON read brokk-core answers itself (Phase 3: LINE's three core
// reads; `fetch_image` waits for Phase 6). Each read is held to what is left
// of the run's message limit and writes a `run_reads` row for the stamp.
//
// Phase 5: also every JSON read an integration answers itself, called
// through the registry (the calendar server's five reads). These are not an
// event source: they do not count toward the message limit and write no
// `run_reads` row. Times in their results are given in the platform zone.
//
// The read tools run outside a database transaction: they call brokk-line
// (a check-in) or the calendar server, and a held transaction must not wait
// on the pool — with parallel tool calls it would hold every connection
// while waiting for one of them.

import { botUserId } from "../memory/pages.js";
import {
  CALDAV_DECLARATION,
  CALDAV_INTEGRATION,
  FRESHRSS_INTEGRATION,
  IntegrationError,
  LINE_INTEGRATION,
  type FieldSpecs,
  type ReadDescription,
} from "@brokk/integration-api";
import { localIso } from "../requests/dates.js";
import { caldavAccess, type CaldavAccess } from "../integrations/registry.js";
import { GrantError } from "../integrations/grants.js";
import {
  CHATS_ACTIVE,
  LINE_CORE_READS,
  MESSAGES_IN_CHAT,
  MESSAGES_IN_WINDOW,
  type LineMessage,
  type QueryResult,
} from "../integrations/line-queries.js";
import type { RunsContext } from "../runs/context.js";
import { articleItem } from "../integrations/freshrss-queries.js";
import { freshrssTools } from "./freshrss-read.js";
import { prometheusTools } from "./prometheus-read.js";
import { prometheusInstances } from "../integrations/prometheus.js";
import { READ_TOOL_PREFIX } from "../runs/origin.js";
import { now } from "../clock.js";
import { iso, num, type Q } from "../runs/sql.js";
import { quotedTime } from "../schedules/time.js";
import { ToolError, type JsonSchema, type ToolDef } from "./types.js";

const DESCRIPTIONS: Record<string, string> = {
  [CHATS_ACTIVE]:
    "List the LINE chats with messages sent since a time (and before `until`), newest first, with their message counts.",
  [MESSAGES_IN_CHAT]:
    "Read the newest messages of one LINE chat sent between `from` and `to`, in time order, up to `limit`.",
  [MESSAGES_IN_WINDOW]:
    "Read the newest messages across LINE chats sent between `from` and `to`, in time order, up to `limit`.",
};

const CALDAV_DESCRIPTIONS: Record<string, string> = {
  list_collections:
    "List the calendars and task lists on the calendar server: id, name, kind (events, tasks or both), whether brokk made it, and whether brokk can write it. Only brokk's own collections are writable.",
  events_between:
    "Read the calendar events from day `from` to day `to` (at most 62 days), optionally in one calendar (`collection`), sorted by start; recurring events are given once per instance.",
  busy_on_day:
    "Read when the owner is busy on one day, across every calendar brokk can read: timed events with their start and end, and all-day events.",
  open_tasks:
    "Read the open tasks (not completed or cancelled), optionally in one task list (`collection`), by due date, those without one last, up to `limit`.",
  get_item:
    "Read one calendar event or task by its `itemRef`, with its current values and version.",
};

const TIME_KEYS = new Set(["start", "end", "due", "from", "to"]);

/** The read's result with every instant written in the platform zone. */
export function inZone(v: unknown, tz: string): unknown {
  if (Array.isArray(v)) return v.map((x) => inZone(x, tz));
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        TIME_KEYS.has(k) &&
        typeof x === "string" &&
        /T\d{2}:\d{2}/.test(x) &&
        !Number.isNaN(Date.parse(x))
          ? localIso(new Date(x), tz)
          : inZone(x, tz),
      ]),
    );
  }
  return v;
}

function caldavTool(read: ReadDescription): ToolDef {
  return {
    name: readToolName(CALDAV_INTEGRATION, read.name),
    description:
      CALDAV_DESCRIPTIONS[read.name] ??
      `Read ${read.name} from the calendar server.`,
    inputSchema: schemaOf(read.input),
    readIntegration: CALDAV_INTEGRATION,
    outsideTransaction: true,
    async run(args, { ctx, run, q }) {
      // A test's own double, else the bot's user's calendar account.
      const caldav =
        (ctx as { caldav?: CaldavAccess }).caldav ??
        caldavAccess((await botUserId(q, run.botId)) ?? "");
      if (!caldav) throw new ToolError("integration_unavailable");
      let result: unknown;
      try {
        result = await caldav.read(read.name, args);
      } catch (err) {
        if (err instanceof IntegrationError && err.code === "not_found")
          throw new ToolError("not_found");
        mapError(err);
      }
      const r = inZone(result, ctx.config.timeZone) as Record<string, unknown>;
      const list =
        r && typeof r === "object"
          ? (r["collections"] ?? r["events"] ?? r["tasks"])
          : undefined;
      if (Array.isArray(list)) {
        return { items: list, note: `${list.length} entries.` };
      }
      if (r && typeof r === "object" && "item" in r)
        return { items: [r["item"]] };
      return { items: [r] };
    },
  };
}

export function readToolName(integration: string, read: string): string {
  return `${READ_TOOL_PREFIX}${integration}_${read}`;
}

/** JSON Schema for a read's declared fields. */
export function schemaOf(specs: FieldSpecs): JsonSchema {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, s] of Object.entries(specs)) {
    let p: Record<string, unknown>;
    switch (s.type) {
      case "integer":
        p = {
          type: "integer",
          minimum: 1,
          ...(s.max !== undefined ? { maximum: s.max } : {}),
        };
        break;
      case "boolean":
        p = { type: "boolean" };
        break;
      case "timestamp":
        p = {
          type: "string",
          format: "date-time",
          description: "ISO 8601 with offset",
        };
        break;
      case "date":
        p = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
        break;
      case "enum":
        p = { type: "string", enum: [...(s.values ?? [])] };
        break;
      default:
        p = {
          type: "string",
          ...(s.max !== undefined ? { maxLength: s.max } : {}),
        };
    }
    properties[name] = p;
    if (s.required) required.push(name);
  }
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

/** Distinct messages the run was given or fetched so far. */
export async function messagesUsed(q: Q, runId: string): Promise<number> {
  const rows = await q<{ n: string }[]>`
    select count(distinct s) as n from run_reads r, unnest(r.event_seqs) s where r.run_id = ${runId}`;
  return num(rows[0]?.n);
}

/** Distinct original-message seqs the run was given or fetched. */
export async function seenSeqs(q: Q, runId: string): Promise<number[]> {
  const rows = await q<{ s: string }[]>`
    select distinct s from run_reads r, unnest(r.event_seqs) s where r.run_id = ${runId}`;
  return rows.map((r) => num(r.s));
}

export function isLate(
  m: { sentAt: string; storedAt: string },
  lateMinutes: number,
): boolean {
  return (
    new Date(m.storedAt).getTime() - new Date(m.sentAt).getTime() >
    lateMinutes * 60_000
  );
}

/** A message as quoted data: the prompt's form. */
export function messageItem(
  m: LineMessage,
  tz: string,
  lateMinutes: number,
): Record<string, unknown> {
  // Phase 10: a FreshRSS article, as an excerpt (read_freshrss_article has the rest).
  if (m.kind === "article") return articleItem(m, tz);
  return {
    id: m.id,
    chat: m.chatName ?? m.chatId,
    chatId: m.chatId,
    chatKind: m.chatKind,
    sender: m.byBrokk ? "brokk" : (m.senderName ?? m.senderId),
    fromOwner: m.fromOwner && !m.byBrokk,
    ...(m.byBrokk ? { sentByBrokk: true } : {}),
    sentAt: quotedTime(new Date(m.sentAt), tz),
    kind: m.kind,
    text: m.text,
    ...(m.edited ? { edited: true } : {}),
    ...(m.unsent ? { unsent: true } : {}),
    ...(isLate(m, lateMinutes) ? { late: true } : {}),
  };
}

export async function writeRead(
  q: Q,
  r: {
    runId: string;
    integration: string;
    source: "batch" | "read";
    readName: string | null;
    from: string;
    to: string;
    messages: readonly { seq: number; chatId: string; late: boolean }[];
    leftOut: number;
  },
): Promise<void> {
  const seqs = [...new Set(r.messages.map((m) => m.seq))];
  const chats = [...new Set(r.messages.map((m) => m.chatId))];
  const late = [...new Set(r.messages.filter((m) => m.late).map((m) => m.seq))];
  await q`
    insert into run_reads (run_id, integration, source, read_name, window_from, window_to,
      event_seqs, chat_ids, late_seqs, left_out, created_at)
    values (${r.runId}, ${r.integration}, ${r.source}, ${r.readName},
      ${r.from}::timestamptz, ${r.to}::timestamptz, ${seqs}::bigint[], ${chats}::text[],
      ${late}::bigint[], ${r.leftOut}, ${iso(now())}::timestamptz)`;
  await q`
    update runs set message_count = (
      select count(distinct s) from run_reads x, unnest(x.event_seqs) s where x.run_id = ${r.runId})
    where id = ${r.runId}`;
}

function mapError(err: unknown): never {
  if (err instanceof ToolError) throw err;
  if (err instanceof GrantError) throw new ToolError("not_granted");
  if (err instanceof IntegrationError) {
    if (err.code === "bad_input") throw new ToolError("bad_input", err.field);
    if (err.code === "unavailable")
      throw new ToolError("integration_unavailable");
  }
  throw new ToolError("internal");
}

function lineTool(read: ReadDescription): ToolDef {
  const name = readToolName(LINE_INTEGRATION, read.name);
  return {
    name,
    description: DESCRIPTIONS[read.name] ?? `Read ${read.name} from LINE.`,
    inputSchema: schemaOf(read.input),
    readIntegration: LINE_INTEGRATION,
    outsideTransaction: true,
    async run(args, { run, ctx, q }) {
      const line = ctx.line;
      if (!line) throw new ToolError("integration_unavailable");
      const tz = ctx.config.timeZone;
      try {
        if (read.name === CHATS_ACTIVE) {
          const out = await line.chatsActive(run.botId, args);
          return {
            items: out.result.chats.map((c) => ({
              chatId: c.chatId,
              chat: c.chatName ?? c.chatId,
              chatKind: c.chatKind,
              messageCount: c.messageCount,
              lastSentAt: quotedTime(new Date(c.lastSentAt), tz),
            })),
          };
        }
        const requested =
          typeof args["limit"] === "number" ? args["limit"] : undefined;
        const left =
          ctx.config.messageLimit - (await messagesUsed(q, run.runId));
        if (left <= 0) throw new ToolError("message_limit");
        const limit =
          requested === undefined ? requested : Math.min(requested, left);
        const input = { ...args, ...(limit === undefined ? {} : { limit }) };
        const out: QueryResult<{ messages: LineMessage[]; omitted: number }> =
          read.name === MESSAGES_IN_CHAT
            ? await line.messagesInChat(run.botId, input)
            : await line.messagesInWindow(run.botId, input);
        const lowered =
          requested !== undefined && limit !== undefined && limit < requested;
        await writeRead(q, {
          runId: run.runId,
          integration: LINE_INTEGRATION,
          source: "read",
          readName: read.name,
          from: out.coverage.from,
          to: out.coverage.to,
          messages: out.result.messages.map((m) => ({
            seq: m.seq,
            chatId: m.chatId,
            late: isLate(m, ctx.config.lateArrivalMinutes),
          })),
          leftOut: lowered ? out.result.omitted : 0,
        });
        const items = out.result.messages.map((m) =>
          messageItem(m, tz, ctx.config.lateArrivalMinutes),
        );
        return {
          items,
          note:
            out.result.omitted > 0
              ? `${out.result.omitted} older messages in this range were not returned${
                  lowered ? " (the run's message limit)" : ""
                }.`
              : `${items.length} messages.`,
        };
      } catch (err) {
        mapError(err);
      }
    },
  };
}

/** The read tools offered for the integrations switched on in this process. */
export function readTools(ctx: Pick<RunsContext, "integrations">): ToolDef[] {
  const out: ToolDef[] = [];
  if (ctx.integrations().includes(LINE_INTEGRATION)) {
    for (const read of LINE_CORE_READS)
      if (read.output === "json") out.push(lineTool(read));
  }
  if (ctx.integrations().includes(CALDAV_INTEGRATION)) {
    for (const read of CALDAV_DECLARATION.reads)
      if (read.output === "json") out.push(caldavTool(read));
  }
  if (ctx.integrations().includes(FRESHRSS_INTEGRATION))
    out.push(...freshrssTools());
  // Phase 12: each Prometheus instance's reads.
  out.push(...prometheusTools(prometheusInstances(), ctx.integrations()));
  return out;
}
