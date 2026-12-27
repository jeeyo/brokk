// Sandbox calls (Phase 7): the sandbox settings, a bot's sandbox, opening
// remote view (which starts the sandbox and, once it is ready, answers this
// start's VNC password, never stored), stop, deleting its disk, the internal
// access list, and the screen's WebSocket address.
//
// Also the internal access rule, the same as the server's
// (apps/core/src/sandbox/internal-access.ts), so the editor can say what is
// wrong before saving. The server's check is the one that counts.

import type {
  ApiInternalAccess,
  ApiSandbox,
  ApiSandboxConfig,
  ApiSandboxOpenView,
  SandboxStatus,
} from "../../../core/src/http/api-types";
import { ApiError, UnauthorizedError } from "./client";

export type {
  ApiInternalAccess,
  ApiSandbox,
  ApiSandboxConfig,
  ApiSandboxOpenView,
  SandboxStatus,
};

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface SandboxApi {
  config(): Promise<ApiSandboxConfig>;
  /** A file for the bot's sandbox (files/uploads/<name>); sent with the next message. */
  attach(botId: string, file: File): Promise<AttachedFile>;
  /** The bot's sandbox, or null when the bot holds no sandbox grant (404). */
  sandbox(botId: string): Promise<ApiSandbox | null>;
  openView(botId: string): Promise<ApiSandboxOpenView>;
  stop(botId: string): Promise<{ status: SandboxStatus }>;
  deleteDisk(botId: string): Promise<void>;
  internalAccess(botId: string): Promise<ApiInternalAccess>;
  putInternalAccess(
    botId: string,
    hostnames: string[],
  ): Promise<ApiInternalAccess>;
}

export interface AttachedFile {
  id: string;
  name: string;
  size: number;
  path: string;
}

/** The largest file the chat takes (as BOT_FILE_MAX_BYTES). */
export const ATTACH_MAX_BYTES = 25 * 1024 * 1024;

