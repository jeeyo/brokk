// The registry (Phase 11 step 5): publishing a bot, listing and reading
// published bots, installing a version as the user's own new bot, and
// updates.
//
// - Publishing shares the bot's instructions, timers, triggers and watches
//   (without the publisher's chats or name) and needs. A version is never changed; publishing
//   again makes the next number. Publishing the same content again is
//   refused (`conflict`, field `content`).
// - Installing makes the user's own bot. The installer grants each need or
//   not (nothing by default); a skill only with the shell. A trigger or watch whose
//   chats the installer leaves empty starts off; one that cannot be made
//   (its integration not granted `events`, or LINE triggers off) is left out
//   and named in the answer. A name the user already has becomes "Name 2".
// - An update is taken whole (decision 3): the instructions, every timer,
//   every trigger and every watch are replaced together, and every need the bot does not
//   hold yet must be granted with it, or nothing changes (`bad_input`, field
//   `grants`). Grants the bot already holds stay. A version from before
//   watches were shared leaves the bot's watches alone.
// - The publisher (or the admin) deprecates a version or unpublishes the
//   bot; the admin removes a bot or a version. Installed copies keep working
//   either way; an unpublished or removed bot offers no updates.

import * as bots from "../bots/store.js";
import { now } from "../clock.js";
import { addTurn } from "../runs/turns.js";
import {
  iso,
  isoOrNull,
  isUuid,
  json,
  num,
  type Q,
  type Sql,
} from "../runs/sql.js";
import { SANDBOX_GRANTS } from "../sandbox/state.js";
import * as sched from "../schedules/store.js";
import { ServiceError, type BotView } from "../services.js";
import { displayNameOf } from "../users/store.js";
import { watchAccess } from "../watches/access.js";
import * as watch from "../watches/store.js";
import { watchTimings } from "../watches/timing.js";
import {
  changedParts,
  contentOf,
  DESCRIPTION_MAX,
  freeName,
  newNeeds,
  needsOf,
  NOTES_MAX,
  sameContent,
  sameNeeds,
  slugOf,
  type RegistryContent,
  type RegistryNeeds,
  type RegistryTrigger,
  type RegistryWatch,
} from "./content.js";
import { watchBody, watchOf, type WatchPublisher } from "./watches.js";
import type {
  BotRegistryView,
  ChatChoice,
  InstallResult,
  PublishPreview,
  RegistryBotView,
  RegistryListItem,
  RegistryService,
  RegistryStatus,
  RegistryVersionView,
  UpdatePreview,
  Viewer,
} from "./types.js";

export interface RegistryDeps {
  sql: Sql;
  /** The bot's view, as GET /api/bots/{id} answers it. */
  botView: (botId: string) => Promise<BotView>;
  /** The tool grants this deployment accepts now (none with `sandbox` off). */
  toolGrantsAllowed: readonly string[];
  /** Makes the sandbox row and claim for a bot that now holds browser or shell. */
  claimForGrants?: (
    botId: string,
    toolGrants: readonly string[],
  ) => Promise<void>;
  triggerCollectSeconds: number;
  timeZone: string;
}

const CHAT_IDS_MAX = 50;
const CHATS_LISTED = 200;

interface RegistryBotRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  publisher_id: string | null;
  publisher_name: string | null;
  source_bot_id: string | null;
  status: RegistryStatus;
  installs: string;
}

interface VersionRow {
  id: string;
  registry_bot_id: string;
  number: number;
  notes: string;
  content: RegistryContent;
  deprecated: boolean;
  removed_at: string | null;
  published_at: string;
}

function id(v: string): string {
  if (!isUuid(v)) throw new ServiceError("not_found");
  return v.toLowerCase();
}

function only(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ServiceError("bad_input");
  const v = input as Record<string, unknown>;
  for (const k of Object.keys(v))
    if (!keys.includes(k)) throw new ServiceError("bad_input", k);
  return v;
}

