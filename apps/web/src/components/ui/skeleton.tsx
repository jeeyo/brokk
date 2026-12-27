import { cn } from "cn";

/**
 * A grey block standing in for content that is loading. A soft light sweeps
 * across it (not a blink), and it fades in after a moment, so a fast answer
 * never flashes it (src/index.css: shimmer, appear).
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn(
        "relative isolate animate-appear overflow-hidden rounded-md bg-muted",
        "after:absolute after:inset-0 after:animate-shimmer after:bg-linear-to-r after:from-transparent after:via-foreground/[0.06] after:to-transparent after:content-['']",
        className,
      )}
      {...props}
    />
  );
}

export { Skeleton };
