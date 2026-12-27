// A bot's one conversation (Phase 9: the bot's page): the turns, newest at
// the bottom, loaded 100 at a time upward; the input; the streamed reply;
// confirmation cards in place; notes from hand-offs; the posts and alerts of
// its timer and trigger runs; brokk's own `mark` lines; "Start fresh"; and
// "waiting for N runs" while the owner run is queued. A calendar proposal's
// card (one with `approval`) is drawn with ApprovalCard, every other card
// with ConfirmCard. A `view` turn (Phase 6) is drawn in place with A2uiView.
//
// The query may hold `ask` (text put in the input, from "Ask to change" on
// the About page), `turn` (a seq) or `alert` (an alert id, from a push) to
// scroll to.

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  InfoIcon,
  PaperclipIcon,
  RotateCcwIcon,
  SendIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { api, ApiError } from "../api/client";
import { ATTACH_MAX_BYTES, sandboxApi } from "../api/sandbox";
import type {
  ApiCard,
  ApiConversationPage,
  ApiTurn,
  RunStatus,
} from "../api/phase3";
import type { StoredView as ApiView } from "../api/views";
import { followRun } from "../api/stream";
import { A2uiView } from "../components/A2uiView";
import { AppBarActions, useAppBarTitle } from "../components/AppBar";
import { ApprovalCard } from "../components/ApprovalCard";
import { ConfirmCard } from "../components/ConfirmCard";
import { CoverageStamp } from "../components/CoverageStamp";
import { Link, linkClass } from "../components/Link";
import { Pill } from "../components/Pill";
import { Empty, NotReady } from "../components/LoadState";
import { TextWithUrls } from "../components/UrlText";
import { Meta } from "../components/Meta";
import { Problem } from "../components/Notice";
import { Markdown } from "../components/Markdown";
import { TypingDots } from "../components/TypingDots";
import {
  runsAhead,
  formatDateTime,
  formatMs,
  label,
  runFailureLabels,
} from "../format";
import {
  chatQuery,
  composerAction,
  elapsed,
  firstCardOf,
  liveOnCard,
  liveOnStatus,
  mergePage,
  samePage,
  startLive,
  stepsLine,
  type Live,
} from "../chat";
import { useLoad } from "../load";

const plain = "m-0 whitespace-pre-wrap wrap-anywhere";
const ownerBubble =
  "max-w-[85%] min-w-0 justify-self-end rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-primary-foreground wrap-anywhere [&_a]:text-primary-foreground [&_p.text-muted-foreground]:text-primary-foreground/70";
const botBubble =
  "max-w-[92%] min-w-0 justify-self-start rounded-2xl rounded-bl-md bg-muted px-3.5 py-2 text-foreground wrap-anywhere";
/** The time and Run link under a message: small, no underline. */
const metaLink = "font-medium no-underline opacity-80 active:opacity-60";

export const TURNS_PAGE = 100;
export const TURN_MAX = 20_000;
/** Files one message may carry (as the server's ATTACHMENTS_MAX). */
export const ATTACHMENTS_MAX = 10;
/** After a send, how long the button that turned into Stop ignores a tap. */
export const STOP_GUARD_MS = 600;
export const QUEUE_POLL_MS = 3_000;
/** While the page is open, how often to look for the bot's new turns. */
export const CONV_POLL_MS = 5_000;
/** How close to the bottom still counts as following it. */
export const STICK_PX = 100;

/** Phase 9: `/bots/{id}`, the bot's conversation. */
export function BotChatPage({ botId }: { botId: string }) {
  const [state, reload] = useLoad(() => api.bot(botId), [botId]);
  if (state.kind !== "ready")
    return (
      <section aria-label="Conversation">
        <NotReady state={state} what="bot" onRetry={reload} />
      </section>
    );
  return <ConversationPage id={state.value.conversationId} />;
}

