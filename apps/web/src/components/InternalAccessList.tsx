// The internal access list on a bot's page (Phase 7): the internal hostnames the
// bot's sandbox may reach through the internal proxy. A list with Remove
// buttons, an Input and Add. Each change saves the whole list at once (PUT
// /api/bots/{id}/internal-access); the proxy reads it on every new connection,
// so open connections are not cut. Only the owner edits it, here.
//
// Phase 11 step 2: a bot of a user other than the admin may list only the
// hostnames the admin opened to that user. The editor then offers those
// (an Add button each) instead of a free hostname, and is not shown at all
// while none is open.

import { XIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "../api/client";
import {
  INTERNAL_ACCESS_MAX,
  hostnameProblem,
  normalizeHostname,
  sandboxApi,
  type SandboxApi,
} from "../api/sandbox";
import { Empty } from "./LoadState";
import { Problem } from "./Notice";

export function InternalAccessList({
  botId,
  internalDomain,
  client = sandboxApi,
}: {
  botId: string;
  internalDomain: string;
  client?: Pick<SandboxApi, "internalAccess" | "putInternalAccess">;
}) {
  const [list, setList] = useState<string[] | undefined>();
  /** Null: any hostname under the internal domain (an admin's bot). */
  const [allowed, setAllowed] = useState<string[] | null>(null);
  const [loadProblem, setLoadProblem] = useState(false);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    client.internalAccess(botId).then(
      (v) => {
        if (cancelled) return;
        setList(v.hostnames);
        setAllowed(v.allowed ?? null);
      },
      () => {
        if (!cancelled) setLoadProblem(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [botId, client]);

  const save = async (next: string[]): Promise<boolean> => {
    setBusy(true);
    setProblem(undefined);
    try {
      const saved = await client.putInternalAccess(botId, next);
      setList(saved.hostnames);
      setAllowed(saved.allowed ?? null);
      toast.success("Saved the internal access list.");
      return true;
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "bad_input"
          ? `brokk refused the list. Use hostnames under ${internalDomain}, at most ${INTERNAL_ACCESS_MAX}.`
          : err instanceof ApiError && err.code === "sandbox_disabled"
            ? "Sandboxes are switched off."
            : "Could not save the list.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!list) return;
    const p = hostnameProblem(text, internalDomain, list);
    if (p) {
      setProblem(p);
      return;
    }
    const host = normalizeHostname(text, internalDomain);
    if (host && (await save([...list, host]))) setText("");
  };

  if (loadProblem)
    return <Problem>Could not read the internal access list.</Problem>;
  if (!list) return null;
  // Nothing opened to this bot's user: no editor.
  if (allowed !== null && allowed.length === 0 && list.length === 0)
    return null;
  const offered = allowed?.filter((h) => !list.includes(h)) ?? [];

  return (
    <div className="grid gap-3" role="group" aria-label="Internal access">
      <h3 className="m-0 text-base font-semibold">Internal access</h3>
      <p className="m-0 text-sm text-muted-foreground">
        {allowed === null
          ? `Hostnames under ${internalDomain} this bot's sandbox may reach. Every other internal address stays closed to it.`
          : "Internal hostnames the admin opened to you that this bot's sandbox may reach. Every other internal address stays closed to it."}
      </p>
      {list.length === 0 ? (
        <Empty>No internal hostnames.</Empty>
      ) : (
        <ul
          className="m-0 grid list-none gap-1 p-0"
          data-testid="internal-access"
        >
          {list.map((h) => (
            <li
              key={h}
              className="flex min-h-11 items-center gap-2 rounded-lg border pl-3"
              data-testid="internal-host"
            >
              <span className="min-w-0 flex-1 font-mono text-sm wrap-anywhere">
                {h}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove ${h}`}
                disabled={busy}
                onClick={() => void save(list.filter((x) => x !== h))}
              >
                <XIcon aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {allowed !== null ? (
        offered.length > 0 && (
          <ul
            className="m-0 grid list-none gap-1 p-0"
            aria-label="Hostnames you can add"
          >
            {offered.map((h) => (
              <li
                key={h}
                className="flex min-h-11 items-center gap-2 rounded-lg border border-dashed pl-3"
                data-testid="internal-host-offered"
              >
                <span className="min-w-0 flex-1 font-mono text-sm wrap-anywhere text-muted-foreground">
                  {h}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={`Add ${h}`}
                  disabled={busy}
                  onClick={() => void save([...list, h])}
                >
                  Add
                </Button>
              </li>
            ))}
          </ul>
        )
      ) : (
        <form className="grid gap-2" onSubmit={add} aria-label="Add a hostname">
          <Label htmlFor={`internal-host-${botId}`}>Hostname to add</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={`internal-host-${botId}`}
              className="w-auto min-w-0 flex-1"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder={`app.${internalDomain}`}
              maxLength={253}
              value={text}
              aria-invalid={problem ? true : undefined}
              onChange={(e) => {
                setText(e.target.value);
                setProblem(undefined);
              }}
            />
            <Button type="submit" disabled={busy}>
              Add
            </Button>
          </div>
        </form>
      )}
      {problem && <Problem role="alert">{problem}</Problem>}
    </div>
  );
}
