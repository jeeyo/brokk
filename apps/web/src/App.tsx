import {
  BellIcon,
  BotIcon,
  InboxIcon,
  NewspaperIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlugIcon,
  type LucideIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  api,
  UnauthorizedError,
  type IntegrationStatus,
  type Me,
} from "./api/client";
import { AccountButton } from "./components/AccountSheet";
import { AppBar, AppBarProvider, useSlotElement } from "./components/AppBar";
import { NavigateContext } from "./components/Link";
import { rememberTitles } from "./integrations";
import { StatusBanner } from "./components/StatusBanner";
import { defaultPath, movedTo, routeFor, tabs, type Route } from "./pages";
import { readTheme, setTheme, type Theme } from "./theme";
import { motion, MotionConfig, useTransform } from "motion/react";
import { useSwipeBack } from "./gestures";
import {
  navSpring,
  PageTransition,
  pageDirection,
  type PageDirection,
} from "./motion";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { AlertsPage } from "./pages/Alerts";
import { BotAboutPage } from "./pages/BotAbout";
import { BotsPage } from "./pages/Bots";
import { BotChatPage, ConversationPage } from "./pages/Conversation";
import { FeedPage } from "./pages/Feed";
import { IntegrationsPage } from "./pages/Integrations";
import { MemoryPage } from "./pages/Memory";
import { RequestsPage } from "./pages/Requests";
import { RunPage } from "./pages/Run";
import { UsagePage } from "./pages/Usage";
import { UsersPage } from "./pages/Users";
import { RegistryPage } from "./pages/Registry";
import { RegistryBotPage } from "./pages/RegistryBot";

// The remote view page carries noVNC; it is loaded only when opened.
const SandboxScreenPage = lazy(() =>
  import("./pages/SandboxScreen").then((m) => ({
    default: m.SandboxScreenPage,
  })),
);

const navIcons: Readonly<Record<string, LucideIcon>> = {
  "/feed": NewspaperIcon,
  "/alerts": BellIcon,
  "/bots": BotIcon,
  "/integrations": PlugIcon,
  "/requests": InboxIcon,
};

/** Where the wide layout's sidebar choice (collapsed or not) is kept. */
export const NAV_COLLAPSED_KEY = "brokk-nav-collapsed";

/** Below this width the side column starts collapsed (foldables, tablets). */
export const NAV_ROOMY_PX = 1024;

function readNavCollapsed(): boolean {
  let saved: string | null;
  try {
    saved = window.localStorage.getItem(NAV_COLLAPSED_KEY);
  } catch {
    saved = null;
  }
  // The owner's own choice wins; otherwise icons only on a narrower screen.
  if (saved === "1") return true;
  if (saved === "0") return false;
  return window.innerWidth < NAV_ROOMY_PX;
}

/**
 * The wide layout's sidebar: open (icons and names) or collapsed (icons,
 * with the name as a tooltip). Narrow screens always use the bottom bar.
 */
function useNavCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(readNavCollapsed);
  const toggle = useCallback(() => {
    setCollapsed((c) => {
      try {
        window.localStorage.setItem(NAV_COLLAPSED_KEY, c ? "0" : "1");
      } catch {
        // Not kept (private window): it still changes for this visit.
      }
      return !c;
    });
  }, []);
  return [collapsed, toggle];
}

/** How often every page reads GET /api/integrations for the banner. */
export const INTEGRATIONS_POLL_MS = 30_000;

function goToLogin(): void {
  window.location.assign(
    `/auth/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`,
  );
}

const here = () => window.location.pathname + window.location.search;

/** How many in-app page changes lead to this one (Back goes back through them). */
function historyDepth(): number {
  const d = (window.history.state as { brokkDepth?: unknown } | null)
    ?.brokkDepth;
  return typeof d === "number" ? d : 0;
}

/** Where a detail page's Back goes when it was opened directly. */
function parentPath(route: Route): string | undefined {
  switch (route.name) {
    case "bot":
    case "conversation":
    case "run":
      return "/bots";
    case "about":
      return `/bots/${route.id ?? ""}`;
    case "memory":
    case "screen":
      return `/bots/${route.id ?? ""}/about`;
    case "registry":
      return "/bots";
    case "registryBot":
      return "/registry";
    case "integrations":
    case "users":
    case "usage":
      return "/feed";
    default:
      return undefined;
  }
}

