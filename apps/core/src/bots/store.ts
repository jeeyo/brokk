// Bots (addendum, "Bots and the seed"). Names are 1 to 40 characters of
// letters, digits, `-` and `_`, unique. Deleting a bot deletes its timers,
// triggers, batches, conversations, requests, runs, feed posts, alerts and
// grants by cascade. Phase 7: its sandbox is stopped and its claim deleted
// first (create-services.ts); the `sandboxes` row keeps `bot_id` null until
// the claim is gone.

import type { RegistryContent } from "@brokk/db";
import { FIRST_ADMIN_ID } from "../users/store.js";
import { now } from "../clock.js";
import { createMarks } from "../schedules/store.js";
import { iso, json, type Q } from "../runs/sql.js";
import { ServiceError, type BotSettings, type GrantView } from "../services.js";

/**
 * A bot's name (Phase 9: any script, spaces): starts with a letter or digit;
 * then letters (with their marks, so Thai works), digits, single spaces,
 * `-`, `_` and `.`; at most 40 characters. No quotes: the name is quoted in
 * prompts.
 */
export const BOT_NAME =
  /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}_.-]| (?=[\p{L}\p{M}\p{N}_.-]))*$/u;
export const BOT_NAME_MAX = 40;

export function isBotName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length >= 1 &&
    v.length <= BOT_NAME_MAX &&
    v === v.normalize("NFC") &&
    BOT_NAME.test(v)
  );
}
export const BOT_INSTRUCTIONS_MAX = 20_000;
/** Tool grants whose phase is built: Phase 7's, accepted only when `sandbox` is on. */
export const BUILT_TOOL_GRANTS: readonly string[] = ["browser", "shell"];
const SETTING_KEYS = ["targetCalendar", "targetTaskList"] as const;

export interface BotRowRaw {
  id: string;
  user_id: string;
  name: string;
  instructions: string;
  instructions_default_version: string | null;
  instructions_edited: boolean;
  offered_instructions: string | null;
  offered_instructions_version: string | null;
  settings: Record<string, unknown>;
  tool_grants: string[];
  home_access: string[];
  muted: boolean;
  /** Phase 11 step 5: where it was installed from in the registry. */
  registry_bot_id: string | null;
  registry_version: number | null;
  registry_content: RegistryContent | null;
  registry_dismissed: number | null;
  created_at: string;
  updated_at: string;
}

export function checkName(v: unknown): string {
  const name = typeof v === "string" ? v.trim().normalize("NFC") : v;
  if (!isBotName(name)) throw new ServiceError("bad_input", "name");
  return name;
}

export function checkInstructions(v: unknown): string {
  if (typeof v !== "string" || v.length > BOT_INSTRUCTIONS_MAX)
    throw new ServiceError("bad_input", "instructions");
  return v;
}

export function checkSettings(v: unknown): BotSettings {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new ServiceError("bad_input", "settings");
  const out: BotSettings = {};
  for (const [k, val] of Object.entries(v)) {
    if (!(SETTING_KEYS as readonly string[]).includes(k))
      throw new ServiceError("bad_input", "settings");
    if (val !== null && (typeof val !== "string" || val.length > 200))
      throw new ServiceError("bad_input", "settings");
    out[k as (typeof SETTING_KEYS)[number]] = val as string | null;
  }
  return out;
}

/** `allowed`: the grants accepted now (none with `sandbox` off). */
export function checkToolGrants(
  v: unknown,
  allowed: readonly string[] = [],
): string[] {
  if (!Array.isArray(v)) throw new ServiceError("bad_input", "toolGrants");
  for (const g of v)
    if (
      !BUILT_TOOL_GRANTS.includes(g as string) ||
      !allowed.includes(g as string)
    )
      throw new ServiceError("bad_input", "toolGrants");
  return [...new Set(v as string[])];
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "23505";
}

export async function botRow(q: Q, id: string): Promise<BotRowRaw | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  const rows = await q<BotRowRaw[]>`select * from bots where id = ${id}`;
  return rows[0];
}

export async function insertBot(
  q: Q,
  b: {
    name: string;
    instructions: string;
    defaultVersion?: string | null;
    edited?: boolean;
    /** Phase 11: whose bot; the first admin for seeds and tests. */
    userId?: string;
  },
): Promise<string> {
  try {
    const at = iso(now());
    // Phase 9: the bot's one conversation is made with it.
    const rows = await q<{ id: string }[]>`
      with b as (
        insert into bots (user_id, name, instructions, instructions_default_version, instructions_edited, created_at, updated_at)
        values (${b.userId ?? FIRST_ADMIN_ID}, ${b.name}, ${b.instructions}, ${b.defaultVersion ?? null}, ${b.edited ?? false},
          ${at}::timestamptz, ${at}::timestamptz)
        returning id
      ), c as (
        insert into conversations (bot_id, created_at) select id, ${at}::timestamptz from b
      )
      select id from b`;
    return (rows[0] as { id: string }).id;
  } catch (err) {
    if (isUniqueViolation(err)) throw new ServiceError("conflict", "name");
    throw err;
  }
}

