// The account sheet, opened from the avatar in the app bar: who is signed
// in, the theme on this device, Integrations (no longer a tab: set up once,
// rarely visited), Users for the admin (Phase 11), and Log out. A bottom
// sheet on a phone.

import {
  ChevronRightIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  GaugeIcon,
  PlugIcon,
  SunIcon,
  UsersIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { navSpring } from "../motion";
import type { IntegrationStatus } from "../api/client";
import { bannerText } from "../integrations";
import { themeLabels, type Theme } from "../theme";
import { Avatar } from "./AppBar";

const THEMES: readonly { theme: Theme; label: string; Icon: typeof SunIcon }[] =
  [
    { theme: "system", label: "Auto", Icon: MonitorIcon },
    { theme: "light", label: "Light", Icon: SunIcon },
    { theme: "dark", label: "Dark", Icon: MoonIcon },
  ];

/** One row of the sheet's list: a page it opens. */
function SheetLink({
  to,
  icon,
  children,
  onOpen,
}: {
  to: string;
  icon: ReactNode;
  children: ReactNode;
  onOpen: (to: string) => void;
}) {
  return (
    <a
      href={to}
      className="flex min-h-12 items-center gap-3 px-3 font-medium text-foreground no-underline active:bg-muted"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onOpen(to);
      }}
    >
      {icon}
      {children}
      <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground" />
    </a>
  );
}

export function AccountButton({
  name,
  admin = false,
  integrations,
  theme,
  onTheme,
  onNavigate,
  onLogout,
}: {
  name: string;
  /** Phase 11: the admin also has Users. */
  admin?: boolean;
  integrations: readonly IntegrationStatus[];
  theme: Theme;
  onTheme: (t: Theme) => void;
  onNavigate: (to: string) => void;
  onLogout: () => void;
}) {
  const [open, setOpen] = useState(false);
  const problems = integrations.filter((i) => bannerText(i)).length;
  return (
    <>
      <button
        type="button"
        className="relative grid size-11 shrink-0 cursor-pointer place-items-center rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        aria-label="Account"
        data-testid="account-button"
        onClick={() => setOpen(true)}
      >
        <Avatar name={name} />
        {problems > 0 && (
          <span
            aria-hidden
            className="absolute top-1.5 right-1.5 size-2.5 rounded-full bg-warning-foreground ring-2 ring-background"
          />
        )}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent data-testid="account-sheet">
          <DialogHeader className="flex-row items-center gap-3 text-left">
            <Avatar name={name} className="size-11 text-lg" />
            <div className="grid min-w-0">
              <DialogTitle
                className="truncate text-base"
                data-testid="display-name"
              >
                {name}
              </DialogTitle>
              <DialogDescription>Signed in to brokk</DialogDescription>
            </div>
          </DialogHeader>

          <div className="grid gap-2">
            <span className="text-sm text-muted-foreground" id="theme-label">
              Appearance
            </span>
            <div
              role="radiogroup"
              aria-labelledby="theme-label"
              className="grid grid-cols-3 gap-1 rounded-xl bg-muted p-1"
            >
              {THEMES.map(({ theme: t, label, Icon }) => (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={theme === t}
                  aria-label={themeLabels[t]}
                  data-testid={`theme-${t}`}
                  className={cn(
                    "relative isolate flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg text-sm font-medium text-muted-foreground transition-colors duration-200 active:scale-[0.97]",
                    theme === t && "text-foreground",
                  )}
                  onClick={() => onTheme(t)}
                >
                  {theme === t && (
                    // The chosen one's card slides to the one tapped.
                    <motion.span
                      layoutId="theme-pill"
                      transition={navSpring}
                      className="absolute inset-0 -z-10 rounded-lg bg-background shadow-sm"
                      aria-hidden
                    />
                  )}
                  <Icon aria-hidden className="size-4" />
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid divide-y overflow-hidden rounded-xl bg-muted/60">
            <SheetLink
              to="/integrations"
              icon={
                <PlugIcon
                  aria-hidden
                  className="size-5 text-muted-foreground"
                />
              }
              onOpen={(to) => {
                setOpen(false);
                onNavigate(to);
              }}
            >
              <span className="flex-1">Integrations</span>
              {problems > 0 && (
                <span className="rounded-full bg-warning px-2 py-0.5 text-xs font-semibold text-warning-foreground">
                  {problems} need{problems === 1 ? "s" : ""} attention
                </span>
              )}
            </SheetLink>
            <SheetLink
              to="/usage"
              icon={
                <GaugeIcon
                  aria-hidden
                  className="size-5 text-muted-foreground"
                />
              }
              onOpen={(to) => {
                setOpen(false);
                onNavigate(to);
              }}
            >
              <span className="flex-1">Usage</span>
            </SheetLink>
            {admin && (
              <SheetLink
                to="/users"
                icon={
                  <UsersIcon
                    aria-hidden
                    className="size-5 text-muted-foreground"
                  />
                }
                onOpen={(to) => {
                  setOpen(false);
                  onNavigate(to);
                }}
              >
                <span className="flex-1">Users</span>
              </SheetLink>
            )}
          </div>

          <Button
            variant="outline"
            className="min-h-11 text-destructive"
            onClick={onLogout}
          >
            <LogOutIcon aria-hidden />
            Log out
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
