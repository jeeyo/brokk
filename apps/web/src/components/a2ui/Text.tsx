// brokk's view Text: shadcn/ui typography, with the text as a plain text
// node. Never Markdown and never HTML, so "[name](https://…)" and a bare
// address appear exactly as written and nothing in a view is a link.

import { cn } from "@/lib/utils";

export type TextVariant = "heading" | "body" | "caption";

const wrap = "m-0 whitespace-pre-wrap wrap-anywhere";

export function ViewText({
  text,
  variant = "body",
}: {
  text: string;
  variant?: TextVariant | undefined;
}) {
  if (variant === "heading")
    return (
      <h4
        className={cn(
          wrap,
          "font-heading text-lg font-semibold tracking-tight",
        )}
        data-testid="view-text"
      >
        {text}
      </h4>
    );
  if (variant === "caption")
    return (
      <p className={wrap} data-testid="view-text">
        <small className="text-sm text-muted-foreground">{text}</small>
      </p>
    );
  return (
    <p className={cn(wrap, "leading-7")} data-testid="view-text">
      {text}
    </p>
  );
}
