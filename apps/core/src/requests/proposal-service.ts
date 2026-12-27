// The proposal service (requests/proposal-types.ts; Phase 5 addendum,
// "Execution" and "Service"). Approve, dismiss and retry take the id only:
// what is carried out is the stored proposal. Approve moves `proposed` to
// `approved` in one conditional update, so two presses approve once; the
// executor (execute.ts) then carries it out.

import {
  type CaldavCollection,
  type ListCollectionsResult,
} from "@brokk/integration-api";
import {
  SpanKind,
  context as otelContext,
  getLogger,
  getTracer,
  withSpan,
} from "@brokk/telemetry";
import { now } from "../clock.js";
import {
  caldavAccess,
  caldavReachable,
  lineSender,
  type CaldavAccess,
  type LineSender,
} from "../integrations/registry.js";
import { createCalendarInstruments } from "../observe/calendar-instruments.js";
import type { RunsContext } from "../runs/context.js";
import { iso, isUuid } from "../runs/sql.js";
import {
  ServiceError,
  type CardView,
  type RequestFilter,
} from "../services.js";
import type { RequestRow } from "./confirm-card.js";
import {
  rememberApproveContext,
  startExecutor,
  type Executor,
} from "./execute.js";
import type { CollectionView, ProposalService } from "./proposal-types.js";
import { card, listCards, requestRow } from "./store.js";

const log = getLogger("proposals");
const tracer = getTracer("brokk-core.proposals");

export interface ProposalDeps extends RunsContext {
  /** Tests: the calendar server double. Else the registry's. */
  caldav?: CaldavAccess;
  /** Tests: in place of the registry's. */
  sendLine?: LineSender;
}

export function createProposalService(d: ProposalDeps): ProposalService {
  const tz = d.config.timeZone;
  const limit = d.config.messageLimit;
  const caldav = (account: string) => d.caldav ?? caldavAccess(account);
  let executor: Executor | undefined;

  const proposalCard = async (id: string): Promise<CardView> => {
    if (!isUuid(id)) throw new ServiceError("not_found");
    const c = await card(d.sql, id, tz, limit);
    if (c.kind !== "proposal") throw new ServiceError("not_found");
    return c;
  };

  /** Why a conditional update changed nothing: absent (or not a proposal), or in the wrong state. */
  const refusal = async (
    id: string,
    code: "not_proposed" | "not_failed",
  ): Promise<never> => {
    const row = await requestRow(d.sql, id);
    if (!row || row.kind !== "proposal") throw new ServiceError("not_found");
    throw new ServiceError(code);
  };

  const answered = (row: RequestRow, state: string) =>
    d.instruments.requestAnswered(
      "proposal",
      state,
      (now().getTime() - new Date(row.created_at).getTime()) / 1000,
    );

  return {
    list: (f: RequestFilter) =>
      listCards(d.sql, { ...f, kind: "proposal" }, tz, limit),

    get: proposalCard,

    approve: (id) =>
      withSpan(
        tracer,
        "proposal.approve",
        { "request.id": isUuid(id) ? id : "" },
        async () => {
          if (!isUuid(id)) throw new ServiceError("not_found");
          const at = iso(now());
          const rows = await d.sql<RequestRow[]>`
            update requests set state = 'approved', answered_at = ${at}::timestamptz,
              attempts = 0, failure = null, next_attempt_at = ${at}::timestamptz,
              updated_at = ${at}::timestamptz
            where id = ${id} and kind = 'proposal' and state = 'proposed'
            returning *`;
          const row = rows[0];
          if (!row) return refusal(id, "not_proposed");
          // The executor's first attempt is a child of this span.
          rememberApproveContext(id, otelContext.active());
          answered(row, "approved");
          log.info("proposal.approved", {
            "request.id": id,
            "proposal.action": row.action,
          });
          return proposalCard(id);
        },
        SpanKind.INTERNAL,
      ),

    async dismiss(id) {
      if (!isUuid(id)) throw new ServiceError("not_found");
      const at = iso(now());
      const rows = await d.sql<RequestRow[]>`
        update requests set state = 'dismissed', answered_at = ${at}::timestamptz,
          updated_at = ${at}::timestamptz
        where id = ${id} and kind = 'proposal' and state = 'proposed'
        returning *`;
      const row = rows[0];
      if (!row) return refusal(id, "not_proposed");
      answered(row, "dismissed");
      log.info("request.answered", {
        "request.id": id,
        "request.kind": "proposal",
        "request.state": "dismissed",
      });
      return proposalCard(id);
    },

    async retry(id) {
      if (!isUuid(id)) throw new ServiceError("not_found");
      const at = iso(now());
      const rows = await d.sql<RequestRow[]>`
        update requests set state = 'approved', attempts = 0, failure = null,
          next_attempt_at = ${at}::timestamptz, executing_since = null,
          updated_at = ${at}::timestamptz
        where id = ${id} and kind = 'proposal' and state = 'failed'
        returning *`;
      const row = rows[0];
      if (!row) return refusal(id, "not_failed");
      log.info("proposal.approved", {
        "request.id": id,
        "proposal.action": row.action,
        reason: "retry",
      });
      return proposalCard(id);
    },

    async collections(account: string): Promise<CollectionView[]> {
      return listCollections(caldav(account));
    },

    start() {
      if (executor) return;
      executor = startExecutor({
        sql: d.sql,
        caldav,
        sendLine: () => d.sendLine ?? lineSender(),
        instruments: createCalendarInstruments(() =>
          d.caldav ? d.caldav.reachable() : caldavReachable(),
        ),
      });
    },

    async stop() {
      const e = executor;
      executor = undefined;
      await e?.stop();
    },
  };
}

/** `list_collections` through brokk-caldav; `unavailable` when it cannot be reached. */
export async function listCollections(
  caldav: CaldavAccess | undefined,
): Promise<CollectionView[]> {
  if (!caldav) throw new ServiceError("unavailable");
  let list: CaldavCollection[];
  try {
    list = (await caldav.read<ListCollectionsResult>("list_collections", {}))
      .collections;
  } catch {
    throw new ServiceError("unavailable");
  }
  return list.map((c) => ({
    id: c.id,
    name: c.name,
    kind: c.kind,
    brokk: c.brokk,
    writable: c.writable,
  }));
}