function text(v: unknown, field: string, max: number, min = 0): string {
  if (typeof v !== "string") throw new ServiceError("bad_input", field);
  const s = v.trim();
  if (s.length < min || s.length > max)
    throw new ServiceError("bad_input", field);
  return s;
}

/** A body's `grants`: `{ integrations: { name: caps[] }, tools: [] }`. */
function grantsOf(v: unknown): RegistryNeeds {
  const g = only(v ?? {}, ["integrations", "tools"]);
  const integ = g["integrations"] ?? {};
  if (!integ || typeof integ !== "object" || Array.isArray(integ))
    throw new ServiceError("bad_input", "grants");
  const integrations: Record<string, string[]> = {};
  for (const [name, caps] of Object.entries(integ)) {
    if (!Array.isArray(caps) || caps.some((c) => typeof c !== "string"))
      throw new ServiceError("bad_input", "grants");
    if (caps.length > 0)
      integrations[name] = [...new Set(caps as string[])].sort();
  }
  const tools = g["tools"] ?? [];
  if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string"))
    throw new ServiceError("bad_input", "grants");
  return { integrations, tools: [...new Set(tools as string[])].sort() };
}

/** A body's `chats` or `watchChats`: one entry per trigger or watch, null or 1 to 50 chat ids. */
function chatsOf(v: unknown, field: string, most: number): (string[] | null)[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > most)
    throw new ServiceError("bad_input", field);
  return v.map((c) => {
    if (c === null) return null;
    if (
      !Array.isArray(c) ||
      c.length > CHAT_IDS_MAX ||
      c.some((x) => typeof x !== "string" || x.length < 1 || x.length > 200)
    )
      throw new ServiceError("bad_input", field);
    return c.length === 0 ? null : [...new Set(c as string[])];
  });
}

function versionView(r: VersionRow): RegistryVersionView {
  return {
    id: r.id,
    number: r.number,
    notes: r.notes,
    publishedAt: isoOrNull(r.published_at) as string,
    deprecated: r.deprecated,
    removed: r.removed_at !== null,
    content: r.content,
  };
}

