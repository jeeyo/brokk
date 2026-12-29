// Phase 9: "About this bot" (/bots/{id}/about), read-only. The bot is set up
// by asking it in its conversation; each part here has an "Ask to change"
// link that opens the conversation with a starting sentence in the input.
// What stays a control here: renaming (Phase 9: a name changes nothing the
// bot does), muting, resuming a paused timer or trigger, using an offered default,
// the LINE chats it may send to and the sandbox card (none of these ever go
// through a conversation, Phase 7), and deleting the bot. The instructions
// are drawn as Markdown (no HTML, links or images), like a bot's reply.

import { Clamp } from "../components/Clamp";
import { TextWithUrls } from "../components/UrlText";
import {
  BellIcon,
  BrainIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  NewspaperIcon,
  PencilLineIcon,
} from "lucide-react";
import { Avatar } from "../components/AppBar";

/** A quick action under the bot's name: an icon over a word. */
const tileClass =
  "grid min-h-16 content-center justify-items-center gap-1 rounded-2xl bg-muted/40 px-1 py-2 text-xs font-medium text-foreground no-underline select-none active:bg-muted";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "../api/client";
import type {
  ApiBot,
  ApiRunSummary,
  ApiTimer,
  ApiTrigger,
  ApiWatch,
} from "../api/phase3";
import { viewApi, type ViewSummary } from "../api/views";
import { memoryClient } from "../api/memory";
import { DeleteButton } from "../components/DeleteButton";
import { SwitchField } from "../components/Field";
import { itemLinkClass, Link, useNavigate } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import { Markdown } from "../components/Markdown";
import { Notice, Problem } from "../components/Notice";
import { Pill } from "../components/Pill";
import { SandboxCard } from "../components/SandboxCard";
import { BotRegistrySection } from "../components/BotRegistrySection";
import { Section } from "../components/Section";
import {
  formatDateTime,
  formatSeconds,
  label,
  originLabels,
  runStatusLabels,
} from "../format";
import { LineSendSection } from "../components/LineSendSection";
import { displayName } from "../integrations";
import { accessWords, askPath } from "../chat";
import { useLoad } from "../load";
import { botNameProblem } from "./Bots";

function Ask({ botId, text }: { botId: string; text: string }) {
  return (
    <Link to={askPath(botId, text)} className={itemLinkClass}>
      <PencilLineIcon aria-hidden className="mr-1 size-4" />
      Ask to change
    </Link>
  );
}

const record = "grid min-w-0 gap-1 rounded-lg border p-3 wrap-anywhere";

function Line({ name, children }: { name: string; children: ReactNode }) {
  return (
    <p className="m-0 text-sm">
      <span className="text-muted-foreground">{name}: </span>
      {children}
    </p>
  );
}

/** What a timer or trigger does: three lines, then "Show all". */
function Does({ text }: { text: string }) {
  return (
    <div className="text-sm wrap-anywhere">
      <Clamp lines={3}>
        <span className="text-muted-foreground">Does: </span>
        <TextWithUrls text={text} />
      </Clamp>
    </div>
  );
}

