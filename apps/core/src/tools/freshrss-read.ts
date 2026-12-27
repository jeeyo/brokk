// Phase 10: the FreshRSS read tools. Three are answered from the events
// table (freshrss-queries.ts) and count toward the run's message limit and
// coverage stamp, as LINE's do; `subscriptions` is answered by
// brokk-freshrss itself, through the registry.

import { botUserId } from "../memory/pages.js";
import {
  FRESHRSS_INTEGRATION,
  IntegrationError,
  SUBSCRIPTIONS,
  SUBSCRIPTIONS_READ,
  type ReadDescription,
} from "@brokk/integration-api";
import { GrantError } from "../integrations/grants.js";
import {
  ARTICLE,
  ARTICLES_IN_WINDOW,
  FEEDS_ACTIVE,
  FRESHRSS_CORE_READS,
  FreshrssQueries,
  articleItem,
} from "../integrations/freshrss-queries.js";
import { integrationReader } from "../integrations/registry.js";
import {
  messagesUsed,
  readToolName,
  schemaOf,
  writeRead,
  isLate,
} from "./integration-read.js";
import { checkGrant, dbGrantReader } from "../integrations/grants.js";
import { ToolError, type ToolDef } from "./types.js";

const DESCRIPTIONS: Record<string, string> = {
  [FEEDS_ACTIVE]:
    "List the owner's FreshRSS feeds with articles published since a time (and before `until`), newest first, with their article counts.",
  [ARTICLES_IN_WINDOW]:
    "Read the newest FreshRSS articles published between `from` and `to`, optionally in one feed (`feedId`), in time order, up to `limit`. Each gives the first 1,500 characters of its text; `more: true` means read_freshrss_article has the rest.",
  [ARTICLE]:
    "Read one FreshRSS article in full by its `id` (from a list or a batch).",
  [SUBSCRIPTIONS]:
    "List every feed the owner follows in FreshRSS, with its id, title and categories, including feeds with no recent articles.",
};

function fail(err: unknown): never {
  if (err instanceof ToolError) throw err;
  if (err instanceof GrantError) throw new ToolError("not_granted");
  if (err instanceof IntegrationError) {
    if (err.code === "bad_input") throw new ToolError("bad_input", err.field);
    throw new ToolError("integration_unavailable");
  }
  throw new ToolError("internal");
}

function coreTool(read: ReadDescription): ToolDef {
  return {
    name: readToolName(FRESHRSS_INTEGRATION, read.name),
    description: DESCRIPTIONS[read.name] ?? `Read ${read.name} from FreshRSS.`,
    inputSchema: schemaOf(read.input),
    readIntegration: FRESHRSS_INTEGRATION,
    async run(args, { run, ctx, q }) {
      const tz = ctx.config.timeZone;
      // The grant check runs on the tool's own `q`: a transaction must not
      // wait on the pool (see integration-read.ts).
      const queries = new FreshrssQueries(
        q as never,
        dbGrantReader(q as never),
      );
      try {
        if (read.name === FEEDS_ACTIVE) {
          const out = await queries.feedsActive(run.botId, args);
          return {
            items: out.feeds,
            note: `${out.feeds.length} feeds.`,
          };
        }
        const used = await messagesUsed(q, run.runId);
        const left = ctx.config.messageLimit - used;
        if (left <= 0) throw new ToolError("message_limit");
        if (read.name === ARTICLE) {
          const a = await queries.article(run.botId, args);
          if (!a) throw new ToolError("not_found");
          await writeRead(q, {
            runId: run.runId,
            integration: FRESHRSS_INTEGRATION,
            source: "read",
            readName: read.name,
            from: a.sentAt,
            to: a.sentAt,
            messages: [{ seq: a.seq, chatId: a.chatId, late: false }],
            leftOut: 0,
          });
          return { items: [articleItem(a, tz, true)] };
        }
        const requested = args["limit"];
        const limit =
          typeof requested === "number" ? Math.min(requested, left) : requested;
        const out = await queries.articlesInWindow(run.botId, {
          ...args,
          ...(limit === undefined ? {} : { limit }),
        });
        const lowered =
          typeof requested === "number" &&
          typeof limit === "number" &&
          limit < requested;
        await writeRead(q, {
          runId: run.runId,
          integration: FRESHRSS_INTEGRATION,
          source: "read",
          readName: read.name,
          from: out.from,
          to: out.to,
          messages: out.articles.map((a) => ({
            seq: a.seq,
            chatId: a.chatId,
            late: isLate(a, ctx.config.lateArrivalMinutes),
          })),
          leftOut: lowered ? out.omitted : 0,
        });
        const items = out.articles.map((a) => articleItem(a, tz));
        return {
          items,
          note:
            out.omitted > 0
              ? `${out.omitted} older articles in this range were not returned${
                  lowered ? " (the run's message limit)" : ""
                }.`
              : `${items.length} articles.`,
        };
      } catch (err) {
        fail(err);
      }
    },
  };
}

function subscriptionsTool(): ToolDef {
  return {
    name: readToolName(FRESHRSS_INTEGRATION, SUBSCRIPTIONS),
    description: DESCRIPTIONS[SUBSCRIPTIONS] as string,
    inputSchema: schemaOf(SUBSCRIPTIONS_READ.input),
    readIntegration: FRESHRSS_INTEGRATION,
    outsideTransaction: true,
    async run(_args, { run, ctx, q }) {
      try {
        await checkGrant(ctx.grants, run.botId, FRESHRSS_INTEGRATION, "read");
        const reader = integrationReader();
        if (!reader) throw new ToolError("integration_unavailable");
        // Phase 11: the bot's user's FreshRSS account.
        const account = await botUserId(q, run.botId);
        if (!account) throw new ToolError("not_found");
        const out = await reader<{ subscriptions: unknown[] }>(
          FRESHRSS_INTEGRATION,
          account,
          SUBSCRIPTIONS,
          {},
        );
        const list = Array.isArray(out.subscriptions) ? out.subscriptions : [];
        return { items: list, note: `${list.length} feeds.` };
      } catch (err) {
        fail(err);
      }
    },
  };
}

/** The FreshRSS read tools (built when asked: this module and integration-read.ts import each other). */
export function freshrssTools(): ToolDef[] {
  return [...FRESHRSS_CORE_READS.map(coreTool), subscriptionsTool()];
}
