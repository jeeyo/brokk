// Which LINE chats this bot may send to, on its About page. The owner sets it
// here and nowhere else: a bot cannot ask for a chat. Each message still
// waits for its own card. Nothing is drawn while LINE is switched off.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "../api/client";
import type { ApiLineChatChoice } from "../api/phase3";
import { CheckField, FieldGroup } from "./Field";
import { Empty } from "./LoadState";
import { Meta } from "./Meta";
import { Problem } from "./Notice";
import { Section } from "./Section";

/** More chats than this get a search box. */
const SEARCH_FROM = 8;

export function LineSendSection({ botId }: { botId: string }) {
  const [chats, setChats] = useState<ApiLineChatChoice[] | "off" | "failed">();
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.lineChats(botId).then(
      (c) => !cancelled && setChats(c),
      (err: unknown) =>
        !cancelled &&
        setChats(
          err instanceof ApiError && err.code === "not_found"
            ? "off"
            : "failed",
        ),
    );
    return () => {
      cancelled = true;
    };
  }, [botId]);

  if (chats === undefined || chats === "off") return null;
  return (
    <Section id="line-send-h" title="Sending on LINE">
      {chats === "failed" ? (
        <Problem>Could not read your LINE chats.</Problem>
      ) : editing ? (
        <Picker
          botId={botId}
          chats={chats}
          onDone={(next) => {
            if (next) setChats(next);
            setEditing(false);
          }}
        />
      ) : (
        <Allowed chats={chats} onEdit={() => setEditing(true)} />
      )}
    </Section>
  );
}

function Allowed({
  chats,
  onEdit,
}: {
  chats: readonly ApiLineChatChoice[];
  onEdit: () => void;
}) {
  const allowed = chats.filter((c) => c.allowed);
  return (
    <>
      {allowed.length === 0 ? (
        <Empty>This bot cannot send LINE messages.</Empty>
      ) : (
        <ul className="m-0 grid list-none gap-1 p-0" data-testid="line-allowed">
          {allowed.map((c) => (
            <li key={c.id} className="text-sm wrap-anywhere">
              <ChatName chat={c} />
            </li>
          ))}
        </ul>
      )}
      <p className="m-0 text-sm text-muted-foreground">
        You approve each message before it is sent from your own account.
      </p>
      <div>
        <Button variant="outline" onClick={onEdit}>
          Choose chats
        </Button>
      </div>
    </>
  );
}

function Picker({
  botId,
  chats,
  onDone,
}: {
  botId: string;
  chats: readonly ApiLineChatChoice[];
  onDone: (next?: ApiLineChatChoice[]) => void;
}) {
  const [picked, setPicked] = useState(
    () => new Set(chats.filter((c) => c.allowed).map((c) => c.id)),
  );
  const [plain, setPlain] = useState(
    () => new Set(chats.filter((c) => c.allowPlain).map((c) => c.id)),
  );
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);
  const wanted = search.trim().toLowerCase();
  const shown = chats.filter((c) =>
    (c.name ?? c.id).toLowerCase().includes(wanted),
  );

  const save = async () => {
    setBusy(true);
    setProblem(false);
    try {
      const next = await api.putLineChats(
        botId,
        [...picked],
        [...plain].filter((id) => picked.has(id)),
      );
      toast.success("Saved the chats.");
      onDone(next);
    } catch {
      setProblem(true);
      setBusy(false);
    }
  };

  const group = (legend: string, kind: "group" | "direct") => {
    const list = shown.filter(
      (c) => (c.kind === "group") === (kind === "group"),
    );
    if (list.length === 0) return null;
    return (
      <FieldGroup legend={legend} className="gap-0">
        {list.map((c) => (
          <div key={c.id} className="grid">
            <CheckField
              label={<span className="wrap-anywhere">{c.name ?? c.id}</span>}
              checked={picked.has(c.id)}
              onChange={(on) => setPicked((s) => withId(s, c.id, on))}
            />
            {picked.has(c.id) && (
              <div className="pl-7">
                <CheckField
                  label={
                    <span className="text-muted-foreground">
                      Allow unencrypted
                      <span className="sr-only"> in {c.name ?? c.id}</span>
                    </span>
                  }
                  checked={plain.has(c.id)}
                  onChange={(on) => setPlain((s) => withId(s, c.id, on))}
                />
              </div>
            )}
          </div>
        ))}
      </FieldGroup>
    );
  };

  return (
    <>
      {chats.length === 0 && (
        <Empty>
          No LINE chats yet. A chat shows here once brokk has read a message in
          it.
        </Empty>
      )}
      {chats.length > SEARCH_FROM && (
        <Input
          type="search"
          aria-label="Search chats"
          placeholder="Search chats"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      <div className="grid max-h-96 gap-3 overflow-y-auto">
        {group("Groups", "group")}
        {group("Direct chats", "direct")}
        {chats.length > 0 && shown.length === 0 && (
          <Empty>No chat has this name.</Empty>
        )}
      </div>
      {picked.size > 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          Messages are end-to-end encrypted. Some chats do not take that, and
          brokk then sends nothing unless you allow unencrypted. LINE can read
          unencrypted messages.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void save()}>
          Save
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
      {problem && <Problem>Could not save the chats.</Problem>}
    </>
  );
}

function withId(ids: ReadonlySet<string>, id: string, on: boolean) {
  const next = new Set(ids);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

function ChatName({ chat }: { chat: ApiLineChatChoice }) {
  return (
    <Meta>
      <span className="text-foreground">{chat.name ?? chat.id}</span>
      <span>{chat.kind === "group" ? "Group" : "Direct chat"}</span>
      {chat.allowPlain && <span>Unencrypted allowed</span>}
    </Meta>
  );
}
