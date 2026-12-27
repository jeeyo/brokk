// Alerts, newest first: the alert's title above the bot's text, the quoted
// source messages, the draft reply with a copy button, read state, the
// stamp, the run link and the "wrong" control. Filters by bot and by unread.
// Notification settings (PushSetup) sit above the list. `?focus=<alert id>`
// (where a tapped push leads) scrolls to that alert and highlights it.

import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
} from "@/components/ui/card";
import { api } from "../api/client";
import type { ApiAlert } from "../api/phase3";
import { BotFilter } from "../components/BotFilter";
import { CoverageStamp } from "../components/CoverageStamp";
import { DeleteButton } from "../components/DeleteButton";
import { CheckField } from "../components/Field";
import { PushSetup } from "../components/PushSetup";
import { itemLinkClass, Link } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import { Pill } from "../components/Pill";
import { Markdown } from "../components/Markdown";
import { SourceQuote } from "../components/SourceQuote";
import { WrongButton } from "../components/WrongButton";
import { cn } from "@/lib/utils";
import { formatDateTime } from "../format";
import { useLoad } from "../load";
import { useQueryParam } from "../query";
import { PAGE_SIZE } from "./Feed";

/** Pages read, at most, while looking for the alert named by `?focus=`. */
export const FOCUS_PAGES = 10;

/** An alert, with the Phase 6 title (null or absent when it has none). */
type TitledAlert = ApiAlert & { title?: string | null };

function focusFromLocation(): string | undefined {
  const v = new URLSearchParams(window.location.search).get("focus");
  return v && /^[0-9A-Za-z-]{1,64}$/.test(v) ? v : undefined;
}

export function AlertsPage() {
  const [focus] = useState(focusFromLocation);
  const [botId, setBotId] = useQueryParam("bot");
  const [unreadParam, setUnreadParam] = useQueryParam("unread");
  const unread = unreadParam === "1";
  const [older, setOlder] = useState<ApiAlert[]>([]);
  const [more, setMore] = useState(true);
  const [state, reload, set] = useLoad(async () => {
    setOlder([]);
    const list = await api.alerts({
      botId,
      limit: PAGE_SIZE,
      ...(unread ? { unread: true } : {}),
    });
    setMore(list.length === PAGE_SIZE);
    return list;
  }, [botId, unread]);

  const loadOlder = async (last: ApiAlert | undefined) => {
    if (!last) return;
    const list = await api.alerts({
      botId,
      before: last.id,
      limit: PAGE_SIZE,
      ...(unread ? { unread: true } : {}),
    });
    setMore(list.length === PAGE_SIZE);
    setOlder((o) => [...o, ...list]);
  };

  const replace = (a: ApiAlert) => {
    if (state.kind === "ready")
      set(state.value.map((x) => (x.id === a.id ? a : x)));
    setOlder((o) => o.map((x) => (x.id === a.id ? a : x)));
  };
  const remove = async (a: ApiAlert) => {
    await api.deleteAlert(a.id);
    if (state.kind === "ready") set(state.value.filter((x) => x.id !== a.id));
    setOlder((o) => o.filter((x) => x.id !== a.id));
  };

  const items = state.kind === "ready" ? [...state.value, ...older] : [];

  // The alert a push named: read older pages until it is in the list.
  const [searched, setSearched] = useState(0);
  const found = focus !== undefined && items.some((a) => a.id === focus);
  const lastId = items[items.length - 1]?.id;
  useEffect(() => {
    if (!focus || found || state.kind !== "ready" || !more) return;
    if (searched >= FOCUS_PAGES) return;
    setSearched((n) => n + 1);
    void loadOlder(items[items.length - 1]).catch(() => setMore(false));
    // Runs again as each page arrives (lastId changes).
  }, [focus, found, state.kind, more, lastId]);

  return (
    <section className="grid gap-4" aria-label="Alerts">
      <PushSetup />
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <BotFilter value={botId} onChange={setBotId} />
        <CheckField
          label="Unread only"
          checked={unread}
          onChange={(on) => setUnreadParam(on ? "1" : undefined)}
        />
      </div>
      <NotReady state={state} what="list" onRetry={reload} />
      {state.kind === "ready" && items.length === 0 && (
        <Empty>{unread ? "No unread alerts." : "No alerts."}</Empty>
      )}
      {/* `contents`: the alerts stay in the section's grid; they rise in
          one after another (data-stagger, src/index.css). */}
      <div className="contents" data-stagger>
        {items.map((a) => (
          <AlertItem
            key={a.id}
            alert={a}
            focused={a.id === focus}
            onChange={replace}
            onDelete={() => remove(a)}
          />
        ))}
      </div>
      {state.kind === "ready" && more && items.length > 0 && (
        <Button
          variant="outline"
          className="justify-self-start"
          onClick={() => void loadOlder(items[items.length - 1])}
        >
          Older alerts
        </Button>
      )}
    </section>
  );
}