export function createRegistryService(d: RegistryDeps): RegistryService {
  const sql = d.sql;

  const botRows = async (q: Q, where: { id?: string; all?: boolean }) =>
    q<RegistryBotRow[]>`
      select rb.id, rb.slug, rb.name, rb.description, rb.publisher_id,
        u.display_name as publisher_name, rb.source_bot_id, rb.status,
        (select count(*) from bots b where b.registry_bot_id = rb.id) as installs
      from registry_bots rb left join users u on u.id = rb.publisher_id
      where ${where.id ? q`rb.id = ${where.id}` : where.all ? q`true` : q`rb.status = 'listed'`}
      order by rb.name, rb.created_at`;

  const versionRows = async (q: Q, registryBotIds: readonly string[]) =>
    registryBotIds.length === 0
      ? []
      : q<VersionRow[]>`
          select * from registry_versions
          where registry_bot_id = any(${registryBotIds as string[]}::uuid[])
          order by registry_bot_id, number desc`;

  const canManage = (viewer: Viewer, r: { publisher_id: string | null }) =>
    viewer.role === "admin" || r.publisher_id === viewer.id;

  const visible = (viewer: Viewer, r: RegistryBotRow) =>
    r.status === "listed" || canManage(viewer, r);

  const listItem = (
    viewer: Viewer,
    r: RegistryBotRow,
    versions: readonly VersionRow[],
  ): RegistryListItem | undefined => {
    const shown = versions.filter(
      (v) => v.removed_at === null || viewer.role === "admin",
    );
    const newest = shown.find((v) => v.removed_at === null) ?? shown[0];
    if (!newest) return undefined;
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      publisher: r.publisher_name,
      mine: r.publisher_id === viewer.id,
      status: r.status,
      newest: {
        id: newest.id,
        number: newest.number,
        publishedAt: isoOrNull(newest.published_at) as string,
        deprecated: newest.deprecated,
        needs: newest.content.needs,
      },
      installs: num(r.installs),
    };
  };

  const get = async (viewer: Viewer, registryBotId: string, q: Q = sql) => {
    const [r] = await botRows(q, { id: id(registryBotId) });
    if (!r || !visible(viewer, r)) throw new ServiceError("not_found");
    const versions = await versionRows(q, [r.id]);
    const item = listItem(viewer, r, versions);
    if (!item) throw new ServiceError("not_found");
    return {
      ...item,
      versions: versions
        .filter((v) => v.removed_at === null || viewer.role === "admin")
        .map(versionView),
    } satisfies RegistryBotView;
  };

  /** A version row with its registry bot, as the viewer may see it. */
  const versionFor = async (q: Q, viewer: Viewer, versionId: string) => {
    const rows = await q<
      (VersionRow & { status: RegistryStatus; publisher_id: string | null })[]
    >`
      select v.*, rb.status, rb.publisher_id from registry_versions v
      join registry_bots rb on rb.id = v.registry_bot_id where v.id = ${id(versionId)}`;
    const v = rows[0];
    if (!v) throw new ServiceError("not_found");
    if (v.removed_at !== null && viewer.role !== "admin")
      throw new ServiceError("not_found");
    if (v.status !== "listed" && !canManage(viewer, v))
      throw new ServiceError("not_found");
    return v;
  };

  const ownerNameOf = async (q: Q, userId: string) =>
    (await displayNameOf(q, userId)) ?? "the owner";

  const publisherOf = async (
    q: Q,
    row: bots.BotRowRaw,
  ): Promise<WatchPublisher> => ({
    ownerName: await ownerNameOf(q, row.user_id),
    declaration: (name) => watchAccess()?.declaration(name),
  });

  /** The bot's current parts, as they would be published. */
  const currentContent = async (q: Q, row: bots.BotRowRaw) =>
    contentOf({
      instructions: row.instructions,
      grants: await bots.grants(q, row.id),
      toolGrants: row.tool_grants,
      timers: await sched.botTimers(q, row.id),
      triggers: await sched.botTriggers(q, row.id),
      watches: await watch.botWatches(q, row.id),
      publisher: await publisherOf(q, row),
    });

  /** The newest version a bot installed from the registry is offered, or undefined. */
  const offered = async (
    q: Q,
    row: bots.BotRowRaw,
    ignoreDismissed: boolean,
  ) => {
    if (!row.registry_bot_id) return undefined;
    const rows = await q<VersionRow[]>`
      select v.* from registry_versions v join registry_bots rb on rb.id = v.registry_bot_id
      where v.registry_bot_id = ${row.registry_bot_id} and rb.status = 'listed'
        and v.removed_at is null and not v.deprecated
        and v.number > ${row.registry_version ?? 0}
        and (${ignoreDismissed} or v.number > ${row.registry_dismissed ?? 0})
      order by v.number desc limit 1`;
    return rows[0];
  };

  /** Checks granted tools against the needs and the deployment. */
  const checkTools = (granted: readonly string[], asked: readonly string[]) => {
    for (const t of granted) {
      if (!asked.includes(t)) throw new ServiceError("bad_input", "grants");
      if (!(SANDBOX_GRANTS as readonly string[]).includes(t))
        throw new ServiceError("bad_input", "grants");
      if (!d.toolGrantsAllowed.includes(t))
        throw new ServiceError("sandbox_disabled");
    }
  };

  /**
   * Makes the version's timers and triggers on the bot. Answers the
   * triggers as installed (chats left out; `enabled` as made) and the
   * labels of those that could not be made.
   */
  const makeSchedules = async (
    tx: Q,
    botId: string,
    content: RegistryContent,
    chats: readonly (string[] | null)[],
  ) => {
    for (const t of content.timers) {
      await sched.insertTimer(
        tx,
        botId,
        sched.timerValues({
          label: t.label,
          schedule: t.schedule,
          instruction: t.instruction,
          enabled: t.enabled,
        }),
      );
    }
    const made: RegistryTrigger[] = [];
    const leftOut: string[] = [];
    for (const [i, t] of content.triggers.entries()) {
      const picked = chats[i] ?? null;
      const chatIds = t.needsChats ? picked : null;
      const enabled = t.enabled && !(t.needsChats && chatIds === null);
      const v = sched.triggerValues(
        {
          label: t.label,
          integration: t.integration,
          filter: { ...t.filter, chatIds },
          instruction: t.instruction,
          collectSeconds: t.collectSeconds,
          enabled,
        },
        d.triggerCollectSeconds,
      );
      try {
        await sched.checkTriggerIntegration(tx, botId, v.integration);
      } catch (err) {
        if (err instanceof ServiceError && err.code === "bad_input") {
          leftOut.push(t.label);
          continue;
        }
        throw err;
      }
      await sched.insertTrigger(tx, botId, v);
      made.push({ ...t, enabled });
    }
    return { triggers: made, leftOut };
  };

  /**
   * Makes the version's watches on the bot, for its owner. Answers as
   * `makeSchedules` does. `ownerNames`: the other names an earlier watch of
   * the same label had, which an update keeps.
   */
  const makeWatches = async (
    tx: Q,
    botId: string,
    userId: string,
    watches: readonly RegistryWatch[],
    chats: readonly (string[] | null)[],
    ownerNames: ReadonlyMap<string, string[]> = new Map(),
  ) => {
    const made: RegistryWatch[] = [];
    const leftOut: string[] = [];
    const ownerName = await ownerNameOf(tx, userId);
    const timings = await watchTimings(tx);
    for (const [i, w] of watches.entries()) {
      const body = watchBody(w, {
        ownerName,
        ownerNames: [],
        chatIds: w.needsChats ? (chats[i] ?? null) : null,
      });
      let v: watch.WatchValues;
      try {
        v = watch.watchValues(
          { ...body, ownerNames: ownerNames.get(body.label) ?? [] },
          d.timeZone,
          timings,
        );
      } catch (err) {
        // Watches are off here, or the integration is not run or has changed.
        if (err instanceof ServiceError && err.code === "bad_input") {
          leftOut.push(body.label);
          continue;
        }
        throw err;
      }
      if (!(await watch.mayWatch(tx, botId, v.source))) {
        leftOut.push(body.label);
        continue;
      }
      await watch.insertWatch(tx, botId, v);
      made.push({ ...w, everyMinutes: v.everyMinutes, enabled: v.enabled });
    }
    return { watches: made, leftOut };
  };

  /** Adds integration grants (keeping what the bot holds); a skill only with the shell. */
  const addGrants = async (
    tx: Q,
    botId: string,
    integrations: RegistryNeeds["integrations"],
  ) => {
    const held = await bots.grants(tx, botId);
    for (const [name, caps] of Object.entries(integrations)) {
      const have = held.find((g) => g.integration === name)?.capabilities ?? [];
      try {
        await bots.putGrant(tx, botId, name, {
          capabilities: [...new Set([...have, ...caps])],
        });
      } catch (err) {
        // An integration this deployment does not run, or a capability it does not offer.
        if (err instanceof ServiceError && err.code === "not_found")
          throw new ServiceError("bad_input", "grants");
        throw err;
      }
    }
  };

  const mark = async (tx: Q, botId: string, line: string) => {
    const conv = await tx<
      { id: string }[]
    >`select id from conversations where bot_id = ${botId}`;
    if (conv[0]) await addTurn(tx, conv[0].id, { role: "mark", text: line });
  };

  const setRegistry = (
    tx: Q,
    botId: string,
    registryBotId: string,
    number: number,
    content: RegistryContent,
  ) =>
    tx`update bots set registry_bot_id = ${registryBotId}, registry_version = ${number},
         registry_content = ${json(content)}::jsonb, registry_dismissed = null,
         updated_at = ${iso(now())}::timestamptz
       where id = ${botId}`;

  /** What the installed version asked for; with no record, nothing. */
  const installedNeeds = (row: { registry_content: RegistryContent | null }) =>
    row.registry_content?.needs ?? { integrations: {}, tools: [] };

  const ownBot = async (q: Q, botId: string) => {
    const row = await bots.botRow(q, id(botId));
    if (!row) throw new ServiceError("not_found");
    return row;
  };

  return {
    async list(viewer, all = false) {
      const rows = await botRows(sql, { all: all && viewer.role === "admin" });
      const versions = await versionRows(
        sql,
        rows.map((r) => r.id),
      );
      const out: RegistryListItem[] = [];
      for (const r of rows) {
        const item = listItem(
          viewer,
          r,
          versions.filter((v) => v.registry_bot_id === r.id),
        );
        if (item) out.push(item);
      }
      return out;
    },

    get: (viewer, registryBotId) => get(viewer, registryBotId),

    async chats(userId, integration) {
      const rows = await sql<
        { chat_id: string; chat_name: string | null; chat_kind: string }[]
      >`
        select chat_id, chat_name, chat_kind from (
          select distinct on (chat_id) chat_id, chat_name, chat_kind, seq from events
          where account = ${userId} and integration = ${integration}
          order by chat_id, seq desc
        ) t order by seq desc limit ${CHATS_LISTED}`;
      return rows.map((r): ChatChoice => ({
        id: r.chat_id,
        name: r.chat_name,
        kind: r.chat_kind,
      }));
    },

    async install(viewer, versionId, input) {
      const body = only(input, ["grants", "chats", "watchChats"]);
      const grants = grantsOf(body["grants"]);
      const out = await sql.begin(async (tx) => {
        const v = await versionFor(tx, viewer, versionId);
        const c = v.content;
        const chats = chatsOf(body["chats"], "chats", c.triggers.length);
        const watchChats = chatsOf(
          body["watchChats"],
          "watchChats",
          c.watches?.length ?? 0,
        );
        // Only what the version asks for, nothing more.
        for (const [name, caps] of Object.entries(grants.integrations)) {
          const asked = c.needs.integrations[name] ?? [];
          if (caps.some((x) => !asked.includes(x)))
            throw new ServiceError("bad_input", "grants");
        }
        checkTools(grants.tools, c.needs.tools);
        const [rb] = await tx<
          { name: string }[]
        >`select name from registry_bots where id = ${v.registry_bot_id}`;
        const taken = new Set(
          (
            await tx<
              { name: string }[]
            >`select name from bots where user_id = ${viewer.id}`
          ).map((r) => r.name),
        );
        const name = freeName(rb?.name ?? "Bot", taken);
        const botId = await bots.insertBot(tx, {
          name,
          instructions: c.instructions,
          userId: viewer.id,
        });
        if (grants.tools.length > 0)
          await tx`update bots set tool_grants = ${grants.tools}::text[] where id = ${botId}`;
        await addGrants(tx, botId, grants.integrations);
        const made = await makeSchedules(tx, botId, c, chats);
        const seen = await makeWatches(
          tx,
          botId,
          viewer.id,
          c.watches ?? [],
          watchChats,
        );
        await setRegistry(tx, botId, v.registry_bot_id, v.number, {
          ...c,
          triggers: made.triggers,
          ...(c.watches ? { watches: seen.watches } : {}),
        });
        await mark(
          tx,
          botId,
          `Installed from the registry: ${rb?.name ?? name}, version ${v.number}.`,
        );
        return {
          botId,
          tools: grants.tools,
          leftOut: [...made.leftOut, ...seen.leftOut],
        };
      });
      if (out.tools.length > 0) await d.claimForGrants?.(out.botId, out.tools);
      return { bot: await d.botView(out.botId), leftOut: out.leftOut };
    },

    async publishPreview(botId) {
      const row = await ownBot(sql, botId);
      const content = await currentContent(sql, row);
      const publisher = await publisherOf(sql, row);
      const watchesLeftOut = (await watch.botWatches(sql, row.id))
        .filter((w) => watchOf(w, publisher) === undefined)
        .map((w) => w.label);
      const [rb] = await sql<
        {
          id: string;
          name: string;
          description: string;
          status: RegistryStatus;
        }[]
      >`
        select id, name, description, status from registry_bots where source_bot_id = ${row.id}`;
      const newest = rb
        ? (
            await sql<VersionRow[]>`
            select * from registry_versions where registry_bot_id = ${rb.id}
            order by number desc limit 1`
          )[0]
        : undefined;
      return {
        registryBotId: rb?.id ?? null,
        status: rb?.status ?? null,
        number: (newest?.number ?? 0) + 1,
        name: rb?.name ?? row.name,
        description: rb?.description ?? "",
        content,
        watchesLeftOut,
        unchanged: newest !== undefined && sameContent(newest.content, content),
      } satisfies PublishPreview;
    },

    async publish(viewer, botId, input) {
      const body = only(input, ["name", "description", "notes"]);
      const registryBotId = await sql.begin(async (tx) => {
        const row = await ownBot(tx, botId);
        const content = await currentContent(tx, row);
        const [rb] = await tx<{ id: string; status: RegistryStatus }[]>`
          select id, status from registry_bots where source_bot_id = ${row.id} for update`;
        const at = iso(now());
        let rid: string;
        if (!rb) {
          if (body["name"] !== undefined && !bots.isBotName(body["name"]))
            throw new ServiceError("bad_input", "name");
          const name = (body["name"] as string | undefined) ?? row.name;
          const description = text(
            body["description"],
            "description",
            DESCRIPTION_MAX,
            1,
          );
          const notes =
            body["notes"] === undefined
              ? ""
              : text(body["notes"], "notes", NOTES_MAX);
          const base = slugOf(name);
          const used = new Set(
            (
              await tx<{ slug: string }[]>`
              select slug from registry_bots where slug = ${base} or slug like ${`${base}-%`}`
            ).map((r) => r.slug),
          );
          let slug = base;
          for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
          const made = await tx<{ id: string }[]>`
            insert into registry_bots (slug, name, description, publisher_id, source_bot_id, status, created_at, updated_at)
            values (${slug}, ${name}, ${description}, ${viewer.id}, ${row.id}, 'listed', ${at}::timestamptz, ${at}::timestamptz)
            returning id`;
          rid = (made[0] as { id: string }).id;
          await tx`
            insert into registry_versions (registry_bot_id, number, notes, content, published_at)
            values (${rid}, 1, ${notes}, ${json(content)}::jsonb, ${at}::timestamptz)`;
        } else {
          if (rb.status === "removed") throw new ServiceError("forbidden");
          if (body["name"] !== undefined)
            throw new ServiceError("bad_input", "name");
          const notes = text(body["notes"], "notes", NOTES_MAX, 1);
          const [newest] = await tx<VersionRow[]>`
            select * from registry_versions where registry_bot_id = ${rb.id} order by number desc limit 1`;
          if (newest && sameContent(newest.content, content))
            throw new ServiceError("conflict", "content");
          rid = rb.id;
          const number = (newest?.number ?? 0) + 1;
          const description =
            body["description"] === undefined
              ? undefined
              : text(body["description"], "description", DESCRIPTION_MAX, 1);
          await tx`
            insert into registry_versions (registry_bot_id, number, notes, content, published_at)
            values (${rid}, ${number}, ${notes}, ${json(content)}::jsonb, ${at}::timestamptz)`;
          // Publishing an update lists an unpublished bot again.
          await tx`
            update registry_bots set status = 'listed', updated_at = ${at}::timestamptz
              ${description !== undefined ? tx`, description = ${description}` : tx``}
            where id = ${rid}`;
        }
        return rid;
      });
      return get(viewer, registryBotId);
    },

    async updatePreview(botId) {
      const row = await ownBot(sql, botId);
      const v = await offered(sql, row, true);
      if (!v || row.registry_version === null)
        throw new ServiceError("conflict");
      const current = await currentContent(sql, row);
      const held = needsOf(await bots.grants(sql, row.id), row.tool_grants);
      const byLabel = new Map(
        (await sched.botTriggers(sql, row.id)).map((t) => [
          t.label,
          t.filter.chatIds,
        ]),
      );
      const watchChatIds = new Map(
        (await watch.botWatches(sql, row.id)).map((w) => [
          w.label,
          w.source.kind === "events" ? w.source.filter.chatIds : null,
        ]),
      );
      const filled = {
        ownerName: await ownerNameOf(sql, row.user_id),
        ownerNames: [],
        chatIds: null,
      };
      return {
        from: row.registry_version,
        to: versionView(v),
        current,
        changed: {
          ...(row.registry_content
            ? changedParts(row.registry_content, current)
            : {
                instructions: true,
                timers: true,
                triggers: true,
                watches: true,
              }),
          // A version without watches replaces none.
          ...(v.content.watches ? {} : { watches: false }),
        },
        newNeeds: newNeeds(v.content.needs, installedNeeds(row), held),
        chats: v.content.triggers.map((t) =>
          t.needsChats ? (byLabel.get(t.label) ?? null) : null,
        ),
        watchChats: (v.content.watches ?? []).map((w) =>
          w.needsChats
            ? (watchChatIds.get(watchBody(w, filled).label) ?? null)
            : null,
        ),
      } satisfies UpdatePreview;
    },

    async update(botId, input) {
      const body = only(input, ["version", "grants", "chats", "watchChats"]);
      const number = body["version"];
      if (typeof number !== "number" || !Number.isInteger(number))
        throw new ServiceError("bad_input", "version");
      const grants = grantsOf(body["grants"]);
      const out = await sql.begin(async (tx) => {
        const row = await ownBot(tx, botId);
        await tx`select id from bots where id = ${row.id} for update`;
        if (!row.registry_bot_id || row.registry_version === null)
          throw new ServiceError("conflict");
        const [v] = await tx<VersionRow[]>`
          select v.* from registry_versions v join registry_bots rb on rb.id = v.registry_bot_id
          where v.registry_bot_id = ${row.registry_bot_id} and v.number = ${number}
            and rb.status = 'listed' and v.removed_at is null`;
        if (!v || v.number <= row.registry_version)
          throw new ServiceError("conflict", "version");
        const c = v.content;
        const chats = chatsOf(body["chats"], "chats", c.triggers.length);
        const watchChats = chatsOf(
          body["watchChats"],
          "watchChats",
          c.watches?.length ?? 0,
        );
        // All or nothing: exactly the needs this version adds.
        const held = needsOf(await bots.grants(tx, row.id), row.tool_grants);
        const wanted = newNeeds(c.needs, installedNeeds(row), held);
        if (!sameNeeds(grants, wanted))
          throw new ServiceError("bad_input", "grants");
        checkTools(grants.tools, c.needs.tools);
        const tools = [
          ...new Set([...row.tool_grants, ...grants.tools]),
        ].sort();
        await tx`
          update bots set instructions = ${c.instructions}, tool_grants = ${tools}::text[],
            updated_at = ${iso(now())}::timestamptz
          where id = ${row.id}`;
        await addGrants(tx, row.id, grants.integrations);
        await tx`delete from timers where bot_id = ${row.id}`;
        await tx`delete from triggers where bot_id = ${row.id}`;
        const made = await makeSchedules(tx, row.id, c, chats);
        let seen: Awaited<ReturnType<typeof makeWatches>> | undefined;
        if (c.watches) {
          const before = await watch.botWatches(tx, row.id);
          await tx`delete from watches where bot_id = ${row.id}`;
          seen = await makeWatches(
            tx,
            row.id,
            row.user_id,
            c.watches,
            watchChats,
            new Map(before.map((w) => [w.label, w.owner_names])),
          );
        }
        await setRegistry(tx, row.id, row.registry_bot_id, v.number, {
          ...c,
          triggers: made.triggers,
          ...(seen ? { watches: seen.watches } : {}),
        });
        await mark(
          tx,
          row.id,
          `Updated from the registry to version ${v.number}.`,
        );
        return {
          botId: row.id,
          tools,
          newTools: grants.tools.length > 0,
          leftOut: [...made.leftOut, ...(seen?.leftOut ?? [])],
        };
      });
      if (out.newTools) await d.claimForGrants?.(out.botId, out.tools);
      return {
        bot: await d.botView(out.botId),
        leftOut: out.leftOut,
      } satisfies InstallResult;
    },

    async dismissUpdate(botId, input) {
      const body = only(input, ["version"]);
      const number = body["version"];
      if (typeof number !== "number" || !Number.isInteger(number) || number < 1)
        throw new ServiceError("bad_input", "version");
      const row = await ownBot(sql, botId);
      if (!row.registry_bot_id) throw new ServiceError("conflict");
      await sql`update bots set registry_dismissed = greatest(coalesce(registry_dismissed, 0), ${number})
        where id = ${row.id}`;
    },

    async setDeprecated(viewer, versionId, input) {
      const body = only(input, ["deprecated"]);
      if (typeof body["deprecated"] !== "boolean")
        throw new ServiceError("bad_input", "deprecated");
      const v = await versionFor(sql, viewer, versionId);
      if (!canManage(viewer, v)) throw new ServiceError("forbidden");
      const [row] = await sql<VersionRow[]>`
        update registry_versions set deprecated = ${body["deprecated"]} where id = ${v.id} returning *`;
      return versionView(row as VersionRow);
    },

    async unpublish(viewer, registryBotId) {
      const [r] = await botRows(sql, { id: id(registryBotId) });
      if (!r || !visible(viewer, r)) throw new ServiceError("not_found");
      if (!canManage(viewer, r)) throw new ServiceError("forbidden");
      await sql`update registry_bots set status = 'unpublished', updated_at = ${iso(now())}::timestamptz
        where id = ${r.id} and status = 'listed'`;
    },

    async removeBot(viewer, registryBotId) {
      if (viewer.role !== "admin") throw new ServiceError("forbidden");
      const rows =
        await sql`update registry_bots set status = 'removed', updated_at = ${iso(now())}::timestamptz
        where id = ${id(registryBotId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },

    async removeVersion(viewer, versionId) {
      if (viewer.role !== "admin") throw new ServiceError("forbidden");
      const rows =
        await sql`update registry_versions set removed_at = coalesce(removed_at, ${iso(now())}::timestamptz)
        where id = ${id(versionId)} returning id`;
      if (rows.length === 0) throw new ServiceError("not_found");
    },
  };
}

/** A bot's place in the registry, for its view. */
export async function botRegistry(
  q: Q,
  row: bots.BotRowRaw,
): Promise<BotRegistryView> {
  let installedFrom: BotRegistryView["installedFrom"] = null;
  if (row.registry_bot_id && row.registry_version !== null) {
    const [r] = await q<{ name: string; update_available: number | null }[]>`
      select rb.name, (
        select max(v.number) from registry_versions v
        where v.registry_bot_id = rb.id and rb.status = 'listed' and v.removed_at is null
          and not v.deprecated and v.number > ${row.registry_version}
          and v.number > ${row.registry_dismissed ?? 0}
      ) as update_available
      from registry_bots rb where rb.id = ${row.registry_bot_id}`;
    if (r)
      installedFrom = {
        registryBotId: row.registry_bot_id,
        name: r.name,
        version: row.registry_version,
        updateAvailable: r.update_available,
      };
  }
  const [p] = await q<
    { id: string; slug: string; status: RegistryStatus; newest: number }[]
  >`
    select rb.id, rb.slug, rb.status, (select max(number) from registry_versions v where v.registry_bot_id = rb.id) as newest
    from registry_bots rb where rb.source_bot_id = ${row.id}`;
  return {
    installedFrom,
    publishedAs: p
      ? {
          registryBotId: p.id,
          slug: p.slug,
          newest: p.newest,
          status: p.status,
        }
      : null,
  };
}
