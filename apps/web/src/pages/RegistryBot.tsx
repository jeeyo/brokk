// Phase 11 step 5: one published bot (/registry/{id}): its versions with
// their notes, what each holds, and Install, which makes the user's own copy
// after they choose what it may use (nothing is ticked to start) and pick
// the chats its triggers and watches ask for. The publisher (or the admin) deprecates a
// version or unpublishes the bot; the admin removes a bot or a version.
// Installed copies keep working whatever happens here.

import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, ApiError } from "../api/client";
import type { ApiRegistryBot, ApiRegistryVersion } from "../api/phase3";
import { needItems, tickedNeeds } from "../api/registry";
import { Avatar } from "../components/AppBar";
import { useNavigate } from "../components/Link";
import { NotReady } from "../components/LoadState";
import { Problem } from "../components/Notice";
import { Meta } from "../components/Meta";
import { Pill } from "../components/Pill";
import {
  askingTriggers,
  askingWatches,
  ChatsPicker,
  ContentView,
  NeedsChecklist,
  useGrantContext,
} from "../components/RegistryParts";
import { Section } from "../components/Section";
import { formatDateTime } from "../format";
import { useLoad } from "../load";

export function RegistryBotPage({ id }: { id: string }) {
  const [state, reload, set] = useLoad(() => api.registryBot(id), [id]);
  const [me] = useLoad(() => api.me(), []);
  const admin = me.kind === "ready" && me.value.role === "admin";
  const [installing, setInstalling] = useState<ApiRegistryVersion>();
  const [shown, setShown] = useState<string>();
  const navigate = useNavigate();

  if (state.kind !== "ready")
    return (
      <section aria-label="Published bot">
        <NotReady state={state} what="published bot" onRetry={reload} />
      </section>
    );
  const rb = state.value;
  const manage = admin || rb.mine;
  const live = rb.versions.filter((v) => !v.removed);
  const recommended = live.find((v) => !v.deprecated) ?? live[0];
  const current =
    rb.versions.find((v) => v.id === shown) ?? recommended ?? rb.versions[0];
  const setVersion = (v: ApiRegistryVersion) =>
    set({ ...rb, versions: rb.versions.map((x) => (x.id === v.id ? v : x)) });

  return (
    <section className="grid gap-5" aria-label={`Published bot ${rb.name}`}>
      <header className="grid justify-items-center gap-2 pt-2 text-center">
        <Avatar name={rb.name} className="size-20 text-2xl" />
        <h2 className="m-0 font-heading text-2xl font-semibold wrap-anywhere">
          {rb.name}
        </h2>
        <p className="m-0 max-w-sm wrap-anywhere">{rb.description}</p>
        <Meta className="justify-center">
          <span>By {rb.mine ? "you" : (rb.publisher ?? "a former user")}</span>
          <span>{rb.installs} installed</span>
        </Meta>
        {rb.status !== "listed" && <Pill tone="bad">{rb.status}</Pill>}
        {recommended && rb.status === "listed" && (
          <Button
            className="min-h-11"
            onClick={() => setInstalling(recommended)}
            data-testid="install"
          >
            Install version {recommended.number}
          </Button>
        )}
      </header>

      <Section id="versions-h" title="Versions">
        {rb.versions.map((v) => (
          <div
            key={v.id}
            className="grid gap-1 rounded-lg border p-3"
            data-testid="registry-version"
          >
            <p className="m-0 flex flex-wrap items-center gap-2">
              <span className="font-semibold">Version {v.number}</span>
              <span className="text-xs text-muted-foreground">
                {formatDateTime(v.publishedAt)}
              </span>
              {v.deprecated && <Pill tone="warn">Deprecated</Pill>}
              {v.removed && <Pill tone="bad">Removed</Pill>}
            </p>
            <p className="m-0 text-sm whitespace-pre-wrap wrap-anywhere">
              {v.notes || "No notes."}
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              {current?.id !== v.id && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShown(v.id)}
                >
                  Show what it holds
                </Button>
              )}
              {!v.removed &&
                rb.status === "listed" &&
                v.id !== recommended?.id && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setInstalling(v)}
                  >
                    Install this version
                  </Button>
                )}
              {manage && !v.removed && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void api
                      .setDeprecated(v.id, !v.deprecated)
                      .then(setVersion, () =>
                        toast.error("Could not change it."),
                      )
                  }
                >
                  {v.deprecated ? "Undo deprecate" : "Deprecate"}
                </Button>
              )}
              {admin && !v.removed && (
                <ConfirmButton
                  label="Remove version"
                  confirm={`Remove version ${v.number}? Installed copies keep working.`}
                  onConfirm={async () => {
                    await api.removeRegistryVersion(v.id);
                    reload();
                  }}
                />
              )}
            </div>
          </div>
        ))}
      </Section>

      {current && (
        <Section id="holds-h" title={`What version ${current.number} holds`}>
          <ContentView content={current.content} />
        </Section>
      )}

      {manage && rb.status !== "removed" && (
        <Section id="manage-h" title={rb.mine ? "Your listing" : "Admin"}>
          {rb.status === "listed" && (
            <div className="grid gap-1">
              <p className="m-0 text-sm text-muted-foreground">
                Unpublishing takes it off the list. Installed copies keep
                working and stop getting updates. Publishing an update lists it
                again.
              </p>
              <div>
                <ConfirmButton
                  label="Unpublish"
                  confirm={`Take ${rb.name} off the registry?`}
                  onConfirm={async () => {
                    await api.unpublish(rb.id);
                    reload();
                  }}
                />
              </div>
            </div>
          )}
          {admin && (
            <div className="grid gap-1">
              <p className="m-0 text-sm text-muted-foreground">
                Removing takes it off the list for good; it can take no more
                versions. Installed copies keep working.
              </p>
              <div>
                <ConfirmButton
                  label="Remove from the registry"
                  confirm={`Remove ${rb.name} from the registry?`}
                  onConfirm={async () => {
                    await api.removeRegistryBot(rb.id);
                    navigate("/registry");
                  }}
                />
              </div>
            </div>
          )}
        </Section>
      )}

      <Dialog
        open={installing !== undefined}
        onOpenChange={(o) => !o && setInstalling(undefined)}
      >
        <DialogContent className="grid-cols-[minmax(0,1fr)]">
          {installing && (
            <InstallForm
              rb={rb}
              version={installing}
              onCancel={() => setInstalling(undefined)}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function InstallForm({
  rb,
  version,
  onCancel,
}: {
  rb: ApiRegistryBot;
  version: ApiRegistryVersion;
  onCancel: () => void;
}) {
  const navigate = useNavigate();
  const grantContext = useGrantContext();
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [chats, setChats] = useState<(string[] | null)[]>(
    version.content.triggers.map(() => null),
  );
  const [watchChats, setWatchChats] = useState<(string[] | null)[]>(
    (version.content.watches ?? []).map(() => null),
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const items = needItems(version.content.needs);

  const install = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const out = await api.install(
        version.id,
        tickedNeeds(items, ticked),
        chats,
        watchChats,
      );
      toast.success(
        out.leftOut.length > 0
          ? `Installed as ${out.bot.name}. Left out: ${out.leftOut.join(", ")}.`
          : `Installed as ${out.bot.name}.`,
      );
      navigate(`/bots/${out.bot.id}`);
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "sandbox_disabled"
          ? "The sandbox is off on this brokk."
          : err instanceof ApiError && err.code === "needs_shell"
            ? "A skill needs the shell."
            : "Could not install it.",
      );
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <DialogHeader>
        <DialogTitle>
          Install {rb.name}, version {version.number}
        </DialogTitle>
        <DialogDescription>
          This makes your own copy. Read its instructions above first. Tick only
          what you want it to use: nothing is allowed until you tick it, and it
          reads only your own integrations. Its timers, triggers and watches
          start as published.
        </DialogDescription>
      </DialogHeader>
      {version.deprecated && (
        <p className="m-0 text-sm text-warning-foreground">
          The publisher deprecated this version.
        </p>
      )}
      <NeedsChecklist
        legend="It asks to use"
        needs={version.content.needs}
        ticked={ticked}
        onChange={setTicked}
        integrations={grantContext.integrations}
        sandbox={grantContext.sandbox}
      />
      <ChatsPicker
        items={askingTriggers(version.content)}
        chats={chats}
        onChange={setChats}
      />
      <ChatsPicker
        items={askingWatches(version.content)}
        chats={watchChats}
        onChange={setWatchChats}
      />
      {problem && <Problem>{problem}</Problem>}
      <div className="grid gap-2 wide:flex wide:flex-row-reverse">
        <Button
          className="min-h-11"
          disabled={busy}
          onClick={() => void install()}
        >
          Install
        </Button>
        <Button variant="ghost" className="min-h-11" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** A button that asks once more before it acts. */
export function ConfirmButton({
  label,
  confirm,
  onConfirm,
}: {
  label: ReactNode;
  confirm: string;
  onConfirm: () => Promise<void>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!asking)
    return (
      <Button
        variant="outline"
        size="sm"
        className="text-destructive"
        onClick={() => setAsking(true)}
      >
        {label}
      </Button>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="text-sm">{confirm}</span>
      <Button
        variant="destructive"
        size="sm"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          onConfirm().catch(() => {
            toast.error("Could not do that.");
            setBusy(false);
            setAsking(false);
          });
        }}
      >
        Yes
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>
        No
      </Button>
    </span>
  );
}
