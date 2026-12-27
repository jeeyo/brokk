// Feed posts, newest first, each with its coverage stamp, a link to its run
// (and, Phase 9, to its place in the bot's conversation)
// and the "wrong" control. A filter by bot.

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
} from "@/components/ui/card";
import { api } from "../api/client";
import type { ApiFeedPost } from "../api/phase3";
import { BotFilter } from "../components/BotFilter";
import { DeleteButton } from "../components/DeleteButton";
import { CoverageStamp } from "../components/CoverageStamp";
import { itemLinkClass, Link } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import { Markdown } from "../components/Markdown";
import { WrongButton } from "../components/WrongButton";
import { formatDateTime } from "../format";
import { useLoad } from "../load";
import { useQueryParam } from "../query";

export const PAGE_SIZE = 50;

export function FeedPage() {
  const [botId, setBotId] = useQueryParam("bot");
  const [older, setOlder] = useState<ApiFeedPost[]>([]);
  const [more, setMore] = useState(true);
  const [state, reload, set] = useLoad(async () => {
    setOlder([]);
    const list = await api.feed({ botId, limit: PAGE_SIZE });
    setMore(list.length === PAGE_SIZE);
    return list;
  }, [botId]);

  const loadOlder = async (last: ApiFeedPost | undefined) => {
    if (!last) return;
    const list = await api.feed({ botId, before: last.id, limit: PAGE_SIZE });
    setMore(list.length === PAGE_SIZE);
    setOlder((o) => [...o, ...list]);
  };

  const replace = (p: ApiFeedPost) => {
    if (state.kind === "ready")
      set(state.value.map((x) => (x.id === p.id ? p : x)));
    setOlder((o) => o.map((x) => (x.id === p.id ? p : x)));
  };
  const remove = async (p: ApiFeedPost) => {
    await api.deleteFeedPost(p.id);
    if (state.kind === "ready") set(state.value.filter((x) => x.id !== p.id));
    setOlder((o) => o.filter((x) => x.id !== p.id));
  };

  const items = state.kind === "ready" ? [...state.value, ...older] : [];
  return (
    <section className="grid gap-4" aria-label="Feed">
      <BotFilter value={botId} onChange={setBotId} />
      <NotReady state={state} what="feed" onRetry={reload} />
      {state.kind === "ready" && items.length === 0 && (
        <Empty>No posts yet.</Empty>
      )}
      {/* `contents`: the posts stay in the section's grid; they rise in
          one after another (data-stagger, src/index.css). */}
      <div className="contents" data-stagger>
        {items.map((p) => (
          <FeedItem
            key={p.id}
            post={p}
            onChange={replace}
            onDelete={() => remove(p)}
          />
        ))}
      </div>
      {state.kind === "ready" && more && items.length > 0 && (
        <Button
          variant="outline"
          className="justify-self-start"
          onClick={() => void loadOlder(items[items.length - 1])}
        >
          Older posts
        </Button>
      )}
    </section>
  );
}

function FeedItem({
  post: p,
  onChange,
  onDelete,
}: {
  post: ApiFeedPost;
  onChange: (p: ApiFeedPost) => void;
  onDelete: () => Promise<void>;
}) {
  return (
    <Card role="article" data-testid="feed-post" data-id={p.id}>
      <CardHeader className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <strong>{p.botName}</strong>
        <time className="text-sm text-muted-foreground" dateTime={p.createdAt}>
          {formatDateTime(p.createdAt)}
        </time>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-3 text-base">
        <Markdown text={p.text} />
        <CoverageStamp stamp={p.stamp} />
      </CardContent>
      <CardFooter className="flex-wrap gap-2">
        {p.turnSeq !== null && (
          <Link
            to={`/bots/${p.botId}?turn=${p.turnSeq}`}
            className={itemLinkClass}
            testId="chat-link"
          >
            Open in chat
          </Link>
        )}
        {p.runId && (
          <Link
            to={`/runs/${p.runId}`}
            className={itemLinkClass}
            testId="run-link"
          >
            Run
          </Link>
        )}
        {p.runId && (
          <WrongButton
            runId={p.runId}
            targetKind="feed_post"
            targetId={p.id}
            mark={p.wrong}
            onChange={(wrong) => onChange({ ...p, wrong })}
          />
        )}
        <DeleteButton what="post" onDelete={onDelete} />
      </CardFooter>
    </Card>
  );
}
