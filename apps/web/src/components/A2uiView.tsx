// A stored view (Phase 6): its title, then the one A2UI surface its checked
// messages make, drawn with brokk's three components only (Text, List,
// Table in components/a2ui/). Text is always a plain text node, so a link in
// a view is text. A view that cannot be processed is drawn as its title and
// "This view could not be drawn."; whatever page holds it goes on working.
//
// This shares no code with ApprovalCard or ConfirmCard: cards are drawn by
// fixed layouts only.

import { A2uiSurface, type ReactCatalogComponent } from "@a2ui/react/v0_9";
import { MessageProcessor } from "@a2ui/web_core/v0_9";
import { Component, useMemo, type ErrorInfo, type ReactNode } from "react";
import { checkViewMessages } from "@brokk/views";
import { brokkCatalog } from "./a2ui/catalog";

export interface ViewData {
  id: string;
  title: string;
  format: string;
  catalogId: string;
  messages: unknown[];
}

/** The one format this web UI draws. */
export const DRAWN_FORMAT = "a2ui-v0.9-express";

type Processed =
  | { ok: true; processor: MessageProcessor<ReactCatalogComponent> }
  | { ok: false };

/** Feeds the stored messages to a fresh processor; any failure is a refusal. */
export function processView(view: ViewData): Processed {
  if (
    view.format !== DRAWN_FORMAT ||
    view.catalogId !== brokkCatalog.id ||
    !Array.isArray(view.messages)
  )
    return { ok: false };
  // The same walk brokk-core made before storing it: only Text, List and
  // Table, every property a literal, within the limits. A view that fails
  // it is not handed to the renderer at all.
  if (!checkViewMessages(view.messages).ok) return { ok: false };
  try {
    // No action handler: a view cannot send anything.
    const processor = new MessageProcessor<ReactCatalogComponent>([
      brokkCatalog,
    ]);
    processor.processMessages(view.messages as never);
    if (processor.getSurfaces().size !== 1) {
      processor.dispose();
      return { ok: false };
    }
    return { ok: true, processor };
  } catch {
    return { ok: false };
  }
}

export function A2uiView({ view }: { view: ViewData }) {
  const processed = useMemo(() => processView(view), [view]);
  const surface = processed.ok
    ? [...processed.processor.getSurfaces().values()][0]
    : undefined;
  return (
    <figure
      className="m-0 grid min-w-0 gap-3"
      data-testid="view"
      data-view-id={view.id}
    >
      <figcaption className="font-heading text-base font-semibold wrap-anywhere">
        {view.title}
      </figcaption>
      {surface ? (
        <DrawFailure>
          <div className="min-w-0" data-testid="view-surface">
            <A2uiSurface surface={surface} />
          </div>
        </DrawFailure>
      ) : (
        <CouldNotDraw />
      )}
    </figure>
  );
}

function CouldNotDraw() {
  return (
    <p className="m-0 text-muted-foreground" data-testid="view-failed">
      This view could not be drawn.
    </p>
  );
}

/** A view that throws while drawing shows the line above, not a blank page. */
class DrawFailure extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Nothing is logged: the error can quote the view's text.
  }
  override render() {
    return this.state.failed ? <CouldNotDraw /> : this.props.children;
  }
}
