// The "Sandbox" card on a bot's page (Phase 7): the tool grants that need a
// sandbox (browser, shell), and for a bot holding one: the sandbox's state,
// when it was last used, its disk (the volume claim), the runs waiting for
// it, "Open screen", "Stop now", "Delete sandbox disk", and the internal access
// list. With sandboxes switched off it says so and offers no switch.

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "../api/client";
import type { ApiBot } from "../api/phase3";
import {
  claimStateLabels,
  NO_LOGINS_WARNING,
  SANDBOX_POLL_MS,
  SANDBOX_TOOL_GRANTS,
  sandboxApi,
  sandboxFailureLabels,
  sandboxStatusLabels,
  stopReasonLabels,
  type ApiSandbox,
  type ApiSandboxConfig,
  type SandboxToolGrant,
} from "../api/sandbox";
import { formatDateTime, label } from "../format";
import { SwitchField } from "./Field";
import { InternalAccessList } from "./InternalAccessList";
import { displayName } from "../integrations";
import { useNavigate } from "./Link";
import { Problem } from "./Notice";
import { Section } from "./Section";

const grantLabels: Readonly<Record<SandboxToolGrant, string>> = {
  browser: "Browser (web search and web pages)",
  shell: "Shell (run commands in the sandbox)",
};

/** What to grant so that the bot can use a sandbox. */
function hintFor(tools: readonly SandboxToolGrant[]): string {
  if (tools.length === 0)
    return "This deployment's sandboxes have no browser and no shell to grant.";
  if (tools.length === 2)
    return "Grant the browser or the shell to give this bot a sandbox.";
  return tools[0] === "browser"
    ? "Grant the browser to let this bot search the web and read web pages."
    : "Grant the shell to let this bot run commands and work on files you attach in the chat.";
}

