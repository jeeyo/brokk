// The services the Phase 3 routes call (services.ts), over the database.

import * as bots from "../bots/store.js";
import * as lineSend from "../integrations/line-send.js";
import { botRegistry, createRegistryService } from "../bot-registry/service.js";
import { createMemoryService } from "../memory/service.js";
import { createProposalService } from "../requests/proposal-service.js";
import { now } from "../clock.js";
import { buildStamp, stampView } from "../outputs/coverage-stamp.js";
import {
  deleteAlert,
  deleteConversation,
  deleteFeedPost,
} from "../outputs/delete.js";
import {
  listAlerts,
  listFeed,
  markAlertRead,
  wrongView,
} from "../outputs/feed.js";
import {
  confirmRequest,
  dismissRequest,
  retryRequest,
} from "../requests/confirm.js";
import {
  beforeTime,
  card,
  cardsFor,
  clampLimit,
  listCards,
} from "../requests/store.js";
import type { RequestRow } from "../requests/confirm-card.js";
import * as sched from "../schedules/store.js";
import * as watch from "../watches/store.js";
import { watchTimings } from "../watches/timing.js";
import {
  ServiceError,
  type BotService,
  type BotSummary,
  type BotView,
  type CardView,
  type ConversationService,
  type ConversationSummary,
  type Coverage,
  type OutputService,
  type PushService,
  type SandboxService,
  type QueueView,
  type RequestService,
  type RunEvent,
  type RunFilter,
  type RunReadView,
  type RunService,
  type RunStatus,
  type RunSummary,
  type RunView,
  type ScheduleService,
  type Services,
  type TurnView,
  type WrongMarkView,
} from "../services.js";
import { loadMessages } from "./batch.js";
import type { RunsContext } from "./context.js";
import {
  activeOwnerRun,
  cancelRun,
  queueOwnerRun,
  type RunRow,
} from "./queue.js";
import {
  elapsedSince,
  iso,
  isoOrNull,
  isUuid,
  num,
  numOrNull,
  type Q,
} from "./sql.js";
import { latestCheckpoint } from "./conversation.js";
import { addTurn } from "./turns.js";
import { ownerOf } from "../http/ownership.js";
import { disabledPushService } from "../push/service.js";
import { createViewService, runViews, viewsByIds } from "../views/store.js";
import { createSandboxService } from "../sandbox/service.js";
import { SANDBOX_GRANTS, shellOffered } from "../sandbox/state.js";
import { claimForGrants, removeForBot } from "../sandbox/volumes.js";

export interface ServiceDeps extends RunsContext {
  /** Phase 6: the push service; a switched-off one when `push` is off. */
  pushService?: PushService;
  /** Phase 7: the sandbox service; a switched-off one when `sandbox` is off. */
  sandboxService?: SandboxService;
  /** Tells the worker a run was queued. */
  poke?: () => void;
}

const FINAL: readonly RunStatus[] = [
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
];
const TITLE_MAX = 60;
const TURN_MAX = 20_000;
const NOTE_MAX = 1_000;

function id(v: string): string {
  if (!isUuid(v)) throw new ServiceError("not_found");
  return v;
}

function body(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ServiceError("bad_input");
  return input as Record<string, unknown>;
}

// ---------------------------------------------------------------- bots

/** Phase 9: the first turn of a bot made without instructions. */
export const NEW_BOT_LINE =
  "Tell me what you want me to do, when, and which integrations I can read. I'll set myself up from what you say, and show each change on a card for you to confirm.";

const LINE_MAX = 120;

