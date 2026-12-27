// A bot's memory pages (Phase 4), at /bots/{id}/memory. Two tabs: the bot's
// private pages and the shared pages. A search box runs the same search the
// bots use. Each row: title, the mark when a run that had read chat messages
// wrote it, the writer (shared pages), the last change and the size.
//
// An open page is part of the address (?page={id}), so a link between pages,
// the back button and a shared address all open it. Corrections and deletes
// need no card.

import { SearchIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "../api/client";
import {
  memoryClient,
  type MemoryApi,
  type MemoryPageSummary,
  type MemoryScope,
} from "../api/memory";
import { itemLinkClass, Link, useNavigate } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import {
  MemoryPageView,
  sizeText,
  writerText,
} from "../components/MemoryPageView";
import { Pill } from "../components/Pill";
import { formatDateTime } from "../format";
import { useLoad } from "../load";
import { useQueryParam } from "../query";

/** Pages per list read (the route's paging); "Older pages" reads more. */
export const MEMORY_PAGE_SIZE = 50;
const Q_MIN = 2;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The open page's id from the address, or undefined. */
export function openPageId(search: string): string | undefined {
  const v = new URLSearchParams(search).get("page");
  return v && UUID.test(v) ? v.toLowerCase() : undefined;
}

export function MemoryPage({
  botId,
  client = memoryClient,
}: {
  botId: string;
  client?: MemoryApi;
}) {
  // The shell re-renders the page on every change of address.
  const pageId = openPageId(window.location.search);
  const [scopeParam, setScopeParam] = useQueryParam("scope");
  const scope: MemoryScope = scopeParam === "shared" ? "shared" : "private";
  // A page keeps the tab it was opened from, for "All pages".
  const path = `/bots/${botId}/memory`;
  const base = scope === "shared" ? `${path}?scope=shared` : path;
  const pageHref = (id: string) =>
    `${path}?page=${id}${scope === "shared" ? "&scope=shared" : ""}`;
  const [bot] = useLoad(() => api.bot(botId), [botId]);
  const botName = bot.kind === "ready" ? bot.value.name : undefined;

  return (
    <section
      className="grid gap-4"
      aria-label="Memory"
      data-testid="memory-page"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="m-0 text-muted-foreground">
          {botName ? (
            <>
              Notes of <strong className="text-foreground">{botName}</strong>
            </>
          ) : (
            "Notes of this bot"
          )}
        </p>
        <Link to={`/bots/${botId}`} className={itemLinkClass}>
          Back to the bot
        </Link>
      </header>
      {bot.kind === "missing" ? (
        <NotReady state={bot} what="bot" />
      ) : (
        <Body
          key={botId}
          botId={botId}
          pageId={pageId}
          scope={scope}
          onScope={(s) => setScopeParam(s === "shared" ? s : undefined)}
          base={base}
          pageHref={pageHref}
          client={client}
        />
      )}
    </section>
  );
}

function Body({
  botId,
  pageId,
  scope,
  onScope,
  base,
  pageHref,
  client,
}: {
  botId: string;
  pageId: string | undefined;
  scope: MemoryScope;
  onScope: (scope: MemoryScope) => void;
  base: string;
  pageHref: (id: string) => string;
  client: MemoryApi;
}) {
  const navigate = useNavigate();
  const [draft, setDraft] = useState("");
  const [q, setQ] = useState("");
  const [older, setOlder] = useState<MemoryPageSummary[]>([]);
  const [more, setMore] = useState(false);
  const [tooShort, setTooShort] = useState(false);

  const [list, reloadList, setList] = useLoad(async () => {
    setOlder([]);
    const rows = await client.memoryPages({
      botId,
      scope,
      ...(q ? { q } : { limit: MEMORY_PAGE_SIZE }),
    });
    setMore(!q && rows.length === MEMORY_PAGE_SIZE);
    return rows;
  }, [botId, scope, q]);

  // Pages a correction may link to: this bot's private pages and the
  // shared pages, newest first (the first list read; enough for a picker).
  const [candidates, reloadCandidates] = useLoad(
    () => client.memoryPages({ botId, scope: "all", limit: 200 }),
    [botId],
  );

  const [open, reloadOpen, setOpen] = useLoad(
    async () => (pageId ? client.memoryPage(pageId) : null),
    [pageId],
  );

  const items = list.kind === "ready" ? [...list.value, ...older] : [];

  const loadOlder = async () => {
    const last = items[items.length - 1];
    if (!last) return;
    try {
      const rows = await client.memoryPages({
        botId,
        scope,
        before: last.id,
        limit: MEMORY_PAGE_SIZE,
      });
      setMore(rows.length === MEMORY_PAGE_SIZE);
      setOlder((o) => [...o, ...rows]);
    } catch {
      setMore(false);
    }
  };

  const search = (e: FormEvent) => {
    e.preventDefault();
    const t = draft.trim();
    if (t.length > 0 && t.length < Q_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setQ(t);
  };

  const replaceRow = (p: MemoryPageSummary) => {
    const swap = (rows: MemoryPageSummary[]) =>
      rows.map((r) => (r.id === p.id ? { ...r, ...summaryOf(p) } : r));
    if (list.kind === "ready") setList(swap(list.value));
    setOlder(swap);
  };

  const listPart = (
    <div className="grid min-w-0 gap-3">
      <Tabs
        value={scope}
        onValueChange={(v) => onScope(v === "shared" ? "shared" : "private")}
      >
        <TabsList className="w-full wide:w-fit">
          <TabsTrigger value="private" className="px-4">
            This bot’s pages
          </TabsTrigger>
          <TabsTrigger value="shared" className="px-4">
            Shared pages
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <form
        role="search"
        aria-label="Search memory"
        className="flex min-w-0 gap-2"
        onSubmit={search}
      >
        <Input
          type="search"
          aria-label="Search memory"
          placeholder="Search memory"
          className="min-w-0 flex-1"
          value={draft}
          maxLength={200}
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button type="submit" variant="outline">
          <SearchIcon aria-hidden />
          Search
        </Button>
      </form>
      {tooShort && (
        <p className="m-0 text-sm text-muted-foreground" role="status">
          Search for at least 2 characters.
        </p>
      )}
      {q && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>Results for “{q}”, best match first.</span>
          <Button
            variant="ghost"
            onClick={() => {
              setDraft("");
              setQ("");
            }}
          >
            Clear search
          </Button>
        </div>
      )}
      <NotReady state={list} what="list" onRetry={reloadList} />
      {list.kind === "ready" && items.length === 0 && (
        <Empty>
          {q
            ? "No page matches."
            : scope === "private"
              ? "This bot has no memory pages."
              : "There are no shared pages."}
        </Empty>
      )}
      {items.length > 0 && (
        <ul className="m-0 grid list-none gap-2 p-0" aria-label="Pages">
          {items.map((p) => (
            <li key={p.id}>
              <Row page={p} href={pageHref(p.id)} current={p.id === pageId} />
            </li>
          ))}
        </ul>
      )}
      {more && items.length > 0 && (
        <Button
          variant="outline"
          className="justify-self-start"
          onClick={() => void loadOlder()}
        >
          Older pages
        </Button>
      )}
    </div>
  );

  if (!pageId) return listPart;

  return (
    <div className="grid min-w-0 gap-4">
      <Link to={base} className={itemLinkClass}>
        All pages
      </Link>
      <NotReady state={open} what="page" onRetry={reloadOpen} />
      {open.kind === "ready" && open.value && (
        <MemoryPageView
          key={open.value.id}
          page={open.value}
          pageHref={pageHref}
          candidates={candidates.kind === "ready" ? candidates.value : []}
          client={client}
          onChanged={(p) => {
            setOpen(p);
            replaceRow(p);
            reloadCandidates();
          }}
          onDeleted={() => {
            const gone = (rows: MemoryPageSummary[]) =>
              rows.filter((r) => r.id !== pageId);
            if (list.kind === "ready") setList(gone(list.value));
            setOlder(gone);
            reloadCandidates();
            navigate(base);
          }}
        />
      )}
    </div>
  );
}

/** The summary part of a full view, for updating its row. */
function summaryOf(p: MemoryPageSummary): MemoryPageSummary {
  return {
    id: p.id,
    scope: p.scope,
    botId: p.botId,
    writer: p.writer,
    title: p.title,
    chars: p.chars,
    writtenBy: p.writtenBy,
    runOrigin: p.runOrigin,
    marked: p.marked,
    updatedAt: p.updatedAt,
  };
}

function Row({
  page: p,
  href,
  current,
}: {
  page: MemoryPageSummary;
  href: string;
  current: boolean;
}) {
  return (
    <Card
      size="sm"
      data-testid="memory-row"
      data-id={p.id}
      className={current ? "ring-2 ring-primary/40" : undefined}
    >
      <CardContent className="grid min-w-0 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <Link to={href} className={`${itemLinkClass} min-w-0 wrap-anywhere`}>
            {p.title}
          </Link>
          {p.marked && (
            <Pill tone="warn" data-testid="memory-row-mark">
              From chat
            </Pill>
          )}
        </div>
        <p className="m-0 flex flex-wrap gap-x-3 text-sm text-muted-foreground">
          {p.scope === "shared" && <span>{writerText(p)}</span>}
          <time dateTime={p.updatedAt}>{formatDateTime(p.updatedAt)}</time>
          <span>{sizeText(p.chars)}</span>
        </p>
      </CardContent>
    </Card>
  );
}
