// Fixed words for Phase 3 pages, and small pure helpers, tested without a
// browser. Text a model wrote never passes through here.

import type {
  RequestState,
  RunOrigin,
  RunStatus,
  TimerSchedule,
  TriggerFilter,
  Weekday,
} from "./api/phase3";

export const originLabels: Readonly<Record<RunOrigin, string>> = {
  owner: "Conversation",
  timer: "Timer",
  trigger: "Trigger",
  handed_task: "Handed task",
  watch: "Watch",
};

export const runStatusLabels: Readonly<Record<RunStatus, string>> = {
  queued: "Queued",
  waiting_sandbox: "Waiting for the sandbox",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  skipped: "Skipped",
  cancelled: "Cancelled",
};

export const runFailureLabels: Readonly<Record<string, string>> = {
  deadline: "Stopped at the deadline.",
  harness_unavailable: "brokk-harness did not answer.",
  workspace_refused: "The session directory was refused.",
  too_large: "The prompt was too large to start a session.",
  session_failed: "The session failed.",
  checkpoint_failed:
    "The conversation could not be shortened. Start a new conversation.",
  interrupted_by_restart: "brokk-core restarted during the run.",
  cancelled: "Cancelled by the owner.",
  sandbox_unavailable:
    "The sandbox did not become ready (it was waited for too often or too long).",
  daily_limit: "Not run: today's run limit was reached. It resets at midnight.",
};

export const requestStateLabels: Readonly<Record<RequestState, string>> = {
  proposed: "Waiting for you",
  approved: "Approved",
  executing: "Carrying out",
  done: "Done",
  failed: "Failed",
  dismissed: "Dismissed",
  expired: "Expired",
};

/** Fixed sentences for a request's failure code. */
export const requestFailureLabels: Readonly<Record<string, string>> = {
  changed_since:
    "The record changed after this card was made, so nothing was changed.",
  target_missing: "The record no longer exists.",
  invalid_now: "The change is no longer valid.",
  internal: "Something went wrong while carrying it out.",
  needs_access:
    "The bot does not get this integration's new messages yet. Confirm its access card first, then retry.",
};

export function label(
  table: Readonly<Record<string, string>>,
  key: string | null | undefined,
): string {
  if (key === null || key === undefined) return "";
  return table[key] ?? key;
}

const two = (n: number) => String(n).padStart(2, "0");

/** "Wed 18 Nov 2026, 06:04", in the browser's time zone. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const day = t.toLocaleString("en", { weekday: "short" });
  const month = t.toLocaleString("en", { month: "short" });
  return `${day} ${t.getDate()} ${month} ${t.getFullYear()}, ${two(t.getHours())}:${two(t.getMinutes())}`;
}

/**
 * Phase 9: a short time for a list row, as chat lists show it: "07:40"
 * today, "Sat" within the past week, "21 Nov" this year, else "21 Nov 2025".
 */
export function formatShortWhen(
  iso: string | null | undefined,
  now: Date = new Date(),
): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const startOfDay = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);
  if (days <= 0) return `${two(t.getHours())}:${two(t.getMinutes())}`;
  if (days < 7) return t.toLocaleString("en", { weekday: "short" });
  const month = t.toLocaleString("en", { month: "short" });
  return t.getFullYear() === now.getFullYear()
    ? `${t.getDate()} ${month}`
    : `${t.getDate()} ${month} ${t.getFullYear()}`;
}

/** "1.2 s", "340 ms", "—" for null. */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  // Rounded before the split, so it never reads "1 min 60 s".
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)} min ${total % 60} s`;
}

/** "68 bytes", "12.3 kB", "4.8 MB" (1 kB = 1 000 bytes). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1000) return `${Math.round(n)} ${n === 1 ? "byte" : "bytes"}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)} kB`;
  return `${(n / 1_000_000).toFixed(1)} MB`;
}

/**
 * A `view_image` call's result, `{ messageId, contentType, bytes }`, as
 * "image/png, 68 bytes"; undefined for anything else.
 */
export function imageResultLine(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  // The run record keeps a tool's output as `{ items: [...] }`; view_image
  // gives one item `{ messageId, contentType, bytes }`.
  const items = (result as { items?: unknown }).items;
  const first: unknown = Array.isArray(items) ? items[0] : result;
  if (typeof first !== "object" || first === null) return undefined;
  const r = first as Record<string, unknown>;
  const type = r["contentType"];
  const bytes = r["bytes"];
  if (typeof type !== "string" || typeof bytes !== "number") return undefined;
  return `${type}, ${formatBytes(bytes)}`;
}

export const WEEKDAYS: readonly Weekday[] = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
];

export const weekdayLabels: Readonly<Record<Weekday, string>> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isScheduleTime(s: string): boolean {
  return TIME_RE.test(s);
}

/** Adds a time to a schedule's list: sorted, distinct, at most 24. */
export function addTime(times: readonly string[], t: string): string[] {
  if (!isScheduleTime(t) || times.includes(t) || times.length >= 24)
    return [...times];
  return [...times, t].sort();
}

/** Toggles a weekday; an empty or full list means every day (null). */
export function toggleDay(
  days: readonly Weekday[] | null,
  day: Weekday,
): Weekday[] | null {
  const current = days ?? [...WEEKDAYS];
  const next = current.includes(day)
    ? current.filter((d) => d !== day)
    : [...current, day];
  const ordered = WEEKDAYS.filter((d) => next.includes(d));
  if (ordered.length === 0 || ordered.length === WEEKDAYS.length) return null;
  return ordered;
}

/** A problem with a schedule as the owner edited it, or undefined. */
export function scheduleProblem(s: TimerSchedule): string | undefined {
  if (s.times.length === 0) return "Add at least one time.";
  if (s.times.length > 24) return "At most 24 times.";
  if (!s.times.every(isScheduleTime)) return "Times are HH:MM.";
  return undefined;
}

/** Chat ids typed one per line or separated by commas; null when none. */
export function parseChatIds(text: string): string[] | null {
  const ids = [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  return ids.length ? ids : null;
}

export const defaultFilter: TriggerFilter = {
  chatKind: "group",
  chatIds: null,
  excludeChatIds: null,
  fromOwner: false,
  mentionsOwner: null,
  kinds: null,
};

/** "5 min", "30 s", "1 h", "at once". */
export function formatSeconds(s: number): string {
  if (s <= 0) return "at once";
  if (s < 60) return `${s} s`;
  if (s % 3600 === 0) return `${s / 3600} h`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Pretty JSON for tool arguments and results; "—" for null. */
export function prettyJson(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** A conversation title, or a fallback with its date. */
export function conversationTitle(c: {
  title: string | null;
  createdAt: string;
}): string {
  return c.title?.trim() || `Conversation of ${formatDateTime(c.createdAt)}`;
}

/** How many runs this one waits for: the running one and those ahead. */
export function runsAhead(
  queue: { running: unknown; queued: { runId: string }[] },
  runId: string,
): number {
  const at = queue.queued.findIndex((q) => q.runId === runId);
  const ahead = at < 0 ? queue.queued.length : at;
  return ahead + (queue.running ? 1 : 0);
}