/** How deep a page is: 0 for a tab, 1 for a page opened from one, and so on. */
export function pageLevel(path: string): number | undefined {
  let route = routeFor(path.split("?")[0] ?? "/");
  let level = 0;
  for (;;) {
    if (!route) return undefined;
    const parent = parentPath(route);
    if (!parent || level > 8) return level;
    level += 1;
    route = routeFor(parent);
  }
}

interface Place {
  location: string;
  /** How the page arrived, for its entrance (src/motion.tsx). */
  direction: PageDirection;
}

/**
 * The history a tab starts with, oldest first: the home tab (Bots,
 * defaultPath) alone, or the home tab under it. Switching tabs adds nothing
 * to Back, as in an app: Back walks a tab's own pages, then from the top of
 * a tab goes home, then leaves brokk (Android's rule for a bottom bar).
 */
export function tabStack(tab: string): string[] {
  return tab === defaultPath ? [defaultPath] : [defaultPath, tab];
}

/**
 * The location path and query, and two ways to change it: `navigate` opens
 * a page on top of the history (a path may carry a query), `switchTab`
 * replaces the history with the tab's own (tabStack), and `redirect`
 * replaces the shown entry.
 */
function usePathname(): [
  Place,
  (to: string) => void,
  (tab: string) => void,
  (to: string) => void,
] {
  const [place, setPlace] = useState<Place>(() => ({
    location: here(),
    direction: "none",
  }));
  // The shown entry's depth, to tell Back from Forward when one arrives.
  const depth = useRef(historyDepth());
  // Set while switchTab rewinds the history: the popstate that the rewind
  // causes finishes the switch, rather than showing the page it passes.
  const rewinding = useRef<(() => void) | null>(null);

  useEffect(() => {
    const onPop = () => {
      const finish = rewinding.current;
      if (finish) {
        finish();
        return;
      }
      const to = here();
      const back = historyDepth() < depth.current;
      depth.current = historyDepth();
      setPlace((p) => ({
        location: to,
        direction: pageDirection(
          pageLevel(p.location),
          pageLevel(to) ?? 0,
          true,
          back,
        ),
      }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const show = useCallback((to: string, tab = false) => {
    depth.current = historyDepth();
    window.scrollTo?.(0, 0);
    setPlace((p) => ({
      location: to,
      // A tab tap cross-fades, even from a page deep in another tab.
      direction:
        p.location === to
          ? "none"
          : tab
            ? "tab"
            : pageDirection(
                pageLevel(p.location),
                pageLevel(to) ?? 0,
                false,
                false,
              ),
    }));
  }, []);

  const navigate = useCallback(
    (to: string) => {
      if (to !== here())
        window.history.pushState({ brokkDepth: historyDepth() + 1 }, "", to);
      show(to);
    },
    [show],
  );

  // In place of the shown entry: Back from where it leads must not come
  // back to the address that led there (`/`, a page not allowed).
  const redirect = useCallback(
    (to: string) => {
      window.history.replaceState({ brokkDepth: historyDepth() }, "", to);
      show(to);
    },
    [show],
  );

  const switchTab = useCallback(
    (tab: string) => {
      const stack = tabStack(tab);
      const lay = () => {
        rewinding.current = null;
        stack.forEach((path, i) => {
          if (i === 0) window.history.replaceState({ brokkDepth: 0 }, "", path);
          else window.history.pushState({ brokkDepth: i }, "", path);
        });
        show(tab, true);
      };
      const d = historyDepth();
      // Already the tab's history: nothing to change.
      if (here() === tab && d === stack.length - 1) return show(tab, true);
      if (d === 0) return lay();
      // Back to brokk's first entry, then the tab's history over it. Should
      // no popstate come (a history shorter than its depth says), lay it
      // where it is.
      rewinding.current = lay;
      window.history.go(-d);
      window.setTimeout(() => {
        if (rewinding.current === lay) lay();
      }, 1000);
    },
    [show],
  );

  return [place, navigate, switchTab, redirect];
}

function PageBody({
  route,
  integrations,
  refreshIntegrations,
}: {
  route: Route;
  integrations: IntegrationStatus[] | undefined;
  refreshIntegrations: () => void;
}) {
  switch (route.name) {
    case "integrations":
      return (
        <IntegrationsPage
          integrations={integrations}
          refresh={refreshIntegrations}
        />
      );
    case "users":
      return <UsersPage />;
    case "usage":
      return <UsagePage />;
    case "feed":
      return <FeedPage />;
    case "alerts":
      return <AlertsPage />;
    case "bots":
      return <BotsPage />;
    case "requests":
      return <RequestsPage />;
    case "bot":
      return <BotChatPage key={route.id} botId={route.id ?? ""} />;
    case "about":
      return <BotAboutPage key={route.id} id={route.id ?? ""} />;
    case "conversation":
      return <ConversationPage key={route.id} id={route.id ?? ""} />;
    case "run":
      return <RunPage key={route.id} id={route.id ?? ""} />;
    case "memory":
      return <MemoryPage key={route.id} botId={route.id ?? ""} />;
    case "registry":
      return <RegistryPage />;
    case "registryBot":
      return <RegistryBotPage key={route.id} id={route.id ?? ""} />;
    case "screen":
      return (
        <Suspense fallback={<Skeleton className="aspect-[16/10] w-full" />}>
          <SandboxScreenPage key={route.id} botId={route.id ?? ""} />
        </Suspense>
      );
  }
}

/** Reads GET /api/integrations now and every 30 seconds while `on`. */
function useIntegrations(
  on: boolean,
): [IntegrationStatus[] | undefined, () => void] {
  const [list, setList] = useState<IntegrationStatus[] | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!on) return;
    const timer = window.setInterval(refresh, INTEGRATIONS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [on, refresh]);

  useEffect(() => {
    if (!on) return;
    let cancelled = false;
    api.integrations().then(
      (l) => {
        if (cancelled) return;
        rememberTitles(l);
        setList(l);
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof UnauthorizedError) goToLogin();
        // Otherwise keep the last answer; the next poll tries again.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [on, tick]);

  return [list, refresh];
}

type MeState =
  { kind: "loading" } | { kind: "ready"; me: Me } | { kind: "error" };

export function App({
  onSignedIn,
}: {
  /** Called once the owner is known to be logged in (registers the service worker). */
  onSignedIn?: () => void;
} = {}) {
  const [{ location, direction }, navigate, switchTab, redirect] =
    usePathname();
  const pathname = location.split("?")[0] ?? "/";
  const [state, setState] = useState<MeState>({ kind: "loading" });
  const [navCollapsed, toggleNav] = useNavCollapsed();
  const [barTitle, setBarTitle] = useState<string | undefined>(undefined);
  const [actionsEl, actionsRef] = useSlotElement();
  const [theme, setThemeState] = useState<Theme>(readTheme);
  const changeTheme = (t: Theme) => {
    setTheme(t);
    setThemeState(t);
  };
  const [integrations, refreshIntegrations] = useIntegrations(
    state.kind === "ready",
  );

  useEffect(() => {
    let cancelled = false;
    api.me().then(
      (me) => {
        if (!cancelled) setState({ kind: "ready", me });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof UnauthorizedError) goToLogin();
        else setState({ kind: "error" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const signedIn = state.kind === "ready";
  useEffect(() => {
    if (signedIn) onSignedIn?.();
  }, [signedIn, onSignedIn]);

  const role = state.kind === "ready" ? state.me.role : undefined;
  useEffect(() => {
    const moved = movedTo(pathname);
    if (moved) {
      redirect(moved);
      return;
    }
    const r = routeFor(pathname);
    // Phase 11: Users is the admin's page.
    if (!r || (r.name === "users" && role !== undefined && role !== "admin"))
      redirect(defaultPath);
  }, [pathname, redirect, role]);

  // Back, for the app bar's chevron and the swipe from the left edge.
  const shown = routeFor(pathname);
  const backTo = shown ? parentPath(shown) : undefined;
  const goBack = useMemo(
    () =>
      backTo
        ? () => {
            if (historyDepth() > 0) window.history.back();
            else navigate(backTo);
          }
        : undefined,
    [backTo, navigate],
  );
  const swipeX = useSwipeBack(
    state.kind === "ready" ? goBack : undefined,
    location,
  );
  // While swiped, a soft shadow at the screen's left edge, as it lifts away.
  const swipeShadow = useTransform(swipeX, (x) =>
    x > 0 ? "-10px 0 28px rgb(0 0 0 / 0.14)" : "none",
  );

  const onLogout = async () => {
    try {
      await api.logout();
    } finally {
      goToLogin();
    }
  };

  if (state.kind === "loading") {
    return (
      // The name, breathing, while the app finds out who is signed in.
      <div className="grid min-h-svh place-items-center p-4" aria-busy="true">
        <span className="animate-appear font-heading text-2xl font-semibold tracking-tight">
          <span className="sr-only">Loading </span>
          <span className="inline-block animate-pulse">brokk</span>
        </span>
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="grid min-h-svh place-items-center p-4 text-center">
        <div className="grid justify-items-center gap-4">
          <p>brokk is not answering. Try again in a moment.</p>
          <Button variant="outline" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </div>
      </div>
    );
  }

  const route = routeFor(pathname);
  if (!route) return null;
  const collapsed = navCollapsed;
  const current = route.section;
  /** Phase 9: chat pages fill the screen; their turns scroll inside. */
  const fill = route.name === "bot" || route.name === "conversation";

  const parent = backTo;
  const onBack = goBack;
  const account = parent ? undefined : (
    <AccountButton
      name={state.me.displayName}
      admin={state.me.role === "admin"}
      integrations={integrations ?? []}
      theme={theme}
      onTheme={changeTheme}
      onNavigate={navigate}
      onLogout={() => void onLogout()}
    />
  );

  const onNav = (e: MouseEvent<HTMLAnchorElement>, to: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
      return;
    e.preventDefault();
    switchTab(to);
  };

  return (
    <NavigateContext.Provider value={navigate}>
      <AppBarProvider actions={actionsEl} setTitle={setBarTitle}>
        <TooltipProvider>
          {/* "user": with Reduce motion on, pages fade but do not slide. */}
          <MotionConfig reducedMotion="user">
            <div
              className={cn(
                // A chat has the whole phone screen (no tab bar), as in a
                // messaging app; Back leaves it.
                fill ? "pb-0" : "pb-[calc(4rem+env(safe-area-inset-bottom))]",
                "wide:grid wide:pb-0 wide:transition-[grid-template-columns]",
                collapsed
                  ? "wide:grid-cols-[72px_minmax(0,1fr)]"
                  : "wide:grid-cols-[220px_minmax(0,1fr)]",
                // A chat fills the screen and scrolls inside itself (Phase 9).
                fill ? "h-dvh overflow-hidden" : "min-h-svh",
                // A screen swiped Back slides off to the right, not sideways
                // scrolling the page.
                "overflow-x-clip",
              )}
            >
              <nav
                className={cn(
                  "fixed inset-x-0 bottom-0 z-10 border-t border-border/60 bg-background/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md select-none wide:sticky wide:top-0 wide:flex wide:h-svh wide:flex-col wide:border-t-0 wide:border-r wide:px-3 wide:py-4",
                  fill && "hidden",
                )}
                aria-label="Main"
                data-testid="nav"
                data-collapsed={collapsed ? "true" : "false"}
              >
                <span
                  className={cn(
                    "hidden pb-4 font-heading text-lg font-semibold wide:block",
                    collapsed ? "text-center" : "px-3",
                  )}
                >
                  {collapsed ? "b" : "brokk"}
                </span>
                <ul className="m-0 flex list-none p-0 wide:flex-1 wide:flex-col wide:gap-1">
                  {tabs.map((p) => {
                    const Icon = navIcons[p.path];
                    const selected = p.path === current.path;
                    const link = (
                      <a
                        className={cn(
                          "group relative isolate flex min-h-16 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] text-muted-foreground no-underline transition-colors duration-200 outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:font-semibold aria-[current=page]:text-foreground wide:min-h-11 wide:flex-row wide:gap-2.5 wide:text-sm wide:hover:bg-muted/60",
                          collapsed
                            ? "wide:justify-center wide:px-0"
                            : "wide:justify-start wide:px-3",
                        )}
                        href={p.path}
                        aria-current={selected ? "page" : undefined}
                        onClick={(e) => onNav(e, p.path)}
                      >
                        {selected && (
                          // The current tab's highlight slides to the tab
                          // tapped (a shared layout animation): the whole row
                          // in the side column.
                          <motion.span
                            layoutId="nav-row"
                            transition={navSpring}
                            className="absolute inset-0 -z-10 hidden rounded-lg bg-muted wide:block"
                            aria-hidden
                          />
                        )}
                        {Icon && (
                          <span className="relative grid h-8 w-14 place-items-center transition-transform duration-150 ease-out group-active:scale-90 wide:h-auto wide:w-auto">
                            {selected && (
                              // On a phone, a pill behind the icon.
                              <motion.span
                                layoutId="nav-pill"
                                transition={navSpring}
                                className="absolute inset-0 -z-10 rounded-full bg-muted wide:hidden"
                                aria-hidden
                              />
                            )}
                            <Icon className="size-5 shrink-0" aria-hidden />
                          </span>
                        )}
                        <span
                          className={cn(
                            "max-w-full truncate",
                            // Collapsed: the name stays for screen readers and
                            // shows as a tooltip.
                            collapsed && "wide:sr-only",
                          )}
                        >
                          {p.title}
                        </span>
                      </a>
                    );
                    return (
                      <li
                        key={p.path}
                        className="min-w-0 flex-1 wide:flex-none"
                      >
                        {collapsed ? (
                          <Tooltip>
                            <TooltipTrigger asChild>{link}</TooltipTrigger>
                            <TooltipContent
                              side="right"
                              className="hidden wide:block"
                            >
                              {p.title}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          link
                        )}
                      </li>
                    );
                  })}
                </ul>
                <Button
                  variant="ghost"
                  className={cn(
                    "hidden min-h-11 text-muted-foreground wide:flex",
                    collapsed
                      ? "justify-center px-0"
                      : "justify-start gap-2.5 px-3",
                  )}
                  aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
                  aria-expanded={!collapsed}
                  data-testid="nav-toggle"
                  onClick={toggleNav}
                >
                  {collapsed ? (
                    <PanelLeftOpenIcon className="size-5" aria-hidden />
                  ) : (
                    <>
                      <PanelLeftCloseIcon className="size-5" aria-hidden />
                      <span className="text-sm">Collapse</span>
                    </>
                  )}
                </Button>
              </nav>
              <motion.main
                style={{ x: swipeX, boxShadow: swipeShadow }}
                className={cn(
                  // `clip`, not `hidden`: a page sliding in does not make the
                  // screen scroll sideways, and the sticky app bar still sticks.
                  // Its own background, at least the screen's height: a swipe
                  // Back lifts the whole screen away, not a strip of it.
                  "min-w-0 overflow-x-clip bg-background px-4 pb-4 wide:mx-auto wide:w-full wide:max-w-[1100px] wide:px-8 wide:pb-6",
                  fill
                    ? "flex h-full min-h-0 flex-col pb-[max(0.75rem,env(safe-area-inset-bottom))] wide:h-dvh"
                    : "min-h-[calc(100svh-4rem-env(safe-area-inset-bottom))] wide:min-h-0",
                )}
              >
                <AppBar
                  title={barTitle ?? route.title}
                  onBack={onBack}
                  actionsRef={actionsRef}
                  account={account}
                />
                <StatusBanner
                  integrations={integrations ?? []}
                  onNavigate={navigate}
                />
                <PageTransition
                  key={location}
                  direction={direction}
                  // A chat fills what is left and scrolls inside (Phase 9).
                  className={cn(fill && "flex min-h-0 flex-1 flex-col")}
                >
                  <PageBody
                    route={route}
                    integrations={integrations}
                    refreshIntegrations={refreshIntegrations}
                  />
                </PageTransition>
              </motion.main>
            </div>
          </MotionConfig>
          <Toaster position="top-center" theme={theme} />
        </TooltipProvider>
      </AppBarProvider>
    </NavigateContext.Provider>
  );
}