export function ConversationPage({ id }: { id: string }) {
  const [query] = useState(() => chatQuery(window.location.search));
  const [state, reload, set] = useLoad(
    () => api.conversation(id, undefined, TURNS_PAGE),
    [id],
  );
  const [live, setLive] = useState<Live | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  /** The run being stopped, until its stream says it ended. */
  const [stopping, setStopping] = useState<string | undefined>();
  const stopRef = useRef<(() => void) | undefined>(undefined);
  const pageRef = useRef(state);
  pageRef.current = state;

  /** Reads the newest page and merges it into the page on screen. */
  const mergeIn = useCallback(async () => {
    const latest = await api.conversation(id, undefined, TURNS_PAGE);
    const current = pageRef.current;
    if (current.kind !== "ready") {
      set(latest);
      return;
    }
    const merged = mergePage(current.value, latest);
    // A poll that changed nothing must not re-render the chat.
    if (!samePage(merged, current.value)) set(merged);
  }, [id, set]);

  const refreshLatest = useCallback(async () => {
    try {
      await mergeIn();
    } catch {
      reload();
    }
  }, [mergeIn, reload]);

  const poll = useCallback(async () => {
    try {
      await mergeIn();
    } catch {
      // A missed poll is retried on the next tick.
    }
  }, [mergeIn]);

  const follow = useCallback(
    (runId: string, status: RunStatus, elapsedMs?: number) => {
      stopRef.current?.();
      setLive(startLive(runId, status, elapsedMs, Date.now()));
      stopRef.current = followRun(runId, {
        // The first status sets the clock from the server's elapsed time.
        status: (e) =>
          setLive((l) =>
            l && l.runId === runId ? liveOnStatus(l, e, Date.now()) : l,
          ),
        // The first text after subscribing is the reply so far (core's
        // runEvents), so a page opened mid-reply shows all of it.
        text: ({ text }) =>
          setLive((l) =>
            l && l.runId === runId ? { ...l, text: l.text + text } : l,
          ),
        tool: ({ tool }) =>
          setLive((l) =>
            l && l.runId === runId ? { ...l, tools: [...l.tools, tool] } : l,
          ),
        card: () => {
          setLive((l) => (l && l.runId === runId ? liveOnCard(l) : l));
          void refreshLatest();
        },
        done: ({ status: s }) => {
          setLive(undefined);
          const failed = (r: { status: RunStatus; failure: string | null }) => {
            if (r.status !== "failed") return;
            setProblem("The bot's run failed.");
            setFailure(r.failure ?? "unknown");
          };
          if (s === "failed" || s === null)
            api.run(runId).then(failed, () => {});
          void refreshLatest();
        },
        error: () => {
          setLive(undefined);
          void refreshLatest();
        },
      });
    },
    [refreshLatest],
  );

  // Follow a run that is already queued or running when the page opens.
  const activeRunId =
    state.kind === "ready" ? state.value.activeRun?.runId : undefined;
  const activeStatus =
    state.kind === "ready" ? state.value.activeRun?.status : undefined;
  useEffect(() => {
    if (activeRunId && activeStatus && live?.runId !== activeRunId) {
      // Read from the ref, not a dependency: it changes on every poll.
      const current = pageRef.current;
      const elapsedMs =
        current.kind === "ready"
          ? current.value.activeRun?.elapsedMs
          : undefined;
      follow(activeRunId, activeStatus, elapsedMs);
    }
    // live is read only to avoid following twice.
  }, [activeRunId, activeStatus, follow, live?.runId]);

  useEffect(() => () => stopRef.current?.(), []);

  // While queued: "waiting for N runs".
  const queuedRun = live?.status === "queued" ? live.runId : undefined;
  useEffect(() => {
    if (!queuedRun) return;
    let cancelled = false;
    const read = () =>
      api.queue().then(
        (q) => {
          if (!cancelled)
            setLive((l) =>
              l && l.runId === queuedRun
                ? { ...l, waitingFor: runsAhead(q, queuedRun) }
                : l,
            );
        },
        () => {},
      );
    void read();
    const timer = window.setInterval(read, QUEUE_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [queuedRun]);

  // While the page is open, the bot's timer and trigger runs post turns
  // (posts, alerts, notes, cards) with no stream of their own: look for
  // them, so the chat catches up without a reload.
  useEffect(() => {
    if (state.kind !== "ready") return;
    const read = () => {
      // A hidden tab is not read; the next visible tick catches up.
      if (document.visibilityState === "hidden") return;
      void poll();
    };
    const timer = window.setInterval(read, CONV_POLL_MS);
    return () => window.clearInterval(timer);
  }, [state.kind, poll]);

  const turnCount = state.kind === "ready" ? state.value.turns.length : 0;
  // Phase 9: the turns scroll in their own box. A turn the query names is
  // scrolled to once; otherwise the box follows the newest turn and the
  // streamed reply, only when a turn is added or the reply grows, so
  // answering a card leaves it where it is. It stops following when the
  // owner scrolls up, and follows again at the bottom.
  const scrollRef = useRef<HTMLDivElement>(null);
  const keepFromBottom = useRef<number | undefined>(undefined);
  const [focusSeq, setFocusSeq] = useState<number | undefined>();
  const focused = useRef(false);
  const stick = useRef(true);
  const ready = state.kind === "ready";
  const newestSeq =
    state.kind === "ready" ? (state.value.turns.at(-1)?.seq ?? 0) : 0;
  const liveSize = live ? live.text.length + live.tools.length : -1;
  useEffect(() => {
    const current = pageRef.current;
    if (current.kind !== "ready") return;
    if (!focused.current) {
      focused.current = true;
      const target =
        query.seq ??
        current.value.turns.find(
          (t) => query.alertId !== undefined && t.post?.id === query.alertId,
        )?.seq;
      const el =
        target !== undefined ? document.getElementById(`turn-${target}`) : null;
      if (el) {
        setFocusSeq(target);
        el.scrollIntoView?.({ block: "center" });
        return;
      }
    }
    if (!stick.current) return;
    const frame = window.requestAnimationFrame(() => {
      const box = scrollRef.current;
      if (box) box.scrollTop = box.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [ready, newestSeq, liveSize, query]);

  // Older turns go in above: keep the turns on screen where they were.
  useLayoutEffect(() => {
    const box = scrollRef.current;
    const fromBottom = keepFromBottom.current;
    if (!box || fromBottom === undefined) return;
    box.scrollTop = box.scrollHeight - fromBottom;
    keepFromBottom.current = undefined;
  }, [turnCount]);

  /** Turns sent from this screen, which rise in as they are added. */
  const sentHere = useRef(new Set<string>());

  // Phase 9: what is on screen counts as seen.
  useEffect(() => {
    if (newestSeq > 0) api.markRead(id).catch(() => {});
  }, [id, newestSeq]);

  if (state.kind !== "ready")
    return (
      <section aria-label="Conversation">
        <NotReady state={state} what="conversation" onRetry={reload} />
      </section>
    );
  const page = state.value;

  const loadOlder = async () => {
    const current = pageRef.current;
    if (current.kind !== "ready") return;
    const first = current.value.turns[0];
    if (!first) return;
    try {
      const older = await api.conversation(id, first.seq, TURNS_PAGE);
      const box = scrollRef.current;
      if (box) keepFromBottom.current = box.scrollHeight - box.scrollTop;
      set({
        ...current.value,
        turns: [...older.turns, ...current.value.turns],
        cards: { ...older.cards, ...current.value.cards },
        views: { ...older.views, ...current.value.views },
        hasOlder: older.hasOlder,
      });
    } catch {
      setProblem("Could not load older turns.");
    }
  };

  const send = async (
    text: string,
    attachments: string[] = [],
  ): Promise<boolean> => {
    setProblem(undefined);
    setFailure(undefined);
    try {
      const { turnId, runId, steered } = await api.sendTurn(
        id,
        text,
        attachments,
      );
      sentHere.current.add(turnId);
      const last = page.turns[page.turns.length - 1];
      const turn: ApiTurn = {
        id: turnId,
        seq: (last?.seq ?? 0) + 1,
        role: "owner",
        text,
        requestId: null,
        runId: null,
        viewId: null,
        post: null,
        tookMs: null,
        createdAt: new Date().toISOString(),
      };
      set({
        ...page,
        turns: [...page.turns, turn],
        activeRun: steered
          ? page.activeRun
          : { runId, status: "queued", elapsedMs: 0 },
      });
      // A steered run is followed already, unless it was started elsewhere.
      if (!steered) follow(runId, "queued", 0);
      else if (live?.runId !== runId) follow(runId, "running");
      return true;
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "busy"
          ? "The bot is still stopping. Try again in a moment."
          : "Could not send. Try again.",
      );
      return false;
    }
  };

  const stop = async () => {
    if (!live) return;
    const { runId } = live;
    setProblem(undefined);
    setFailure(undefined);
    setStopping(runId);
    try {
      // The run's stream says when it has ended.
      await api.cancelRun(runId);
    } catch (err) {
      setStopping(undefined);
      // `conflict`: it ended by itself meanwhile.
      if (err instanceof ApiError && err.code === "conflict")
        void refreshLatest();
      else setProblem("Could not stop. Try again.");
    }
  };

  const setCard = (card: ApiCard) =>
    set({
      ...page,
      cards: { ...page.cards, [card.requestId]: card },
    });

  const startFresh = async () => {
    setProblem(undefined);
    setFailure(undefined);
    try {
      await api.startFresh(id);
      await refreshLatest();
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "busy"
          ? "Wait for the bot to finish answering."
          : "Could not start fresh.",
      );
    }
  };

  // The reply so far goes above the run's first card, once that is here.
  const leadCard = live?.text.trim()
    ? firstCardOf(page.turns, live.runId)
    : undefined;

  const checkpointFailed =
    failure === "checkpoint_failed" ||
    (page.conversation.offerNew && !live && failure === undefined);

  return (
    <section
      className="flex min-h-0 flex-1 flex-col gap-3"
      aria-label="Conversation"
    >
      <ChatBar
        conversation={page.conversation}
        onStartFresh={startFresh}
        busy={live !== undefined}
      />
      {/* Phase 9: the turns scroll here; the page itself does not grow. */}
      <div
        ref={scrollRef}
        onScroll={() => {
          const box = scrollRef.current;
          if (box)
            stick.current =
              box.scrollHeight - box.scrollTop - box.clientHeight < STICK_PX;
        }}
        className="-mx-2 min-h-0 flex-1 overflow-y-auto overscroll-none px-2 py-1"
        data-testid="turns-scroll"
      >
        <div className="grid content-start gap-3" data-testid="turns">
          {page.hasOlder && (
            <Button
              variant="outline"
              className="justify-self-center"
              onClick={loadOlder}
            >
              Older turns
            </Button>
          )}
          {page.turns.length === 0 && !live && (
            <Empty>
              No messages yet. Ask {page.conversation.botName} anything, or ask
              it to change how it works.
            </Empty>
          )}
          {page.turns.map((t) => (
            <Fragment key={t.id}>
              {live && t.id === leadCard && <LiveLead text={live.text} />}
              <div
                id={`turn-${t.seq}`}
                className={cn(
                  "grid min-w-0 scroll-mt-4 rounded-xl",
                  // A message sent from here rises into place (src/index.css);
                  // turns already there, or loaded as older, stay still.
                  sentHere.current.has(t.id) && "animate-rise",
                  focusSeq === t.seq &&
                    "ring-2 ring-ring ring-offset-2 ring-offset-background",
                )}
              >
                <Turn
                  turn={t}
                  cards={page.cards}
                  views={page.views}
                  onCard={setCard}
                />
              </div>
            </Fragment>
          ))}
          {live && <LiveReply live={leadCard ? { ...live, text: "" } : live} />}
        </div>
      </div>
      {(problem || checkpointFailed) && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2"
          role="status"
        >
          <Problem>
            {checkpointFailed
              ? label(runFailureLabels, "checkpoint_failed")
              : (problem ?? "")}
          </Problem>
          {checkpointFailed && (
            <Button variant="outline" onClick={startFresh}>
              Start fresh
            </Button>
          )}
        </div>
      )}
      <Composer
        onSend={send}
        onStop={stop}
        stopping={live !== undefined && stopping === live.runId}
        busy={live !== undefined}
        initial={query.ask}
        botId={page.conversation.botId}
      />
    </section>
  );
}

/** The chat's app bar: the bot's name, its About page, and Start fresh. */
function ChatBar({
  conversation,
  onStartFresh,
  busy,
}: {
  conversation: ApiConversationPage["conversation"];
  onStartFresh: () => void;
  busy: boolean;
}) {
  useAppBarTitle(conversation.botName);
  return (
    <AppBarActions>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-11 rounded-full"
            aria-label="Start fresh"
            onClick={onStartFresh}
            disabled={busy}
          >
            <RotateCcwIcon aria-hidden className="size-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          Start fresh: the bot stops being given the messages so far. They stay
          here.
        </TooltipContent>
      </Tooltip>
      <Link
        to={`/bots/${conversation.botId}/about`}
        className="grid size-11 place-items-center rounded-full text-foreground active:bg-muted"
        testId="about-link"
        label="About this bot"
      >
        <InfoIcon aria-hidden className="size-5" />
      </Link>
    </AppBarActions>
  );
}

function Turn({
  turn,
  cards,
  views,
  onCard,
}: {
  turn: ApiTurn;
  cards: Record<string, ApiCard>;
  views: Record<string, ApiView>;
  onCard: (c: ApiCard) => void;
}) {
  if (turn.role === "view") {
    const view = turn.viewId ? views[turn.viewId] : undefined;
    if (!view)
      return (
        <p
          className="m-0 justify-self-start text-sm text-muted-foreground"
          data-testid="turn-view-deleted"
        >
          View deleted.
        </p>
      );
    return (
      <div
        className="w-full max-w-full min-w-0 justify-self-start rounded-xl border bg-card px-3 py-2.5 text-card-foreground"
        data-testid="turn-view"
      >
        <A2uiView view={view} />
        <Meta className="mt-2 text-xs">
          <time dateTime={turn.createdAt}>
            {formatDateTime(turn.createdAt)}
          </time>
          {turn.runId && (
            <Link to={`/runs/${turn.runId}`} className={linkClass}>
              Run
            </Link>
          )}
        </Meta>
      </div>
    );
  }
  if (turn.role === "card") {
    const card = turn.requestId ? cards[turn.requestId] : undefined;
    return card ? (
      <div className="min-w-0">
        {card.approval ? (
          <ApprovalCard card={card} onChange={onCard} />
        ) : (
          <ConfirmCard card={card} onChange={onCard} />
        )}
      </div>
    ) : null;
  }
  if (turn.role === "mark") {
    return (
      <p
        className="m-0 justify-self-center px-4 text-center text-sm text-muted-foreground wrap-anywhere"
        data-testid="turn-mark"
      >
        {turn.text}
      </p>
    );
  }
  if (turn.role === "note") {
    return (
      <div
        className="grid gap-1 rounded-xl border border-dashed px-3 py-2.5 wrap-anywhere"
        data-testid="turn-note"
      >
        <p className="m-0 text-xs text-muted-foreground">
          Result of a handed task
        </p>
        <Markdown text={turn.text ?? ""} />
        {turn.runId && (
          <Link to={`/runs/${turn.runId}`} className={linkClass}>
            Run
          </Link>
        )}
      </div>
    );
  }
  const owner = turn.role === "owner";
  const post = turn.post;
  return (
    <div
      className={owner ? ownerBubble : botBubble}
      data-testid={
        owner ? "turn-owner" : post ? `turn-${post.kind}` : "turn-bot"
      }
    >
      {post && (
        <p className="m-0 mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {post.kind === "alert" && <Pill tone="warn">Alert</Pill>}
          <span>{postOrigin(post.origin)}</span>
        </p>
      )}
      {post?.title && (
        <p className="m-0 mb-1 font-semibold wrap-anywhere">{post.title}</p>
      )}
      {owner ? (
        <p className={plain}>
          <TextWithUrls text={turn.text ?? ""} />
        </p>
      ) : (
        <Markdown text={turn.text ?? ""} />
      )}
      {post?.draftReply && (
        <div className="mt-2 grid gap-1 rounded-md border border-dashed px-2 py-1.5">
          <p className="m-0 text-xs text-muted-foreground">Draft reply</p>
          <p className={plain}>{post.draftReply}</p>
        </div>
      )}
      {post && (
        <div className="mt-2">
          <CoverageStamp stamp={post.stamp} />
        </div>
      )}
      <Meta className="mt-1 text-xs">
        <time dateTime={turn.createdAt}>{formatDateTime(turn.createdAt)}</time>
        {turn.tookMs !== null && (
          <span data-testid="turn-took">Took {formatMs(turn.tookMs)}</span>
        )}
        {turn.runId && (
          <Link to={`/runs/${turn.runId}`} className={metaLink}>
            Run
          </Link>
        )}
      </Meta>
    </div>
  );
}

/** Phase 9: which kind of run wrote a post. */
function postOrigin(origin: NonNullable<ApiTurn["post"]>["origin"]): string {
  switch (origin) {
    case "timer":
      return "From a timer";
    case "trigger":
      return "From a trigger";
    case "watch":
      return "From a watch";
    case "handed_task":
      return "From a handed task";
    default:
      return "Posted";
  }
}

/** The reply so far, above the run's first card, while the run goes on. */
function LiveLead({ text }: { text: string }) {
  return (
    <div className={botBubble} data-testid="live-lead">
      <Markdown text={text} />
    </div>
  );
}

function LiveReply({ live }: { live: Live }) {
  // Phase 9: the elapsed time, and the finished steps in words, so a long
  // wait shows that the bot is working.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const clock = elapsed(now - live.since);
  return (
    <div
      className={cn(botBubble, "animate-rise")}
      data-testid="live-reply"
      aria-live="polite"
    >
      {live.status === "waiting_sandbox" ? (
        <p className="m-0 text-muted-foreground" data-testid="waiting-sandbox">
          Waiting for the sandbox to start
        </p>
      ) : live.status === "queued" ? (
        <p className="m-0 text-muted-foreground" data-testid="waiting">
          {live.waitingFor && live.waitingFor > 0
            ? `Waiting for ${live.waitingFor} ${live.waitingFor === 1 ? "run" : "runs"}`
            : "Queued"}
        </p>
      ) : live.text ? (
        // Drawn as the stored reply will be, so it does not change look
        // when the run ends.
        <div data-testid="streamed-text">
          <Markdown text={live.text} />
        </div>
      ) : (
        <p className="m-0 flex items-center gap-2 text-muted-foreground">
          <TypingDots />
          Working <span className="tabular-nums">{clock}</span>
        </p>
      )}
      {live.tools.length > 0 && (
        <p
          className="m-0 mt-1 text-xs text-muted-foreground"
          data-testid="live-steps"
        >
          {stepsLine(live.tools)}
        </p>
      )}
    </div>
  );
}

/** One file picked in the composer: uploading, then ready (with its id) or failed. */
interface Picked {
  key: string;
  name: string;
  size: number;
  id?: string;
  problem?: string;
}

function attachProblem(err: unknown): string {
  const code = err instanceof ApiError ? err.code : undefined;
  if (code === "needs_shell")
    return "This bot needs the shell to work on files: turn it on in About, Sandbox.";
  if (code === "sandbox_disabled")
    return "Files need sandboxes, which are off.";
  if (code === "files_unavailable")
    return "Bots here cannot open files: their sandboxes have no shell.";
  if (code === "too_large" || (err instanceof ApiError && err.status === 413))
    return "Over 25 MB.";
  return "Could not attach.";
}

function sizeLabel(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Composer({
  onSend,
  onStop,
  stopping,
  busy,
  initial,
  botId,
}: {
  onSend: (text: string, attachments: string[]) => Promise<boolean>;
  onStop: () => void;
  stopping: boolean;
  /** The bot is answering: a message steers it, an empty box stops it. */
  busy: boolean;
  /** Phase 9: a starting sentence from "Ask to change". */
  initial: string;
  botId: string;
}) {
  const [text, setText] = useState(initial);
  const [sending, setSending] = useState(false);
  const [files, setFiles] = useState<Picked[]>([]);
  const [canAttach, setCanAttach] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const sentAt = useRef(0);
  const action = composerAction(busy, text, files.length);

  useEffect(() => {
    let cancelled = false;
    sandboxApi.config().then(
      (c) => {
        if (!cancelled) setCanAttach(c.tools.includes("shell"));
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const pick = (list: FileList | null) => {
    for (const file of Array.from(list ?? []).slice(0, ATTACHMENTS_MAX)) {
      const key = `${file.name}-${file.size}-${Math.random()}`;
      const tooBig = file.size > ATTACH_MAX_BYTES;
      setFiles((f) => [
        ...f,
        {
          key,
          name: file.name,
          size: file.size,
          ...(tooBig ? { problem: "Over 25 MB." } : {}),
        },
      ]);
      if (tooBig) continue;
      sandboxApi.attach(botId, file).then(
        (a) =>
          setFiles((f) =>
            f.map((p) =>
              p.key === key ? { ...p, id: a.id, name: a.name } : p,
            ),
          ),
        (err: unknown) =>
          setFiles((f) =>
            f.map((p) =>
              p.key === key ? { ...p, problem: attachProblem(err) } : p,
            ),
          ),
      );
    }
    if (input.current) input.current.value = "";
  };

  const ready = files.filter((f) => f.id).map((f) => f.id as string);
  const uploading = files.some((f) => !f.id && !f.problem);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const typed = text.trim();
    const t =
      typed ||
      (ready.length
        ? ready.length === 1
          ? "Please look at the attached file."
          : "Please look at the attached files."
        : "");
    if (!t || t.length > TURN_MAX || uploading || sending || stopping) return;
    setSending(true);
    if (await onSend(t, ready)) {
      sentAt.current = Date.now();
      setText("");
      setFiles([]);
    }
    setSending(false);
  };
  return (
    <form
      // One column no wider than the page, or a long file name widens it.
      className="grid shrink-0 grid-cols-1 gap-2 bg-background pb-1"
      onSubmit={submit}
      aria-label="Message"
    >
      {files.length > 0 && (
        <ul
          className="m-0 flex list-none flex-wrap gap-2 p-0"
          aria-label="Attached files"
          data-testid="attachments"
        >
          {files.map((f) => (
            <li
              key={f.key}
              className={cn(
                "flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-sm",
                f.problem && "border-destructive/50 text-destructive",
              )}
              data-testid="attachment"
            >
              <PaperclipIcon className="size-3.5 shrink-0" aria-hidden />
              <span
                className={cn(
                  "flex min-w-0 gap-x-1.5",
                  f.problem && "flex-col",
                )}
              >
                <span className="min-w-0 truncate">{f.name}</span>
                <span
                  className={cn(
                    "text-muted-foreground",
                    f.problem ? "wrap-anywhere" : "shrink-0",
                  )}
                >
                  {f.problem ?? (f.id ? sizeLabel(f.size) : "Uploading…")}
                </span>
              </span>
              <button
                type="button"
                className="ml-0.5 shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:text-foreground"
                aria-label={`Remove ${f.name}`}
                onClick={() =>
                  setFiles((all) => all.filter((p) => p.key !== f.key))
                }
              >
                <XIcon className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-1 rounded-3xl border bg-muted/40 p-1 focus-within:ring-3 focus-within:ring-ring/30">
        {canAttach && (
          <>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              data-testid="attach-input"
              onChange={(e) => pick(e.target.files)}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-10 shrink-0 rounded-full text-muted-foreground"
              aria-label="Attach files"
              onClick={() => input.current?.click()}
            >
              <PaperclipIcon aria-hidden />
            </Button>
          </>
        )}
        <Textarea
          // Grows with its text, as a phone's message field.
          className="field-sizing-content max-h-[40vh] min-h-10 min-w-0 flex-1 resize-none rounded-none border-0 bg-transparent px-2 py-2 shadow-none focus-visible:ring-0 dark:bg-transparent"
          aria-label="Message"
          value={text}
          maxLength={TURN_MAX}
          rows={1}
          autoFocus={initial !== ""}
          placeholder="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(e);
          }}
        />
        <Button
          type={action === "stop" ? "button" : "submit"}
          size="icon"
          className="size-10 shrink-0 rounded-full"
          aria-label={
            action === "send" ? "Send" : stopping ? "Stopping" : "Stop"
          }
          disabled={
            sending ||
            stopping ||
            (action === "send" &&
              (uploading || (!text.trim() && ready.length === 0)))
          }
          onClick={
            action === "stop"
              ? () => {
                  // The second tap of a double tap on Send is not a stop.
                  if (Date.now() - sentAt.current > STOP_GUARD_MS) onStop();
                }
              : undefined
          }
        >
          {action === "stop" ? (
            <SquareIcon aria-hidden className="size-4 fill-current" />
          ) : (
            <SendIcon aria-hidden className="size-[18px]" />
          )}
        </Button>
      </div>
    </form>
  );
}
