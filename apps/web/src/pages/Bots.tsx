// The owner's bots, like a messaging app's chat list (Phase 9): each with
// its newest turn, its time and the turns the owner has not seen, newest
// first; which bots are working or queued; paused and muted marks; and "New bot", which asks for a name only and opens
// the bot's conversation. Phase 11 step 5: + also offers "From the
// registry", and a bot installed from it shows "Update" when a newer
// version is offered.

import { BellOffIcon, PauseCircleIcon } from "lucide-react";
import { LibraryIcon, PlusIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AppBarActions, Avatar } from "../components/AppBar";
import { Input } from "@/components/ui/input";
import { Field } from "../components/Field";
import { api, ApiError } from "../api/client";
import { Link, useNavigate } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import { Problem } from "../components/Notice";
import { Pill } from "../components/Pill";
import { TypingDots } from "../components/TypingDots";
import type { ApiBotSummary } from "../api/phase3";
import { formatDateTime, formatShortWhen } from "../format";
import { useLoad } from "../load";

/** The core's rule (bots/store.ts): letters in any script, digits, single spaces, - _ and . */
export const BOT_NAME_RE =
  /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}_.-]| (?=[\p{L}\p{M}\p{N}_.-]))*$/u;

export function botNameProblem(raw: string): string | undefined {
  const name = raw.trim();
  if (name === "") return undefined;
  if (name.length > 40) return "At most 40 characters.";
  if (!BOT_NAME_RE.test(name.normalize("NFC")))
    return "Use letters, digits, single spaces, - _ or . (start with a letter or digit).";
  return undefined;
}

/** How often the list reads again while it is open: often enough to follow which bots are working. */
export const BOTS_POLL_MS = 5_000;

/** "2 working, 1 queued", or undefined when no bot has anything to do. */
export function activityLine(
  bots: readonly Pick<ApiBotSummary, "activity">[],
): string | undefined {
  const count = (a: ApiBotSummary["activity"]) =>
    bots.filter((b) => b.activity === a).length;
  const parts = (["working", "queued"] as const).flatMap((a) =>
    count(a) > 0 ? [`${count(a)} ${a}`] : [],
  );
  return parts.length > 0 ? parts.join(", ") : undefined;
}