export function createSandboxApi(
  fetchFn: Fetch = (i, init) => fetch(i, init),
): SandboxApi {
  async function call<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    file?: File,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers,
      cache: "no-store",
    };
    if (file !== undefined) {
      headers["Content-Type"] = "application/octet-stream";
      headers["X-File-Name"] = encodeURIComponent(file.name);
      init.body = file;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchFn(path, init);
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) {
      let code: string | undefined;
      let field: string | undefined;
      try {
        const err = (await res.json()) as { error?: unknown; field?: unknown };
        if (typeof err.error === "string") code = err.error;
        if (typeof err.field === "string") field = err.field;
      } catch {
        // No JSON body.
      }
      throw new ApiError(res.status, code, field);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
  const bot = (id: string) => `/api/bots/${encodeURIComponent(id)}`;
  return {
    config: () => call("GET", "/api/sandbox/config"),
    attach: (botId, file) =>
      call("POST", `${bot(botId)}/files`, undefined, file),
    async sandbox(botId) {
      try {
        return await call<ApiSandbox>("GET", `${bot(botId)}/sandbox`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    // Empty bodies, as the routes expect (no Content-Type).
    openView: (botId) => call("POST", `${bot(botId)}/sandbox/view`),
    stop: (botId) => call("POST", `${bot(botId)}/sandbox/stop`),
    deleteDisk: (botId) => call("DELETE", `${bot(botId)}/sandbox/disk`),
    internalAccess: (botId) => call("GET", `${bot(botId)}/internal-access`),
    putInternalAccess: (botId, hostnames) =>
      call("PUT", `${bot(botId)}/internal-access`, { hostnames }),
  };
}

export const sandboxApi = createSandboxApi();

/** The screen's WebSocket address on this page's own origin. */
export function screenUrl(
  botId: string,
  location: Pick<Location, "protocol" | "host"> = window.location,
): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/api/bots/${encodeURIComponent(botId)}/sandbox/screen`;
}

/** How often the page reads the sandbox while it starts. */
export const SANDBOX_POLL_MS = 2000;

export const sandboxStatusLabels: Readonly<Record<SandboxStatus, string>> = {
  stopped: "Stopped",
  starting: "Starting",
  ready: "Ready",
  stopping: "Stopping",
  failed: "Failed",
};

export const sandboxFailureLabels: Readonly<Record<string, string>> = {
  start_timeout: "The sandbox did not start in time.",
  create_failed: "The sandbox could not be created.",
  not_ready: "The sandbox started but did not answer.",
};

export const stopReasonLabels: Readonly<Record<string, string>> = {
  idle: "stopped after being idle",
  owner: "stopped by you",
  bot_deleted: "stopped because the bot was deleted",
  slot: "stopped to make room for another sandbox",
  expired: "stopped by the sandbox system",
  restart: "stopped when brokk restarted",
  failed: "stopped after a failure",
};

export const claimStateLabels: Readonly<Record<string, string>> = {
  none: "Not made yet",
  present: "Present",
  deleting: "Being deleted",
};

/** Tool grants that need a sandbox. */
export const SANDBOX_TOOL_GRANTS = ["browser", "shell"] as const;
export type SandboxToolGrant = (typeof SANDBOX_TOOL_GRANTS)[number];

export const INTERNAL_ACCESS_MAX = 20;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * An internal hostname as the server stores it (lower-cased, trimmed), or null
 * when it is not one: it must be `domain` or end with "." + `domain`, with
 * labels of letters, digits and hyphens (1 to 63 each, not starting or
 * ending with a hyphen), 253 characters in all, and no wildcard, port, path
 * or scheme.
 */
export function normalizeHostname(raw: string, domain: string): string | null {
  const host = raw.trim().toLowerCase();
  const d = domain.trim().toLowerCase();
  if (!host || !d || host.length > 253) return null;
  if (/[*:/\s@?#[\]]/.test(host)) return null;
  if (host !== d && !host.endsWith("." + d)) return null;
  return host.split(".").every((l) => LABEL.test(l)) ? host : null;
}

/** Why a hostname cannot be added, in a sentence; undefined when it can. */
export function hostnameProblem(
  raw: string,
  domain: string,
  list: readonly string[],
): string | undefined {
  const host = normalizeHostname(raw, domain);
  if (!raw.trim()) return "Type a hostname.";
  if (/[*]/.test(raw)) return "Wildcards are not allowed.";
  if (/:/.test(raw)) return "Give the hostname only, without a scheme or port.";
  if (/\//.test(raw)) return "Give the hostname only, without a path.";
  if (!host) return `Use a hostname under ${domain}.`;
  if (list.includes(host)) return "That hostname is already on the list.";
  if (list.length >= INTERNAL_ACCESS_MAX)
    return `At most ${INTERNAL_ACCESS_MAX} hostnames.`;
  return undefined;
}

// ---------------------------------------------------------------- remote view

/** X11 keysyms the toolbar and the phone keyboard send. */
export const KEYSYM = {
  BackSpace: 0xff08,
  Tab: 0xff09,
  Return: 0xff0d,
  Escape: 0xff1b,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
  Control_L: 0xffe3,
  Alt_L: 0xffe9,
  v: 0x0076,
} as const;

/** The keysym of one typed character: Latin-1 as is, the rest as Unicode. */
export function keysymFor(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  return cp < 0x100 ? cp : 0x01000000 + cp;
}

/** What closed the screen, as the page says it. */
export function closedText(code: number | undefined): string {
  return code === 4001 ? "Opened in another tab." : "The screen closed.";
}

/** The warning for a bot that reads chats, whose text could mislead it. */
export function noLoginsWarning(
  bot: { name: string; grants: readonly { integration: string }[] } | undefined,
): string | undefined {
  return bot?.grants.some((g) => g.integration === "line")
    ? `${bot.name} reads your LINE chats. Do not log in to websites in its sandbox.`
    : undefined;
}
