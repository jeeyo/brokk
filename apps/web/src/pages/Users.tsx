// Phase 11: the admin's Users page, opened from the account sheet. Who uses
// brokk (with their bots and today's runs at a glance), switching someone
// off or deleting them, and invite links: one person each, valid 7 days,
// shown once when made (brokk keeps only a hash of it). Step 2: the internal
// hostnames each user's bots may reach, when sandboxes have an internal domain.
// Step 3: each user's limits and use, and the defaults new users get.

import { CheckIcon, CopyIcon, LinkIcon, XIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  api,
  type InviteRow,
  type Limits,
  type Usage,
  type UserRow,
} from "../api/client";
import { Label } from "@/components/ui/label";
import { UsageSummary } from "./Usage";
import { hostnameProblem, normalizeHostname, sandboxApi } from "../api/sandbox";
import { Avatar } from "../components/AppBar";
import { DeleteButton } from "../components/DeleteButton";
import { Empty, NotReady } from "../components/LoadState";
import { Meta } from "../components/Meta";
import { Problem } from "../components/Notice";
import { Pill } from "../components/Pill";
import { Section } from "../components/Section";
import { formatDateTime } from "../format";
import { useLoad } from "../load";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * The internal hostnames opened to one user. Taking one off closes it to their
 * bots at once (brokk also takes it off each bot's own list).
 */
function InternalHosts({
  user,
  internalDomain,
}: {
  user: UserRow;
  internalDomain: string;
}) {
  const [list, setList] = useState<string[]>(user.internalHosts ?? []);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const save = async (next: string[]): Promise<boolean> => {
    setBusy(true);
    setProblem(undefined);
    try {
      setList((await api.putInternalHosts(user.id, next)).hostnames);
      return true;
    } catch {
      setProblem("Could not save the list.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const p = hostnameProblem(text, internalDomain, list);
    if (p) return setProblem(p);
    const host = normalizeHostname(text, internalDomain);
    if (host && (await save([...list, host]))) setText("");
  };

  return (
    <div
      className="grid gap-2"
      role="group"
      aria-label={`Internal network for ${user.displayName}`}
    >
      <span className="text-sm font-medium">Internal network</span>
      {list.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">
          None: their bots cannot reach any internal address.
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-1 p-0">
          {list.map((h) => (
            <li
              key={h}
              className="flex min-h-11 items-center gap-2 rounded-lg border pl-3"
              data-testid="user-internal-host"
            >
              <span className="min-w-0 flex-1 font-mono text-sm wrap-anywhere">
                {h}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Close ${h} to ${user.displayName}`}
                disabled={busy}
                onClick={() => void save(list.filter((x) => x !== h))}
              >
                <XIcon aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => void add(e)}
      >
        <Input
          aria-label={`Internal hostname to open to ${user.displayName}`}
          className="h-11 w-auto min-w-0 flex-1"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={`app.${internalDomain}`}
          maxLength={253}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setProblem(undefined);
          }}
        />
        <Button
          type="submit"
          variant="outline"
          className="h-11"
          disabled={busy}
        >
          Open
        </Button>
      </form>
      {problem && <Problem role="alert">{problem}</Problem>}
    </div>
  );
}

/** Runs per day and attachment storage, saved together. */
function LimitsForm({
  initial,
  onSave,
  idPrefix,
}: {
  initial: Limits;
  onSave: (l: Limits) => Promise<void>;
  idPrefix: string;
}) {
  const [runs, setRuns] = useState(String(initial.runsPerDay));
  const [mb, setMb] = useState(String(initial.attachmentMb));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const l = { runsPerDay: Number(runs), attachmentMb: Number(mb) };
    if (!Number.isInteger(l.runsPerDay) || l.runsPerDay < 0)
      return setProblem("Runs per day is a whole number, 0 or more.");
    if (!Number.isInteger(l.attachmentMb) || l.attachmentMb < 0)
      return setProblem("Attachment storage is a whole number of MB.");
    setBusy(true);
    setProblem(undefined);
    try {
      await onSave(l);
      toast.success("Saved the limits.");
    } catch {
      setProblem("Could not save the limits.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="grid gap-3" onSubmit={(e) => void save(e)}>
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor={`${idPrefix}-runs`}>Runs per day</Label>
          <Input
            id={`${idPrefix}-runs`}
            inputMode="numeric"
            className="h-11"
            value={runs}
            onChange={(e) => setRuns(e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${idPrefix}-mb`}>Attachments (MB)</Label>
          <Input
            id={`${idPrefix}-mb`}
            inputMode="numeric"
            className="h-11"
            value={mb}
            onChange={(e) => setMb(e.target.value)}
          />
        </div>
      </div>
      <Button
        type="submit"
        variant="outline"
        className="h-11 justify-self-start"
        disabled={busy}
      >
        Save limits
      </Button>
      {problem && <Problem role="alert">{problem}</Problem>}
    </form>
  );
}

/** A user's limits and use, read when opened. */
function LimitsAndUse({ user }: { user: UserRow }) {
  const [usage, setUsage] = useState<Usage | undefined>();
  const [failed, setFailed] = useState(false);
  const load = () => api.usage(user.id).then(setUsage, () => setFailed(true));
  return (
    <details
      className="rounded-lg border px-3 py-2"
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open && !usage) void load();
      }}
    >
      <summary className="min-h-9 cursor-pointer text-sm font-medium">
        Limits and use
      </summary>
      <div className="grid gap-4 pt-2">
        {failed && <Problem>Could not read their use.</Problem>}
        {usage && (
          <>
            <UsageSummary usage={usage} />
            <LimitsForm
              idPrefix={`limits-${user.id}`}
              initial={usage.limits}
              onSave={async (l) => {
                await api.setLimits(user.id, l);
                await load();
              }}
            />
          </>
        )}
      </div>
    </details>
  );
}

/** The limits a user without their own has (new users). */
function Defaults() {
  const [state, reload] = useLoad(() => api.limitDefaults(), []);
  return (
    <Section id="defaults" title="Limits for new users">
      <NotReady state={state} what="limits" onRetry={reload} />
      {state.kind === "ready" && (
        <LimitsForm
          idPrefix="defaults"
          initial={state.value}
          onSave={async (l) => {
            await api.setLimitDefaults(l);
          }}
        />
      )}
    </Section>
  );
}

function UserItem({
  user,
  onChange,
  internalDomain,
}: {
  user: UserRow;
  onChange: () => void;
  internalDomain: string | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const admin = user.role === "admin";
  const off = user.status === "disabled";

  const toggle = async () => {
    setBusy(true);
    try {
      await api.patchUser(user.id, { status: off ? "active" : "disabled" });
      toast.success(
        off
          ? `${user.displayName} can sign in again.`
          : `${user.displayName} is signed out and cannot sign in.`,
      );
      onChange();
    } catch {
      toast.error("That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="grid gap-3 py-3 first:pt-0 last:pb-0" data-testid="user">
      <div className="flex items-center gap-3">
        <Avatar name={user.displayName} />
        <div className="grid min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <span className="truncate">{user.displayName}</span>
            {off && <Pill tone="bad">Switched off</Pill>}
          </span>
          <Meta>
            <span>@{user.username}</span>
            {admin && <span>Admin</span>}
            <span>{plural(user.bots, "bot")}</span>
            <span>{plural(user.runsToday, "run")} today</span>
          </Meta>
        </div>
      </div>
      {!admin && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void toggle()}
          >
            {off ? "Switch on" : "Switch off"}
          </Button>
          <DeleteButton
            what={user.displayName}
            description="Their bots, chats, memory, files and sandboxes are deleted with them. This cannot be undone."
            onDelete={async () => {
              await api.deleteUser(user.id);
              onChange();
            }}
          />
        </div>
      )}
      <LimitsAndUse user={user} />
      {!admin && internalDomain && (
        <InternalHosts user={user} internalDomain={internalDomain} />
      )}
    </li>
  );
}

function NewInvite({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Could not copy. Select the link and copy it.");
    }
  };
  return (
    <div className="grid gap-2" data-testid="new-invite">
      <div className="flex gap-2">
        <Input
          readOnly
          value={url}
          aria-label="Invite link"
          className="h-11 font-mono text-sm"
          onFocus={(e) => e.currentTarget.select()}
        />
        <Button
          variant="outline"
          className="h-11"
          aria-label="Copy the invite link"
          onClick={() => void copy()}
        >
          {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        </Button>
      </div>
      <p className="m-0 text-sm text-muted-foreground">
        Send it to one person. It works once, for 7 days, and is not shown
        again.
      </p>
      <p
        className="m-0 text-sm text-muted-foreground"
        data-testid="invite-calendar-note"
      >
        For their calendar, make them an account on the calendar server too.
        They sign in to it on their Integrations page.
      </p>
    </div>
  );
}

function Invites() {
  const [state, reload] = useLoad(() => api.invites(), []);
  const [made, setMade] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);

  const make = async () => {
    setBusy(true);
    setProblem(false);
    try {
      const inv = await api.createInvite();
      setMade(inv.url);
      reload();
    } catch {
      setProblem(true);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (inv: InviteRow) => {
    await api.revokeInvite(inv.id);
    reload();
  };

  return (
    <Section id="invites" title="Invites">
      <Button
        className="h-11 justify-self-start"
        disabled={busy}
        onClick={() => void make()}
      >
        <LinkIcon aria-hidden />
        Make an invite link
      </Button>
      {problem && <Problem role="alert">Could not make an invite.</Problem>}
      {made && <NewInvite url={made} />}
      <NotReady state={state} what="list" onRetry={reload} />
      {state.kind === "ready" &&
        (state.value.length === 0 ? (
          <Empty>No open invites.</Empty>
        ) : (
          <ul className="m-0 grid list-none divide-y p-0">
            {state.value.map((inv) => (
              <li
                key={inv.id}
                className="flex items-center gap-3 py-2 first:pt-0 last:pb-0"
                data-testid="invite"
              >
                <span className="flex-1 text-sm">
                  Made {formatDateTime(inv.createdAt)}
                  <span className="block text-muted-foreground">
                    Ends {formatDateTime(inv.expiresAt)}
                  </span>
                </span>
                <DeleteButton
                  what="this invite"
                  description="Its link stops working."
                  onDelete={() => revoke(inv)}
                />
              </li>
            ))}
          </ul>
        ))}
    </Section>
  );
}

export function UsersPage() {
  const [state, reload] = useLoad(() => api.users(), []);
  // The internal domain, when sandboxes are on (else no internal allowlists).
  const [config] = useLoad(
    () => sandboxApi.config().catch(() => undefined),
    [],
  );
  const internalDomain =
    config.kind === "ready"
      ? config.value?.internalDomain || undefined
      : undefined;
  return (
    <div className="grid gap-6">
      <Section id="people" title="People">
        <NotReady state={state} what="list" onRetry={reload} />
        {state.kind === "ready" && (
          <ul className="m-0 grid list-none divide-y p-0">
            {state.value.map((u) => (
              <UserItem
                key={u.id}
                user={u}
                onChange={reload}
                internalDomain={internalDomain}
              />
            ))}
          </ul>
        )}
      </Section>
      <Defaults />
      <Invites />
    </div>
  );
}