export function BotsPage() {
  const [state, reload, set] = useLoad(() => api.bots(), []);
  // Phase 9: new posts, alerts and cards show without a reload: read again
  // every 5 seconds while the page is visible, and on coming back to it.
  useEffect(() => {
    let cancelled = false;
    const read = () => {
      if (document.visibilityState !== "visible") return;
      api.bots().then(
        (list) => {
          if (!cancelled) set(list);
        },
        () => {},
      );
    };
    const timer = window.setInterval(read, BOTS_POLL_MS);
    document.addEventListener("visibilitychange", read);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [set]);
  const [creating, setCreating] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const navigate = useNavigate();
  const activity =
    state.kind === "ready" ? activityLine(state.value) : undefined;

  return (
    <section className="grid gap-4" aria-label="Bots">
      <AppBarActions>
        <Button
          variant="ghost"
          size="icon"
          className="size-11 rounded-full"
          aria-label="Add a bot"
          onClick={() => setChoosing(true)}
        >
          <PlusIcon aria-hidden className="size-6" />
        </Button>
      </AppBarActions>
      <Dialog open={choosing} onOpenChange={setChoosing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a bot</DialogTitle>
          </DialogHeader>
          <div className="grid gap-2">
            <Button
              className="min-h-11 justify-start"
              variant="outline"
              onClick={() => {
                setChoosing(false);
                setCreating(true);
              }}
            >
              <PlusIcon aria-hidden />
              New bot
            </Button>
            <Button
              className="min-h-11 justify-start"
              variant="outline"
              onClick={() => {
                setChoosing(false);
                navigate("/registry");
              }}
            >
              <LibraryIcon aria-hidden />
              From the registry
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New bot</DialogTitle>
          </DialogHeader>
          <NewBot onCancel={() => setCreating(false)} />
        </DialogContent>
      </Dialog>
      <NotReady state={state} what="list" onRetry={reload} />
      {state.kind === "ready" && state.value.length === 0 && (
        <Empty>No bots yet.</Empty>
      )}
      {activity && (
        <p
          className="m-0 text-sm text-muted-foreground tabular-nums"
          data-testid="bots-activity"
        >
          {activity}
        </p>
      )}
      {state.kind === "ready" && state.value.length > 0 && (
        <ul
          className="-mx-4 m-0 grid list-none divide-y divide-border/60 p-0 wide:mx-0 wide:overflow-hidden wide:rounded-xl wide:border"
          data-testid="bots"
          data-stagger
        >
          {state.value.map((b) => (
            <li key={b.id} data-testid="bot-row">
              <Link
                to={`/bots/${b.id}`}
                className="grid min-h-[72px] grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 px-4 py-2.5 text-foreground no-underline select-none active:bg-muted wide:hover:bg-muted/60"
              >
                <Avatar
                  name={b.name}
                  className="row-span-2 size-12 text-base"
                />
                {/* Each line is its own row: the badges on the second do not
                    take the name's room on the first. */}
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate text-base font-semibold">
                    {b.name}
                  </span>
                  {b.paused && (
                    // An icon, not a pill: a long name keeps its room.
                    <PauseCircleIcon
                      className="size-4 shrink-0 text-warning-foreground"
                      role="img"
                      aria-label="Paused"
                      data-testid="bot-paused"
                    />
                  )}
                  {b.muted && (
                    <BellOffIcon
                      className="size-4 shrink-0 text-muted-foreground"
                      role="img"
                      aria-label="Muted"
                      data-testid="bot-muted"
                    />
                  )}
                  <time
                    className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums"
                    dateTime={b.lastTurn?.at}
                    title={
                      b.lastTurn ? formatDateTime(b.lastTurn.at) : undefined
                    }
                  >
                    {b.lastTurn ? formatShortWhen(b.lastTurn.at) : ""}
                  </time>
                </span>
                <span className="flex min-w-0 items-center gap-2">
                  {b.activity ? (
                    // In place of the last message, as a chat app's "typing".
                    <span
                      className="flex min-w-0 flex-1 items-center gap-2 text-sm text-muted-foreground"
                      data-testid="bot-activity"
                    >
                      {b.activity === "working" ? (
                        <>
                          <TypingDots />
                          Working
                        </>
                      ) : (
                        "Queued"
                      )}
                    </span>
                  ) : (
                    <span
                      className="min-w-0 flex-1 truncate text-sm text-muted-foreground"
                      data-testid="bot-last-turn"
                    >
                      {b.lastTurn
                        ? `${b.lastTurn.role === "owner" ? "You: " : ""}${b.lastTurn.line}`
                        : "No messages yet"}
                    </span>
                  )}
                  <span className="flex shrink-0 items-center gap-1.5">
                    {b.updateAvailable !== null && (
                      <Pill tone="muted" data-testid="bot-update">
                        Update
                      </Pill>
                    )}
                    {b.waitingCards > 0 && (
                      <Pill tone="ok" data-testid="bot-waiting-cards">
                        {b.waitingCards} to confirm
                      </Pill>
                    )}
                    {b.unread > 0 && (
                      <span
                        className={cn(
                          "rounded-full px-2 text-xs leading-5 font-semibold tabular-nums",
                          b.muted
                            ? "bg-muted text-muted-foreground"
                            : "bg-primary text-primary-foreground",
                        )}
                        data-testid="bot-unread"
                        aria-label={`${b.unread} unread`}
                      >
                        {b.unread}
                      </span>
                    )}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function NewBot({ onCancel }: { onCancel: () => void }) {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim().normalize("NFC");
    const bad = clean === "" ? "Give it a name." : botNameProblem(clean);
    if (bad) {
      setProblem(bad);
      return;
    }
    setBusy(true);
    setProblem(undefined);
    try {
      const bot = await api.createBot(clean, "");
      navigate(`/bots/${bot.id}`);
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "conflict"
          ? "A bot with this name exists."
          : err instanceof ApiError && err.code === "bad_input"
            ? `Check the ${err.field ?? "name"}.`
            : "Could not create the bot.",
      );
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} aria-label="New bot" className="grid gap-4">
      <Field label="Name">
        <Input
          value={name}
          maxLength={40}
          autoComplete="off"
          placeholder="For example: Badminton buddy"
          aria-describedby="bot-name-hint"
          onChange={(e) => {
            setName(e.target.value);
            setProblem(botNameProblem(e.target.value));
          }}
        />
      </Field>
      <p id="bot-name-hint" className="m-0 text-sm text-muted-foreground">
        Any language; letters, digits, spaces, - _ and . Then tell it in the
        chat what to do, when, and what it can read.
      </p>
      {problem && <Problem>{problem}</Problem>}
      <div className="grid gap-2 wide:flex wide:flex-row-reverse">
        <Button type="submit" disabled={busy} className="min-h-11">
          Create
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="min-h-11"
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
