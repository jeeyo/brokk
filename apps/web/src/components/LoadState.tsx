import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { Loaded } from "../load";
import { Problem } from "./Notice";

/** What a page shows while not ready, or null when it is ready. */
export function NotReady({
  state,
  what,
  onRetry,
}: {
  state: Loaded<unknown>;
  what: string;
  onRetry?: () => void;
}) {
  if (state.kind === "ready") return null;
  if (state.kind === "loading")
    return (
      <div className="grid gap-1" aria-busy="true" data-testid="loading">
        <span className="sr-only">Loading…</span>
        {/* Shaped like the rows on their way, so the page does not jump
            when they arrive. */}
        {[0.9, 0.7, 0.8].map((w, i) => (
          <div key={i} className="flex items-center gap-3 py-2.5">
            <Skeleton className="size-12 shrink-0 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-4" style={{ width: `${w * 55}%` }} />
              <Skeleton className="h-3.5" style={{ width: `${w * 100}%` }} />
            </div>
          </div>
        ))}
      </div>
    );
  if (state.kind === "missing")
    return <Empty>This {what} does not exist.</Empty>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Problem>brokk is not answering.</Problem>
      {onRetry && (
        <Button variant="outline" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** A quiet line for an empty list. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 text-muted-foreground">{children}</p>;
}
