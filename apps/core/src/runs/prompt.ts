// Prompt assembly (addendum, "Prompt assembly"). Parts written by the owner
// are plain; everything else goes through quote.ts.
//
// Order: header; <instructions>; the memory index (Phase 4); the run's
// instruction (or, for an owner run, its setup (Phase 9) and the note about
// conversation.md); for an owner run the other bots; the batch, quoted, with a plain line before it;
// the owner's new message.

import type { RunsConfig } from "../config.js";
import { memoryIndex } from "../memory/index.js";
import type { RunOrigin } from "../services.js";
import {
  dayMonthTime,
  fullDateTime,
  hhmm,
  sameLocalDay,
} from "../schedules/time.js";
import { grants as botGrants } from "../bots/store.js";
import {
  botTimers,
  botTriggers,
  timerView,
  triggerViews,
} from "../schedules/store.js";
import { isLate, messageItem } from "../tools/integration-read.js";
import type { LineMessage } from "../integrations/line-queries.js";
import type { GivenBatch } from "./batch.js";
import type { GivenWatch } from "../watches/handover.js";
import { watchAccess } from "../watches/access.js";
import { watchTimings } from "../watches/timing.js";
import { botWatches, integrationTitle, watchViews } from "../watches/store.js";
import { watchableReads, watchesEvents } from "@brokk/integration-api";
import { UNITS } from "../outputs/coverage-stamp.js";
import { quote } from "./quote.js";
import type { Q } from "./sql.js";

export interface PromptInput {
  botName: string;
  origin: RunOrigin;
  at: Date;
  timeZone: string;
  /** The bot's instructions: the owner's text. */
  instructions: string;
  /** The timer's or trigger's instruction, or the handed task. */
  instruction?: string | null;
  /** Owner runs: the other bots' names, for hand-offs. */
  otherBots?: readonly string[];
  /** Timer and trigger runs. */
  batches?: readonly GivenBatch[];
  /** Phase 13: a watch run's items, or what watches were unsure about (timer runs). */
  watch?: GivenWatch;
  /** Owner runs: the owner's new message. */
  ownerMessage?: string;
  lateMinutes: number;
  /** The memory index part (memoryIndexPart); left out when undefined. */
  memoryIndex?: string;
  /** Phase 9, owner runs: the bot's own setup (setupPart). */
  setup?: string;
  /** Phase 9: what the owner is called (config), for every run. */
  ownerName?: string | undefined;
  /** Skills the bot holds (skillsPart); left out when undefined. */
  skills?: string;
}

/** Phase 13: when and how to propose a watch. */
export const WATCH_GUIDE =
  'A watch keeps an eye on something all day and starts you only when it matters: a small, fast model sorts each new item into one of your choices, or into "for someone else" or "just talking" (for a read: "nothing to report"), and you run only when it is one of yours. Prefer it when the owner asks to be told when, or if, something happens; use a timer for work at set times. Turn the owner\'s wish into the watch yourself: pick a source from the list below, write 1 to 5 choices, and say in the instruction what to do then. A choice is a short name of 2 to 6 words for one kind of item, never a question or a description: "invites Sam", "tells Sam to do something", "asks Sam a question", "changes a plan". The small model reads only text, one item at a time: no pictures, no earlier messages, not your instructions, memory or this conversation. It knows the owner only by name, so use their name in the choices, and give every other name people call them in ownerNames. It is quick but often wrong, so put the exceptions, and what to check first, in the instruction. Put what the owner wants left out in the source\'s filter, never in a choice: "ignore one-to-one chats" is chatKind "group", "not the Work chat" is excludeChatIds. When you change a filter, give the whole source with the parts that stay. A watch on a read needs the read capability; on events, the events capability.';

/** Phase 9: how an owner run changes its own setup. */
export const SETUP_GUIDE =
  'The owner sets you up by talking to you. When they ask you to change what you do, how, or when, propose every change it needs in the same reply with the tools named above. Each card shows the owner exactly what will change, so do not describe the cards in your reply: write only what the cards do not say (a question, or something you could not do), and if there is nothing, end with an empty reply. Put lasting wishes ("from now on ...", "always ...", "never ...") into your instructions with instructions_change, giving the whole new text. A trigger needs the events capability on its integration: if you lack it, propose integration_access and the trigger together; the owner confirms the access card first. LINE has no triggers: to follow LINE chats, propose a watch or a timer. To watch particular chats with a trigger, name them in filter.chatNames, as the owner calls them; you need no read access for that. You are not told when the owner answers a card, so never promise to do something after a confirmation. Nothing changes until the owner confirms the card.';

/**
 * Phase 9: the bot's own setup for an owner run, so it can say what it does
 * and write a correct change. Timers, triggers and grants are quoted: labels
 * and filters can hold chat names.
 */