/** Phase 9: a turn as one short line for the Bots list. */
export function turnLine(role: TurnView["role"], text: string | null): string {
  if (role === "card") return "A card to confirm";
  if (role === "view") return "A view";
  const first = (text ?? "").split("\n").find((l) => l.trim() !== "") ?? "";
  const plain = first.replace(/[#*_`>]/g, "").trim();
  return plain.length > LINE_MAX ? `${plain.slice(0, LINE_MAX - 1)}…` : plain;
}

function botService(d: ServiceDeps): BotService {
  const tz = d.config.timeZone;
  const view = async (botId: string): Promise<BotView> => {
    const r = await bots.botRow(d.sql, botId);
    if (!r) throw new ServiceError("not_found");
    const [grants, timers, triggers, watches, conv] = await Promise.all([
      bots.grants(d.sql, r.id),
      sched.botTimers(d.sql, r.id),
      sched.botTriggers(d.sql, r.id),
      watch.botWatches(d.sql, r.id),
      d.sql<
        { id: string }[]
      >`select id from conversations where bot_id = ${r.id}`,
    ]);
    if (!conv[0]) throw new ServiceError("internal");
    return {
      id: r.id,
      name: r.name,
      conversationId: conv[0].id,
      instructions: r.instructions,
      instructionsEdited: r.instructions_edited,
      offeredInstructions: {
        offered: r.offered_instructions !== null,
        version: r.offered_instructions_version,
      },
      settings: bots.settingsOf(r),
      grants,
      toolGrants: r.tool_grants,
      muted: r.muted,
      timers: timers.map((t) => sched.timerView(t, tz)),
      triggers: await sched.triggerViews(d.sql, triggers),
      watches: await watch.watchViews(d.sql, watches, d.config.timeZone),
      registry: await botRegistry(d.sql, r),
      createdAt: isoOrNull(r.created_at) as string,
      updatedAt: isoOrNull(r.updated_at) as string,
    };
  };
  return {
    async list(userId: string): Promise<BotSummary[]> {
      const rows = await d.sql<
        {
          id: string;
          name: string;
          conversation_id: string;
          timers: string;
          triggers: string;
          paused: boolean;
          muted: boolean;
          activity: BotSummary["activity"];
          last_run_at: string | null;
          turn_role: TurnView["role"] | null;
          turn_text: string | null;
          turn_at: string | null;
          unread: string;
          waiting_cards: string;
          update_available: number | null;
        }[]
      >`
        select b.id, b.name, b.muted, c.id as conversation_id,
          (select case when bool_or(r.status <> 'queued') then 'working'
              when count(*) > 0 then 'queued' end
            from runs r where r.bot_id = b.id
              and r.status in ('queued', 'running', 'waiting_sandbox')) as activity,
          (select count(*) from timers t where t.bot_id = b.id) as timers,
          (select count(*) from triggers t where t.bot_id = b.id) as triggers,
          (exists (select 1 from timers t where t.bot_id = b.id and t.paused_at is not null)
            or exists (select 1 from triggers t where t.bot_id = b.id and t.paused_at is not null)
            or exists (select 1 from watches w where w.bot_id = b.id and w.paused_at is not null)) as paused,
          (select max(coalesce(r.started_at, r.queued_at)) from runs r where r.bot_id = b.id) as last_run_at,
          lt.role as turn_role, left(lt.text, 400) as turn_text, lt.created_at as turn_at,
          (select count(*) from conversation_turns t
            where t.conversation_id = c.id and t.seq > c.read_seq and t.role <> 'owner') as unread,
          (select count(*) from requests q where q.bot_id = b.id and q.state = 'proposed') as waiting_cards,
          (select max(v.number) from registry_versions v
            join registry_bots rb on rb.id = v.registry_bot_id
            where v.registry_bot_id = b.registry_bot_id and rb.status = 'listed'
              and v.removed_at is null and not v.deprecated
              and v.number > coalesce(b.registry_version, 0)
              and v.number > coalesce(b.registry_dismissed, 0)) as update_available
        from bots b join conversations c on c.bot_id = b.id
          left join lateral (
            select role, text, created_at from conversation_turns
            where conversation_id = c.id order by seq desc limit 1
          ) lt on true
        where b.user_id = ${userId}
        order by coalesce(lt.created_at, b.created_at) desc, b.name`;
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        conversationId: r.conversation_id,
        lastTurn:
          r.turn_role === null
            ? null
            : {
                role: r.turn_role,
                line: turnLine(r.turn_role, r.turn_text),
                at: isoOrNull(r.turn_at) as string,
              },
        unread: num(r.unread),
        waitingCards: num(r.waiting_cards),
        timers: num(r.timers),
        triggers: num(r.triggers),
        paused: r.paused,
        muted: r.muted,
        activity: r.activity,
        lastRunAt: isoOrNull(r.last_run_at),
        updateAvailable: r.update_available,
      }));
    },
    async create(input, userId) {
      const b = body(input);
      for (const k of Object.keys(b))
        if (k !== "name" && k !== "instructions")
          throw new ServiceError("bad_input", k);
      const instructions = bots.checkInstructions(b["instructions"] ?? "");
      const botId = await d.sql.begin(async (tx) => {
        const newId = await bots.insertBot(tx, {
          name: bots.checkName(b["name"]),
          instructions,
          userId,
        });
        // Phase 9: a bot made without instructions opens its conversation
        // by asking for them.
        if (instructions.trim() === "") {
          const conv = await tx<
            { id: string }[]
          >`select id from conversations where bot_id = ${newId}`;
          if (conv[0])
            await addTurn(tx, conv[0].id, { role: "mark", text: NEW_BOT_LINE });
        }
        return newId;
      });
      return view(botId);
    },
    get: (botId) => view(id(botId)),
    async update(botId, input) {
      const b = body(input);
      const allowed = [
        "name",
        "instructions",
        "settings",
        "toolGrants",
        "muted",
      ];
      const keys = Object.keys(b);
      for (const k of keys)
        if (!allowed.includes(k)) throw new ServiceError("bad_input", k);
      const muted = b["muted"];
      if (muted !== undefined && typeof muted !== "boolean")
        throw new ServiceError("bad_input", "muted");
      if (muted !== undefined) await bots.setMuted(d.sql, id(botId), muted);
      if (muted !== undefined && keys.length === 1) return view(botId);
      await bots.updateBot(d.sql, id(botId), {
        ...(b["name"] !== undefined ? { name: bots.checkName(b["name"]) } : {}),
        ...(b["instructions"] !== undefined
          ? { instructions: bots.checkInstructions(b["instructions"]) }
          : {}),
        ...(b["settings"] !== undefined
          ? { settings: bots.checkSettings(b["settings"]) }
          : {}),
        ...(b["toolGrants"] !== undefined
          ? {
              toolGrants: bots.checkToolGrants(
                b["toolGrants"],
                d.sandbox ? SANDBOX_GRANTS : [],
              ),
            }
          : {}),
      });
      // Phase 7: a bot that now holds browser or shell gets its row and claim.
      if (d.sandbox && b["toolGrants"] !== undefined) {
        await claimForGrants(
          d.sandbox,
          botId,
          (await bots.botRow(d.sql, botId))?.tool_grants ?? [],
        );
      }
      return view(botId);
    },
    async remove(botId) {
      const bid = id(botId);
      if (!(await bots.botRow(d.sql, bid))) throw new ServiceError("not_found");
      // Phase 7: stop the sandbox and delete the claim before the rows.
      if (d.sandbox) await removeForBot(d.sandbox, bid);
      else
        await d.sql`
          update sandboxes set claim_state = 'deleting'
          where bot_id = ${bid} and claim_state = 'present'`;
      await bots.deleteBot(d.sql, bid);
    },
    async applyDefault(botId) {
      await bots.applyDefault(d.sql, id(botId));
      return view(botId);
    },
    putGrant: (botId, integration, input) =>
      d.sql.begin((tx) => bots.putGrant(tx, id(botId), integration, input)),
    removeGrant: (botId, integration) =>
      bots.removeGrant(d.sql, id(botId), integration),
    async lineChats(botId) {
      if (!d.integrations().includes("line"))
        throw new ServiceError("not_found");
      return lineSend.chatChoices(d.sql, id(botId));
    },
    async putLineChats(botId, input) {
      if (!d.integrations().includes("line"))
        throw new ServiceError("not_found");
      await d.sql.begin((tx) => lineSend.putChats(tx, id(botId), input));
      return lineSend.chatChoices(d.sql, id(botId));
    },
  };
}