export function BotAboutPage({ id }: { id: string }) {
  const [state, reload, set] = useLoad(() => api.bot(id), [id]);
  const navigate = useNavigate();

  if (state.kind !== "ready")
    return (
      <section aria-label="Bot">
        <NotReady state={state} what="bot" onRetry={reload} />
      </section>
    );
  const bot = state.value;
  const setTimer = (t: ApiTimer) =>
    set({ ...bot, timers: bot.timers.map((x) => (x.id === t.id ? t : x)) });
  const setTrigger = (t: ApiTrigger) =>
    set({ ...bot, triggers: bot.triggers.map((x) => (x.id === t.id ? t : x)) });
  const setWatch = (w: ApiWatch) =>
    set({ ...bot, watches: bot.watches.map((x) => (x.id === w.id ? w : x)) });

  return (
    <section className="grid gap-5" aria-label={`About ${bot.name}`}>
      <header className="grid justify-items-center gap-2 pt-2 text-center">
        <Avatar name={bot.name} className="size-20 text-2xl" />
        <NameHeading bot={bot} onSaved={set} />
        <p className="m-0 max-w-sm text-sm text-muted-foreground">
          To change its setup, ask {bot.name} in the chat. Each change is shown
          on a card for you to confirm.
        </p>
      </header>
      <nav className="grid grid-cols-4 gap-2" aria-label="This bot">
        <Link to={`/bots/${bot.id}`} className={tileClass} testId="chat-link">
          <MessageSquareIcon aria-hidden className="size-5" />
          Chat
        </Link>
        <Link to={`/feed?bot=${bot.id}`} className={tileClass}>
          <NewspaperIcon aria-hidden className="size-5" />
          Feed
        </Link>
        <Link to={`/alerts?bot=${bot.id}`} className={tileClass}>
          <BellIcon aria-hidden className="size-5" />
          Alerts
        </Link>
        <MemoryLink botId={bot.id} />
      </nav>
      <Mute bot={bot} onSaved={set} />
      <Instructions bot={bot} onSaved={set} />
      <Grants bot={bot} />
      <LineSendSection botId={bot.id} />
      <Section id="timers-h" title="Timers">
        {bot.timers.length === 0 && <Empty>No timers.</Empty>}
        {bot.timers.map((t) => (
          <TimerAbout key={t.id} timer={t} onSaved={setTimer} />
        ))}
        <div>
          <Ask botId={bot.id} text="Add a timer that " />
        </div>
      </Section>
      <Section id="triggers-h" title="Triggers">
        {bot.triggers.length === 0 && <Empty>No triggers.</Empty>}
        {bot.triggers.map((t) => (
          <TriggerAbout key={t.id} trigger={t} onSaved={setTrigger} />
        ))}
        <div>
          <Ask botId={bot.id} text="Add a trigger that " />
        </div>
      </Section>
      <Section id="watches-h" title="Watches">
        {bot.watches.length === 0 && <Empty>No watches.</Empty>}
        {bot.watches.map((w) => (
          <WatchAbout key={w.id} watch={w} onSaved={setWatch} />
        ))}
        <div>
          <Ask botId={bot.id} text="Keep an eye on " />
        </div>
      </Section>
      <Section id="settings-h" title="Settings">
        <Line name="Target calendar">
          {bot.settings.targetCalendar ?? "None"}
        </Line>
        <Line name="Target task list">
          {bot.settings.targetTaskList ?? "None"}
        </Line>
        <div>
          <Ask botId={bot.id} text="Put new events in the calendar " />
        </div>
      </Section>
      <SandboxCard bot={bot} onSaved={set} />
      <RecentRuns botId={bot.id} />
      <BotViews botId={bot.id} />
      <BotRegistrySection bot={bot} onChanged={set} />
      <Section id="delete-h" title="Delete" label="Delete this bot">
        <div>
          <DeleteButton
            what={bot.name}
            description="This deletes the bot with its timers, triggers, watches, conversation, requests, runs, feed posts and alerts. It cannot be undone."
            onDelete={async () => {
              await api.deleteBot(bot.id);
              navigate("/bots");
            }}
          />
        </div>
      </Section>
    </section>
  );
}

/** The name, with Rename: the owner renames directly (a name changes nothing the bot does). */
function NameHeading({
  bot,
  onSaved,
}: {
  bot: ApiBot;
  onSaved: (b: ApiBot) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(bot.name);
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim().normalize("NFC");
    const bad = clean === "" ? "Give it a name." : botNameProblem(clean);
    if (bad) {
      setProblem(bad);
      return;
    }
    if (clean === bot.name) {
      setEditing(false);
      return;
    }
    setBusy(true);
    try {
      onSaved(await api.updateBot(bot.id, { name: clean }));
      toast.success(`Renamed to ${clean}.`);
      setEditing(false);
      setProblem(undefined);
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "conflict"
          ? "Another bot has this name."
          : "Could not rename the bot.",
      );
    }
    setBusy(false);
  };

  if (!editing)
    return (
      <div className="flex min-w-0 items-center justify-center gap-1">
        <h2 className="m-0 min-w-0 font-heading text-2xl font-semibold wrap-anywhere">
          {bot.name}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          className="size-10 rounded-full text-muted-foreground"
          aria-label="Rename"
          onClick={() => {
            setName(bot.name);
            setProblem(undefined);
            setEditing(true);
          }}
        >
          <PencilLineIcon aria-hidden />
        </Button>
      </div>
    );
  return (
    <form
      className="grid w-full gap-2"
      onSubmit={(e) => void save(e)}
      aria-label="Rename"
    >
      <div className="flex flex-wrap gap-2">
        <Input
          className="min-w-0 flex-1"
          aria-label="Name"
          value={name}
          maxLength={40}
          autoFocus
          autoComplete="off"
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setName(e.target.value);
            setProblem(botNameProblem(e.target.value));
          }}
        />
        <Button type="submit" disabled={busy}>
          Save
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => setEditing(false)}
        >
          Cancel
        </Button>
      </div>
      {problem && <Problem>{problem}</Problem>}
    </form>
  );
}

