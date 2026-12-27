// What the watch code needs of the integrations, by name only (Phase 13).
// The registry gives it; no integration is named here.

import type { CapabilityDeclaration } from "@brokk/integration-api";

export interface WatchAccess {
  /** The integrations switched on in this process. */
  names(): readonly string[];
  declaration(integration: string): CapabilityDeclaration | undefined;
  read(
    integration: string,
    account: string,
    name: string,
    input: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
}

let current: WatchAccess | undefined;

/** Set at start with feature `watches` on; undefined keeps watches off. */
export function setWatchAccess(access: WatchAccess | undefined): void {
  current = access;
}

export function watchAccess(): WatchAccess | undefined {
  return current;
}
