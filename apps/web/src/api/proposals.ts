// Calendar proposal calls (Phase 5): /api/proposals and the calendar
// server's collections. Approve, dismiss and retry send only the id, in the
// path, with no body.

import { ApiError, UnauthorizedError } from "./client";
import type { ApiCard, RequestState } from "./phase3";
import { query } from "./phase3";
import type {
  ApprovalCardView,
  CollectionView,
  DateLine,
  ProposalSource,
} from "../../../core/src/requests/proposal-types";

export type { ApprovalCardView, CollectionView, DateLine, ProposalSource };

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProposalQuery {
  state?: RequestState;
  botId?: string;
  before?: string;
  limit?: number;
}

export interface ProposalApi {
  proposals(q?: ProposalQuery): Promise<ApiCard[]>;
  proposal(id: string): Promise<ApiCard>;
  approve(id: string): Promise<ApiCard>;
  dismiss(id: string): Promise<ApiCard>;
  retry(id: string): Promise<ApiCard>;
  collections(): Promise<CollectionView[]>;
}

export function createProposalApi(
  fetchFn: Fetch = (i, init) => fetch(i, init),
): ProposalApi {
  async function call<T>(method: "GET" | "POST", path: string): Promise<T> {
    // No body and no Content-Type: the id in the path is all that is sent.
    const res = await fetchFn(path, {
      method,
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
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
    return (await res.json()) as T;
  }
  const id = (v: string) => encodeURIComponent(v);
  return {
    proposals: (q = {}) => call("GET", `/api/proposals${query({ ...q })}`),
    proposal: (p) => call("GET", `/api/proposals/${id(p)}`),
    approve: (p) => call("POST", `/api/proposals/${id(p)}/approve`),
    dismiss: (p) => call("POST", `/api/proposals/${id(p)}/dismiss`),
    retry: (p) => call("POST", `/api/proposals/${id(p)}/retry`),
    collections: () => call("GET", "/api/integrations/caldav/collections"),
  };
}

export const proposalApi = createProposalApi();

/** A proposal card still being carried out: reload it every 2 seconds. */
export function inFlight(card: Pick<ApiCard, "state">): boolean {
  return card.state === "approved" || card.state === "executing";
}

export const PROPOSAL_POLL_MS = 2_000;