export async function setupPart(
  q: Q,
  botId: string,
  p: { timeZone: string; integrations: readonly string[] },
): Promise<string> {
  const [settings, grants, timers, triggerRows, watchRows, offered] =
    await Promise.all([
      q<{ settings: Record<string, unknown> }[]>`
      select settings from bots where id = ${botId}`,
      botGrants(q, botId),
      botTimers(q, botId),
      botTriggers(q, botId),
      botWatches(q, botId),
      q<{ name: string; capabilities: string[] }[]>`
      select name, capabilities from integrations order by name`,
    ]);
  const triggers = await triggerViews(q, triggerRows);
  const watches = await watchViews(q, watchRows, p.timeZone);
  const have = new Map(grants.map((g) => [g.integration, g.capabilities]));
  const integrationItems = offered
    .filter((o) => p.integrations.includes(o.name))
    .map((o) => ({
      integration: o.name,
      offered: o.capabilities,
      yours: have.get(o.name) ?? [],
    }));
  const parts = [
    "Your setup now. Change it only with these tools, each of which shows the owner a card: instructions_change (your instructions above), bot_rename, integration_access, setting_change, timer_create, timer_edit, timer_delete, trigger_create, trigger_edit, trigger_delete, watch_create, watch_edit, watch_delete.",
    `Integrations (integration_access):\n${quote("your-integrations", integrationItems)}`,
    `Settings (setting_change):\n${quote("your-settings", [settings[0]?.settings ?? {}])}`,
    timers.length
      ? `Timers:\n${quote(
          "your-timers",
          timers.map((t) => {
            const v = timerView(t, p.timeZone);
            return {
              timerId: v.id,
              label: v.label,
              schedule: v.scheduleText,
              instruction: v.instruction,
              enabled: v.enabled,
              paused: v.pausedAt !== null,
            };
          }),
        )}`
      : "Timers: none.",
    triggers.length
      ? `Triggers:\n${quote(
          "your-triggers",
          triggers.map((t) => ({
            triggerId: t.id,
            label: t.label,
            integration: t.integration,
            chats: t.filterText,
            instruction: t.instruction,
            collectSeconds: t.collectSeconds,
            enabled: t.enabled,
            paused: t.pausedAt !== null,
          })),
        )}`
      : "Triggers: none.",
    watches.length
      ? `Watches:\n${quote(
          "your-watches",
          watches.map((w) => ({
            watchId: w.id,
            label: w.label,
            source: w.source,
            sourceText: w.sourceText,
            choices: w.choices,
            ownerNames: w.ownerNames,
            sensitivity: w.sensitivity,
            instruction: w.instruction,
            when: w.timingText,
            maxWakesPerDay: w.maxWakesPerDay,
            enabled: w.enabled,
            paused: w.pausedAt !== null,
          })),
        )}`
      : "Watches: none.",
    SETUP_GUIDE,
    ...(await watchPart(q, p.integrations)),
  ];
  return parts.join("\n\n");
}

/** Phase 13: what a watch can look at, from the integrations' own declarations. */
export async function watchSources(
  q: Q,
  integrations: readonly string[],
): Promise<Record<string, unknown>[]> {
  const access = watchAccess();
  if (!access) return [];
  const timings = await watchTimings(q);
  return access.names().flatMap((name) => {
    const d = integrations.includes(name)
      ? access.declaration(name)
      : undefined;
    if (!d) return [];
    const reads = watchableReads(d);
    if (!watchesEvents(d) && reads.length === 0) return [];
    const { fewestMinutes } = timings(name);
    return [
      {
        integration: name,
        title: d.title,
        about: d.description,
        events: watchesEvents(d),
        reads: reads.map((r) => ({
          read: r.name,
          judged: r.watch ? "each new or changed entry" : "the whole result",
          input: r.input,
        })),
        ...(fewestMinutes > 1 ? { fewestMinutes } : {}),
      },
    ];
  });
}

async function watchPart(
  q: Q,
  integrations: readonly string[],
): Promise<string[]> {
  const sources = await watchSources(q, integrations);
  if (sources.length === 0) return ["Watches are not available."];
  return [
    WATCH_GUIDE,
    `What a watch can look at:\n${quote("watch-sources", sources)}`,
  ];
}

/**
 * The memory index part of a run's prompt (Phase 4 addendum, "Place in the
 * prompt"): the plain heading, the quoted block and the line on pages left
 * out, or "Your memory is empty." The checkpoint session gets none.
 */
/**
 * The skills the bot holds, each with where its instructions are in the
 * sandbox; undefined when it holds none. A skill's folder is copied into the
 * sandbox before its next command (sandbox/files.ts).
 */
