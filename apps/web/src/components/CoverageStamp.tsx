// The coverage stamp under a feed post, an alert or (Phase 5) a proposal.
// The text is made by brokk-core; the web UI never builds its own.

import type { ApiStamp } from "../api/phase3";

export function CoverageStamp({ stamp }: { stamp: ApiStamp }) {
  return (
    <p
      className="m-0 border-t border-dashed pt-1.5 text-xs text-muted-foreground"
      data-testid="coverage-stamp"
    >
      {stamp.text}
    </p>
  );
}
