// The ready-made bot, `butler`, seeded at every start after migrations.
//
// - First start (no `butler_seeded_at`): creates `butler` for the first admin
//   with the shipped instructions and their SHA-256, its grants, its two
//   timers and its watch, and writes `butler_seeded_at`. A deleted `butler`
//   is not created again.
// - Later starts: when the shipped file's hash differs from the bot's
//   `instructions_default_version`, it replaces the instructions when the
//   owner has not edited them, and otherwise offers the new file.
//
// Until 2026-12-28 the ready-made bot was `digester`. An installation that has
// its mark (`digester_seeded_at`) keeps that bot as it is, as a bot of the
// owner's own, and gets no `butler`.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CALDAV_INTEGRATION,
  FRESHRSS_INTEGRATION,
  LINE_DECLARATION,
  LINE_INTEGRATION,
} from "@brokk/integration-api";
import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { iso, json, type Sql } from "../runs/sql.js";
import { displayNameOf, FIRST_ADMIN_ID } from "../users/store.js";
import { DEFAULT_FILTER } from "../schedules/filter.js";
import { insertTimer } from "../schedules/store.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { claimForGrants } from "../sandbox/volumes.js";
import { insertWatch, type WatchValues } from "../watches/store.js";
import { insertBot } from "./store.js";

const log = getLogger("bots");

export const BUTLER = "butler";
export const SEEDED_KEY = "butler_seeded_at";
/** The mark of an installation from before `butler`. */
const DIGESTER_SEEDED_KEY = "digester_seeded_at";

const GRANTS: readonly { integration: string; capabilities: string }[] = [
  { integration: LINE_INTEGRATION, capabilities: "{events,read}" },
  { integration: FRESHRSS_INTEGRATION, capabilities: "{events,read}" },
  { integration: CALDAV_INTEGRATION, capabilities: "{read,action}" },
];

export const BUTLER_TIMERS = [
  {
    label: "Summary",
    schedule: { times: ["00:00", "06:00", "12:00", "18:00"], days: null },
    instruction:
      'Do "Summary": post one summary of the new LINE messages and news articles.',
    enabled: true,
  },
  {
    label: "Next 7 days",
    schedule: { times: ["08:00"], days: null },
    instruction:
      'Do "Next 7 days": read the calendar and the open tasks, and post one reminder of what the owner has to do from today to six days from now. Do not summarize the messages and articles.',
    enabled: true,
  },
];

/** Longer names would not fit in a choice (CHOICE_MAX_CHARS). */
const NAME_MAX_CHARS = 30;

/**
 * The watch on LINE. The decision model judges best when a choice names the
 * owner as the messages do. The owner's own messages count too: "see you on
 * Saturday" is where a plan is agreed. `on`: whether watches work here; off,
 * the watch is made switched off, and switching it on starts it afresh.
 */
export function butlerWatch(ownerName: string, on: boolean): WatchValues {
  const name = ownerName.length <= NAME_MAX_CHARS ? ownerName : "the owner";
  return {
    label: "Needs you, or a date",
    source: {
      kind: "events",
      integration: LINE_INTEGRATION,
      filter: { ...DEFAULT_FILTER, chatKind: null, fromOwner: null },
    },
    choices: [
      `asks ${name} a question`,
      `asks ${name} to do something`,
      `invites ${name}`,
      `makes a plan with ${name}`,
    ],
    ownerNames: [],
    sensitivity: "normal",
    instruction:
      'Do "Something that may need the owner": tell the owner about what needs them, and propose the event or task for a plan they agreed to. If nothing qualifies, do nothing.',
    everyMinutes: LINE_DECLARATION.watch?.minMinutes ?? 15,
    hours: LINE_DECLARATION.watch?.hours ?? null,
    maxWakesPerDay: 12,
    enabled: on,
  };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function readDefaultInstructions(dir: string): Promise<string> {
  return readFile(join(dir, BUTLER, "instructions.md"), "utf8");
}

export type SeedOutcome =
  "created" | "replaced" | "offered" | "unchanged" | "absent";

export async function seedButler(
  sql: Sql,
  instructions: string,
  o: { watches: boolean },
): Promise<SeedOutcome> {
  const version = sha256Hex(instructions);
  return sql.begin(async (tx) => {
    // One seeder at a time.
    await tx`select pg_advisory_xact_lock(hashtext('brokk.seed.butler'))`;
    const marks = await tx<{ key: string }[]>`
      select key from platform_state where key in (${SEEDED_KEY}, ${DIGESTER_SEEDED_KEY})`;
    if (marks.length === 0) {
      const botId = await insertBot(tx, {
        name: BUTLER,
        instructions,
        defaultVersion: version,
      });
      for (const g of GRANTS) {
        await tx`
          insert into integrations (name, capabilities)
          values (${g.integration}, ${g.capabilities}::text[])
          on conflict (name) do nothing`;
        await tx`
          insert into bot_integration_grants (bot_id, integration, capabilities)
          values (${botId}, ${g.integration}, ${g.capabilities}::text[])`;
      }
      await tx`update bots set tool_grants = '{browser}' where id = ${botId}`;
      for (const t of BUTLER_TIMERS) await insertTimer(tx, botId, t);
      const ownerName = await displayNameOf(tx, FIRST_ADMIN_ID);
      await insertWatch(
        tx,
        botId,
        butlerWatch(ownerName ?? "the owner", o.watches),
      );
      await tx`
        insert into platform_state (key, value, updated_at)
        values (${SEEDED_KEY}, ${json({ at: iso(now()) })}::jsonb, ${iso(now())}::timestamptz)`;
      log.info("bots.seeded", { outcome: "created" });
      return "created";
    }
    if (!marks.some((m) => m.key === SEEDED_KEY)) return "absent";
    const rows = await tx<
      {
        id: string;
        instructions_default_version: string | null;
        instructions_edited: boolean;
        offered_instructions_version: string | null;
      }[]
    >`
      select id, instructions_default_version, instructions_edited, offered_instructions_version
      from bots where name = ${BUTLER} and user_id = ${FIRST_ADMIN_ID}
        -- Not a bot the owner made themself and gave this name.
        and instructions_default_version is not null for update`;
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

/** Phase 7: with `sandbox` on, butler's sandbox row and claim (a failure is logged; the claim is made again before a start). */
export async function seedSandboxClaim(
  sql: Sql,
  manager: SandboxManager,
): Promise<void> {
  const rows = await sql<{ id: string; tool_grants: string[] }[]>`
    select id, tool_grants from bots where name = ${BUTLER} and user_id = ${FIRST_ADMIN_ID}`;
  const bot = rows[0];
  if (bot) await claimForGrants(manager, bot.id, bot.tool_grants);
}
