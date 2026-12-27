// One part of a page, as a group in a phone app: a small heading above a
// rounded panel.

import type { ReactNode } from "react";

export function Section({
  id,
  title,
  children,
  label,
}: {
  id: string;
  title: string;
  children: ReactNode;
  /** A name other than the heading. */
  label?: string;
}) {
  return (
    <section
      role="region"
      className="grid min-w-0 gap-1.5"
      {...(label ? { "aria-label": label } : { "aria-labelledby": id })}
    >
      <h2
        id={id}
        className="m-0 px-1 text-sm font-semibold text-muted-foreground"
      >
        {title}
      </h2>
      <div className="grid min-w-0 gap-3 rounded-2xl bg-muted/40 p-4">
        {children}
      </div>
    </section>
  );
}