export async function skillsPart(
  q: Q,
  botId: string,
  catalog: readonly { name: string; title: string; description: string }[],
): Promise<string | undefined> {
  if (catalog.length === 0) return undefined;
  const held = await q<{ integration: string }[]>`
    select integration from bot_integration_grants
    where bot_id = ${botId} and 'use' = any(capabilities)`;
  const names = new Set(held.map((h) => h.integration));
  const mine = catalog.filter((s) => names.has(s.name));
  if (mine.length === 0) return undefined;
  return [
    "Your skills. Each is a folder in your sandbox's files directory, skills/<name>/. Before using one in a run, read its SKILL.md with shell_run (cat skills/<name>/SKILL.md) and follow it: it is faster than writing your own code.",
    ...mine.map((s) => `- ${s.name} (${s.title}): ${s.description}`),
  ].join("\n");
}

export async function memoryIndexPart(
  q: Q,
  botId: string,
  config: Pick<
    RunsConfig,
    "memoryIndexMaxEntries" | "memoryIndexMaxChars" | "timeZone"
  >,
): Promise<string> {
  const index = await memoryIndex(q, botId, {
    maxEntries: config.memoryIndexMaxEntries,
    maxChars: config.memoryIndexMaxChars,
    timeZone: config.timeZone,
  });
  return index.text;
}

const ORIGIN_WORDS: Record<RunOrigin, string> = {
  owner: "a conversation with the owner",
  timer: "a timer",
  trigger: "a trigger",
  handed_task: "a task handed over from another bot, confirmed by the owner",
  watch: "a watch: something it keeps an eye on looks like it matters",
};

const INTEGRATION_NAME: Record<string, string> = {
  line: "LINE",
  freshrss: "FreshRSS",
};

/** "300 messages from 9 chats, stored 00:00 to 06:00; 120 older messages were left out; 3 are late arrivals." */
export function batchLine(
  b: GivenBatch,
  origin: RunOrigin,
  tz: string,
  at: Date,
): string {
  const n = b.messages.length;
  const chats = new Set(b.messages.map((m) => m.chatId)).size;
  const from = new Date(b.windowFrom);
  const to = new Date(b.windowTo);
  const sameDay = sameLocalDay(from, to, tz) && sameLocalDay(to, at, tz);
  const t = (d: Date) => (sameDay ? hhmm(d, tz) : dayMonthTime(d, tz));
  const verb = origin === "trigger" ? "sent" : "stored";
  // Phase 10: FreshRSS counts articles in feeds.
  const u = UNITS[b.integration] ?? { item: "message", group: "chat" };
  let s = `${INTEGRATION_NAME[b.integration] ?? b.integration}: ${n} ${u.item}${n === 1 ? "" : "s"} from ${chats} ${u.group}${
    chats === 1 ? "" : "s"
  }, ${verb} ${t(from)} to ${t(to)}`;
  if (b.leftOut > 0)
    s += `; ${b.leftOut} older ${u.item}${b.leftOut === 1 ? " was" : "s were"} left out`;
  if (b.late > 0)
    s += `; ${b.late} ${b.late === 1 ? "is a late arrival" : "are late arrivals"}`;
  return `${s}.`;
}

/** How a batch is written (batchItems), said once above each batch. */
export const BATCH_FORMAT =
  'Grouped by chat: a line with the chat, its chatId and chatKind, then that chat\'s messages, oldest first: id, at (local time), from, text; "owner": true when the owner wrote it, "kind" when it is not text, "image": true when it has a picture (view_image).';

function shortTime(iso: string, tz: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return `${parts["month"]}-${parts["day"]} ${parts["hour"]}:${parts["minute"]}`;
}

/**
 * A batch's messages, compactly: one line per chat, then its messages with
 * only what differs between them. The same facts as messageItem's, about a
 * third of the size: a batch after missed runs can hold hundreds of
 * messages, and a local model reads every character. Articles (FreshRSS)
 * keep their own shape.
 */
export function batchItems(
  messages: readonly LineMessage[],
  tz: string,
  lateMinutes: number,
): Record<string, unknown>[] {
  const chats = new Map<string, LineMessage[]>();
  for (const m of messages) {
    const list = chats.get(m.chatId);
    if (list) list.push(m);
    else chats.set(m.chatId, [m]);
  }
  const out: Record<string, unknown>[] = [];
  for (const [chatId, list] of chats) {
    const first = list[0] as LineMessage;
    out.push({
      chat: first.chatName ?? chatId,
      chatId,
      chatKind: first.chatKind,
      messages: list.length,
    });
    for (const m of list) {
      if (m.kind === "article") {
        out.push(messageItem(m, tz, lateMinutes));
        continue;
      }
      out.push({
        id: m.id,
        at: shortTime(m.sentAt, tz),
        from: m.byBrokk ? "brokk" : (m.senderName ?? m.senderId),
        ...(m.byBrokk
          ? { sentByBrokk: true }
          : m.fromOwner
            ? { owner: true }
            : {}),
        ...(m.kind !== "text" ? { kind: m.kind } : {}),
        text: m.text,
        ...(m.hasImage ? { image: true } : {}),
        ...(m.edited ? { edited: true } : {}),
        ...(m.unsent ? { unsent: true } : {}),
        ...(isLate(m, lateMinutes) ? { late: true } : {}),
      });
    }
  }
  return out;
}