/** Muting stops the bot's notifications, not the bot. */
function Mute({ bot, onSaved }: { bot: ApiBot; onSaved: (b: ApiBot) => void }) {
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const save = async (muted: boolean) => {
    if (busy) return;
    setBusy(true);
    setProblem(false);
    try {
      onSaved(await api.updateBot(bot.id, { muted }));
    } catch {
      setProblem(true);
    }
    setBusy(false);
  };
  return (
    <Section id="mute-h" title="Notifications">
      <SwitchField
        label="Mute this bot"
        checked={bot.muted}
        onChange={(v) => void save(v)}
      />
      <p className="m-0 text-sm text-muted-foreground">
        A muted bot keeps working, and its messages and alerts still show in
        brokk.
      </p>
      {problem && <Problem>Could not save.</Problem>}
    </Section>
  );
}

function Instructions({
  bot,
  onSaved,
}: {
  bot: ApiBot;
  onSaved: (b: ApiBot) => void;
}) {
  const [problem, setProblem] = useState(false);
  const useDefault = async () => {
    setProblem(false);
    try {
      onSaved(await api.applyDefaultInstructions(bot.id));
      toast.success("Using the new default instructions.");
    } catch {
      setProblem(true);
    }
  };
  return (
    <Section id="instructions-h" title="Instructions">
      {bot.instructions.trim() === "" ? (
        <Empty>No instructions yet. Tell the bot what to do in the chat.</Empty>
      ) : (
        <div
          className="min-w-0 rounded-lg border p-3 wrap-anywhere"
          data-testid="instructions"
        >
          <Clamp lines={8}>
            <Markdown text={bot.instructions} />
          </Clamp>
        </div>
      )}
      {bot.offeredInstructions.offered && (
        <Notice
          action={
            <Button variant="outline" onClick={() => void useDefault()}>
              Use the new default
            </Button>
          }
        >
          brokk offers new default instructions for this bot.
        </Notice>
      )}
      {problem && <Problem>Could not use the new default.</Problem>}
      <div>
        <Ask botId={bot.id} text="Change your instructions so that " />
      </div>
    </Section>
  );
}

/** The integrations this bot holds, and what it may do with each (Phase 9: not every integration there is). */
function Grants({ bot }: { bot: ApiBot }) {
  const held = bot.grants.filter((g) => g.capabilities.length > 0);
  return (
    <Section id="grants-h" title="Integrations">
      {held.length === 0 && (
        <Empty>None yet. Ask {bot.name} for access to an integration.</Empty>
      )}
      {held.map((g) => (
        <Line key={g.integration} name={displayName(g.integration)}>
          {accessWords(g.capabilities)}
        </Line>
      ))}
      <div>
        <Ask botId={bot.id} text="Give yourself access to " />
      </div>
    </Section>
  );
}

function Paused({
  pausedAt,
  failureStreak,
  onResume,
}: {
  pausedAt: string | null;
  failureStreak: number;
  onResume: () => Promise<void>;
}) {
  const [problem, setProblem] = useState(false);
  if (!pausedAt) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Pill tone="warn">Paused</Pill>
      <span className="text-sm text-muted-foreground">
        after {failureStreak} failures in a row, {formatDateTime(pausedAt)}
      </span>
      <Button
        variant="outline"
        onClick={() => {
          setProblem(false);
          onResume().catch(() => setProblem(true));
        }}
      >
        Resume
      </Button>
      {problem && <Problem>Could not resume.</Problem>}
    </div>
  );
}

