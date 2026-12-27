// The `digester` seed (addendum, "Bots and the seed"), run at every start
// after migrations.
//
// - First start (no `digester_seeded_at`): creates `digester` with the
//   shipped instructions and their SHA-256, grants it `line` with `events`
//   and `read`, and (Phase 5) the calendar server `caldav` with `read` and
//   `action`, creates its timer and trigger, and writes
//   `digester_seeded_at`. A deleted `digester` is not created again.
//   (Phase 7) It also holds the tool grant `browser`, not `shell`; with
//   `sandbox` on, `seedSandboxClaim` makes its claim.
// - Later starts: when the shipped file's hash differs from the bot's
//   `instructions_default_version`, it replaces the instructions when the
//   owner has not edited them, and otherwise offers the new file.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { iso, json, type Sql } from "../runs/sql.js";
import { FIRST_ADMIN_ID } from "../users/store.js";
import { DEFAULT_FILTER } from "../schedules/filter.js";
import { insertTimer, insertTrigger } from "../schedules/store.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { claimForGrants } from "../sandbox/volumes.js";
import { insertBot } from "./store.js";

const log = getLogger("bots");

export const DIGESTER = "digester";
export const SEEDED_KEY = "digester_seeded_at";

export const DIGESTER_TIMER = {
  label: "Summaries",
  schedule: { times: ["00:00", "06:00", "12:00", "18:00"], days: null },
  instruction:
    "Summarize the new messages in the batch for the owner and post the summary to the feed.",
  enabled: true,
};

export const DIGESTER_TRIGGER = {
  label: "Questions for the owner",
  integration: "line",
  filter: { ...DEFAULT_FILTER, chatKind: "group" as const, fromOwner: false },
  instruction:
    "Decide whether any message in the batch addresses a question to the owner or says the owner might know something. If so, raise one alert that quotes it and drafts a reply. Otherwise do nothing.",
  collectSeconds: 300,
  enabled: true,
};

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function readDefaultInstructions(dir: string): Promise<string> {
  return readFile(join(dir, DIGESTER, "instructions.md"), "utf8");
}

export type SeedOutcome =
  "created" | "replaced" | "offered" | "unchanged" | "absent";

export async function seedDigester(
  sql: Sql,
  instructions: string,
): Promise<SeedOutcome> {
  const version = sha256Hex(instructions);
  return sql.begin(async (tx) => {
    // One seeder at a time.
    await tx`select pg_advisory_xact_lock(hashtext('brokk.seed.digester'))`;
    const seeded =
      await tx`select 1 from platform_state where key = ${SEEDED_KEY}`;
    if (seeded.length === 0) {
      const existing = await tx<
        { id: string }[]
      >`select id from bots where name = ${DIGESTER} and user_id = ${FIRST_ADMIN_ID}`;
      const botId =
        existing[0]?.id ??
        (await insertBot(tx, {
          name: DIGESTER,
          instructions,
          defaultVersion: version,
        }));
      await tx`
        insert into integrations (name, capabilities) values ('line', '{events,read}')
        on conflict (name) do nothing`;
      await tx`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${botId}, 'line', '{events,read}')
        on conflict (bot_id, integration) do update set capabilities = excluded.capabilities`;
      // Phase 5: migration 0006 grants an existing digester; a new one is granted here.
      await tx`
        insert into integrations (name, capabilities) values ('caldav', '{read,action}')
        on conflict (name) do nothing`;
      await tx`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${botId}, 'caldav', '{read,action}')
        on conflict (bot_id, integration) do update set capabilities = excluded.capabilities`;
      // Phase 7: migration 0008 grants an existing digester; a new one is granted here.
      await tx`
        update bots set tool_grants = array_append(tool_grants, 'browser')
        where id = ${botId} and not ('browser' = any(tool_grants))`;
      await insertTimer(tx, botId, DIGESTER_TIMER);
      await insertTrigger(tx, botId, DIGESTER_TRIGGER);
      await tx`
        insert into platform_state (key, value, updated_at)
        values (${SEEDED_KEY}, ${json({ at: iso(now()) })}::jsonb, ${iso(now())}::timestamptz)`;
      log.info("bots.seeded", { outcome: "created" });
      return "created";
    }
    const rows = await tx<
      {
        id: string;
        instructions_default_version: string | null;
        instructions_edited: boolean;
        offered_instructions_version: string | null;
      }[]
    >`
      select id, instructions_default_version, instructions_edited, offered_instructions_version
      from bots where name = ${DIGESTER} and user_id = ${FIRST_ADMIN_ID} for update`;
    const bot = rows[0];
    if (!bot) return "absent";
    if (bot.instructions_default_version === version) return "unchanged";
    if (!bot.instructions_edited) {
      await tx`
        update bots set instructions = ${instructions}, instructions_default_version = ${version},
          offered_instructions = null, offered_instructions_version = null,
          updated_at = ${iso(now())}::timestamptz
        where id = ${bot.id}`;
      log.info("bots.seeded", { outcome: "replaced" });
      return "replaced";
    }
    if (bot.offered_instructions_version === version) return "unchanged";
    await tx`
      update bots set offered_instructions = ${instructions}, offered_instructions_version = ${version}
      where id = ${bot.id}`;
    log.info("bots.seeded", { outcome: "offered" });
    return "offered";
  });
}

/** Phase 7: with `sandbox` on, digester's sandbox row and claim (a failure is logged; the claim is made again before a start). */
export async function seedSandboxClaim(
  sql: Sql,
  manager: SandboxManager,
): Promise<void> {
  const rows = await sql<{ id: string; tool_grants: string[] }[]>`
    select id, tool_grants from bots where name = ${DIGESTER} and user_id = ${FIRST_ADMIN_ID}`;
  const bot = rows[0];
  if (bot) await claimForGrants(manager, bot.id, bot.tool_grants);
}
