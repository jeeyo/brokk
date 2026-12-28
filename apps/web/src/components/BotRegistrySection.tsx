// Phase 11 step 5: a bot's place in the registry, on its About page.
//
// - Publish (or Publish an update): a sheet shows exactly what will be
//   shared, with the triggers whose chats the installer picks marked, a
//   warning to read the instructions for anything personal, the version
//   number and the notes. Nothing is shared until the publisher confirms.
// - For an installed bot: which registry bot and version it came from, and
//   "Update available". The update screen shows the notes and each part,
//   the user's now beside the new version's, marking the parts whose own
//   changes the update replaces. An update is taken whole: Accept stays off
//   until every new need is ticked.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "../api/client";
import type {
  ApiBot,
  ApiPublishPreview,
  ApiRegistryContent,
  ApiUpdatePreview,
} from "../api/phase3";
import { needItems, noNeeds, tickedNeeds } from "../api/registry";
import { displayName } from "../integrations";
import { InstructionsDiff } from "./ConfirmCard";
import { Field } from "./Field";
import { Link } from "./Link";
import { Notice, Problem } from "./Notice";
import { Pill } from "./Pill";
import {
  askingTriggers,
  askingWatches,
  ChatsPicker,
  ContentView,
  NeedsChecklist,
  scheduleWords,
  useGrantContext,
  watchWords,
} from "./RegistryParts";
import { Section } from "./Section";