function TimerAbout({
  timer,
  onSaved,
}: {
  timer: ApiTimer;
  onSaved: (t: ApiTimer) => void;
}) {
  return (
    <div className={record} data-testid="timer">
      <strong>{timer.label}</strong>
      <Line name="When">{timer.scheduleText}</Line>
      <Does text={timer.instruction} />
      {!timer.enabled && <Pill tone="muted">Off</Pill>}
      <Paused
        pausedAt={timer.pausedAt}
        failureStreak={timer.failureStreak}
        onResume={async () => onSaved(await api.resumeTimer(timer.id))}
      />
    </div>
  );
}

function TriggerAbout({
  trigger,
  onSaved,
}: {
  trigger: ApiTrigger;
  onSaved: (t: ApiTrigger) => void;
}) {
  return (
    <div className={record} data-testid="trigger">
      <strong>{trigger.label}</strong>
      <Line name="On">
        {displayName(trigger.integration)}: {trigger.filterText}
      </Line>
      <Line name="Collects">{formatSeconds(trigger.collectSeconds)}</Line>
      <Does text={trigger.instruction} />
      {!trigger.enabled && <Pill tone="muted">Off</Pill>}
      <Paused
        pausedAt={trigger.pausedAt}
        failureStreak={trigger.failureStreak}
        onResume={async () => onSaved(await api.resumeTrigger(trigger.id))}
      />
    </div>
  );
}

const watchAnswers: Readonly<Record<string, string>> = {
  yes: "yes",
  unsure: "unsure",
  no: "no",
};

/** Phase 13: a watch, with what the small model last answered. */
function WatchAbout({
  watch,
  onSaved,
}: {
  watch: ApiWatch;
  onSaved: (w: ApiWatch) => void;
}) {
  const last = watch.lastJudged;
  return (
    <div className={record} data-testid="watch">
      <strong>{watch.label}</strong>
      <Line name="Watches">{watch.sourceText}</Line>
      <Line name="Looks for">{watch.choices.join(", ")}</Line>
      {watch.ownerNames.length > 0 && (
        <Line name="Other names for you">{watch.ownerNames.join(", ")}</Line>
      )}
      <Does text={watch.instruction} />
      <Line name="Checks">{watch.timingText}</Line>
      <Line name="Started the bot today">
        {watch.wakesToday} of at most {watch.maxWakesPerDay}
      </Line>
      <Line name="Last checked">
        {watch.lastCheckedAt ? formatDateTime(watch.lastCheckedAt) : "Not yet"}
      </Line>
      {last && (
        <Line name="Last answer">
          {label(watchAnswers, last.outcome)}
          {last.probability !== null &&
            ` (${Math.round(last.probability * 100)}% yes)`}
          , {formatDateTime(last.at)}
        </Line>
      )}
      {!watch.enabled && <Pill tone="muted">Off</Pill>}
      <Paused
        pausedAt={watch.pausedAt}
        failureStreak={watch.failureStreak}
        onResume={async () => onSaved(await api.resumeWatch(watch.id))}
      />
    </div>
  );
}

// ---------------------------------------------------------------- links

const linkList = "m-0 grid list-none gap-1 p-0";
const runRow =
  "-mx-2 flex min-h-11 items-center gap-2 rounded-lg px-2 text-foreground no-underline wrap-anywhere hover:bg-muted active:bg-muted";

