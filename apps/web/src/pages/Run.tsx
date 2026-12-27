// The run page: origin, instruction, status and failure, times and
// durations, tokens, the messages read (late arrivals marked), each tool call
// with its time, arguments and result, the model's output, wrong marks and
// the stamp text. Content is shown as plain text. Phase 6: the run's views,
// each drawn with A2uiView, and for a `view_image` call the image's type and
// size (never the picture, which brokk-core does not keep). Phase 8: links to
// the run's trace and logs in Grafana when brokk-core has address templates
// for them, else the trace id with a copy button.

import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { api, ApiError } from "../api/client";
import type { ApiWrongMark } from "../api/phase3";
import { viewApi, type StoredView } from "../api/views";
import { A2uiView } from "../components/A2uiView";
import { Link, linkClass } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import { Meta } from "../components/Meta";
import { Notice } from "../components/Notice";
import { Pill } from "../components/Pill";
import { Section } from "../components/Section";
import { WrongButton } from "../components/WrongButton";
import {
  formatDateTime,
  formatMs,
  imageResultLine,
  label,
  originLabels,
  prettyJson,
  runFailureLabels,
  runStatusLabels,
} from "../format";
import { displayName } from "../integrations";
import { useLoad } from "../load";

const targetLabels: Readonly<Record<string, string>> = {
  feed_post: "Feed post",
  alert: "Alert",
  request: "Request",
  run: "This run",
};

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

type Fact = [name: string, value: ReactNode, testId?: string];

/** A run that waits, runs or failed early has no value for some facts. */
const hasValue = ([, value]: Fact) => value !== undefined && value !== "";

const known = (ms: number | null) => (ms === null ? undefined : formatMs(ms));

function tokensText(t: {
  in: number | null;
  out: number | null;
  reasoning: number | null;
}): string {
  return [
    t.in !== null && `${t.in} in`,
    t.out !== null && `${t.out} out`,
    t.reasoning !== null && `${t.reasoning} reasoning`,
  ]
    .filter(Boolean)
    .join(", ");
}

