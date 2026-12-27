// The propose tool (Phase 5 addendum, "The propose tool"): propose_action.
// It checks the proposal (requests/validate.ts), stores it with a copy of
// its source and the run's coverage stamp, and adds a card turn. Nothing is
// written to the calendar until the owner approves the card.

import { CALDAV_INTEGRATION } from "@brokk/integration-api";
import { buildStamp } from "../outputs/coverage-stamp.js";
import { PROPOSAL_ACTION_LIST } from "../requests/approval-card.js";
import { createProposal } from "../requests/store.js";
import { relayConversation, validateProposal } from "../requests/validate.js";
import type { RunsContext } from "../runs/context.js";
import type { ToolDef } from "./types.js";

export const NOTHING_WRITTEN =
  "Nothing is written until the owner approves the card.";

export const proposeAction: ToolDef = {
  name: "propose_action",
  description:
    "Propose a calendar event or task for the owner to approve: create, change or delete. " +
    "Fields for create_event: title, allDay, and start and end (ISO 8601 with offset) or startDate and endDate (YYYY-MM-DD, endDate the last day); optional location, notes, collection. " +
    "create_task: title, optional due (time) or dueDate (day), notes, collection. " +
    "change_event, change_task, delete_event, delete_task: itemId (the brokkItemId of an item brokk created) and, for a change, only the fields that change. " +
    "Write dates as absolute dates in the Western year. Never add attendees. " +
    "Put in title, location and notes only what the messages or the owner said; never write that the owner agreed, will come or decided something unless they said so. " +
    "basis: messageIds (the ids of the messages the plan came from), or ownerRequest: true when the owner asked in this conversation, or handedTask: true. " +
    NOTHING_WRITTEN,
  inputSchema: {
    type: "object",
    properties: {
      integration: { type: "string", enum: [CALDAV_INTEGRATION] },
      action: { type: "string", enum: [...PROPOSAL_ACTION_LIST] },
      fields: { type: "object" },
      basis: {
        type: "object",
        properties: {
          messageIds: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 20,
          },
          ownerRequest: { type: "boolean" },
          handedTask: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
    required: ["integration", "action", "fields", "basis"],
    additionalProperties: false,
  },
  // Offered only to a bot holding both `read` and `action` on the calendar
  // server; validate.ts checks `action` again (step 1).
  readIntegration: CALDAV_INTEGRATION,
  actionIntegration: CALDAV_INTEGRATION,
  // It calls the calendar server: a held transaction must not wait on the
  // pool (see integration-read.ts).
  outsideTransaction: true,
  async run(args, call) {
    const { run, ctx, q } = call;
    const v = await validateProposal(args, call);
    const coverage = await buildStamp(q, run.runId, {
      heartbeats: ctx.heartbeats,
      timeZone: ctx.config.timeZone,
    });
    const requestId = await createProposal(
      q,
      {
        subject: CALDAV_INTEGRATION,
        action: v.action,
        botId: run.botId,
        runId: run.runId,
        conversationId: run.conversationId,
        relayConversationId: await relayConversation(q, run.handoffRequestId),
        itemId: v.itemId,
        itemVersion: v.itemVersion,
        before: v.before,
        after: v.after,
        source: v.source,
        coverage,
      },
      ctx.config.requestExpiryDays,
      ctx.bus,
    );
    return { items: [{ requestId, state: "proposed" }], note: NOTHING_WRITTEN };
  },
};

export function proposeTools(
  ctx: Pick<RunsContext, "integrations">,
): ToolDef[] {
  return ctx.integrations().includes(CALDAV_INTEGRATION) ? [proposeAction] : [];
}