function RecentRuns({ botId }: { botId: string }) {
  const [state] = useLoad(() => api.runs({ botId, limit: 10 }), [botId]);
  const list: ApiRunSummary[] = state.kind === "ready" ? state.value : [];
  return (
    <Section id="runs-h" title="Recent runs">
      {state.kind === "ready" && list.length === 0 && (
        <Empty>No runs yet.</Empty>
      )}
      <ul className={linkList}>
        {list.map((r) => (
          <li key={r.id}>
            <Link to={`/runs/${r.id}`} className={runRow}>
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
                <span className="font-medium text-primary">
                  {label(originLabels, r.origin)}
                </span>
                <span>{label(runStatusLabels, r.status)}</span>
                <time
                  className="ml-auto text-sm text-muted-foreground"
                  dateTime={r.queuedAt}
                >
                  {formatDateTime(r.queuedAt)}
                </time>
              </span>
              <ChevronRightIcon
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** Views read per page of the bot's view list. */
export const VIEWS_PAGE = 20;

/**
 * Views from runs without a conversation (timer, trigger and handed-task
 * runs): title, time, the run, and delete. A conversation's views are in the
 * conversation.
 */
function BotViews({ botId }: { botId: string }) {
  const [more, setMore] = useState(false);
  const [older, setOlder] = useState<ViewSummary[]>([]);
  const [problem, setProblem] = useState(false);
  const [state, , set] = useLoad(async () => {
    const list = await viewApi.botViews(botId, { limit: VIEWS_PAGE });
    setMore(list.length === VIEWS_PAGE);
    setOlder([]);
    return list;
  }, [botId]);
  const all = state.kind === "ready" ? [...state.value, ...older] : [];
  const shown = all.filter((v) => v.conversationId === null);

  const loadOlder = async () => {
    const last = all[all.length - 1];
    if (!last) return;
    setProblem(false);
    try {
      const list = await viewApi.botViews(botId, {
        before: last.id,
        limit: VIEWS_PAGE,
      });
      setMore(list.length === VIEWS_PAGE);
      setOlder((o) => [...o, ...list]);
    } catch {
      setProblem(true);
    }
  };
  const remove = async (v: ViewSummary) => {
    await viewApi.deleteView(v.id);
    if (state.kind === "ready") set(state.value.filter((x) => x.id !== v.id));
    setOlder((o) => o.filter((x) => x.id !== v.id));
  };

  return (
    <Section id="views-h" title="Views">
      {state.kind === "ready" && shown.length === 0 && (
        <Empty>No views from timers, triggers, watches or handed tasks.</Empty>
      )}
      {state.kind === "error" && <Problem>Could not read the views.</Problem>}
      {shown.length > 0 && (
        <ul className="m-0 grid list-none gap-2 p-0" data-testid="views">
          {shown.map((v) => (
            <li
              key={v.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-1.5 wrap-anywhere"
              data-testid="view-row"
            >
              <strong className="min-w-0">{v.title}</strong>
              <span className="text-sm text-muted-foreground">
                {formatDateTime(v.createdAt)}
              </span>
              <span className="ml-auto flex flex-wrap items-center gap-2">
                {v.runId && (
                  <Link to={`/runs/${v.runId}`} className={itemLinkClass}>
                    Run
                  </Link>
                )}
                <DeleteButton what="view" onDelete={() => remove(v)} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {more && (
        <div>
          <Button variant="outline" onClick={() => void loadOlder()}>
            Older views
          </Button>
        </div>
      )}
      {problem && <Problem>Could not read older views.</Problem>}
    </Section>
  );
}

/** The most private pages counted for the Memory link; more reads "200+". */
const MEMORY_COUNT_MAX = 200;

/** "Memory (12)": the bot's Memory page, with its private page count. */
function MemoryLink({ botId }: { botId: string }) {
  const [state] = useLoad(
    () =>
      memoryClient.memoryPages({
        botId,
        scope: "private",
        limit: MEMORY_COUNT_MAX,
      }),
    [botId],
  );
  const count =
    state.kind !== "ready"
      ? undefined
      : state.value.length >= MEMORY_COUNT_MAX
        ? `${MEMORY_COUNT_MAX}+`
        : String(state.value.length);
  return (
    <Link
      to={`/bots/${botId}/memory`}
      className={tileClass}
      testId="memory-link"
    >
      <BrainIcon aria-hidden className="size-5" />
      Memory
      {count !== undefined && (
        <span
          className="text-xs text-muted-foreground"
          data-testid="memory-count"
        >
          ({count} {count === "1" ? "page" : "pages"})
        </span>
      )}
    </Link>
  );
}
