// The grant check made before every read or action a bot asks for: the bot
// must hold the named capability on the integration, in
// `bot_integration_grants`. Bots and grants arrive in Phase 3; in Phase 2
// the check is used by the LINE read queries and their tests.

import type { DbClient } from "@brokk/db";

export type Capability = "events" | "read" | "action";

/** The bot has no grant for this capability on this integration. */
export class GrantError extends Error {
  readonly code = "not_granted";
  constructor() {
    super("not granted");
    this.name = "GrantError";
  }
}

export interface GrantReader {
  /** The capabilities `botId` holds on `integration`, or undefined with no grant row. */
  capabilities(
    botId: string,
    integration: string,
  ): Promise<readonly string[] | undefined>;
}

/** Throws GrantError unless `botId` holds `capability` on `integration`. */
export async function checkGrant(
  reader: GrantReader,
  botId: string,
  integration: string,
  capability: Capability,
): Promise<void> {
  const held = await reader.capabilities(botId, integration);
  if (!held?.includes(capability)) throw new GrantError();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function dbGrantReader(sql: DbClient["sql"]): GrantReader {
  return {
    async capabilities(botId, integration) {
      // bot_id is a uuid column; anything else can hold no grant.
      if (!UUID.test(botId)) return undefined;
      const rows = await sql<{ capabilities: string[] }[]>`
        select capabilities from bot_integration_grants
        where bot_id = ${botId} and integration = ${integration}`;
      return rows[0]?.capabilities;
    },
  };
}

/** An in-memory reader for tests: `grants[botId][integration]`. */
export function memoryGrantReader(
  grants: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
): GrantReader {
  return {
    async capabilities(botId, integration) {
      return grants[botId]?.[integration];
    },
  };
}
