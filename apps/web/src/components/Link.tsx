// An in-app link: a real <a href> that the shell turns into a page change
// without a reload. Modified clicks open as the browser normally would.

import {
  createContext,
  useContext,
  type MouseEvent,
  type ReactNode,
} from "react";

export const NavigateContext = createContext<(to: string) => void>((to) =>
  window.location.assign(to),
);

export function useNavigate(): (to: string) => void {
  return useContext(NavigateContext);
}

/**
 * The look of an in-text link. It keeps its place in the line; an invisible
 * layer around it makes the touch area about 46 pixels tall, for phones.
 */
export const linkClass =
  "relative font-medium text-primary underline decoration-primary/30 underline-offset-3 hover:decoration-primary after:absolute after:-inset-x-2 after:-inset-y-3.5 after:content-['']";

/** A link drawn as a 44-pixel touch target, for links that stand alone. */
export const itemLinkClass =
  "inline-flex min-h-11 items-center gap-1 rounded-lg px-2 font-medium text-primary no-underline select-none hover:bg-muted active:bg-muted";

export function Link({
  to,
  children,
  className,
  testId,
  label,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  testId?: string;
  /** The accessible name, for an icon-only link. */
  label?: string;
}) {
  const navigate = useNavigate();
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
      return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a
      href={to}
      className={className}
      onClick={onClick}
      data-testid={testId}
      aria-label={label}
    >
      {children}
    </a>
  );
}
