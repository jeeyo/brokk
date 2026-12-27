// Phase 11 step 5: the registry (/registry), opened from the Bots tab's +.
// Every bot any user published: its name, description, publisher, newest
// version, what it needs and how many installed it. The admin can also show
// unpublished and removed bots.

import { useState } from "react";
import { api } from "../api/client";
import { needLines } from "../api/registry";
import { Avatar } from "../components/AppBar";
import { SwitchField } from "../components/Field";
import { Link } from "../components/Link";
import { Empty, NotReady } from "../components/LoadState";
import { Meta } from "../components/Meta";
import { Pill } from "../components/Pill";
import { displayName } from "../integrations";
import { useLoad } from "../load";

export function RegistryPage() {
  const [me] = useLoad(() => api.me(), []);
  const admin = me.kind === "ready" && me.value.role === "admin";
  const [all, setAll] = useState(false);
  const [state, reload] = useLoad(() => api.registry(all), [all]);

  return (
    <section className="grid gap-4" aria-label="Registry">
      <p className="m-0 text-sm text-muted-foreground">
        Installing a bot makes your own copy. You choose what it may use, and it
        reads only your own integrations.
      </p>
      {admin && (
        <SwitchField
          label="Show unpublished and removed"
          checked={all}
          onChange={setAll}
        />
      )}
      <NotReady state={state} what="registry" onRetry={reload} />
      {state.kind === "ready" && state.value.length === 0 && (
        <Empty>Nothing published yet.</Empty>
      )}
      {state.kind === "ready" && state.value.length > 0 && (
        <ul
          className="-mx-4 m-0 grid list-none divide-y divide-border/60 p-0 wide:mx-0 wide:overflow-hidden wide:rounded-xl wide:border"
          data-testid="registry"
        >
          {state.value.map((r) => (
            <li key={r.id} data-testid="registry-row">
              <Link
                to={`/registry/${r.id}`}
                className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-0.5 px-4 py-3 text-foreground no-underline select-none active:bg-muted wide:hover:bg-muted/60"
              >
                <Avatar
                  name={r.name}
                  className="row-span-4 size-12 text-base"
                />
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate text-base font-semibold">
                    {r.name}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    v{r.newest.number}
                  </span>
                  {r.status !== "listed" && <Pill tone="bad">{r.status}</Pill>}
                  {r.newest.deprecated && <Pill tone="warn">Deprecated</Pill>}
                </span>
                <span className="text-sm wrap-anywhere">{r.description}</span>
                <Meta className="text-xs">
                  <span>
                    By {r.mine ? "you" : (r.publisher ?? "a former user")}
                  </span>
                  <span>{r.installs} installed</span>
                </Meta>
                {needLines(r.newest.needs).length > 0 && (
                  <span className="text-xs text-muted-foreground wrap-anywhere">
                    Needs{" "}
                    {needLines(r.newest.needs, titles(r.newest.needs)).join(
                      "; ",
                    )}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function titles(needs: { integrations: Record<string, string[]> }) {
  return Object.fromEntries(
    Object.keys(needs.integrations).map((n) => [n, displayName(n)]),
  );
}
