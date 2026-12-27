// Everything a bot asks the owner to decide, in one list: changes to brokk
// itself (ConfirmCard), and calendar changes and LINE messages
// (ApprovalCard). What waits for an answer comes first and is never
// filtered; the past ones have a filter by bot and by state.

import { useCallback, useState } from "react";
import { Separator } from "@/components/ui/separator";
import { api } from "../api/client";
import type { ApiCard, RequestState } from "../api/phase3";
import { ApprovalCard } from "../components/ApprovalCard";
import { BotFilter } from "../components/BotFilter";
import { Choice } from "../components/Choice";
import { ConfirmCard } from "../components/ConfirmCard";
import { Field } from "../components/Field";
import { Empty, NotReady } from "../components/LoadState";
import { requestStateLabels } from "../format";
import { useLoad } from "../load";
import { useQueryParam } from "../query";
import { splitRequests } from "../requests";

const sectionTitle = "m-0 font-heading text-lg font-semibold";
const ALL = "all";
const PAST_STATES: RequestState[] = [
  "approved",
  "executing",
  "done",
  "failed",
  "dismissed",
  "expired",
];

export function RequestsPage() {
  const [botId, setBotId] = useQueryParam("bot");
  const [stateParam, setState] = useQueryParam("state");
  const state = PAST_STATES.find((s) => s === stateParam);
  const [loaded, reload] = useLoad(async () => {
    const [open, past] = await Promise.all([
      api.requests({ state: "proposed", limit: 200 }),
      api.requests({
        ...(botId ? { botId } : {}),
        ...(state ? { state } : {}),
        limit: 200,
      }),
    ]);
    return { open, past: past.filter((c) => c.state !== "proposed") };
  }, [botId, state]);

  // Cards as they became since the lists were read. Kept apart from the
  // lists, so that cards answered at the same time do not undo each other.
  const [changed, setChanged] = useState<ReadonlyMap<string, ApiCard>>(
    new Map(),
  );
  const onChange = useCallback(
    (card: ApiCard) => setChanged((m) => new Map(m).set(card.requestId, card)),
    [],
  );

  const lists =
    loaded.kind === "ready"
      ? splitRequests([...loaded.value.open, ...loaded.value.past], changed)
      : undefined;
  const draw = (c: ApiCard) =>
    c.approval ? (
      <ApprovalCard key={c.requestId} card={c} onChange={onChange} />
    ) : (
      <ConfirmCard key={c.requestId} card={c} onChange={onChange} />
    );

  return (
    <section className="grid gap-4" aria-label="Requests">
      <NotReady state={loaded} what="list" onRetry={reload} />
      {lists && (
        <>
          <h2 className={sectionTitle}>Waiting for you</h2>
          {lists.open.length === 0 ? (
            <Empty>Nothing is waiting for you.</Empty>
          ) : (
            <div
              className="grid gap-4"
              data-testid="open-requests"
              data-stagger
            >
              {lists.open.map(draw)}
            </div>
          )}
          <Separator />
          <h2 className={sectionTitle}>Past</h2>
          <div className="grid gap-3 wide:flex wide:flex-wrap wide:items-end">
            <BotFilter value={botId} onChange={setBotId} />
            <Field label="State" className="wide:max-w-xs">
              <Choice
                value={state ?? ALL}
                options={[
                  { value: ALL, label: "Every state" },
                  ...PAST_STATES.map((s) => ({
                    value: s,
                    label: requestStateLabels[s],
                  })),
                ]}
                onChange={(v) => setState(v === ALL ? undefined : v)}
              />
            </Field>
          </div>
          {lists.past.length === 0 ? (
            <Empty>No past requests.</Empty>
          ) : (
            <div
              className="grid gap-4"
              data-testid="past-requests"
              data-stagger
            >
              {lists.past.map(draw)}
            </div>
          )}
        </>
      )}
    </section>
  );
}
