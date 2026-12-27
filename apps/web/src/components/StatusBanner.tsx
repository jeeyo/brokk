// Shown on every page while a switched-on integration is not connected.
// GET /api/integrations lists only switched-on integrations.

import { ChevronRightIcon, TriangleAlertIcon } from "lucide-react";
import type { MouseEvent } from "react";
import type { IntegrationStatus } from "../api/client";
import { bannerText } from "../integrations";

export function StatusBanner({
  integrations,
  onNavigate,
}: {
  integrations: readonly IntegrationStatus[];
  onNavigate: (to: string) => void;
}) {
  const lines = integrations
    .map((i) => ({ name: i.name, text: bannerText(i) }))
    .filter((l): l is { name: string; text: string } => Boolean(l.text));
  if (lines.length === 0) return null;

  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
      return;
    e.preventDefault();
    onNavigate("/integrations");
  };

  // A slim strip under the app bar, the whole of it a tap target.
  return (
    <div
      role="status"
      data-testid="status-banner"
      className="-mx-4 -mt-3 mb-3 grid shrink-0 border-b border-warning-foreground/20 bg-warning text-warning-foreground wide:-mx-8"
    >
      {lines.map((l) => (
        <a
          key={l.name}
          className="flex min-h-11 items-center gap-2 px-4 text-sm font-medium text-warning-foreground no-underline active:opacity-70 wide:px-8"
          href="/integrations"
          onClick={onClick}
        >
          <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
          <span className="flex-1">{l.text}</span>
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 opacity-60"
          />
        </a>
      ))}
    </div>
  );
}