export function BotRegistrySection({
  bot,
  onChanged,
}: {
  bot: ApiBot;
  onChanged: (b: ApiBot) => void;
}) {
  const [publishing, setPublishing] = useState(false);
  const [updating, setUpdating] = useState(false);
  const from = bot.registry.installedFrom;
  const published = bot.registry.publishedAs;

  return (
    <Section id="registry-h" title="Registry">
      {from && (
        <p className="m-0 text-sm">
          Installed from{" "}
          <Link to={`/registry/${from.registryBotId}`}>{from.name}</Link>,
          version {from.version}.
        </p>
      )}
      {from?.updateAvailable != null && (
        <Notice
          data-testid="update-available"
          action={
            <Button variant="outline" onClick={() => setUpdating(true)}>
              Review the update
            </Button>
          }
        >
          Update available: version {from.updateAvailable}.
        </Notice>
      )}
      {published ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0 text-sm">
            Published as{" "}
            <Link to={`/registry/${published.registryBotId}`}>
              {published.slug}
            </Link>
            , version {published.newest}.
          </p>
          {published.status !== "listed" && (
            <Pill tone="bad">{published.status}</Pill>
          )}
        </div>
      ) : (
        <p className="m-0 text-sm text-muted-foreground">
          Publishing shares its instructions, timers, triggers and watches, and
          what it needs, so others can install their own copy. Never its
          conversation, memory, files or anything from your integrations.
        </p>
      )}
      {published?.status !== "removed" && (
        <div>
          <Button variant="outline" onClick={() => setPublishing(true)}>
            {published ? "Publish an update" : "Publish to the registry"}
          </Button>
        </div>
      )}

      <Dialog open={publishing} onOpenChange={setPublishing}>
        <DialogContent className="grid-cols-[minmax(0,1fr)]">
          {publishing && (
            <PublishForm
              bot={bot}
              onDone={async () => {
                setPublishing(false);
                onChanged(await api.bot(bot.id));
              }}
              onCancel={() => setPublishing(false)}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={updating} onOpenChange={setUpdating}>
        <DialogContent className="grid-cols-[minmax(0,1fr)]">
          {updating && (
            <UpdateForm
              bot={bot}
              onDone={(b) => {
                setUpdating(false);
                onChanged(b);
              }}
              onCancel={() => setUpdating(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </Section>
  );
}

function PublishForm({
  bot,
  onDone,
  onCancel,
}: {
  bot: ApiBot;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const [preview, setPreview] = useState<ApiPublishPreview | "failed">();
  const [name, setName] = useState(bot.name);
  const [description, setDescription] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    api.publishPreview(bot.id).then(
      (p) => {
        if (cancelled) return;
        setPreview(p);
        setDescription(p.description);
      },
      () => !cancelled && setPreview("failed"),
    );
    return () => {
      cancelled = true;
    };
  }, [bot.id]);

  if (preview === undefined)
    return (
      <p className="m-0 text-sm text-muted-foreground">
        Reading what it would share…
      </p>
    );
  if (preview === "failed")
    return <Problem>Could not read what it would share.</Problem>;
  const first = preview.registryBotId === null;

  const publish = async () => {
    if (description.trim() === "") return setProblem("Describe it in a line.");
    if (!first && notes.trim() === "") return setProblem("Say what changed.");
    setBusy(true);
    setProblem(undefined);
    try {
      await api.publish(bot.id, {
        ...(first && name.trim() !== bot.name ? { name: name.trim() } : {}),
        description: description.trim(),
        ...(notes.trim() !== "" ? { notes: notes.trim() } : {}),
      });
      toast.success(`Published version ${preview.number}.`);
      await onDone();
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "conflict"
          ? "Nothing changed since the last version."
          : err instanceof ApiError && err.code === "bad_input"
            ? `Check the ${err.field ?? "form"}.`
            : "Could not publish it.",
      );
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <DialogHeader>
        <DialogTitle>
          {first ? "Publish to the registry" : "Publish an update"}: version{" "}
          {preview.number}
        </DialogTitle>
        <DialogDescription>
          Every user of this brokk can read and install exactly what is shown
          below. A version cannot be changed once published.
        </DialogDescription>
      </DialogHeader>
      <Notice>
        Read the instructions and each timer, trigger and watch for anything
        personal (names, addresses, your habits) before you publish. Your chats
        are never shared: a trigger or watch that lists chats asks each
        installer to pick their own. A watch looks for the installer's name
        instead of yours.
      </Notice>
      {preview.watchesLeftOut.length > 0 && (
        <Notice>
          Left out, because they look at something only you have:{" "}
          {preview.watchesLeftOut.join(", ")}.
        </Notice>
      )}
      {preview.unchanged && (
        <Problem>Nothing changed since version {preview.number - 1}.</Problem>
      )}
      {first && (
        <Field label="Name in the registry">
          <Input
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      )}
      <Field label="Description">
        <Input
          value={description}
          maxLength={200}
          placeholder="What it does, in a line"
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <Field label={first ? "Notes (optional)" : "What changed"}>
        <Textarea
          value={notes}
          maxLength={500}
          onChange={(e) => setNotes(e.target.value)}
        />
      </Field>
      <NeedsSummary content={preview.content} />
      <ContentView content={preview.content} />
      {problem && <Problem>{problem}</Problem>}
      <div className="grid gap-2 wide:flex wide:flex-row-reverse wide:flex-wrap">
        <Button
          className="min-h-11"
          disabled={busy || preview.unchanged}
          onClick={() => void publish()}
        >
          Publish version {preview.number}
        </Button>
        <Button variant="ghost" className="min-h-11" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function NeedsSummary({ content }: { content: ApiRegistryContent }) {
  const items = needItems(content.needs);
  return (
    <div className="grid gap-1">
      <h3 className="m-0 text-sm font-semibold">It asks installers to allow</h3>
      {items.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">Nothing.</p>
      ) : (
        <ul className="m-0 grid gap-0.5 pl-5 text-sm">
          {Object.entries(content.needs.integrations).map(([n, caps]) => (
            <li key={n}>
              {displayName(n)}: {caps.join(", ")}
            </li>
          ))}
          {content.needs.tools.map((t) => (
            <li key={t}>
              {t === "shell"
                ? "Shell (sandbox)"
                : t === "browser"
                  ? "Browser (sandbox)"
                  : t}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function UpdateForm({
  bot,
  onDone,
  onCancel,
}: {
  bot: ApiBot;
  onDone: (b: ApiBot) => void;
  onCancel: () => void;
}) {
  const grantContext = useGrantContext();
  const [preview, setPreview] = useState<ApiUpdatePreview | "failed">();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [chats, setChats] = useState<(string[] | null)[]>([]);
  const [watchChats, setWatchChats] = useState<(string[] | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    api.updatePreview(bot.id).then(
      (p) => {
        if (cancelled) return;
        setPreview(p);
        setChats(p.chats);
        setWatchChats(p.watchChats);
      },
      () => !cancelled && setPreview("failed"),
    );
    return () => {
      cancelled = true;
    };
  }, [bot.id]);

  if (preview === undefined)
    return (
      <p className="m-0 text-sm text-muted-foreground">Reading the update…</p>
    );
  if (preview === "failed")
    return <Problem>Could not read the update.</Problem>;
  const items = needItems(preview.newNeeds);
  const allTicked = items.every((it) => ticked.has(it.key));
  const next = preview.to.content;
  const anyChanged =
    preview.changed.instructions ||
    preview.changed.timers ||
    preview.changed.triggers ||
    preview.changed.watches;

  const accept = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const out = await api.update(
        bot.id,
        preview.to.number,
        tickedNeeds(items, ticked),
        chats,
        watchChats,
      );
      toast.success(
        out.leftOut.length > 0
          ? `Updated to version ${preview.to.number}. Left out: ${out.leftOut.join(", ")}.`
          : `Updated to version ${preview.to.number}.`,
      );
      onDone(out.bot);
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "sandbox_disabled"
          ? "The sandbox is off on this brokk."
          : "Could not update it.",
      );
      setBusy(false);
    }
  };

  const dismiss = async () => {
    try {
      await api.dismissUpdate(bot.id, preview.to.number);
      onDone(await api.bot(bot.id));
    } catch {
      setProblem("Could not dismiss it.");
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <DialogHeader>
        <DialogTitle>
          Update from version {preview.from} to {preview.to.number}
        </DialogTitle>
        <DialogDescription>
          An update is taken whole: its instructions, timers, triggers and
          watches replace this bot's, together.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-1">
        <h3 className="m-0 text-sm font-semibold">What changed</h3>
        <p className="m-0 text-sm whitespace-pre-wrap wrap-anywhere">
          {preview.to.notes || "No notes."}
        </p>
      </div>
      {anyChanged && (
        <Notice>
          You changed this bot since installing it. Those changes will be
          replaced; copy out anything you want to keep first.
        </Notice>
      )}

      <Part title="Instructions" changed={preview.changed.instructions}>
        <InstructionsDiff
          before={preview.current.instructions}
          after={next.instructions}
        />
      </Part>
      <Part title="Timers" changed={preview.changed.timers}>
        <Columns
          now={preview.current.timers.map(
            (t) => `${t.label}: ${scheduleWords(t.schedule)}`,
          )}
          next={next.timers.map(
            (t) => `${t.label}: ${scheduleWords(t.schedule)}`,
          )}
          number={preview.to.number}
        />
      </Part>
      <Part title="Triggers" changed={preview.changed.triggers}>
        <Columns
          now={preview.current.triggers.map((t) => t.label)}
          next={next.triggers.map((t) => t.label)}
          number={preview.to.number}
        />
      </Part>
      {next.watches && (
        <Part title="Watches" changed={preview.changed.watches}>
          <Columns
            now={(preview.current.watches ?? []).map(watchWords)}
            next={next.watches.map(watchWords)}
            number={preview.to.number}
          />
        </Part>
      )}
      <details>
        <summary className="cursor-pointer text-sm">
          Everything version {preview.to.number} holds
        </summary>
        <div className="pt-2">
          <ContentView content={next} />
        </div>
      </details>

      {!noNeeds(preview.newNeeds) && (
        <div className="grid gap-1">
          <NeedsChecklist
            legend="It now also asks to use"
            needs={preview.newNeeds}
            ticked={ticked}
            onChange={setTicked}
            integrations={grantContext.integrations}
            sandbox={grantContext.sandbox}
          />
          <p className="m-0 text-sm text-muted-foreground">
            Tick every one to take the update. Leaving any unticked keeps the
            bot on version {preview.from}.
          </p>
        </div>
      )}
      <ChatsPicker
        items={askingTriggers(next)}
        chats={chats}
        onChange={setChats}
      />
      <ChatsPicker
        items={askingWatches(next)}
        chats={watchChats}
        onChange={setWatchChats}
      />
      {problem && <Problem>{problem}</Problem>}
      <div className="grid gap-2 wide:flex wide:flex-row-reverse wide:flex-wrap">
        <Button
          className="min-h-11"
          disabled={busy || !allTicked}
          onClick={() => void accept()}
          data-testid="accept-update"
        >
          Take version {preview.to.number}
        </Button>
        <Button
          variant="outline"
          className="min-h-11"
          onClick={() => void dismiss()}
        >
          Skip this version
        </Button>
        <Button variant="ghost" className="min-h-11" onClick={onCancel}>
          Not now
        </Button>
      </div>
    </div>
  );
}

function Part({
  title,
  changed,
  children,
}: {
  title: string;
  changed: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <h3 className="m-0 flex flex-wrap items-center gap-2 text-sm font-semibold">
        {title}
        {changed && (
          <Pill tone="warn" data-testid="replaced">
            Your changes will be replaced
          </Pill>
        )}
      </h3>
      {children}
    </div>
  );
}

function Columns({
  now,
  next,
  number,
}: {
  now: string[];
  next: string[];
  number: number;
}) {
  const list = (l: string[]) =>
    l.length === 0 ? (
      <p className="m-0 text-sm text-muted-foreground">None.</p>
    ) : (
      <ul className="m-0 grid gap-0.5 pl-5 text-sm wrap-anywhere">
        {l.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    );
  return (
    <div className="grid grid-cols-2 gap-3 rounded-md border p-2">
      <div className="grid content-start gap-1">
        <p className="m-0 text-xs font-medium text-muted-foreground">
          Yours now
        </p>
        {list(now)}
      </div>
      <div className="grid content-start gap-1">
        <p className="m-0 text-xs font-medium text-muted-foreground">
          Version {number}
        </p>
        {list(next)}
      </div>
    </div>
  );
}
