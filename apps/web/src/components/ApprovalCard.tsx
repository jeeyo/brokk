// The approval card of a calendar proposal (Phase 5) or a LINE message, drawn from brokk-core's
// card data with a fixed layout: heading and state, the target calendar or
// task list, the date in full in English with the weekday, the Thai line
// with the Buddhist-era year and the relative line, the rows as an old/new
// table, the quoted source, the coverage stamp, attempts and the failure's
// fixed sentence, and Approve and Dismiss (or Retry, or "Written").
//
// Every value is plain text: never Markdown, a link or an image. Approve,
// Dismiss and Retry send only the id. It shares no code with A2UI rendering.

import { useEffect, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { useCardOpen } from "./cardOpen";
import { ApiError } from "../api/client";
import type { ApiCard } from "../api/phase3";
import {
  inFlight,
  PROPOSAL_POLL_MS,
  proposalApi,
  type ProposalSource,
} from "../api/proposals";
import { formatDateTime, label, requestStateLabels } from "../format";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { CoverageStamp } from "./CoverageStamp";
import { Link, linkClass } from "./Link";
import { Meta } from "./Meta";
import { Problem } from "./Notice";
import { Pill, requestTone } from "./Pill";
import { SourceQuote } from "./SourceQuote";
import { WrongButton } from "./WrongButton";
import type { ApiWrongMark } from "../api/phase3";

type Action = "approve" | "dismiss" | "retry";

const answeredElsewhere: Readonly<Record<string, string>> = {
  not_proposed: "This card was already answered.",
  not_failed: "This card is not failed any more.",
};

const outcomeText: Readonly<Record<string, string>> = {
  done: "Written to the calendar.",
  already_applied:
    "Written to the calendar (an earlier attempt had already done it).",
};

const messageOutcomeText: Readonly<Record<string, string>> = {
  done: "Sent on LINE.",
  already_applied: "Sent on LINE (an earlier attempt had already done it).",
};

const targetLabel = { event: "Calendar", task: "Task list", message: "To" };

export function ApprovalCard({
  card,
  onChange,
}: {
  card: ApiCard;
  onChange?: (card: ApiCard) => void;
}) {
  const [open, toggleOpen] = useCardOpen(card.state);
  const [busy, setBusy] = useState<Action | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [mark, setMark] = useState<ApiWrongMark | null>(null);
  const a = card.approval;

  // An approved card is read again every 2 seconds until done or failed.
  const polling = inFlight(card);
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => {
      proposalApi.proposal(card.requestId).then(
        (next) => onChange?.(next),
        () => {},
      );
    }, PROPOSAL_POLL_MS);
    return () => window.clearInterval(timer);
  }, [polling, card.requestId, onChange]);

  const act = async (action: Action) => {
    setBusy(action);
    setProblem(undefined);
    try {
      onChange?.(await proposalApi[action](card.requestId));
    } catch (err) {
      if (err instanceof ApiError && err.code && answeredElsewhere[err.code]) {
        setProblem(answeredElsewhere[err.code]);
        try {
          onChange?.(await proposalApi.proposal(card.requestId));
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

  if (!a) return null;
  const isMessage = a.itemKind === "message";
  const isCreate = a.rows.every((r) => r.old === null);
  const isDelete = a.rows.every((r) => r.new === null);

  return (
    <Card
      role="article"
      className={cn(
        "min-w-0 gap-3",
        card.state === "proposed" && "ring-2 ring-primary/60",
      )}
      data-testid="approval-card"
      data-request-id={card.requestId}
      data-state={card.state}
      aria-label={a.heading}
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
            {a.heading}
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
          <Meta className="text-foreground">
            <span>
              For <strong>{card.bot.name}</strong>
            </span>
            <span>
              {targetLabel[a.itemKind]}:{" "}
              <strong data-testid="card-target">{a.target.name}</strong>
            </span>
          </Meta>

          {a.when && (
            <div className="grid gap-0.5" data-testid="card-when">
              <p
                className="m-0 font-semibold wrap-anywhere"
                data-testid="when-text"
              >
                {a.when.text}
              </p>
              <p
                className="m-0 wrap-anywhere"
                lang="th"
                data-testid="when-thai"
              >
                {a.when.thai}
              </p>
              {a.when.relative && (
                <p
                  className={cn(
                    "m-0 text-sm",
                    a.when.warning
                      ? "w-fit rounded bg-warning px-1.5 text-warning-foreground"
                      : "text-muted-foreground",
                  )}
                  data-testid="when-relative"
                >
                  {a.when.relative}
                </p>
              )}
            </div>
          )}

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
              {a.rows.map((r) => (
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
                        r.old !== r.new
                          ? "text-muted-foreground line-through"
                          : "",
                      )}
                      data-testid="card-old"
                    >
                      {r.old ?? "None"}
                    </TableCell>
                  )}
                  {!isDelete && (
                    <TableCell className={cellClass()} data-testid="card-new">
                      {r.new ?? "None"}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <Source source={a.source} />
          <CoverageStamp stamp={a.stamp} />

          {card.state === "done" && a.result && (
            <p className="m-0 font-semibold" data-testid="card-written">
              {a.result.plain
                ? "Sent on LINE without end-to-end encryption."
                : ((isMessage ? messageOutcomeText : outcomeText)[
                    a.result.outcome
                  ] ?? a.result.outcome)}
            </p>
          )}
          {card.failure && (
            <Problem data-testid="card-failure">{card.failureText}</Problem>
          )}
          <Meta>
            <span>
              {card.state === "proposed"
                ? `Expires ${formatDateTime(card.expiresAt)}`
                : card.answeredAt
                  ? `Answered ${formatDateTime(card.answeredAt)}`
                  : `Proposed ${formatDateTime(card.createdAt)}`}
            </span>
            {a.attempts > 0 && (
              <span data-testid="card-attempts">
                {a.attempts} {a.attempts === 1 ? "attempt" : "attempts"}
              </span>
            )}
            {card.runId && (
              <Link to={`/runs/${card.runId}`} className={linkClass}>
                Run
              </Link>
            )}
          </Meta>
          {card.state === "proposed" && isMessage && (
            <p className="m-0 text-sm text-muted-foreground">
              Sent from your own LINE account. The chat sees it as your message.
            </p>
          )}
          {(card.state === "proposed" || card.state === "failed") &&
            a.allowPlain && (
              <p className="m-0 text-sm" data-testid="card-plain">
                May be sent without end-to-end encryption, if this chat takes no
                encrypted messages. LINE can read it then.
              </p>
            )}
          {card.state === "proposed" && (
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy !== undefined}
                onClick={() => void act("approve")}
              >
                {isMessage ? "Send" : "Approve"}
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
          {card.runId && (
            <WrongButton
              runId={card.runId}
              targetKind="request"
              targetId={card.requestId}
              mark={mark}
              onChange={setMark}
            />
          )}
        </CardContent>
      </div>
    </Card>
  );
}

function Source({ source }: { source: ProposalSource }) {
  return (
    <div className="grid gap-2" data-testid="card-source">
      <Separator />
      <p className="m-0 text-xs text-muted-foreground">Based on</p>
      {source.kind === "messages" &&
        source.messages.map((m) => (
          <SourceQuote
            key={m.eventSeq}
            testId="source-message"
            from={m.fromOwner ? "You" : (m.senderName ?? "Someone")}
            chat={m.chatName ?? "A chat"}
            at={m.sentAt}
          >
            {m.text ?? "(no text)"}
          </SourceQuote>
        ))}
      {source.kind === "owner_turn" && (
        <SourceQuote testId="source-owner" from="Your request" at={source.at}>
          {source.text}
        </SourceQuote>
      )}
      {source.kind === "handed_task" && (
        <SourceQuote testId="source-task" from="Handed task">
          {source.text}
        </SourceQuote>
      )}
    </div>
  );
}

function cellClass(extra?: string): string {
  return cn("py-2 align-top whitespace-pre-wrap wrap-anywhere", extra);
}