export function RunPage({ id }: { id: string }) {
  const [state, reload, set] = useLoad(() => api.run(id), [id]);
  if (state.kind !== "ready")
    return (
      <section aria-label="Run">
        <NotReady state={state} what="run" onRetry={reload} />
      </section>
    );
  const run = state.value;
  const emptied = run.contentEmptied;
  const runMark = run.wrong.find(
    (m) => m.targetKind === "run" && m.targetId === run.id,
  );
  const setRunMark = (m: ApiWrongMark | null) =>
    set({
      ...run,
      wrong: [
        ...run.wrong.filter((x) => x.targetKind !== "run"),
        ...(m ? [m] : []),
      ],
    });

  const facts: Fact[] = [
    [
      "Bot",
      <Link to={`/bots/${run.botId}`} className={linkClass}>
        {run.botName}
      </Link>,
    ],
    ["Origin", label(originLabels, run.origin), "run-origin"],
    [
      "Status",
      <>
        {label(runStatusLabels, run.status)}
        {run.failure && (
          <span className="text-destructive">
            {" "}
            {label(runFailureLabels, run.failure)}
          </span>
        )}
      </>,
      "run-status",
    ],
    ["Queued", formatDateTime(run.queuedAt)],
    ...(run.waitingSince
      ? ([
          [
            "Sandbox waits",
            <>
              {run.sandboxWaits}, first {formatDateTime(run.waitingSince)}
            </>,
            "run-sandbox-waits",
          ],
        ] as Fact[])
      : []),
    ["Started", formatDateTime(run.startedAt)],
    ["Ended", formatDateTime(run.endedAt)],
    ["Queue wait", known(run.durations.queueWaitMs)],
    ["Session", known(run.durations.sessionMs)],
    ["Model", known(run.durations.modelMs)],
    ["Tools", known(run.durations.toolMs)],
    ["Tokens", tokensText(run.tokens)],
    ["Messages", run.messageCount],
    ...(run.traceId
      ? ([
          [
            "Trace",
            <TraceLinks
              traceId={run.traceId}
              traceUrl={run.traceUrl}
              logsUrl={run.logsUrl}
            />,
            "run-trace",
          ],
        ] as Fact[])
      : []),
  ];

  return (
    <section className="grid gap-4" aria-label="Run" data-testid="run">
      <Card>
        <CardContent className="grid gap-3">
          <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2">
            {facts.filter(hasValue).map(([name, value, testId]) => (
              <Fragment key={name}>
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="m-0 wrap-anywhere" data-testid={testId}>
                  {value}
                </dd>
              </Fragment>
            ))}
          </dl>
          <p
            className="m-0 border-t border-dashed pt-1.5 text-xs text-muted-foreground"
            data-testid="run-stamp"
          >
            {run.stamp.text}
          </p>
          {emptied && (
            <Notice data-testid="content-removed">
              Content removed after one year.
            </Notice>
          )}
        </CardContent>
      </Card>

      <Section id="wrong-h" title="Wrong marks">
        {run.wrong.length > 0 && (
          <ul
            className="m-0 grid list-none gap-2 p-0"
            data-testid="wrong-marks"
          >
            {run.wrong.map((m) => (
              <li key={m.id} data-testid="wrong-mark-row">
                <strong>{label(targetLabels, m.targetKind)}</strong>{" "}
                <span className="text-muted-foreground">
                  {formatDateTime(m.createdAt)}
                </span>
                {m.note && <p className="m-0 italic wrap-anywhere">{m.note}</p>}
              </li>
            ))}
          </ul>
        )}
        <WrongButton
          runId={run.id}
          targetKind="run"
          targetId={run.id}
          mark={runMark ?? null}
          onChange={setRunMark}
        />
      </Section>

      {run.instruction !== null && (
        <Section id="instruction-h" title="Instruction">
          <p className={plain}>{run.instruction}</p>
        </Section>
      )}

      <Section id="reads-h" title="Messages read">
        {run.reads.length === 0 && (
          <Empty>Read no messages from any integration.</Empty>
        )}
        {run.reads.map((r, i) => (
          <div key={i} className="grid gap-1" data-testid="run-read">
            <h3 className="m-0 text-base font-semibold">
              {displayName(r.integration)},{" "}
              {r.source === "batch" ? "batch" : `read ${r.readName ?? ""}`}
            </h3>
            <p className="m-0 text-sm text-muted-foreground">
              {formatDateTime(r.windowFrom)} to {formatDateTime(r.windowTo)},{" "}
              {plural(r.messageCount, "message")} in{" "}
              {plural(r.chatCount, "chat")}
              {r.lateCount > 0 && `, ${plural(r.lateCount, "late arrival")}`}
              {r.leftOut > 0 &&
                `, ${plural(r.leftOut, "older message")} left out`}
            </p>
            {r.messages && r.messages.length > 0 && (
              <ul className="m-0 mt-1 grid list-none gap-2 p-0">
                {r.messages.map((m) => (
                  <li
                    key={m.id}
                    className={cn(
                      "rounded-lg border p-2 wrap-anywhere",
                      m.late && "border-warning-foreground/50",
                    )}
                  >
                    <Meta>
                      {m.senderName && (
                        <span className="font-medium text-foreground">
                          {m.senderName}
                        </span>
                      )}
                      {m.chatName && <span>{m.chatName}</span>}
                      <time dateTime={m.sentAt}>
                        {formatDateTime(m.sentAt)}
                      </time>
                      {m.late && <Pill tone="warn">Late</Pill>}
                    </Meta>
                    <p className={plain}>
                      {m.text ?? "This message is no longer stored."}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </Section>

      <Section id="tools-h" title="Tool calls">
        {run.toolCallList.length === 0 && <Empty>No tool calls.</Empty>}
        <ol className="m-0 grid list-none gap-2 p-0">
          {run.toolCallList.map((c) => (
            <li
              key={c.id}
              className="rounded-lg border p-2 wrap-anywhere"
              data-testid="tool-call"
            >
              <strong>{c.tool}</strong>
              <Meta>
                <span>
                  {c.outcome}
                  {c.errorCode && ` (${c.errorCode})`}
                </span>
                <span>{formatDateTime(c.startedAt)}</span>
                <span>{formatMs(c.durationMs)}</span>
              </Meta>
              {isImageTool(c.tool) && imageResultLine(c.result) && (
                <p
                  className="m-0 text-sm text-muted-foreground"
                  data-testid="tool-call-image"
                >
                  Image: {imageResultLine(c.result)}
                </p>
              )}
              <Disclosure summary="Arguments and result">
                <pre className={pre}>{prettyJson(c.arguments)}</pre>
                <pre className={pre}>{prettyJson(c.result)}</pre>
              </Disclosure>
            </li>
          ))}
        </ol>
      </Section>

      {run.views.length > 0 && (
        <Section id="views-h" title="Views">
          <RunViews views={run.views} />
        </Section>
      )}

      {run.output !== null && (
        <Section id="output-h" title="Output">
          <p className={plain} data-testid="run-output">
            {run.output}
          </p>
        </Section>
      )}

      {run.prompt !== null && (
        <Section id="prompt-h" title="Prompt">
          <Disclosure summary="Show the prompt">
            <pre className={pre}>{run.prompt}</pre>
          </Disclosure>
        </Section>
      )}
    </section>
  );
}

/**
 * The run's trace and logs in Grafana (addresses from brokk-core's settings),
 * or, with no trace address, the trace id and a button that copies it.
 */
function TraceLinks({
  traceId,
  traceUrl,
  logsUrl,
}: {
  traceId: string;
  traceUrl: string | null;
  logsUrl: string | null;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(traceId);
      setCopied(true);
      toast.success("Trace id copied.");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      toast.error("Could not copy the trace id.");
    }
  };
  const link = (href: string, text: string, tip: string, testId: string) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="outline" asChild>
          <a href={href} target="_blank" rel="noreferrer" data-testid={testId}>
            <ExternalLinkIcon aria-hidden />
            {text}
          </a>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
  return (
    <span className="flex flex-wrap items-center gap-2">
      {traceUrl &&
        link(
          traceUrl,
          "Trace",
          "Open the run's trace in Grafana",
          "trace-link",
        )}
      {logsUrl &&
        link(
          logsUrl,
          "Logs",
          "Open the run's log lines in Grafana",
          "logs-link",
        )}
      {!traceUrl && (
        <>
          <code
            className="font-mono text-sm wrap-anywhere"
            data-testid="trace-id"
          >
            {traceId}
          </code>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                onClick={copy}
                aria-label="Copy the trace id"
                data-testid="copy-trace-id"
              >
                {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              No trace address is set; search Tempo for this id.
            </TooltipContent>
          </Tooltip>
        </>
      )}
    </span>
  );
}

/** `view_image`, by its tool name with or without the harness prefix. */
function isImageTool(tool: string): boolean {
  return tool === "view_image" || tool.endsWith("_view_image");
}

/** The run's views, each read whole and drawn in place. */
function RunViews({
  views,
}: {
  views: readonly { id: string; title: string }[];
}) {
  const ids = views.map((v) => v.id).join(",");
  const [state, reload] = useLoad(
    () =>
      Promise.all(
        views.map((v) =>
          viewApi.view(v.id).then(
            (full): StoredView | { id: string; title: string; gone: true } =>
              full,
            (err: unknown) => {
              if (err instanceof ApiError && err.status === 404)
                return { id: v.id, title: v.title, gone: true };
              throw err;
            },
          ),
        ),
      ),
    [ids],
  );
  if (state.kind !== "ready")
    return <NotReady state={state} what="views" onRetry={reload} />;
  return (
    <div className="grid min-w-0 gap-4" data-testid="run-views">
      {state.value.map((v) =>
        "gone" in v ? (
          <p key={v.id} className="m-0 text-muted-foreground">
            {v.title}: view deleted.
          </p>
        ) : (
          <A2uiView key={v.id} view={v} />
        ),
      )}
    </div>
  );
}

const plain = "m-0 whitespace-pre-wrap wrap-anywhere";
const pre =
  "my-2 max-h-[60vh] overflow-auto rounded-lg border bg-muted p-2 font-mono text-sm whitespace-pre-wrap wrap-anywhere";

/** Long content (arguments, results, the prompt) folded away. */
function Disclosure({
  summary,
  children,
}: {
  summary: string;
  children: ReactNode;
}) {
  return (
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 font-medium text-primary [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-4 transition-transform group-open:rotate-90"
        />
        {summary}
      </summary>
      {children}
    </details>
  );
}
