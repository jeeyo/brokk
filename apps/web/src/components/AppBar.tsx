// The app bar at the top of every page, as in a phone app: a back chevron
// on a detail page, the page's title (the page's one <h1>), the page's own
// actions, and on the main tabs the account button. A page sets its title
// with useAppBarTitle and puts its actions in <AppBarActions>, which
// renders them into the bar (a portal), so they keep the page's state.

import { ChevronLeftIcon } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";

interface AppBarSlots {
  actions: HTMLElement | null;
  setTitle: (title: string | undefined) => void;
}

const Slots = createContext<AppBarSlots>({
  actions: null,
  setTitle: () => {},
});

/** A page's own title in the bar (for example the bot's name), while it is shown. */
export function useAppBarTitle(title: string | undefined): void {
  const { setTitle } = useContext(Slots);
  useEffect(() => {
    setTitle(title);
    return () => setTitle(undefined);
  }, [title, setTitle]);
}

/** A page's actions, drawn at the right of the bar. */
export function AppBarActions({ children }: { children: ReactNode }) {
  const { actions } = useContext(Slots);
  return actions ? createPortal(children, actions) : null;
}

export function AppBarProvider({
  actions,
  setTitle,
  children,
}: AppBarSlots & { children: ReactNode }) {
  return (
    <Slots.Provider value={{ actions, setTitle }}>{children}</Slots.Provider>
  );
}

export function AppBar({
  title,
  onBack,
  actionsRef,
  account,
}: {
  title: string;
  /** Set on a detail page: where the chevron goes. */
  onBack?: (() => void) | undefined;
  actionsRef: (el: HTMLDivElement | null) => void;
  /** The account button, on the main tabs. */
  account?: ReactNode;
}) {
  return (
    <header
      data-app-bar
      className="sticky top-0 z-20 -mx-4 mb-3 flex min-h-14 shrink-0 items-center gap-1 border-b border-border/60 bg-background/85 px-2 pt-[env(safe-area-inset-top)] backdrop-blur-md select-none wide:-mx-8 wide:px-6"
    >
      {onBack ? (
        <Button
          variant="ghost"
          size="icon"
          className="size-11 shrink-0 rounded-full"
          aria-label="Back"
          onClick={onBack}
        >
          <ChevronLeftIcon aria-hidden className="size-6" />
        </Button>
      ) : (
        <span className="w-2 shrink-0" />
      )}
      <h1 className="m-0 min-w-0 flex-1 truncate font-heading text-lg font-semibold">
        {title}
      </h1>
      <div ref={actionsRef} className="flex shrink-0 items-center gap-0.5" />
      {account}
    </header>
  );
}

/** Two letters for an avatar: the first of each of the first two words. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = [...(words[0] ?? "?")][0] ?? "?";
  const second = words[1] ? ([...words[1]][0] ?? "") : "";
  return (first + second).toUpperCase();
}

/** A round avatar with a name's initials. */
export function Avatar({
  name,
  className = "",
}: {
  name: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={`inline-grid size-9 shrink-0 place-items-center rounded-full bg-muted font-semibold text-foreground ${className}`}
    >
      {initials(name)}
    </span>
  );
}

/** The ref callback and element for the actions slot. */
export function useSlotElement(): [
  HTMLDivElement | null,
  (el: HTMLDivElement | null) => void,
] {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  return [el, setEl];
}