export function SandboxCard({
  bot,
  onSaved,
}: {
  bot: ApiBot;
  onSaved: (b: ApiBot) => void;
}) {
  const [config, setConfig] = useState<ApiSandboxConfig | undefined>();
  const [sandbox, setSandbox] = useState<ApiSandbox | null | undefined>();
  const [tick, setTick] = useState(0);
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    sandboxApi.config().then(
      (c) => {
        if (!cancelled) setConfig(c);
      },
      () => {
        if (!cancelled)
          setConfig({
            enabled: false,
            tools: [],
            screen: false,
            internalDomain: null,
            idleMinutes: 10,
          });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const granted = SANDBOX_TOOL_GRANTS.filter((g) => bot.toolGrants.includes(g));
  const holdsSandbox = granted.length > 0;

  useEffect(() => {
    if (!holdsSandbox) {
      setSandbox(null);
      return;
    }
    let cancelled = false;
    sandboxApi.sandbox(bot.id).then(
      (s) => {
        if (!cancelled) setSandbox(s);
      },
      () => {
        if (!cancelled) setSandbox(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [bot.id, holdsSandbox, tick]);

  // Read again while it starts or stops.
  const moving =
    sandbox?.status === "starting" || sandbox?.status === "stopping";
  useEffect(() => {
    if (!moving) return;
    const t = window.setTimeout(refresh, SANDBOX_POLL_MS);
    return () => window.clearTimeout(t);
  }, [moving, refresh, sandbox]);

  if (!config) return null;

  // A grant that does nothing here is shown only while held, to turn it off.
  const shown = SANDBOX_TOOL_GRANTS.filter(
    (g) => config.tools.includes(g) || granted.includes(g),
  );
  const usable = granted.some((g) => config.tools.includes(g));

  const setGrant = async (grant: SandboxToolGrant, on: boolean) => {
    const next = on
      ? [...new Set([...bot.toolGrants, grant])]
      : bot.toolGrants.filter((g) => g !== grant);
    setProblem(undefined);
    try {
      onSaved(await api.updateBot(bot.id, { toolGrants: next }));
      refresh();
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "sandbox_in_use"
          ? `This bot uses ${displayName(err.field ?? "a skill")}, which runs in its sandbox. Remove that first (ask the bot), then turn off the shell.`
          : err instanceof ApiError && err.code === "bad_input"
            ? "brokk refused the tool grant. Sandboxes may be switched off."
            : "Could not change the tool grant.",
      );
    }
  };

  const stop = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      await sandboxApi.stop(bot.id);
      toast.success("Stopped the sandbox.");
      refresh();
    } catch {
      setProblem("Could not stop the sandbox.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section id="sandbox-h" title="Sandbox">
      {!config.enabled ? (
        <p className="m-0 text-muted-foreground" data-testid="sandbox-off">
          Sandboxes are switched off. The browser and shell tools need one.
        </p>
      ) : (
        <>
          <div
            className="flex flex-wrap gap-x-6"
            role="group"
            aria-label="Sandbox tools"
          >
            {shown.map((g) => (
              <SwitchField
                key={g}
                label={
                  config.tools.includes(g)
                    ? grantLabels[g]
                    : `${grantLabels[g]}: not available here`
                }
                checked={bot.toolGrants.includes(g)}
                onChange={(on) => void setGrant(g, on)}
              />
            ))}
          </div>
          {!usable && (
            <p className="m-0 text-sm text-muted-foreground">
              {hintFor(config.tools)}
            </p>
          )}
          {holdsSandbox && sandbox && (
            <SandboxState sandbox={sandbox} idleMinutes={config.idleMinutes} />
          )}
          {holdsSandbox && (
            <>
              {bot.name === "digester" && (
                <Alert>
                  <AlertDescription data-testid="no-logins">
                    {NO_LOGINS_WARNING}
                  </AlertDescription>
                </Alert>
              )}
              <div className="flex flex-wrap gap-2">
                {config.screen && (
                  <Button onClick={() => navigate(`/bots/${bot.id}/screen`)}>
                    Open screen
                  </Button>
                )}
                <Button
                  variant="outline"
                  disabled={
                    busy ||
                    !sandbox ||
                    sandbox.status === "stopped" ||
                    sandbox.status === "stopping"
                  }
                  onClick={() => void stop()}
                >
                  Stop now
                </Button>
                <DeleteDisk
                  botId={bot.id}
                  onDeleted={() => {
                    toast.success("Deleted the sandbox disk.");
                    refresh();
                  }}
                />
              </div>
              {config.internalDomain && (
                <InternalAccessList
                  botId={bot.id}
                  internalDomain={config.internalDomain}
                />
              )}
            </>
          )}
        </>
      )}
      {problem && <Problem>{problem}</Problem>}
    </Section>
  );
}

function SandboxState({
  sandbox,
  idleMinutes,
}: {
  sandbox: ApiSandbox;
  idleMinutes: number;
}) {
  const facts: [string, string][] = [
    [
      "Last used",
      sandbox.lastUsedAt ? formatDateTime(sandbox.lastUsedAt) : "Never",
    ],
    [
      "Disk",
      `${sandbox.claim.size}, ${label(claimStateLabels, sandbox.claim.state)}`,
    ],
    ["Waiting runs", String(sandbox.waitingRuns)],
  ];
  return (
    <div className="grid gap-2" data-testid="sandbox-state-card">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant={sandbox.status === "failed" ? "destructive" : "secondary"}
          data-testid="sandbox-status"
        >
          {label(sandboxStatusLabels, sandbox.status)}
        </Badge>
        {sandbox.inView && <Badge variant="outline">Screen open</Badge>}
        {sandbox.status === "stopped" && sandbox.stopReason && (
          <span className="text-sm text-muted-foreground">
            {label(stopReasonLabels, sandbox.stopReason)}
          </span>
        )}
        {sandbox.status === "failed" && sandbox.failure && (
          <span className="text-sm text-destructive">
            {label(sandboxFailureLabels, sandbox.failure)}
          </span>
        )}
      </div>
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-muted-foreground">{name}</dt>
            <dd className="m-0 wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="m-0 text-xs text-muted-foreground">
        A sandbox stops after {idleMinutes} idle minutes; its disk stays.
      </p>
    </div>
  );
}

function DeleteDisk({
  botId,
  onDeleted,
}: {
  botId: string;
  onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);
  const remove = async () => {
    setBusy(true);
    setProblem(false);
    try {
      await sandboxApi.deleteDisk(botId);
      setOpen(false);
      onDeleted();
    } catch {
      setProblem(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        if (busy) return;
        setOpen(o);
        setProblem(false);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button variant="outline">Delete sandbox disk</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete the sandbox disk?</AlertDialogTitle>
          <AlertDialogDescription>
            This stops the sandbox and deletes its disk: its files, and the
            browser's logins and history. The next start makes an empty disk. It
            cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem && <Problem role="alert">Could not delete the disk.</Problem>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => void remove()}
          >
            Delete the disk
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
