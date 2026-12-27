// View calls (Phase 6): one stored view, a bot's views, and deleting one.

import type { StoredView, ViewSummary } from "@brokk/views";
import { ApiError, UnauthorizedError } from "./client";
import { query } from "./phase3";

export type { StoredView, ViewSummary };

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ViewApi {
  view(id: string): Promise<StoredView>;
  botViews(
    botId: string,
    q?: { before?: string; limit?: number },
  ): Promise<ViewSummary[]>;
  deleteView(id: string): Promise<void>;
}

export function createViewApi(
  fetchFn: Fetch = (i, init) => fetch(i, init),
): ViewApi {
  async function call<T>(method: "GET" | "DELETE", path: string): Promise<T> {
    const res = await fetchFn(path, {
      method,
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) {
      let code: string | undefined;
      try {
        const err = (await res.json()) as { error?: unknown };
        if (typeof err.error === "string") code = err.error;
      } catch {
        // No JSON body.
      }
      throw new ApiError(res.status, code);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
  const id = (v: string) => encodeURIComponent(v);
  return {
    view: (v) => call("GET", `/api/views/${id(v)}`),
    botViews: (b, q = {}) =>
      call("GET", `/api/bots/${id(b)}/views${query({ ...q })}`),
    deleteView: (v) => call("DELETE", `/api/views/${id(v)}`),
  };
}

export const viewApi = createViewApi();
