// Small facts side by side (who, where, when), set apart by space alone.
// Empty ones take no room, and a narrow screen wraps between facts.

import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Meta({ className, ...props }: ComponentProps<"p">) {
  return (
    <p
      className={cn(
        "m-0 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-muted-foreground wrap-anywhere",
        className,
      )}
      {...props}
    />
  );
}
