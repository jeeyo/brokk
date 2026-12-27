// The shell's pages: the five in the navigation, and the detail pages under
// them (a bot, a conversation, a run), which keep their section highlighted.

export interface Page {
  path: string;
  title: string;
}

export const pages: readonly Page[] = [
  // The home tab first (defaultPath).
  { path: "/bots", title: "Bots" },
  { path: "/feed", title: "Feed" },
  { path: "/alerts", title: "Alerts" },
  { path: "/integrations", title: "Integrations" },
  { path: "/requests", title: "Requests" },
  // Phase 11: the admin's.
  { path: "/users", title: "Users" },
  // Phase 11 step 3: every user's own limits and use.
  { path: "/usage", title: "Usage" },
];

/** The bottom tabs (and the side column): Integrations and Users open from the account sheet. */
export const tabs: readonly Page[] = pages.filter(
  (p) =>
    p.path !== "/integrations" && p.path !== "/users" && p.path !== "/usage",
);

// The home tab: where `/` and a page not allowed lead, what the installed
// app opens on (public/manifest.json), and where Back at the top of another
// tab goes (tabStack in App.tsx).
export const defaultPath = "/bots";

export type RouteName =
  | "feed"
  | "alerts"
  | "bots"
  | "integrations"
  | "users"
  | "usage"
  | "requests"
  | "bot"
  | "about"
  | "conversation"
  | "run"
  | "memory"
  | "screen"
  | "registry"
  | "registryBot";

export interface Route {
  name: RouteName;
  /** The navigation entry this page belongs to. */
  section: Page;
  /** The page heading. */
  title: string;
  /** The id in a detail path (none for a detail page without one, such as /registry). */
  id?: string;
}

function trim(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

/** The page for a location path, or undefined when no page matches. */
export function pageFor(pathname: string): Page | undefined {
  const trimmed = trim(pathname);
  return pages.find((p) => p.path === trimmed);
}

const ID = "([0-9A-Za-z-]{1,64})";

const details: readonly {
  re: RegExp;
  name: RouteName;
  section: string;
  title: string;
}[] = [
  {
    re: new RegExp(`^/bots/${ID}$`),
    name: "bot",
    section: "/bots",
    title: "Chat",
  },
  // Phase 9: the bot's setup, read-only (its page is the chat).
  {
    re: new RegExp(`^/bots/${ID}/about$`),
    name: "about",
    section: "/bots",
    title: "About",
  },
  {
    re: new RegExp(`^/conversations/${ID}$`),
    name: "conversation",
    section: "/bots",
    title: "Conversation",
  },
  {
    re: new RegExp(`^/runs/${ID}$`),
    name: "run",
    section: "/bots",
    title: "Run",
  },
  // Phase 4: a bot's memory pages.
  {
    re: new RegExp(`^/bots/${ID}/memory$`),
    name: "memory",
    section: "/bots",
    title: "Memory",
  },
  // Phase 7: a bot's sandbox screen (remote view).
  {
    re: new RegExp(`^/bots/${ID}/screen$`),
    name: "screen",
    section: "/bots",
    title: "Screen",
  },
  // Phase 11 step 5: the registry of published bots, opened from Bots.
  {
    re: /^\/registry$/,
    name: "registry",
    section: "/bots",
    title: "Registry",
  },
  {
    re: new RegExp(`^/registry/${ID}$`),
    name: "registryBot",
    section: "/bots",
    title: "Published bot",
  },
];

/** Where a page that is no more now is: proposals are part of Requests. */
export function movedTo(pathname: string): string | undefined {
  return trim(pathname) === "/proposals" ? "/requests" : undefined;
}

/** The route for a location path, or undefined when none matches. */
export function routeFor(pathname: string): Route | undefined {
  const page = pageFor(pathname);
  if (page) {
    return {
      name: page.path.slice(1) as RouteName,
      section: page,
      title: page.title,
    };
  }
  const trimmed = trim(pathname);
  for (const d of details) {
    const m = d.re.exec(trimmed);
    const section = pages.find((p) => p.path === d.section);
    if (m && section)
      return {
        name: d.name,
        section,
        title: d.title,
        ...(m[1] ? { id: m[1] } : {}),
      };
  }
  return undefined;
}
