// Phase 11 step 5: the pieces the registry's screens share: a version's
// content as a person reads it, the needs as tick boxes, and a trigger's or
// watch's "which chats?".
//
// Published instructions come from another user: they are drawn as every
// bot's are (Markdown, no HTML or images; a link opens only after the sheet
// that shows its real host).

import { useEffect, useState } from "react";
import { api, type IntegrationStatus } from "../api/client";
import type {
  ApiChatChoice,
  ApiRegistryContent,
  ApiRegistryNeeds,
  ApiRegistryWatch,
} from "../api/phase3";
import { needItems, type NeedItem } from "../api/registry";
import { sandboxApi } from "../api/sandbox";
import { displayName, hasSession } from "../integrations";
import { Clamp } from "./Clamp";
import { CheckField, FieldGroup } from "./Field";
import { Link } from "./Link";
import { Empty } from "./LoadState";
import { Markdown } from "./Markdown";
import { Meta } from "./Meta";
import { Pill } from "./Pill";

/** What the needs checklist needs to know: the integrations and whether the sandbox is on. */
export function useGrantContext(): {
  integrations: IntegrationStatus[] | undefined;
  sandbox: boolean;
} {
  const [integrations, setIntegrations] = useState<IntegrationStatus[]>();
  const [sandbox, setSandbox] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api.integrations().then(
      (l) => !cancelled && setIntegrations(l),
      () => !cancelled && setIntegrations([]),
    );
    sandboxApi.config().then(
      (c) => !cancelled && setSandbox(c.enabled),
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return { integrations, sandbox };
}

const DAY_WORDS: Record<string, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

export function scheduleWords(s: { times: string[]; days: string[] | null }) {
  const days = s.days
    ? s.days.map((d) => DAY_WORDS[d] ?? d).join(", ")
    : "Every day";
  return `${days} at ${s.times.join(", ")}`;
}

const record = "grid min-w-0 gap-1 rounded-lg border p-3 wrap-anywhere";

/** A published watch's text: `{owner}` is filled with the installer's name. */
function ownerWords(text: string): string {
  return text.replaceAll("{owner}", "(your name)");
}

export function watchWords(w: ApiRegistryWatch): string {
  return `${ownerWords(w.label)}: on ${displayName(w.source.integration)}, every ${w.everyMinutes} min`;
}

/** A version's instructions, timers, triggers and watches. */
export function ContentView({ content }: { content: ApiRegistryContent }) {
  return (
    <div className="grid gap-3">
      <div className="grid gap-1.5">
        <h3 className="m-0 text-sm font-semibold">Instructions</h3>
        {content.instructions.trim() === "" ? (
          <Empty>No instructions.</Empty>
        ) : (
          <div className={record} data-testid="registry-instructions">
            <Clamp lines={8}>
              <Markdown text={content.instructions} />
            </Clamp>
          </div>
        )}
      </div>
      <div className="grid gap-1.5">
        <h3 className="m-0 text-sm font-semibold">Timers</h3>
        {content.timers.length === 0 && <Empty>No timers.</Empty>}
        {content.timers.map((t, i) => (
          <div key={i} className={record}>
            <p className="m-0 font-medium">{t.label}</p>
            <Meta>
              <span>{scheduleWords(t.schedule)}</span>
              {!t.enabled && <span>Starts off</span>}
            </Meta>
            <Clamp lines={3}>
              <span className="text-sm">{t.instruction}</span>
            </Clamp>
          </div>
        ))}
      </div>
      <div className="grid gap-1.5">
        <h3 className="m-0 text-sm font-semibold">Triggers</h3>
        {content.triggers.length === 0 && <Empty>No triggers.</Empty>}
        {content.triggers.map((t, i) => (
          <div key={i} className={record}>
            <p className="m-0 flex flex-wrap items-center gap-2 font-medium">
              {t.label}
              {t.needsChats && <Pill tone="muted">You pick the chats</Pill>}
            </p>
            <Meta>
              <span>On {displayName(t.integration)}</span>
              {!t.enabled && <span>Starts off</span>}
            </Meta>
            <Clamp lines={3}>
              <span className="text-sm">{t.instruction}</span>
            </Clamp>
          </div>
        ))}
      </div>
      {/* A version from before watches were shared says nothing of them. */}
      {content.watches && (
        <div className="grid gap-1.5" data-testid="registry-watches">
          <h3 className="m-0 text-sm font-semibold">Watches</h3>
          {content.watches.length === 0 && <Empty>No watches.</Empty>}
          {content.watches.map((w, i) => (
            <div key={i} className={record}>
              <p className="m-0 flex flex-wrap items-center gap-2 font-medium">
                {ownerWords(w.label)}
                {w.needsChats && <Pill tone="muted">You pick the chats</Pill>}
              </p>
              <Meta>
                <span>On {displayName(w.source.integration)}</span>
                <span>Every {w.everyMinutes} min</span>
                {!w.enabled && <span>Starts off</span>}
              </Meta>
              <p className="m-0 text-sm">
                <span className="text-muted-foreground">Looks for: </span>
                {w.choices.map(ownerWords).join("; ")}
              </p>
              <Clamp lines={3}>
                <span className="text-sm">{w.instruction}</span>
              </Clamp>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function needLabel(it: NeedItem): string {
  if (it.tool === "shell") return "Shell: run commands in its sandbox";
  if (it.tool === "browser") return "Browser: use a browser in its sandbox";
  if (it.tool) return it.tool;
  return `${displayName(it.integration ?? "")}: ${it.capability ?? ""}`;
}

/**
 * The needs as tick boxes. A skill is granted only with the shell, so
 * ticking one ticks the shell too, and unticking the shell unticks the
 * skills. Integrations the user has not signed in to say so.
 */
export function NeedsChecklist({
  needs,
  ticked,
  onChange,
  integrations,
  legend,
  sandbox,
}: {
  needs: ApiRegistryNeeds;
  ticked: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  integrations: readonly IntegrationStatus[] | undefined;
  legend: string;
  /** Whether this deployment offers the sandbox (browser, shell). */
  sandbox: boolean;
}) {
  const items = needItems(needs);
  const info = (name: string) => integrations?.find((i) => i.name === name);
  const isSkill = (name: string) => info(name)?.requiresSandbox === true;
  if (items.length === 0)
    return (
      <p className="m-0 text-sm text-muted-foreground">It needs nothing.</p>
    );
  const toggle = (it: NeedItem, on: boolean) => {
    const next = new Set(ticked);
    if (on) next.add(it.key);
    else next.delete(it.key);
    if (on && it.integration && isSkill(it.integration)) next.add("t:shell");
    if (!on && it.tool === "shell")
      for (const x of items)
        if (x.integration && isSkill(x.integration)) next.delete(x.key);
    onChange(next);
  };
  return (
    <FieldGroup legend={legend}>
      {items.map((it) => {
        const i = it.integration ? info(it.integration) : undefined;
        const missing =
          it.integration !== undefined && integrations !== undefined && !i;
        const notSignedIn =
          i !== undefined &&
          i.kind !== "skill" &&
          i.login !== "none" &&
          !hasSession(i);
        const noSandbox = it.tool !== undefined && !sandbox;
        return (
          <div key={it.key} className="grid gap-0.5">
            <CheckField
              label={needLabel(it)}
              checked={ticked.has(it.key)}
              disabled={missing || noSandbox}
              onChange={(on) => toggle(it, on)}
            />
            {missing && (
              <p className="m-0 pl-8 text-sm text-muted-foreground">
                This brokk does not run it.
              </p>
            )}
            {noSandbox && (
              <p className="m-0 pl-8 text-sm text-muted-foreground">
                The sandbox is off on this brokk.
              </p>
            )}
            {notSignedIn && (
              <p className="m-0 pl-8 text-sm text-muted-foreground">
                Sign in first: <Link to="/integrations">Integrations</Link>
              </p>
            )}
          </div>
        );
      })}
    </FieldGroup>
  );
}

/** A trigger or watch that may ask for chats. */
interface Asking {
  label: string;
  integration: string;
  needsChats: boolean;
  what: "trigger" | "watch";
}

export const askingTriggers = (c: ApiRegistryContent): Asking[] =>
  c.triggers.map((t) => ({ ...t, what: "trigger" }));

export const askingWatches = (c: ApiRegistryContent): Asking[] =>
  (c.watches ?? []).map((w) => ({
    label: ownerWords(w.label),
    integration: w.source.integration,
    needsChats: w.needsChats,
    what: "watch",
  }));

/** For each trigger or watch that asks for chats: the user's own chats of its integration. */
export function ChatsPicker({
  items,
  chats,
  onChange,
}: {
  items: readonly Asking[];
  chats: readonly (string[] | null)[];
  onChange: (next: (string[] | null)[]) => void;
}) {
  const asking = items
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.needsChats);
  if (asking.length === 0) return null;
  return (
    <div className="grid gap-3">
      {asking.map(({ t, i }) => (
        <PickChats
          key={i}
          item={t}
          picked={chats[i] ?? []}
          onChange={(ids) => {
            const next = items.map((_, j) => chats[j] ?? null);
            next[i] = ids.length > 0 ? ids : null;
            onChange(next);
          }}
        />
      ))}
    </div>
  );
}

function PickChats({
  item,
  picked,
  onChange,
}: {
  item: Asking;
  picked: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const [list, setList] = useState<ApiChatChoice[] | "failed" | undefined>();
  useEffect(() => {
    let cancelled = false;
    api.registryChats(item.integration).then(
      (l) => !cancelled && setList(l),
      () => !cancelled && setList("failed"),
    );
    return () => {
      cancelled = true;
    };
  }, [item.integration]);
  const what = item.integration === "freshrss" ? "feeds" : "chats";
  return (
    <FieldGroup legend={`“${item.label}”: which ${what}?`}>
      {list === undefined && (
        <p className="m-0 text-sm text-muted-foreground">
          Reading your {what}…
        </p>
      )}
      {list === "failed" && (
        <p className="m-0 text-sm text-destructive">
          Could not read your {what}.
        </p>
      )}
      {Array.isArray(list) && list.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          No {what} yet from {displayName(item.integration)}.
        </p>
      )}
      {Array.isArray(list) &&
        list.map((c) => (
          <CheckField
            key={c.id}
            label={c.name ?? c.id}
            checked={picked.includes(c.id)}
            onChange={(on) =>
              onChange(
                on ? [...picked, c.id] : picked.filter((x) => x !== c.id),
              )
            }
          />
        ))}
      <p className="m-0 text-sm text-muted-foreground">
        With none picked, this {item.what} starts off.
      </p>
    </FieldGroup>
  );
}
