// Text and drawing helpers for the Integrations page and the status banner.
// Pure functions, so they are tested without a browser.

import { encode } from "uqr";
import type {
  Connection,
  IntegrationStatus,
  LoginState,
  ServiceState,
} from "./api/client";

// Titles come from each integration's own declaration (GET
// /api/integrations); these are only used until that list has been read.
const displayNames: Record<string, string> = {
  line: "LINE",
  caldav: "Calendar",
  freshrss: "FreshRSS",
};

export function displayName(integration: string): string {
  return displayNames[integration] ?? integration;
}

/** Keeps the titles the integrations declare, for every page's use. */
export function rememberTitles(list: readonly IntegrationStatus[]): void {
  for (const i of list) if (i.title) displayNames[i.name] = i.title;
}

/** The one badge a collapsed integration shows. */
export function statusBadge(i: IntegrationStatus): {
  text: string;
  tone: "ok" | "warn" | "muted";
} {
  if (i.kind === "skill") return { text: "Needs sandbox", tone: "muted" };
  if (i.service === "needs_login")
    return { text: "Not signed in", tone: "warn" };
  if (isServiceOnly(i))
    return i.service === "listening"
      ? { text: "Connected", tone: "ok" }
      : i.service === "connecting"
        ? { text: "Connecting", tone: "muted" }
        : { text: "Not reachable", tone: "warn" };
  if (i.connection === "connected") return { text: "Connected", tone: "ok" };
  return {
    text: i.connection === "never_connected" ? "Not set up" : "Disconnected",
    tone: "warn",
  };
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

const two = (n: number) => String(n).padStart(2, "0");

/** "14:02" today, "16 Nov 14:02" on another day, in the browser's time zone. */
export function formatTime(iso: string, now: Date = new Date()): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const hm = `${two(t.getHours())}:${two(t.getMinutes())}`;
  if (sameDay(t, now)) return hm;
  const month = t.toLocaleString("en", { month: "short" });
  return `${t.getDate()} ${month} ${hm}`;
}

/** "3 min", "1 h 5 min", "45 s". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/**
 * True for an integration that is not an event source (the calendar
 * server): GET /api/integrations gives it connection "none" and its service
 * state from a health read.
 */
export function isServiceOnly(i: IntegrationStatus): boolean {
  return (i.connection as string) === "none";
}

/** When brokk-core last read a service-only integration's health. */
export function lastCheckAt(i: IntegrationStatus): string | null {
  const v = (i as unknown as { lastCheckAt?: unknown }).lastCheckAt;
  return typeof v === "string" ? v : null;
}

export const CALDAV_BANNER = "The calendar server cannot be reached.";

/** The banner line for an integration, or undefined when it is connected. */
export function bannerText(
  i: IntegrationStatus,
  now: Date = new Date(),
): string | undefined {
  if (i.kind === "skill") return undefined;
  if (i.service === "needs_login" && i.login === "password")
    return `${displayName(i.name)} is not signed in`;
  if (isServiceOnly(i)) {
    if (i.service === "listening") return undefined;
    return i.name === "caldav"
      ? CALDAV_BANNER
      : `${displayName(i.name)} cannot be reached.`;
  }
  const name = displayName(i.name);
  if (i.connection === "connected") return undefined;
  if (i.connection === "never_connected" || !i.disconnectedSince)
    return `${name} is not set up`;
  return `${name} disconnected since ${formatTime(i.disconnectedSince, now)}`;
}

export const connectionLabels: Readonly<Record<Connection, string>> = {
  connected: "Connected",
  disconnected: "Disconnected",
  never_connected: "Never connected",
};

export const serviceLabels: Readonly<Record<ServiceState, string>> = {
  listening: "Listening",
  connecting: "Connecting",
  needs_login: "Needs login",
  logging_in: "Logging in",
  stopped: "Stopped",
  unreachable: "Not reachable",
};

export const loginErrorLabels: Readonly<Record<string, string>> = {
  qr_expired: "The QR code expired before it was scanned.",
  cancelled: "The login was cancelled.",
  refused: "LINE refused the login.",
  network: "brokk-line could not reach LINE.",
  internal: "The login failed.",
};

/** What the sign-in form asks for, per integration (the address is the deployment's). */
export const signInText: Readonly<
  Record<string, { password: string; hint: string }>
> = {
  freshrss: {
    password: "API password",
    hint: "Set it in FreshRSS under Profile, API management. It is not your FreshRSS login password.",
  },
  caldav: {
    password: "Password",
    hint: "Your own calendar server account. brokk writes only to its own calendar and task list in it.",
  },
};

export function signInErrorText(name: string, error: string | undefined) {
  const n = displayName(name);
  if (error === "refused") return `${n} refused that user name and password.`;
  if (error === "network") return `${n} could not be reached. Try again.`;
  return "The sign-in failed.";
}

/** A session exists, so a new login replaces it and needs a confirmation. */
export function hasSession(i: IntegrationStatus): boolean {
  return (
    i.connection === "connected" ||
    i.service === "listening" ||
    i.service === "connecting"
  );
}

/** True while the page should keep polling the login state. */
export function loginRunning(s: LoginState | undefined): boolean {
  return (
    s !== undefined &&
    (s.state === "starting" || s.state === "qr" || s.state === "pin")
  );
}

/**
 * The QR code for `text` as one SVG path (`d` attribute) on a grid of
 * `size` modules, border included. Drawn from the matrix, so the address is
 * never put in the page as text.
 */
export function qrPath(text: string): { size: number; d: string } {
  const qr = encode(text, { ecc: "M", border: 2 });
  const parts: string[] = [];
  qr.data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
    });
  });
  return { size: qr.size, d: parts.join("") };
}
