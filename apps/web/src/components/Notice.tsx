// A notice in a page (a paused record, a new default, removed content) and
// a short problem line under a control.

import type { ComponentProps, ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { cn } from "@/lib/utils";

export function Notice({
  children,
  className,
  action,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Alert
      role="status"
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 border-warning-foreground/20 bg-warning text-warning-foreground",
        className,
      )}
      {...props}
    >
      <AlertDescription className="min-w-0 flex-1 text-warning-foreground">
        {children}
      </AlertDescription>
      {action}
    </Alert>
  );
}

export function Problem({ className, ...props }: ComponentProps<"p">) {
  return (
    <p className={cn("m-0 text-sm text-destructive", className)} {...props} />
  );
}
