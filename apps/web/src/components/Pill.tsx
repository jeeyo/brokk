// Small state marks (connected, unread, paused, a request's state), drawn
// as a Badge in one of four tones.

import type { ComponentProps } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type Tone = "ok" | "warn" | "bad" | "muted";

const tones: Readonly<Record<Tone, string>> = {
  ok: "bg-primary text-primary-foreground",
  warn: "bg-warning text-warning-foreground",
  bad: "bg-destructive/10 text-destructive dark:bg-destructive/20",
  muted: "border-border bg-transparent text-muted-foreground",
};

export function Pill({
  tone,
  className,
  ...props
}: ComponentProps<"span"> & { tone: Tone }) {
  return (
    <Badge
      variant="outline"
      className={cn("border-transparent", tones[tone], className)}
      {...props}
    />
  );
}

/** The tone of a confirmation request's state. */
export function requestTone(state: string): Tone {
  switch (state) {
    case "proposed":
    case "approved":
    case "executing":
      return "warn";
    case "failed":
      return "bad";
    default:
      return "muted";
  }
}
