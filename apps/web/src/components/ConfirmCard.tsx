// A confirmation card, drawn from brokk-core's card data with a fixed
// layout: heading, bot, the rows as an old/new table, expiry, state, and
// Confirm and Dismiss (or Retry when failed). Phase 9: an instructions card
// shows a line-by-line diff instead of the table. The buttons send only the
// request id. Row values are the only text a model may have written; they
// are shown as plain text, never as Markdown, links or images.

import { useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { useCardOpen } from "./cardOpen";
import { api, ApiError } from "../api/client";
import type { ApiCard } from "../api/phase3";
import {
  formatDateTime,
  label,
  requestFailureLabels,
  requestStateLabels,
} from "../format";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { Link, linkClass } from "./Link";
import { Meta } from "./Meta";
import { Problem } from "./Notice";
import { Pill, requestTone } from "./Pill";
import { lineDiff } from "../diff";

type Action = "confirm" | "dismiss" | "retry";

/** Phase 9: a row a change keeps as it is: shown once, not struck through. */
function unchanged(r: ApiCard["rows"][number]): boolean {
  return r.old !== null && r.new !== null && r.old === r.new;
}

const answeredElsewhere: Readonly<Record<string, string>> = {
  not_proposed: "This card was already answered.",
  not_failed: "This card is not failed any more.",
};

export function ConfirmCard({
  card,
  onChange,
}: {
  card: ApiCard;
  onChange?: (card: ApiCard) => void;
}) {
  const [open, toggleOpen] = useCardOpen(card.state);
  const [busy, setBusy] = useState<Action | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const isCreate = card.rows.every((r) => r.old === null);
  const isDelete = card.rows.every((r) => r.new === null);

  const act = async (action: Action) => {
    setBusy(action);
    setProblem(undefined);
    try {
      const next =
        action === "confirm"
          ? await api.confirmRequest(card.requestId)
          : action === "dismiss"
            ? await api.dismissRequest(card.requestId)
            : await api.retryRequest(card.requestId);
      onChange?.(next);
    } catch (err) {
      if (err instanceof ApiError && err.code && answeredElsewhere[err.code]) {
        setProblem(answeredElsewhere[err.code]);
        try {
          onChange?.(await api.request(card.requestId));
        } catch {
          // Keep the card as it is.
        }
      } else {
        setProblem("brokk could not answer. Try again.");
      }
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Card
      role="article"
      className={cn(
        "min-w-0 gap-3",
        card.state === "proposed" && "ring-2 ring-primary/60",
      )}
      data-testid="confirm-card"
      data-request-id={card.requestId}
      data-state={card.state}
      aria-label={card.heading}
    >
      <CardHeader className="p-0">
        <button
          type="button"
          className="flex w-full cursor-pointer items-center gap-2 px-4 text-left select-none"
          aria-expanded={open}
          data-testid="card-toggle"
          onClick={toggleOpen}
        >
          <h3 className="m-0 min-w-0 flex-1 font-heading text-base font-semibold wrap-anywhere">
            {card.heading}
          </h3>
          <Pill tone={requestTone(card.state)} data-testid="card-state">
            {label(requestStateLabels, card.state)}
          </Pill>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        </button>
      </CardHeader>
      {/* Folded: still on the page, hidden until opened. */}
      <div hidden={!open}>
        <CardContent className="grid min-w-0 gap-3">
          <p className="m-0 text-sm">
            For <strong>{card.bot.name}</strong>
          </p>
          {card.subject === "instructions" ? (
            <InstructionsDiff
              before={card.rows[0]?.old ?? ""}
              after={card.rows[0]?.new ?? ""}
            />
          ) : (
            <Table className="table-fixed">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead
                    scope="col"
                    className="w-[28%] pl-0 text-xs text-muted-foreground"
                  >
                    Field
                  </TableHead>
                  {!isCreate && (
                    <TableHead
                      scope="col"
                      className="text-xs text-muted-foreground"
                    >
                      Now
                    </TableHead>
                  )}
                  {!isDelete && (
                    <TableHead
                      scope="col"
                      className="text-xs text-muted-foreground"
                    >
                      {isCreate ? "Value" : "New"}
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {card.rows.map((r) => (
                  <TableRow key={r.label} className="hover:bg-transparent">
                    <TableHead
                      scope="row"
                      className="h-auto py-2 pl-0 align-top font-normal whitespace-pre-wrap text-muted-foreground wrap-anywhere"
                    >
                      {r.label}
                    </TableHead>
                    {!isCreate && (
                      <TableCell
                        className={cellClass(
                          unchanged(r)
                            ? "text-muted-foreground"
                            : "text-muted-foreground line-through",
                        )}
                        data-testid="card-old"
                      >
                        {r.old ?? "None"}
                      </TableCell>
                    )}
                    {!isDelete && (
                      <TableCell
                        className={cellClass(
                          unchanged(r)
                            ? "text-muted-foreground italic"
                            : undefined,
                        )}
                        data-testid="card-new"
                      >
                        {unchanged(r) ? "No change" : (r.new ?? "None")}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {card.failure && (
            <Problem data-testid="card-failure">
              {card.failureText ?? label(requestFailureLabels, card.failure)}
            </Problem>
          )}
          <Meta>
            <span>
              {card.state === "proposed"
                ? `Expires ${formatDateTime(card.expiresAt)}`
                : card.answeredAt
                  ? `Answered ${formatDateTime(card.answeredAt)}`
                  : `Asked ${formatDateTime(card.createdAt)}`}
            </span>
            {card.runId && (
              <Link to={`/runs/${card.runId}`} className={linkClass}>
                Run
              </Link>
            )}
          </Meta>
          {card.state === "proposed" && (
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy !== undefined}
                onClick={() => void act("confirm")}
              >
                Confirm
              </Button>
              <Button
                variant="outline"
                disabled={busy !== undefined}
                onClick={() => void act("dismiss")}
              >
                Dismiss
              </Button>
            </div>
          )}
          {card.state === "failed" && (
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy !== undefined}
                onClick={() => void act("retry")}
              >
                Retry
              </Button>
            </div>
          )}
          {problem && <Problem role="status">{problem}</Problem>}
        </CardContent>
      </div>
    </Card>
  );
}

/** Row values: plain text, kept whole (line breaks shown, long words wrapped). */
function cellClass(extra?: string): string {
  return cn("py-2 align-top whitespace-pre-wrap wrap-anywhere", extra);
}

/** Phase 9: the instructions card's change, line by line, as plain text. */
export function InstructionsDiff({
  before,
  after,
}: {
  before: string;
  after: string;
}) {
  const lines = lineDiff(before === "(none)" ? "" : before, after);
  return (
    <div
      className="grid max-h-[50vh] overflow-auto rounded-md border font-mono text-sm"
      data-testid="instructions-diff"
    >
      {lines.map((l, i) => (
        <p
          key={i}
          className={cn(
            "m-0 px-2 py-0.5 whitespace-pre-wrap wrap-anywhere",
            l.kind === "removed" &&
              "bg-destructive/10 text-destructive line-through dark:bg-destructive/20",
            l.kind === "added" && "bg-primary/10 dark:bg-primary/20",
            l.kind === "same" && "text-muted-foreground",
          )}
          data-testid={`diff-${l.kind}`}
        >
          <span aria-hidden className="mr-2 select-none">
            {l.kind === "removed" ? "−" : l.kind === "added" ? "+" : " "}
          </span>
          <span className="sr-only">
            {l.kind === "removed"
              ? "Removed: "
              : l.kind === "added"
                ? "Added: "
                : ""}
          </span>
          {l.text || " "}
        </p>
      ))}
    </div>
  );
}
