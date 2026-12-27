// feed_post and alert_raise. Both store the stamp built from the run's reads
// at that moment. alert_raise accepts only messages the run was given or
// fetched, and at least one of them from a group chat.

import { givenReadings } from "../watches/handover.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { addPostTurn } from "../runs/turns.js";
import { buildStamp } from "../outputs/coverage-stamp.js";
import { getLogger, errorType } from "@brokk/telemetry";
import { alertPush } from "../push/messages.js";
import { pushBotMessage } from "../push/bot-message.js";
import {
  ALERT_TEXT_MAX,
  ALERT_TITLE_MAX,
  DRAFT_MAX,
  FEED_TEXT_MAX,
  insertAlert,
  insertFeedPost,
} from "../outputs/feed.js";
import { num } from "../runs/sql.js";
import { seenSeqs } from "./integration-read.js";
import { ToolError, type ToolDef } from "./types.js";

function text(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== "string" || v.length < min || v.length > max)
    throw new ToolError("bad_input", field);
  return v;
}

export const feedPost: ToolDef = {
  name: "feed_post",
  description:
    "Post a Markdown text to the owner's feed. Use it once per run for the summary or report the run is for.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", minLength: 1, maxLength: FEED_TEXT_MAX },
    },
    required: ["text"],
    additionalProperties: false,
  },
  async run(args, { run, ctx, q }) {
    const body = text(args["text"], "text", 1, FEED_TEXT_MAX);
    // The heartbeats are read on the tool's own `q`: a transaction must not
    // wait on the pool (see integration-read.ts).
    const coverage = await buildStamp(q, run.runId, {
      heartbeats: dbHeartbeatReader(q as never),
      timeZone: ctx.config.timeZone,
    });
    const postId = await insertFeedPost(q, {
      botId: run.botId,
      runId: run.runId,
      text: body,
      coverage,
    });
    // Phase 9: a run of a timer or trigger (not a conversation) also shows
    // its post in the bot's conversation.
    if (run.conversationId === null) {
      await addPostTurn(q, run.botId, {
        text: body,
        runId: run.runId,
        feedPostId: postId,
      });
      // A push for the post, once it has committed. An owner run's post is
      // not a turn; that run's reply sends the push instead.
      return {
        items: [{ postId }],
        afterCommit: () => pushBotMessage(ctx.sql, ctx.push, run.botId, body),
      };
    }
    return { items: [{ postId }] };
  },
};

const log = getLogger("tools");

export const alertRaise: ToolDef = {
  name: "alert_raise",
  description:
    "Raise an alert for the owner about group-chat messages, or readings a watch gave you, that need them. Quote the ids you were given; optionally draft a short reply. Give a short `title` (at most 80 characters, without people's names where possible): it is shown in the owner's phone notification.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: ALERT_TITLE_MAX },
      text: { type: "string", minLength: 1, maxLength: ALERT_TEXT_MAX },
      sourceMessageIds: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 50,
      },
      draftReply: { type: "string", maxLength: DRAFT_MAX },
    },
    required: ["text", "sourceMessageIds"],
    additionalProperties: false,
  },
  async run(args, { run, ctx, q }) {
    const title =
      args["title"] === undefined || args["title"] === null
        ? null
        : text(args["title"], "title", 1, ALERT_TITLE_MAX).replace(/\s+/g, " ");
    const body = text(args["text"], "text", 1, ALERT_TEXT_MAX);
    const ids = args["sourceMessageIds"];
    if (ids !== undefined && !Array.isArray(ids))
      throw new ToolError("bad_input", "sourceMessageIds");
    const list = (ids ?? []) as unknown[];
    if (list.length === 0) throw new ToolError("no_source");
    if (list.length > 50 || list.some((i) => typeof i !== "string")) {
      throw new ToolError("bad_input", "sourceMessageIds");
    }
    const draft =
      args["draftReply"] === undefined || args["draftReply"] === null
        ? null
        : text(args["draftReply"], "draftReply", 0, DRAFT_MAX);
    const wanted = [...new Set(list as string[])];
    const seen = await seenSeqs(q, run.runId);
    const found = seen.length
      ? await q<{ seq: string; external_id: string; chat_kind: string }[]>`
          select seq, external_id, chat_kind from events
          where seq = any(${seen}::bigint[]) and external_id = any(${wanted}::text[])`
      : [];
    const byId = new Map(found.map((f) => [f.external_id, f]));
    // Phase 13: a watch run may also name a reading it was given.
    const readings = await givenReadings(q, run.runId, wanted);
    if (wanted.some((id) => !byId.has(id) && !readings.has(id)))
      throw new ToolError("unknown_source");
    const rows = wanted.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    if (readings.size === 0 && rows.every((r) => r.chat_kind === "direct"))
      throw new ToolError("direct_only");
    const coverage = await buildStamp(q, run.runId, {
      heartbeats: dbHeartbeatReader(q as never),
      timeZone: ctx.config.timeZone,
    });
    const alertId = await insertAlert(q, {
      botId: run.botId,
      runId: run.runId,
      title,
      text: body,
      draftReply: draft === "" ? null : draft,
      sourceSeqs: rows.map((r) => num(r.seq)),
      coverage,
    });
    if (run.conversationId === null)
      await addPostTurn(q, run.botId, {
        text: body,
        runId: run.runId,
        alertId,
      });
    const bot = await q<
      { name: string; user_id: string; muted: boolean }[]
    >`select name, user_id, muted from bots where id = ${run.botId}`;
    const botName = bot[0]?.name ?? "a bot";
    const userId = bot[0]?.user_id;
    // A muted bot's alert is stored and shown, without a push.
    const sender = bot[0]?.muted ? undefined : ctx.push;
    return {
      items: [{ alertId }],
      // Phase 6: the push, after the alert row has committed. Only the
      // alert's title and the bot's name; never its text or a chat message.
      ...(sender && userId
        ? {
            afterCommit: async () => {
              try {
                await sender.sendToAll(
                  alertPush({
                    alertId,
                    title,
                    botName,
                    botId: run.conversationId === null ? run.botId : undefined,
                  }),
                  userId,
                );
              } catch (err) {
                log.warn("push.failed", {
                  "push.kind": "alert",
                  "error.type": errorType(err),
                });
              }
            },
          }
        : {}),
    };
  },
};
