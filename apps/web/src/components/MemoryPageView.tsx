// One memory page for the owner (Phase 4): its text, its links, where it
// came from (the run, linked to its run page; the origin of that run; the
// source messages while they are stored), the mark when a run that had read
// chat messages wrote it, "Edit" (title, text and links, saved with the
// version read) and "Delete" with a confirmation step.
//
// Every value is drawn as plain text; the page text through the safe
// Markdown reader, which makes no link or image.

import { XIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, UnauthorizedError } from "../api/client";
import type {
  MemoryApi,
  MemoryPageSummary,
  MemoryPageView as PageView,
} from "../api/memory";
import { formatDateTime, label, originLabels } from "../format";
import { goToLogin } from "../load";
import { Choice } from "./Choice";
import { DeleteButton } from "./DeleteButton";
import { Field } from "./Field";
import { itemLinkClass, Link, linkClass } from "./Link";
import { Empty } from "./LoadState";
import { Meta } from "./Meta";
import { Notice, Problem } from "./Notice";
import { Pill } from "./Pill";
import { Markdown } from "./Markdown";
import { SourceQuote } from "./SourceQuote";

/** The run kinds as they read inside a sentence. */
const runKinds: Readonly<Record<string, string>> = {
  owner: "a conversation run",
  timer: "a timer run",
  trigger: "a trigger run",
  handed_task: "a handed-task run",
  watch: "a watch run",
};

/** "Written by a trigger run that had read chat messages." */
export function markText(p: Pick<MemoryPageSummary, "runOrigin">): string {
  return `Written by ${label(runKinds, p.runOrigin) || "a run"} that had read chat messages.`;
}

/** "1 234 characters". */
export function sizeText(chars: number): string {
  const n = chars.toLocaleString("en").replace(/,/g, " ");
  return chars === 1 ? "1 character" : `${n} characters`;
}

export function writerText(p: MemoryPageSummary): string {
  if (p.writtenBy === "owner") return "Corrected by you";
  if (p.scope === "shared")
    return `Written by ${p.writer?.name ?? "a deleted bot"}`;
  return `Written by ${label(runKinds, p.runOrigin) || "a run"}`;
}

/** The text of a failed save. */
export function saveProblem(err: unknown): string {
  if (
    err instanceof ApiError &&
    err.code === "conflict" &&
    err.field === "title"
  )
    return "Another page already has that title.";
  if (err instanceof ApiError && err.code === "bad_input") {
    switch (err.field) {
      case "title":
        return "Check the title: 1 to 120 characters on one line.";
      case "text":
        return "Check the text: it may not be empty or too long.";
      case "links":
        return "A linked page can no longer be linked. Reload the page.";
      default:
        return err.field ? `Check ${err.field}.` : "Check the values.";
    }
  }
  if (err instanceof ApiError && err.code === "not_found")
    return "This page no longer exists.";
  return "Could not save. Try again.";
}

const isStale = (err: unknown) =>
  err instanceof ApiError && err.code === "conflict" && err.field === undefined;

