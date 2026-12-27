// Long text cut to a few lines, with "Show all" when there is more: for
// text kept for reference (a bot's instructions, what a timer does), so a
// page of them stays a page someone can scan.

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

// A height cap (about that many lines) with the last line fading out, not
// `line-clamp`: that does not reach into Markdown's paragraphs and lists.
const clampClass = {
  3: "max-h-[4.5lh]",
  4: "max-h-[6lh]",
  8: "max-h-[12lh]",
} as const;
const fade =
  "overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-2.5lh),transparent)]";

export function Clamp({
  lines,
  children,
  className,
}: {
  lines: keyof typeof clampClass;
  children: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);

  // Whether there is more than fits: measured, and again when the width
  // changes (a phone turned, the side column opened).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, children]);

  return (
    <div className="grid min-w-0 justify-items-start gap-1">
      <div
        ref={box}
        className={cn(
          "min-w-0 justify-self-stretch",
          !open && clampClass[lines],
          !open && "overflow-hidden",
          !open && cut && fade,
          className,
        )}
      >
        {children}
      </div>
      {(cut || open) && (
        <button
          type="button"
          className="-mx-2 min-h-11 cursor-pointer rounded-lg px-2 text-sm font-medium text-primary outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-muted"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}
