// A stored message, or the owner's own words, that something was made from:
// who, where and when above the text.

import type { ReactNode } from "react";
import { formatDateTime } from "../format";
import { Meta } from "./Meta";

export function SourceQuote({
  from,
  chat,
  at,
  children,
  testId,
}: {
  from?: string | null;
  chat?: string | null;
  at?: string | null;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <blockquote
      className="m-0 grid gap-0.5 rounded-lg bg-muted px-3 py-2"
      data-testid={testId}
    >
      <Meta>
        {from && <span className="font-medium text-foreground">{from}</span>}
        {chat && <span>{chat}</span>}
        {at && <time dateTime={at}>{formatDateTime(at)}</time>}
      </Meta>
      <p className="m-0 whitespace-pre-wrap wrap-anywhere">{children}</p>
    </blockquote>
  );
}
