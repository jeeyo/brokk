// The theme chosen on this device: the device's own setting (system), light
// or dark. Saved in localStorage; public/theme-init.js applies it before the
// page draws, and setTheme applies a new choice at once.

export type Theme = "system" | "light" | "dark";

export const THEME_KEY = "brokk-theme";
export const THEMES: readonly Theme[] = ["system", "light", "dark"];

export function readTheme(): Theme {
  try {
    const t = window.localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}

export function setTheme(theme: Theme): void {
  try {
    if (theme === "system") window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // No storage: the choice lasts until the page is reloaded.
  }
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
  themeColor(theme);
}

/** The page background of each theme, for the phone's status bar. */
export const THEME_COLORS = { light: "#ffffff", dark: "#0a0a0a" } as const;

/**
 * Phase 9: the status bar of an installed app follows the chosen theme.
 * index.html has one theme-color per colour scheme; a chosen theme gives
 * both its colour, and "system" puts each back to its own.
 */
export function themeColor(theme: Theme): void {
  for (const meta of document.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  )) {
    const own = meta.media.includes("dark")
      ? THEME_COLORS.dark
      : THEME_COLORS.light;
    meta.content = theme === "system" ? own : THEME_COLORS[theme];
  }
}

/** The next choice for the header's theme button. */
export function nextTheme(theme: Theme): Theme {
  return THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length] as Theme;
}

export const themeLabels: Readonly<Record<Theme, string>> = {
  system: "Theme: as this device",
  light: "Theme: light",
  dark: "Theme: dark",
};
