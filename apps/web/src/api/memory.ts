// Phase 4 calls: a bot's memory pages, for the owner. The shapes are
// brokk-core's own (apps/core/src/memory/types.ts); the routes pass them
// through unchanged.
//
// Errors answer as the main client does: 401 is UnauthorizedError, any
// other failure ApiError with the body's `error` code and `field`.

import type {
  MemoryPageSummary,
  MemoryPageView,
  MemoryScope,
  MemorySourceMessage,
} from "../../../core/src/memory/types";
import { ApiError, UnauthorizedError, type Fetch } from "./client";
import { query, type JsonCall } from "./phase3";

export type {
  MemoryPageSummary,
  MemoryPageView,
  MemoryScope,
  MemorySourceMessage,
};

export interface MemoryQuery {
  /** That bot's private pages plus shared pages; without it shared pages only. */
  botId?: string;
  scope?: MemoryScope | "all";
  /** Search; results in search order, at most 50. */
  q?: string;
  before?: string;
  limit?: number;
}

/** The owner's correction: page ids in `links`; `version` as read. */
export interface MemoryPatch {
  title?: string;
  text?: string;
  links?: string[];
  version: number;
}

export interface MemoryApi {
  memoryPages(q: MemoryQuery): Promise<MemoryPageSummary[]>;
  memoryPage(id: string): Promise<MemoryPageView>;
  updateMemoryPage(id: string, patch: MemoryPatch): Promise<MemoryPageView>;
  deleteMemoryPage(id: string): Promise<void>;
}

const id = (v: string) => encodeURIComponent(v);

export function memoryApi(json: JsonCall): MemoryApi {
  return {
    memoryPages: (q) =>
      json(
        "GET",
        `/api/memory${query({
          botId: q.botId,
          scope: q.scope,
          q: q.q,
          before: q.before,
          limit: q.limit,
        })}`,
      ),
    memoryPage: (p) => json("GET", `/api/memory/${id(p)}`),
    updateMemoryPage: (p, patch) =>
      json("PATCH", `/api/memory/${id(p)}`, patch),
    deleteMemoryPage: (p) => json("DELETE", `/api/memory/${id(p)}`),
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** A same-origin JSON call, answering errors as the main client does. */
export function jsonCall(
  fetchFn: Fetch = (i, init) => fetch(i, init),
): JsonCall {
  return async <T>(method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers,
      cache: "no-store",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchFn(path, init);
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) {
      let code: string | undefined;
      let field: string | undefined;
      try {
        const err = (await res.json()) as unknown;
        if (isObject(err) && typeof err["error"] === "string")
          code = err["error"];
        if (isObject(err) && typeof err["field"] === "string")
          field = err["field"];
      } catch {
        // No JSON body.
      }
      throw new ApiError(res.status, code, field);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  };
}

export function createMemoryApi(fetchFn?: Fetch): MemoryApi {
  return memoryApi(jsonCall(fetchFn));
}

export const memoryClient = createMemoryApi();