export async function updateBot(
  q: Q,
  id: string,
  c: {
    name?: string;
    instructions?: string;
    settings?: BotSettings;
    toolGrants?: string[];
  },
): Promise<void> {
  const cur = await botRow(q, id);
  if (!cur) throw new ServiceError("not_found");
  // The shell stays while the bot holds an integration that needs it.
  if (
    c.toolGrants &&
    cur.tool_grants.includes("shell") &&
    !c.toolGrants.includes("shell")
  ) {
    const using = await q<{ integration: string }[]>`
      select g.integration from bot_integration_grants g
      join integrations i on i.name = g.integration
      where g.bot_id = ${id} and i.requires_sandbox
      order by g.integration limit 1`;
    if (using[0])
      throw new ServiceError("sandbox_in_use", using[0].integration);
  }
  const instructionsChanged =
    c.instructions !== undefined && c.instructions !== cur.instructions;
  try {
    await q`
      update bots set
        name = ${c.name ?? cur.name},
        instructions = ${c.instructions ?? cur.instructions},
        instructions_edited = ${instructionsChanged ? true : cur.instructions_edited},
        settings = ${json(c.settings ? { ...cur.settings, ...c.settings } : cur.settings)}::jsonb,
        tool_grants = ${c.toolGrants ?? cur.tool_grants}::text[],
        updated_at = ${iso(now())}::timestamptz
      where id = ${id}`;
  } catch (err) {
    if (isUniqueViolation(err)) throw new ServiceError("conflict", "name");
    throw err;
  }
}

/**
 * Mutes or unmutes a bot. `updated_at` stays: it is the version that cards
 * waiting for an answer were made against, and muting changes nothing they
 * show.
 */
export async function setMuted(
  q: Q,
  id: string,
  muted: boolean,
): Promise<void> {
  const rows =
    await q`update bots set muted = ${muted} where id = ${id} returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

export async function deleteBot(q: Q, id: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ServiceError("not_found");
  const rows = await q`delete from bots where id = ${id} returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

/** Copies the offered instructions in, sets instructions_edited false, clears the offer. */
export async function applyDefault(q: Q, id: string): Promise<void> {
  const cur = await botRow(q, id);
  if (!cur) throw new ServiceError("not_found");
  if (cur.offered_instructions === null) throw new ServiceError("conflict");
  await q`
    update bots set instructions = offered_instructions,
      instructions_default_version = offered_instructions_version,
      instructions_edited = false, offered_instructions = null, offered_instructions_version = null,
      updated_at = ${iso(now())}::timestamptz
    where id = ${id}`;
}

export async function grants(q: Q, botId: string): Promise<GrantView[]> {
  const rows = await q<{ integration: string; capabilities: string[] }[]>`
    select integration, capabilities from bot_integration_grants where bot_id = ${botId} order by integration`;
  return rows.map((r) => ({
    integration: r.integration,
    capabilities: r.capabilities,
  }));
}

/** Sets a grant. A new `events` grant creates a coverage mark on each of the bot's timers. */
export async function putGrant(
  q: Q,
  botId: string,
  integration: string,
  input: unknown,
): Promise<GrantView> {
  const bot = await botRow(q, botId);
  if (!bot) throw new ServiceError("not_found");
  const integ = await q<
    { capabilities: string[]; requires_sandbox: boolean }[]
  >`
    select capabilities, requires_sandbox from integrations where name = ${integration}`;
  if (!integ[0]) throw new ServiceError("not_found");
  const caps = (input as { capabilities?: unknown } | null)?.capabilities;
  const offered = integ[0].capabilities;
  if (
    !Array.isArray(caps) ||
    caps.some((c) => typeof c !== "string" || !offered.includes(c))
  ) {
    throw new ServiceError("bad_input", "capabilities");
  }
  const list = [...new Set(caps as string[])].sort();
  // A skill runs in the bot's sandbox: only with the shell.
  if (
    list.length > 0 &&
    integ[0].requires_sandbox &&
    !bot.tool_grants.includes("shell")
  )
    throw new ServiceError("needs_shell", integration);
  const before = await q<{ capabilities: string[] }[]>`
    select capabilities from bot_integration_grants where bot_id = ${botId} and integration = ${integration}`;
  if (list.length === 0) {
    await q`delete from bot_integration_grants where bot_id = ${botId} and integration = ${integration}`;
  } else {
    await q`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${botId}, ${integration}, ${list}::text[])
      on conflict (bot_id, integration) do update set capabilities = excluded.capabilities`;
  }
  const hadEvents = before[0]?.capabilities.includes("events") ?? false;
  if (!hadEvents && list.includes("events")) {
    const timers = await q<
      { id: string }[]
    >`select id from timers where bot_id = ${botId}`;
    for (const t of timers) await createMarks(q, t.id, [integration]);
  }
  return { integration, capabilities: list };
}

export async function removeGrant(
  q: Q,
  botId: string,
  integration: string,
): Promise<void> {
  const rows = await q`
    delete from bot_integration_grants where bot_id = ${botId} and integration = ${integration} returning bot_id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

export function settingsOf(r: BotRowRaw): BotSettings {
  const out: BotSettings = {};
  for (const k of SETTING_KEYS)
    if (k in r.settings) out[k] = (r.settings[k] as string | null) ?? null;
  return out;
}