export function MemoryPageView({
  page,
  pageHref,
  candidates,
  client,
  onChanged,
  onDeleted,
}: {
  page: PageView;
  /** The address that opens another page by its id. */
  pageHref: (id: string) => string;
  /** Pages this page may link to (shown when editing). */
  candidates: readonly MemoryPageSummary[];
  client: MemoryApi;
  onChanged: (page: PageView) => void;
  onDeleted: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [stale, setStale] = useState(false);

  const remove = async () => {
    try {
      await client.deleteMemoryPage(page.id);
    } catch (err) {
      if (err instanceof UnauthorizedError) goToLogin();
      // Gone already: the owner wanted it gone.
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
    toast.success("Page deleted.");
    onDeleted();
  };

  /** The page changed since it was opened: read it again and say so. */
  const reloadStale = async () => {
    setStale(true);
    setEditing(false);
    try {
      onChanged(await client.memoryPage(page.id));
    } catch (err) {
      if (err instanceof UnauthorizedError) goToLogin();
    }
  };

  return (
    <Card
      role="article"
      aria-labelledby="memory-page-title"
      data-testid="memory-page-view"
      data-id={page.id}
      data-version={page.version}
    >
      <CardHeader className="grid gap-2">
        <h2
          id="memory-page-title"
          className="m-0 font-heading text-lg font-semibold wrap-anywhere"
        >
          {page.title}
        </h2>
        <Meta>
          <span>{page.scope === "shared" ? "Shared" : "Private"}</span>
          {page.marked && (
            <Pill tone="warn" data-testid="memory-mark">
              From chat
            </Pill>
          )}
          <span>{writerText(page)}</span>
          <time dateTime={page.updatedAt}>
            {formatDateTime(page.updatedAt)}
          </time>
          <span>{sizeText(page.chars)}</span>
        </Meta>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-4 text-base">
        {stale && (
          <Notice data-testid="memory-stale">
            This page changed since you opened it. It has been read again.
          </Notice>
        )}
        {page.marked && (
          <Notice data-testid="memory-mark-text">
            {markText(page)} It is a note, not a fact.
          </Notice>
        )}
        {editing ? (
          <EditForm
            key={page.version}
            page={page}
            candidates={candidates}
            client={client}
            onSaved={(p) => {
              setStale(false);
              setEditing(false);
              toast.success("Page saved.");
              onChanged(p);
            }}
            onStale={() => void reloadStale()}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <div
            data-testid="memory-text"
            className="grid min-w-0 gap-2 wrap-anywhere"
          >
            <Markdown text={page.text} />
          </div>
        )}
        {!editing && (
          <div className="grid gap-1">
            <h3 className="m-0 text-sm font-medium">Links</h3>
            {page.links.length === 0 ? (
              <Empty>No links.</Empty>
            ) : (
              <ul className="m-0 flex list-none flex-wrap gap-x-3 p-0">
                {page.links.map((l) => (
                  <li key={l.id}>
                    <Link to={pageHref(l.id)} className={itemLinkClass}>
                      {l.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <Separator />
        <Source page={page} />
      </CardContent>
      {!editing && (
        <CardFooter className="flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => {
              setStale(false);
              setEditing(true);
            }}
          >
            Edit
          </Button>
          <DeleteButton
            what="page"
            onDelete={remove}
            description={`Deletes “${page.title}” and removes it from the links of other pages. This cannot be undone.`}
          />
        </CardFooter>
      )}
    </Card>
  );
}

function Source({ page }: { page: PageView }) {
  const s = page.source;
  return (
    <section
      className="grid gap-2"
      aria-label="Source"
      data-testid="memory-source"
    >
      <h3 className="m-0 text-sm font-medium">Source</h3>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Run</dt>
        <dd className="m-0">
          {s.runId ? (
            <Link
              to={`/runs/${s.runId}`}
              className={linkClass}
              testId="memory-source-run"
            >
              Open the run
            </Link>
          ) : (
            "No run is stored."
          )}
        </dd>
        <dt className="text-muted-foreground">Written by</dt>
        <dd className="m-0" data-testid="memory-source-origin">
          {page.writtenBy === "owner"
            ? "You, on this page"
            : page.runOrigin
              ? `${label(originLabels, page.runOrigin)} run`
              : "A run"}
        </dd>
        {s.requestId && (
          <>
            <dt className="text-muted-foreground">Request</dt>
            <dd className="m-0">Confirmed by you</dd>
          </>
        )}
        <dt className="text-muted-foreground">Messages</dt>
        <dd className="m-0">
          {s.eventCount === 0
            ? "None: written from the run alone."
            : s.eventCount === 1
              ? "1 message"
              : `${s.eventCount} messages`}
        </dd>
      </dl>
      {s.messages.length > 0 && (
        <div className="grid gap-2" data-testid="memory-source-messages">
          {s.messages.map((m, i) => (
            <SourceQuote
              key={i}
              testId="memory-source-message"
              from={m.senderName}
              chat={m.chatName}
              at={m.sentAt}
            >
              {m.text ?? "This message has no text."}
            </SourceQuote>
          ))}
        </div>
      )}
      {s.messagesGone > 0 && (
        <p
          className="m-0 text-sm text-muted-foreground"
          data-testid="memory-source-gone"
        >
          {s.messagesGone === 1
            ? "1 source message is no longer stored."
            : `${s.messagesGone} source messages are no longer stored.`}
        </p>
      )}
    </section>
  );
}

const NO_LINK = "none";

function EditForm({
  page,
  candidates,
  client,
  onSaved,
  onStale,
  onCancel,
}: {
  page: PageView;
  candidates: readonly MemoryPageSummary[];
  client: MemoryApi;
  onSaved: (p: PageView) => void;
  onStale: () => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(page.title);
  const [text, setText] = useState(page.text);
  const [links, setLinks] = useState(page.links);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The owner links to a page in the same scope (of the same bot) or to a
  // shared page; the service checks it again.
  const offered = candidates.filter(
    (c) =>
      c.id !== page.id &&
      !links.some((l) => l.id === c.id) &&
      (c.scope === "shared" ||
        (page.scope === "private" && c.botId === page.botId)),
  );

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    const patch = {
      version: page.version,
      ...(title !== page.title ? { title } : {}),
      ...(text !== page.text ? { text } : {}),
      ...(links.map((l) => l.id).join() !== page.links.map((l) => l.id).join()
        ? { links: links.map((l) => l.id) }
        : {}),
    };
    try {
      onSaved(await client.updateMemoryPage(page.id, patch));
    } catch (err) {
      if (err instanceof UnauthorizedError) goToLogin();
      else if (isStale(err)) onStale();
      else setProblem(saveProblem(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="grid gap-3" onSubmit={save} aria-label="Edit page">
      <Field label="Title">
        <Input
          value={title}
          maxLength={120}
          required
          onChange={(e) => setTitle(e.target.value.replace(/[\r\n]+/g, " "))}
        />
      </Field>
      <Field label="Text">
        <Textarea
          value={text}
          rows={8}
          required
          className="min-h-40"
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      <div className="grid gap-2">
        <p className="m-0 text-sm text-muted-foreground">Links</p>
        {links.length === 0 && <Empty>No links.</Empty>}
        {links.length > 0 && (
          <ul className="m-0 grid list-none gap-1 p-0">
            {links.map((l) => (
              <li key={l.id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 wrap-anywhere">{l.title}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove the link to ${l.title}`}
                  onClick={() => setLinks(links.filter((x) => x.id !== l.id))}
                >
                  <XIcon aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {offered.length > 0 && links.length < 20 && (
          <Field label="Add a link">
            <Choice
              value={NO_LINK}
              options={[
                { value: NO_LINK, label: "Choose a page" },
                ...offered.map((c) => ({ value: c.id, label: c.title })),
              ]}
              onChange={(v) => {
                const c = offered.find((x) => x.id === v);
                if (c) setLinks([...links, { id: c.id, title: c.title }]);
              }}
            />
          </Field>
        )}
      </div>
      {problem && <Problem role="alert">{problem}</Problem>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          Save
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