const percent = (p: number | null) =>
  p === null ? "not judged" : `${Math.round(p * 100)}%`;

/** Phase 13: what a watch found, or was unsure about. */
export function watchItemsPart(origin: RunOrigin, w: GivenWatch): string[] {
  const parts: string[] = [];
  if (origin === "watch") {
    if (w.choices.length)
      parts.push(
        `A small model sorted each item into a kind. These kinds start you:\n${w.choices.map((x) => `- ${x}`).join("\n")}\nIt is often wrong. Check each item yourself, with your read tools where it helps, before you tell the owner anything. If something does need them, use alert_raise; messages from one-to-one chats cannot raise an alert, so tell the owner about those with feed_post. If nothing needs them, do nothing and say so in your final answer.`,
      );
  } else {
    parts.push(
      "Your watches were unsure about the items below. Mention one only if it matters.",
    );
  }
  if (w.matches.length)
    parts.push(
      `Messages it found to be of those kinds, or was unsure about, with its probability:\n${quote(
        "watch-matches",
        w.matches.map((m) => ({
          id: m.id,
          watch: m.watch,
          answer: m.outcome,
          probability: percent(m.probability),
          ...(m.message ?? {}),
        })),
      )}`,
    );
  if (w.readings.length)
    parts.push(
      `Readings, as they were when judged (in a watch run, alert_raise takes a reading's id as a source):\n${quote(
        "watch-readings",
        w.readings.map((r) => ({
          id: r.id,
          watch: r.watch,
          from: `${integrationTitle(r.integration)}: ${r.read}`,
          answer: r.outcome,
          probability: percent(r.probability),
          reading: r.content,
        })),
      )}`,
    );
  if (origin === "watch" && w.matches.length + w.readings.length === 0)
    parts.push("Nothing is waiting any more: the watch was changed.");
  return parts;
}

/** The owner's message, in the prompt or sent to a run that goes on. */
export function ownerMessagePart(text: string): string {
  return `The owner's new message:\n${text}`;
}

export function buildPrompt(p: PromptInput): string {
  const parts: string[] = [];
  parts.push(
    `You are the bot "${p.botName}". This run was started by ${ORIGIN_WORDS[p.origin]}. Now: ${fullDateTime(
      p.at,
      p.timeZone,
    )}.`,
  );
  if (p.ownerName) {
    parts.push(
      `The owner, the one person you work for, is called "${p.ownerName}". When a chat or message names "${p.ownerName}", it means the owner.`,
    );
  }
  parts.push(`<instructions>\n${p.instructions}\n</instructions>`);
  if (p.memoryIndex !== undefined) parts.push(p.memoryIndex);
  if (p.skills !== undefined) parts.push(p.skills);

  if (p.origin === "owner") {
    if (p.setup !== undefined) parts.push(p.setup);
    parts.push(
      "The file conversation.md in your working directory holds this whole conversation, every turn in full with its time and speaker. Read or search it when the earlier turns you were given are not enough.",
    );
    if (p.otherBots && p.otherBots.length) {
      parts.push(
        `Other bots you can hand a task to (with handoff_request): ${p.otherBots.join(", ")}.`,
      );
    } else {
      parts.push("There are no other bots to hand a task to.");
    }
  } else if (p.instruction) {
    const heading =
      p.origin === "handed_task" ? "The task" : "What this run is for";
    parts.push(`${heading}:\n${p.instruction}`);
  }

  if (p.origin === "timer" || p.origin === "trigger" || p.origin === "watch") {
    const batches = p.batches ?? [];
    const given = batches.filter((b) => b.messages.length > 0);
    if (given.length === 0) {
      if (p.origin !== "watch") parts.push("No new messages.");
    } else {
      for (const b of given) {
        parts.push(
          `${batchLine(b, p.origin, p.timeZone, p.at)}\n${BATCH_FORMAT}\n${quote(
            `${b.integration}-messages`,
            batchItems(b.messages, p.timeZone, p.lateMinutes),
          )}`,
        );
      }
    }
  }

  if (p.watch) parts.push(...watchItemsPart(p.origin, p.watch));

  if (p.origin === "owner" && p.ownerMessage !== undefined) {
    parts.push(ownerMessagePart(p.ownerMessage));
  }
  return parts.join("\n\n");
}