function AlertItem({
  alert: a,
  focused,
  onChange,
  onDelete,
}: {
  alert: TitledAlert;
  focused: boolean;
  onChange: (a: ApiAlert) => void;
  onDelete: () => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: "start" });
  }, [focused]);

  const markRead = async () => {
    try {
      onChange({ ...a, ...(await api.markAlertRead(a.id)) });
    } catch {
      // Stays unread; the button remains.
    }
  };

  const copy = async () => {
    if (!a.draftReply) return;
    try {
      await navigator.clipboard.writeText(a.draftReply);
      setCopied(true);
      toast.success("Reply copied. Paste it into LINE.");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      toast.error("Could not copy the reply.");
    }
  };

  return (
    <Card
      ref={ref}
      role="article"
      aria-current={focused ? "true" : undefined}
      className={cn("scroll-mt-4", focused && "ring-3 ring-primary")}
      data-testid="alert"
      data-id={a.id}
      data-focused={focused ? "true" : undefined}
    >
      <CardHeader className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <strong>{a.botName}</strong>
        {!a.readAt && <Pill tone="warn">Unread</Pill>}
        <time className="text-sm text-muted-foreground" dateTime={a.createdAt}>
          {formatDateTime(a.createdAt)}
        </time>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-3 text-base">
        {a.title && (
          <h2
            className="m-0 font-heading text-lg font-semibold wrap-anywhere"
            data-testid="alert-title"
          >
            {a.title}
          </h2>
        )}
        <Markdown text={a.text} />
        {a.sources.length > 0 && (
          <div className="grid gap-2" data-testid="alert-sources">
            {a.sources.map((s, i) => (
              <SourceQuote
                key={i}
                from={s.senderName}
                chat={s.chatName}
                at={s.sentAt}
              >
                {s.text ?? "This message is no longer stored."}
              </SourceQuote>
            ))}
          </div>
        )}
        {a.draftReply && (
          <div
            className="grid justify-items-start gap-2 rounded-lg border px-3 py-2"
            data-testid="draft-reply"
          >
            <p className="m-0 text-xs text-muted-foreground">Draft reply</p>
            <p className="m-0 whitespace-pre-wrap wrap-anywhere">
              {a.draftReply}
            </p>
            <Button variant="outline" onClick={copy}>
              {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {copied ? "Copied" : "Copy reply"}
            </Button>
          </div>
        )}
        <CoverageStamp stamp={a.stamp} />
      </CardContent>
      <CardFooter className="flex-wrap gap-2">
        {!a.readAt && (
          <Button variant="outline" onClick={markRead}>
            Mark read
          </Button>
        )}
        {a.turnSeq !== null && (
          <Link
            to={`/bots/${a.botId}?turn=${a.turnSeq}`}
            className={itemLinkClass}
            testId="chat-link"
          >
            Open in chat
          </Link>
        )}
        {a.runId && (
          <Link
            to={`/runs/${a.runId}`}
            className={itemLinkClass}
            testId="run-link"
          >
            Run
          </Link>
        )}
        {a.runId && (
          <WrongButton
            runId={a.runId}
            targetKind="alert"
            targetId={a.id}
            mark={a.wrong}
            onChange={(wrong) => onChange({ ...a, wrong })}
          />
        )}
        <DeleteButton what="alert" onDelete={onDelete} />
      </CardFooter>
    </Card>
  );
}