// ---------------------------------------------------------------- schedules

function scheduleService(d: ServiceDeps): ScheduleService {
  const tz = d.config.timeZone;
  const needBot = async (q: Q, botId: string) => {
    if (!(await bots.botRow(q, id(botId)))) throw new ServiceError("not_found");
  };
  const timer = async (q: Q, timerId: string) => {
    const r = await sched.timerRow(q, id(timerId));
    if (!r) throw new ServiceError("not_found");
    return sched.timerView(r, tz);
  };
  const trigger = async (q: Q, triggerId: string) => {
    const r = await sched.triggerRow(q, id(triggerId));
    if (!r) throw new ServiceError("not_found");
    const [v] = await sched.triggerViews(q, [r]);
    if (!v) throw new ServiceError("internal");
    return v;
  };
  const watchView = async (q: Q, watchId: string) => {
    const r = await watch.watchRow(q, id(watchId));
    const [v] = r ? await watch.watchViews(q, [r], tz) : [];
    if (!v) throw new ServiceError("not_found");
    return v;
  };
  return {
    async listTimers(botId) {
      await needBot(d.sql, botId);
      return (await sched.botTimers(d.sql, botId)).map((t) =>
        sched.timerView(t, tz),
      );
    },
    createTimer: (botId, input) =>
      d.sql.begin(async (tx) => {
        await needBot(tx, botId);
        return timer(
          tx,
          await sched.insertTimer(tx, botId, sched.timerValues(input)),
        );
      }),
    updateTimer: (timerId, input) =>
      d.sql.begin(async (tx) => {
        await sched.updateTimerRow(tx, id(timerId), sched.timerChanges(input));
        return timer(tx, timerId);
      }),
    async removeTimer(timerId) {
      const rows =
        await d.sql`delete from timers where id = ${id(timerId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },
    async resumeTimer(timerId) {
      await sched.resumeTimerRow(d.sql, id(timerId));
      return timer(d.sql, timerId);
    },
    async listTriggers(botId) {
      await needBot(d.sql, botId);
      return sched.triggerViews(d.sql, await sched.botTriggers(d.sql, botId));
    },
    createTrigger: (botId, input) =>
      d.sql.begin(async (tx) => {
        await needBot(tx, botId);
        const v = sched.triggerValues(input, d.config.triggerCollectSeconds);
        return trigger(tx, await sched.insertTrigger(tx, botId, v));
      }),
    updateTrigger: (triggerId, input) =>
      d.sql.begin(async (tx) => {
        await sched.updateTriggerRow(
          tx,
          id(triggerId),
          sched.triggerChanges(input),
        );
        return trigger(tx, triggerId);
      }),
    async removeTrigger(triggerId) {
      const rows =
        await d.sql`delete from triggers where id = ${id(triggerId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },
    resumeTrigger: (triggerId) =>
      d.sql.begin(async (tx) => {
        await sched.resumeTriggerRow(tx, id(triggerId));
        return trigger(tx, triggerId);
      }),

    async listWatches(botId) {
      await needBot(d.sql, botId);
      return watch.watchViews(d.sql, await watch.botWatches(d.sql, botId), tz);
    },
    createWatch: (botId, input) =>
      d.sql.begin(async (tx) => {
        await needBot(tx, botId);
        const v = watch.watchValues(input, tz, await watchTimings(tx));
        if (!(await watch.mayWatch(tx, botId, v.source)))
          throw new ServiceError("bad_input", "source.integration");
        return watchView(tx, await watch.insertWatch(tx, botId, v));
      }),
    updateWatch: (watchId, input) =>
      d.sql.begin(async (tx) => {
        await watch.updateWatchRow(
          tx,
          id(watchId),
          watch.watchChanges(input, tz),
        );
        return watchView(tx, watchId);
      }),
    async removeWatch(watchId) {
      const rows =
        await d.sql`delete from watches where id = ${id(watchId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },
    resumeWatch: (watchId) =>
      d.sql.begin(async (tx) => {
        await watch.resumeWatchRow(tx, id(watchId));
        return watchView(tx, watchId);
      }),
  };
}

// ---------------------------------------------------------------- conversations

interface ConversationRow {
  id: string;
  bot_id: string;
  title: string | null;
  created_at: string;
  last_turn_at: string | null;
  read_seq: number;
}

/** Phase 9: the `mark` turn written when the owner starts fresh. */
/** Files one message may carry. */
export const ATTACHMENTS_MAX = 10;

function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The line a message with attachments ends with, for the bot: which files
 * and where. How to work on a kind of file belongs in a skill's SKILL.md.
 */
export function attachmentNote(
  files: readonly { name: string; size: number }[],
  shell: boolean,
): string {
  const list = files
    .map((f) => `uploads/${f.name} (${sizeText(f.size)})`)
    .join(", ");
  return `\n\n[Attached: ${list}. ${shell ? "In your sandbox's files directory; read them with shell_run." : "You have no tool that can open them."}]`;
}

export const FRESH_LINE =
  "Started fresh: the bot is not given the turns above as history. They stay here and in conversation.md.";

function conversationSummary(r: ConversationRow): ConversationSummary {
  return {
    id: r.id,
    botId: r.bot_id,
    title: r.title,
    createdAt: isoOrNull(r.created_at) as string,
    lastTurnAt: isoOrNull(r.last_turn_at),
  };
}

function conversationService(d: ServiceDeps): ConversationService {
  const row = async (q: Q, convId: string) => {
    const rows = await q<
      ConversationRow[]
    >`select * from conversations where id = ${id(convId)}`;
    if (!rows[0]) throw new ServiceError("not_found");
    return rows[0];
  };
  return {
    async list(botId, page) {
      const before = await beforeTime(d.sql, "conversations", page.before);
      const rows = await d.sql<ConversationRow[]>`
        select * from conversations where bot_id = ${id(botId)}
          and (${before}::timestamptz is null or created_at < ${before}::timestamptz)
        order by coalesce(last_turn_at, created_at) desc limit ${clampLimit(page.limit)}`;
      return rows.map(conversationSummary);
    },
    async create(botId) {
      // Phase 9: a bot has one conversation, made with it.
      const rows = await d.sql<ConversationRow[]>`
        select * from conversations where bot_id = ${id(botId)}`;
      if (!rows[0]) throw new ServiceError("not_found");
      return conversationSummary(rows[0]);
    },
    async get(convId, page) {
      const c = await row(d.sql, convId);
      const tz = d.config.timeZone;
      const limit = clampLimit(page.limit, 100);
      const beforeSeq = page.beforeSeq ?? null;
      const turns = (
        await d.sql<
          {
            id: string;
            seq: number;
            role: TurnView["role"];
            text: string | null;
            request_id: string | null;
            run_id: string | null;
            view_id: string | null;
            created_at: string;
            feed_post_id: string | null;
            alert_id: string | null;
            post_coverage: Coverage | null;
            alert_title: string | null;
            draft_reply: string | null;
            origin: RunSummary["origin"] | null;
            took_ms: number | null;
          }[]
        >`
          select t.id, t.seq, t.role, t.text, t.request_id, t.run_id, t.view_id, t.created_at,
            t.feed_post_id, t.alert_id, coalesce(p.coverage, a.coverage) as post_coverage,
            a.title as alert_title, a.draft_reply, r.origin,
            (extract(epoch from r.ended_at - r.queued_at) * 1000)::float8 as took_ms
          from conversation_turns t
            left join feed_posts p on p.id = t.feed_post_id
            left join alerts a on a.id = t.alert_id
            left join runs r on r.id = t.run_id
          where t.conversation_id = ${c.id} and (${beforeSeq}::int is null or t.seq < ${beforeSeq}::int)
          order by t.seq desc limit ${limit}`
      ).reverse();
      const requestIds = turns.flatMap((t) =>
        t.role === "card" && t.request_id ? [t.request_id] : [],
      );
      const requestRows = requestIds.length
        ? await d.sql<
            RequestRow[]
          >`select * from requests where id = any(${requestIds}::uuid[])`
        : [];
      const cards: Record<string, CardView> = {};
      for (const cv of await cardsFor(d.sql, requestRows, d.config.timeZone))
        cards[cv.requestId] = cv;
      const views = await viewsByIds(
        d.sql,
        turns.flatMap((t) =>
          t.role === "view" && t.view_id ? [t.view_id] : [],
        ),
      );
      const waiting = await d.sql<{ n: string }[]>`
        select count(*) as n from runs where conversation_id = ${c.id} and origin = 'owner'
          and status in ('queued', 'running', 'waiting_sandbox')`;
      const last = await d.sql<{ failure: string | null }[]>`
        select failure from runs where conversation_id = ${c.id} and origin = 'owner'
        order by queued_at desc limit 1`;
      const bot = await d.sql<
        { name: string }[]
      >`select name from bots where id = ${c.bot_id}`;
      const fresh = await latestCheckpoint(d.sql, c.id);
      return {
        conversation: {
          ...conversationSummary(c),
          waiting: num(waiting[0]?.n),
          offerNew: last[0]?.failure === "checkpoint_failed",
          botName: bot[0]?.name ?? "",
          readSeq: c.read_seq,
          freshFromSeq: fresh && fresh.text === "" ? fresh.through_seq : 0,
        },
        turns: turns.map((t) => ({
          id: t.id,
          seq: t.seq,
          role: t.role,
          text: t.text,
          requestId: t.request_id,
          runId: t.run_id,
          viewId: t.view_id,
          post:
            (t.feed_post_id ?? t.alert_id) && t.post_coverage
              ? {
                  kind: t.alert_id ? ("alert" as const) : ("feed" as const),
                  id: (t.alert_id ?? t.feed_post_id) as string,
                  title: t.alert_title,
                  stamp: stampView(t.post_coverage, tz, d.config.messageLimit),
                  draftReply: t.draft_reply,
                  origin: t.origin,
                }
              : null,
          tookMs:
            t.role === "bot" && t.took_ms !== null
              ? Math.max(0, Math.round(t.took_ms))
              : null,
          createdAt: isoOrNull(t.created_at) as string,
        })),
        cards,
        views,
      };
    },
    async rename(convId, input) {
      const b = body(input);
      const title = b["title"];
      if (
        typeof title !== "string" ||
        title.trim().length < 1 ||
        title.length > TITLE_MAX
      ) {
        throw new ServiceError("bad_input", "title");
      }
      const rows = await d.sql<ConversationRow[]>`
        update conversations set title = ${title.trim()} where id = ${id(convId)} returning *`;
      if (!rows[0]) throw new ServiceError("not_found");
      return conversationSummary(rows[0]);
    },
    async remove(convId) {
      // Phase 9: the bot keeps a conversation; it starts empty.
      const c = await row(d.sql, convId);
      await deleteConversation(d.sql, c.id);
      await d.sql`
        insert into conversations (bot_id, created_at) values (${c.bot_id}, ${iso(now())}::timestamptz)
        on conflict (bot_id) do nothing`;
    },
    async startFresh(convId) {
      return d.sql.begin(async (tx) => {
        const c = await row(tx, convId);
        const busy = await tx<{ n: string }[]>`
          select count(*) as n from runs where conversation_id = ${c.id} and origin = 'owner'
            and status in ('queued', 'running', 'waiting_sandbox')`;
        if (num(busy[0]?.n) > 0) throw new ServiceError("busy");
        const turn = await addTurn(tx, c.id, {
          role: "mark",
          text: FRESH_LINE,
        });
        if (!turn) throw new ServiceError("not_found");
        // An empty checkpoint: the bot is given no turn up to here.
        await tx`
          insert into conversation_checkpoints (conversation_id, through_seq, text, created_at)
          values (${c.id}, ${turn.seq}, '', ${iso(now())}::timestamptz)`;
        await tx`update conversations set read_seq = ${turn.seq} where id = ${c.id}`;
        return conversationSummary(await row(tx, c.id));
      });
    },
    async markRead(convId) {
      const rows = await d.sql`
        update conversations c set read_seq = greatest(c.read_seq, coalesce(
          (select max(seq) from conversation_turns t where t.conversation_id = c.id), 0))
        where id = ${id(convId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },
    async addTurn(convId, input) {
      const b = body(input);
      for (const k of Object.keys(b))
        if (k !== "text" && k !== "attachments")
          throw new ServiceError("bad_input", k);
      const attachments = b["attachments"] ?? [];
      if (
        !Array.isArray(attachments) ||
        attachments.length > ATTACHMENTS_MAX ||
        !attachments.every((a) => typeof a === "string" && isUuid(a))
      )
        throw new ServiceError("bad_input", "attachments");
      const text = b["text"];
      if (
        typeof text !== "string" ||
        text.trim().length < 1 ||
        text.length > TURN_MAX
      ) {
        throw new ServiceError("bad_input", "text");
      }
      const out = await d.sql.begin(async (tx) => {
        const c = await row(tx, convId);
        const files = attachments.length
          ? await tx<{ name: string; size: number }[]>`
              select name, size from bot_files
              where bot_id = ${c.bot_id} and id = any(${attachments as string[]}::uuid[])
              order by created_at`
          : [];
        if (files.length !== attachments.length)
          throw new ServiceError("bad_input", "attachments");
        const turn = await addTurn(tx, c.id, {
          role: "owner",
          text: files.length
            ? `${text}${attachmentNote(files, shellOffered(d.sandbox?.config))}`
            : text,
        });
        if (!turn) throw new ServiceError("not_found");
        // addTurn locked the conversation, and the worker takes the same
        // lock to end an owner run: the run is active here, and then the
        // worker sees this turn, or it has ended.
        const active = await activeOwnerRun(tx, c.id);
        // A run being stopped takes no more messages.
        if (active && d.bus.stopRequested(active.id))
          throw new ServiceError("busy");
        const runId =
          active?.id ??
          (await queueOwnerRun(tx, {
            botId: c.bot_id,
            conversationId: c.id,
            turnId: turn.id,
          }));
        await tx`update conversations set read_seq = ${turn.seq} where id = ${c.id}`;
        if (c.title === null) {
          await tx`update conversations set title = ${text.trim().slice(0, TITLE_MAX)} where id = ${c.id}`;
        }
        return { turnId: turn.id, runId, steered: active !== undefined };
      });
      if (out.steered) {
        d.bus.steer(out.runId);
        return out;
      }
      d.bus.emit(out.runId, { type: "status", status: "queued" });
      d.poke?.();
      return out;
    },
  };
}

// ---------------------------------------------------------------- runs

interface RunListRow extends RunRow {
  bot_name: string;
}

function runSummary(r: RunListRow): RunSummary {
  return {
    id: r.id,
    botId: r.bot_id,
    botName: r.bot_name,
    origin: r.origin,
    status: r.status,
    failure: r.failure,
    timerId: r.timer_id,
    triggerId: r.trigger_id,
    watchId: r.watch_id,
    conversationId: r.conversation_id,
    queuedAt: isoOrNull(r.queued_at) as string,
    startedAt: isoOrNull(r.started_at),
    endedAt: isoOrNull(r.ended_at),
    messageCount: r.message_count,
    toolCalls: r.tool_calls,
    waitingSince: isoOrNull(r.waiting_since),
    sandboxWaits: r.sandbox_waits,
  };
}

function runService(d: ServiceDeps): RunService {
  const tz = d.config.timeZone;
  const listRow = async (runId: string): Promise<RunListRow> => {
    const rows = await d.sql<RunListRow[]>`
      select r.*, b.name as bot_name from runs r join bots b on b.id = r.bot_id where r.id = ${id(runId)}`;
    if (!rows[0]) throw new ServiceError("not_found");
    return rows[0];
  };
  return {
    async list(f: RunFilter) {
      const before = await beforeTime(d.sql, "runs", f.before);
      const rows = await d.sql<RunListRow[]>`
        select r.*, b.name as bot_name from runs r join bots b on b.id = r.bot_id
        where (${f.botId ?? null}::uuid is null or r.bot_id = ${f.botId ?? null}::uuid)
          and (${f.userId ?? null}::uuid is null or b.user_id = ${f.userId ?? null}::uuid)
          and (${f.origin ?? null}::text is null or r.origin = ${f.origin ?? null})
          and (${f.status ?? null}::text is null or r.status = ${f.status ?? null})
          and (${before}::timestamptz is null or r.queued_at < ${before}::timestamptz)
        order by r.queued_at desc, r.id desc limit ${clampLimit(f.limit)}`;
      return rows.map(runSummary);
    },
    async get(runId): Promise<RunView> {
      const r = await listRow(runId);
      const emptied = r.content_emptied_at !== null;
      const reads = await d.sql<
        {
          integration: string;
          source: "batch" | "read";
          read_name: string | null;
          window_from: string;
          window_to: string;
          event_seqs: (string | number)[];
          chat_ids: string[];
          late_seqs: (string | number)[];
          left_out: number;
        }[]
      >`select * from run_reads where run_id = ${r.id} order by id`;
      const readViews: RunReadView[] = [];
      for (const x of reads) {
        const seqs = x.event_seqs.map(Number);
        const late = new Set(x.late_seqs.map(Number));
        const messages = emptied ? null : await loadMessages(d.sql, seqs);
        readViews.push({
          integration: x.integration,
          source: x.source,
          readName: x.read_name,
          windowFrom: isoOrNull(x.window_from) as string,
          windowTo: isoOrNull(x.window_to) as string,
          leftOut: x.left_out,
          messages:
            messages?.map((m) => ({
              id: m.id,
              chatId: m.chatId,
              chatName: m.chatName,
              chatKind: m.chatKind,
              senderName: m.byBrokk ? "brokk" : m.senderName,
              fromOwner: m.fromOwner && !m.byBrokk,
              kind: m.kind,
              text: m.text,
              sentAt: m.sentAt,
              storedAt: m.storedAt,
              late: late.has(m.seq),
            })) ?? null,
          messageCount: seqs.length,
          chatCount: x.chat_ids.length,
          lateCount: late.size,
        });
      }
      const calls = await d.sql<
        {
          id: string;
          tool: string;
          started_at: string;
          duration_ms: number;
          outcome: "ok" | "refused" | "error";
          error_code: string | null;
          arguments: unknown;
          result: unknown;
        }[]
      >`select * from run_tool_calls where run_id = ${r.id} order by id`;
      const wrong = await d.sql<Parameters<typeof wrongView>[0][]>`
        select * from wrong_marks where run_id = ${r.id} order by created_at`;
      const [posts, alerts, requests] = await Promise.all([
        d.sql<
          { id: string }[]
        >`select id from feed_posts where run_id = ${r.id} order by created_at`,
        d.sql<
          { id: string }[]
        >`select id from alerts where run_id = ${r.id} order by created_at`,
        d.sql<
          { id: string }[]
        >`select id from requests where run_id = ${r.id} order by created_at`,
      ]);
      const stamp = await buildStamp(d.sql, r.id, {
        heartbeats: d.heartbeats,
        timeZone: tz,
      });
      const queueWait =
        r.started_at === null
          ? null
          : new Date(r.started_at).getTime() - new Date(r.queued_at).getTime();
      return {
        ...runSummary(r),
        instruction: r.instruction,
        prompt: r.prompt,
        output: r.output,
        startBy: isoOrNull(r.start_by),
        deadlineAt: isoOrNull(r.deadline_at),
        durations: {
          queueWaitMs: queueWait,
          sessionMs: numOrNull(r.session_ms),
          modelMs: numOrNull(r.model_ms),
          toolMs: numOrNull(r.tool_ms),
        },
        tokens: {
          in: numOrNull(r.tokens_in),
          out: numOrNull(r.tokens_out),
          reasoning: numOrNull(r.tokens_reasoning),
        },
        reads: readViews,
        toolCallList: calls.map((c) => ({
          id: num(c.id),
          tool: c.tool,
          startedAt: isoOrNull(c.started_at) as string,
          durationMs: c.duration_ms,
          outcome: c.outcome,
          errorCode: c.error_code,
          arguments: c.arguments,
          result: c.result,
        })),
        stamp: stampView(stamp, tz, d.config.messageLimit),
        wrong: wrong.map(wrongView),
        traceId: r.trace_id,
        contentEmptied: emptied,
        outputs: {
          feedPostIds: posts.map((p) => p.id),
          alertIds: alerts.map((a) => a.id),
          requestIds: requests.map((x) => x.id),
        },
        views: await runViews(d.sql, r.id),
      };
    },
    async queue(userId?: string): Promise<QueueView> {
      // Someone else's run shows as running (the queue is shared) but not
      // whose or what: its ids and origin are left out.
      const rows = await d.sql<(RunRow & { user_id: string })[]>`
        select r.*, b.user_id from runs r join bots b on b.id = r.bot_id
        where r.status in ('running', 'queued')
          and (${userId ?? null}::uuid is null or b.user_id = ${userId ?? null}::uuid
            or r.status = 'running')
        order by status = 'running' desc, priority, queued_at`;
      const running = rows.find((r) => r.status === "running");
      const mine = !running || !userId || running.user_id === userId;
      return {
        running: running
          ? {
              runId: mine ? running.id : "",
              botId: mine ? running.bot_id : "",
              origin: running.origin,
              mine,
              startedAt: isoOrNull(running.started_at) as string,
            }
          : null,
        queued: rows
          .filter((r) => r.status === "queued")
          .map((r) => ({
            runId: r.id,
            botId: r.bot_id,
            origin: r.origin,
            queuedAt: isoOrNull(r.queued_at) as string,
          })),
      };
    },
    async cancel(runId) {
      try {
        await d.sql.begin((tx) => cancelRun(tx, id(runId)));
      } catch (err) {
        if (!(err instanceof ServiceError) || err.code !== "conflict")
          throw err;
        const r = await listRow(runId);
        if (r.origin !== "owner" || r.status !== "running") throw err;
        // The worker interrupts the session, keeps what was written and
        // ends the run as `cancelled`.
        d.bus.requestStop(r.id);
        const fresh = await listRow(runId);
        if (FINAL.includes(fresh.status)) d.bus.clearStop(r.id);
        return runSummary(fresh);
      }
      d.bus.emit(runId, { type: "status", status: "cancelled" });
      d.bus.emit(runId, { type: "done" });
      return runSummary(await listRow(runId));
    },
    events(runId, signal) {
      return runEvents(d, runId, signal);
    },
    async markWrong(runId, input): Promise<WrongMarkView> {
      const r = await listRow(runId);
      const b = body(input);
      for (const k of Object.keys(b)) {
        if (!["targetKind", "targetId", "note"].includes(k))
          throw new ServiceError("bad_input", k);
      }
      const kind = b["targetKind"];
      const target = b["targetId"];
      const note = b["note"] ?? null;
      if (!["feed_post", "alert", "request", "run"].includes(kind as string)) {
        throw new ServiceError("bad_input", "targetKind");
      }
      if (!isUuid(target)) throw new ServiceError("bad_input", "targetId");
      if (
        note !== null &&
        (typeof note !== "string" || note.length > NOTE_MAX)
      ) {
        throw new ServiceError("bad_input", "note");
      }
      let belongs = kind === "run" && target === r.id;
      if (kind !== "run") {
        const table =
          kind === "feed_post"
            ? "feed_posts"
            : kind === "alert"
              ? "alerts"
              : "requests";
        const rows =
          await d.sql`select 1 from ${d.sql(table)} where id = ${target} and run_id = ${r.id}`;
        belongs = rows.length > 0;
      }
      if (!belongs) throw new ServiceError("bad_input", "targetId");
      try {
        const rows = await d.sql<Parameters<typeof wrongView>[0][]>`
          insert into wrong_marks (run_id, target_kind, target_id, note, created_at)
          values (${r.id}, ${kind as string}, ${target}, ${note as string | null}, ${iso(now())}::timestamptz)
          returning *`;
        if (!rows[0]) throw new ServiceError("internal");
        return wrongView(rows[0]);
      } catch (err) {
        if ((err as { code?: string }).code === "23505")
          throw new ServiceError("conflict");
        throw err;
      }
    },
    async removeWrong(wrongId) {
      const rows =
        await d.sql`delete from wrong_marks where id = ${id(wrongId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },
  };
}

/** The run's events: its current status first, then live events until `done`. */
export async function* runEvents(
  d: ServiceDeps,
  runId: string,
  signal: AbortSignal,
): AsyncIterable<RunEvent> {
  const pending: RunEvent[] = [];
  let wake: (() => void) | undefined;
  const off = d.bus.on(runId, (e) => {
    pending.push(e);
    wake?.();
  });
  // In the same tick as `on`, before any await: every text event after this
  // read is in `pending`, every one before it is in `sofar` (events.ts).
  const sofar = d.bus.textOf(runId);
  const onAbort = () => wake?.();
  signal.addEventListener("abort", onAbort);
  try {
    const rows = await d.sql<
      { status: RunStatus; queued_at: Date | string }[]
    >`select status, queued_at from runs where id = ${id(runId)}`;
    if (!rows[0]) throw new ServiceError("not_found");
    yield {
      type: "status",
      status: rows[0].status,
      elapsedMs: elapsedSince(rows[0].queued_at),
    };
    if (FINAL.includes(rows[0].status)) {
      yield { type: "done" };
      return;
    }
    // A page that opens mid-reply starts from the text so far.
    if (sofar) yield { type: "text", text: sofar };
    while (!signal.aborted) {
      if (pending.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          // A periodic look at the row covers an end this process did not see.
          setTimeout(resolve, 15_000).unref();
        });
        wake = undefined;
        if (pending.length === 0) {
          const again = await d.sql<
            { status: RunStatus }[]
          >`select status from runs where id = ${runId}`;
          if (!again[0] || FINAL.includes(again[0].status)) {
            if (again[0]) yield { type: "status", status: again[0].status };
            yield { type: "done" };
            return;
          }
          continue;
        }
      }
      const e = pending.shift() as RunEvent;
      yield e;
      if (e.type === "done") return;
    }
  } finally {
    off();
    signal.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------- requests

function requestService(d: ServiceDeps): RequestService {
  const tz = d.config.timeZone;
  const o = {
    triggerCollectSeconds: d.config.triggerCollectSeconds,
    timeZone: d.config.timeZone,
    memorySharedPages: d.config.memorySharedPages,
    memoryPageMaxChars: d.config.memoryPageMaxChars,
  };
  return {
    list: (f) =>
      listCards(
        d.sql,
        { ...f, ...(f.botId ? { botId: id(f.botId) } : {}) },
        tz,
        d.config.messageLimit,
      ),
    get: (reqId) => card(d.sql, id(reqId), tz),
    async confirm(reqId) {
      await confirmRequest(d.sql, id(reqId), o, d.instruments);
      d.poke?.();
      return card(d.sql, reqId, tz);
    },
    async dismiss(reqId) {
      await dismissRequest(d.sql, id(reqId), d.instruments);
      return card(d.sql, reqId, tz);
    },
    async retry(reqId) {
      await retryRequest(d.sql, id(reqId), o, d.instruments);
      d.poke?.();
      return card(d.sql, reqId, tz);
    },
  };
}

// ---------------------------------------------------------------- outputs

function outputService(d: ServiceDeps): OutputService {
  const od = {
    timeZone: d.config.timeZone,
    messageLimit: d.config.messageLimit,
  };
  return {
    feed: (f) =>
      listFeed(d.sql, { ...f, ...(f.botId ? { botId: id(f.botId) } : {}) }, od),
    removeFeedPost: (postId) => deleteFeedPost(d.sql, id(postId)),
    alerts: (f) =>
      listAlerts(
        d.sql,
        { ...f, ...(f.botId ? { botId: id(f.botId) } : {}) },
        od,
      ),
    markAlertRead: (alertId) => markAlertRead(d.sql, id(alertId), od),
    removeAlert: (alertId) => deleteAlert(d.sql, id(alertId)),
  };
}

export function createServices(d: ServiceDeps): Services {
  const botsService = botService(d);
  return {
    owners: { of: (kind, id) => ownerOf(d.sql as never, kind, id) },
    bots: botsService,
    schedules: scheduleService(d),
    conversations: conversationService(d),
    runs: runService(d),
    requests: requestService(d),
    outputs: outputService(d),
    memory: createMemoryService(d),
    proposals: createProposalService(d),
    views: createViewService(d),
    push: d.pushService ?? disabledPushService,
    sandbox: d.sandboxService ?? createSandboxService({ sql: d.sql }),
    registry: createRegistryService({
      sql: d.sql,
      botView: (botId) => botsService.get(botId),
      toolGrantsAllowed: d.sandbox ? SANDBOX_GRANTS : [],
      ...(d.sandbox
        ? {
            claimForGrants: (botId: string, grants: readonly string[]) =>
              claimForGrants(
                d.sandbox as NonNullable<typeof d.sandbox>,
                botId,
                grants,
              ),
          }
        : {}),
      triggerCollectSeconds: d.config.triggerCollectSeconds,
    }),
  };
}
