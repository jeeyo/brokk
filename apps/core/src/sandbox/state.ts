// The `sandboxes` rows (Phase 7 addendum, "The sandbox manager"). All of a
// sandbox's state is here; the manager keeps only the VNC password, the
// calls in progress and the last renewal in memory.

import type {
  ClaimState,
  SandboxFailure,
  SandboxStatus,
  SandboxStopReason,
} from "../services.js";
import type { Q } from "../runs/sql.js";
import { claimName } from "./claims.js";

export const SANDBOX_GRANTS = ["browser", "shell"] as const;
export type SandboxGrant = (typeof SANDBOX_GRANTS)[number];

/**
 * The grants whose tools this deployment's sandboxes can run. Pod sandboxes
 * are browser-only: web_search and web_fetch through the Lightpanda sidecar
 * when its image is set, and never shell_run.
 */
export function toolsOffered(
  config: { backend: string; browserImage: string } | undefined,
): SandboxGrant[] {
  if (config?.backend !== "pod") return [...SANDBOX_GRANTS];
  return config.browserImage ? ["browser"] : [];
}

/** Whether bots here can run commands, which attached files and skills need. */
export function shellOffered(
  config: { backend: string; browserImage: string } | undefined,
): boolean {
  return config !== undefined && toolsOffered(config).includes("shell");
}

export function holdsSandboxGrant(toolGrants: readonly string[]): boolean {
  return toolGrants.some((g) =>
    (SANDBOX_GRANTS as readonly string[]).includes(g),
  );
}

export interface SandboxDbRow {
  id: string;
  bot_id: string | null;
  claim_name: string;
  claim_state: ClaimState;
  status: SandboxStatus;
  backend_id: string | null;
  token_hash: Buffer | null;
  view_since: string | null;
  view_seen_at: string | null;
  waiting_for_slot: boolean;
  started_at: string | null;
  ready_at: string | null;
  stopped_at: string | null;
  last_used_at: string | null;
  stop_reason: SandboxStopReason | null;
  failure: SandboxFailure | null;
  starts: number;
  created_at: string;
  updated_at: string;
}

export async function sandboxRow(
  q: Q,
  botId: string,
): Promise<SandboxDbRow | undefined> {
  const rows = await q<
    SandboxDbRow[]
  >`select * from sandboxes where bot_id = ${botId}`;
  return rows[0];
}

/** The bot's row, made (`none`, `stopped`) when missing. */
export async function ensureRow(q: Q, botId: string): Promise<SandboxDbRow> {
  await q`
    insert into sandboxes (bot_id, claim_name, claim_state, status)
    values (${botId}, ${claimName(botId)}, 'none', 'stopped')
    on conflict do nothing`;
  const row = await sandboxRow(q, botId);
  if (!row) throw new Error("sandbox_row_missing");
  return row;
}

export async function toolGrantsOf(
  q: Q,
  botId: string,
): Promise<string[] | undefined> {
  const rows = await q<{ tool_grants: string[] }[]>`
    select tool_grants from bots where id = ${botId}`;
  return rows[0]?.tool_grants;
}
