// The memory tools (Phase 4 addendum, "Tools"): memory_search, memory_read
// and memory_write for every origin, shared_page_request for owner
// conversations only. Registered by tools/index.ts. Each makes origin.ts's
// check first, then the work. Results are quoted by the tool server with
// `kind` set to the tool name.
//
// No tool deletes a page; deleting is the owner's, on the Memory page.

import {
  MEMORY_LINKS_MAX,
  MEMORY_SOURCES_MAX,
  MEMORY_TITLE_MAX,
} from "@brokk/db";
import { updatedDay } from "../memory/index.js";
import {
  botUserId,
  canRead,
  cleanText,
  cleanTitle,
  isMarked,
  linkTitles,
  pageById,
  readableByTitle,
  readablePage,
  resolveLinkTitles,
  runReadChat,
  sharedTitleTaken,
  writePrivatePage,
  type PageRow,
} from "../memory/pages.js";
import {
  cleanQuery,
  QUERY_MAX,
  QUERY_MIN,
  searchPages,
} from "../memory/search.js";
import { createRequest } from "../requests/store.js";
import type { RunsContext } from "../runs/context.js";
import { originAllows } from "../runs/origin.js";
import { isUuid, type Q } from "../runs/sql.js";
import type { RunOrigin } from "../services.js";
import { CARD_SHOWN } from "./request-tools.js";
import { ToolError, type ToolCall, type ToolDef } from "./types.js";

const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MAX = 20;

function originFirst(name: string, call: ToolCall): RunOrigin {
  if (!originAllows(call.run.mode, name)) throw new ToolError("origin_refused");
  return call.run.mode as RunOrigin;
}

const uuidSchema = {
  type: "string",
  pattern:
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
};

function pageMaxChars(call: ToolCall): number {
  return call.ctx.config.memoryPageMaxChars;
}

function fromChat(p: Pick<PageRow, "written_by" | "run_read_chat">) {
  return isMarked(p) ? { fromChat: true } : {};
}

async function botName(q: Q, botId: string): Promise<string | null> {
  const rows = await q<
    { name: string }[]
  >`select name from bots where id = ${botId}`;
  return rows[0]?.name ?? null;
}

export const memorySearch: ToolDef = {
  name: "memory_search",
  description:
    "Search your memory pages and the shared pages for a word or phrase (Thai works). Returns titles and short snippets; read a whole page with memory_read.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: QUERY_MIN, maxLength: QUERY_MAX },
      scope: { type: "string", enum: ["all", "private", "shared"] },
      limit: { type: "integer", minimum: 1, maximum: SEARCH_LIMIT_MAX },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async run(args, call) {
    originFirst("memory_search", call);
    const query = cleanQuery(args["query"]);
    if (query === undefined) throw new ToolError("bad_input", "query");
    const scope = args["scope"] ?? "all";
    if (scope !== "all" && scope !== "private" && scope !== "shared")
      throw new ToolError("bad_input", "scope");
    const limit = args["limit"] ?? SEARCH_LIMIT_DEFAULT;
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > SEARCH_LIMIT_MAX
    )
      throw new ToolError("bad_input", "limit");
    const hits = await searchPages(call.q, {
      botId: call.run.botId,
      scope,
      query,
      limit,
      minSimilarity: call.ctx.config.memorySearchMinSimilarity,
    });
    const tz = call.ctx.config.timeZone;
    return {
      items: hits.map((h) => ({
        pageId: h.id,
        title: h.title,
        scope: h.scope,
        snippet: h.snippet,
        updated: updatedDay(new Date(h.updatedAt), tz),
        ...(h.writtenBy === "run" && h.runReadChat ? { fromChat: true } : {}),
      })),
    };
  },
};

export const memoryRead: ToolDef = {
  name: "memory_read",
  description:
    "Read one memory page, yours or a shared one, by pageId or by title. Give exactly one of the two.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: uuidSchema,
      title: { type: "string", minLength: 1, maxLength: MEMORY_TITLE_MAX },
    },
    additionalProperties: false,
  },
  async run(args, call) {
    originFirst("memory_read", call);
    const { run, q } = call;
    const hasId = args["pageId"] !== undefined && args["pageId"] !== null;
    const hasTitle = args["title"] !== undefined && args["title"] !== null;
    if (hasId === hasTitle) throw new ToolError("bad_input", "pageId");
    let page: PageRow | undefined;
    if (hasId) {
      if (!isUuid(args["pageId"])) throw new ToolError("bad_input", "pageId");
      page = await readablePage(q, run.botId, args["pageId"]);
    } else {
      const title = args["title"];
      if (
        typeof title !== "string" ||
        title.length < 1 ||
        title.length > MEMORY_TITLE_MAX
      )
        throw new ToolError("bad_input", "title");
      page = await readableByTitle(q, run.botId, title);
    }
    if (!page) throw new ToolError("not_found");
    const userId = await botUserId(q, run.botId);
    const links = await linkTitles(q, page.links, (p) =>
      canRead(run.botId, userId, p),
    );
    const writer =
      page.scope === "shared"
        ? page.writer_name
        : await botName(q, page.bot_id as string);
    return {
      items: [
        {
          pageId: page.id,
          title: page.title,
          scope: page.scope,
          text: page.body,
          links: links.map((l) => ({ pageId: l.id, title: l.title })),
          writer,
          source: {
            runId: page.source_run_id,
            runOrigin: page.run_origin,
            messageCount: page.source_event_seqs.length,
          },
          updated: updatedDay(
            new Date(page.updated_at),
            call.ctx.config.timeZone,
          ),
          ...fromChat(page),
        },
      ],
    };
  },
};

export const memoryWrite: ToolDef = {
  name: "memory_write",
  description:
    "Write one of your private memory pages. A page with the same title (or the given pageId) is replaced; otherwise a new page is made. On page_changed someone else changed the page meanwhile: read it again, then write. Give the ids of the messages you took it from.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: MEMORY_TITLE_MAX },
      text: { type: "string", minLength: 1, maxLength: 20_000 },
      pageId: uuidSchema,
      links: {
        type: "array",
        items: { type: "string", minLength: 1, maxLength: MEMORY_TITLE_MAX },
        maxItems: MEMORY_LINKS_MAX,
        description:
          "Titles of other pages this page links to. A title with no page yet is left out (the result names it); write that page, then this one again to link it.",
      },
      sourceMessageIds: {
        type: "array",
        items: { type: "string" },
        maxItems: MEMORY_SOURCES_MAX,
      },
    },
    required: ["title", "text"],
    additionalProperties: false,
  },
  async run(args, call) {
    const origin = originFirst("memory_write", call);
    const out = await writePrivatePage(call.q, {
      botId: call.run.botId,
      runId: call.run.runId,
      origin,
      title: args["title"],
      text: args["text"],
      pageId: args["pageId"],
      links: args["links"],
      sourceMessageIds: args["sourceMessageIds"],
      pageMaxChars: pageMaxChars(call),
      pagesPerBot: call.ctx.config.memoryPagesPerBot,
    });
    return { items: [out] };
  },
};

/** A shared page's values as a request stores them in `before` and `after`. */
function values(
  title: string,
  text: string,
  links: { id: string; title: string }[],
  writerName: string | null,
) {
  return { title, text, links, writerName };
}

export const sharedPageRequest: ToolDef = {
  name: "shared_page_request",
  description:
    "Ask the owner to create, change or delete a shared memory page, which every bot can read. Only the bot that wrote a shared page may change it. Nothing changes until the owner confirms the card.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["create", "edit", "delete"] },
      pageId: uuidSchema,
      title: { type: "string", minLength: 1, maxLength: MEMORY_TITLE_MAX },
      text: { type: "string", minLength: 1, maxLength: 20_000 },
      links: {
        type: "array",
        items: { type: "string", minLength: 1, maxLength: MEMORY_TITLE_MAX },
        maxItems: MEMORY_LINKS_MAX,
        description: "Titles of shared pages this page links to",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  async run(args, call) {
    originFirst("shared_page_request", call);
    const { run, ctx, q } = call;
    const action = args["action"];
    if (action !== "create" && action !== "edit" && action !== "delete")
      throw new ToolError("bad_input", "action");
    const readChat = await runReadChat(q, run.runId);
    const name = await botName(q, run.botId);
    const userId = await botUserId(q, run.botId);
    let target: PageRow | undefined;
    let before: Record<string, unknown> | null = null;
    let after: Record<string, unknown> | null = null;

    if (action !== "create") {
      if (!isUuid(args["pageId"])) throw new ToolError("bad_input", "pageId");
      target = await pageById(q, args["pageId"]);
      if (!target || target.scope !== "shared" || target.user_id !== userId)
        throw new ToolError("not_found");
      if (target.writer_bot_id !== run.botId) throw new ToolError("not_writer");
      const current = await linkTitles(
        q,
        target.links,
        (p) => p.scope === "shared" && p.user_id === userId,
      );
      before = values(target.title, target.body, current, target.writer_name);
    }

    if (action === "create" || action === "edit") {
      const title =
        args["title"] === undefined && target
          ? target.title
          : cleanTitle(args["title"]);
      if (title === undefined) throw new ToolError("bad_input", "title");
      const text =
        args["text"] === undefined && target
          ? target.body
          : cleanText(args["text"], pageMaxChars(call));
      if (text === undefined) throw new ToolError("bad_input", "text");
      const links =
        args["links"] === undefined && target
          ? ((before?.["links"] as { id: string; title: string }[]) ?? [])
          : await resolveLinkTitles(q, run.botId, "shared", args["links"]);
      if (target && links.some((l) => l.id === target.id))
        throw new ToolError("bad_input", "links");
      if (await sharedTitleTaken(q, userId, title, target?.id ?? null))
        throw new ToolError("title_taken");
      after = { ...values(title, text, links, name), runReadChat: readChat };
    } else {
      // A delete keeps where it was asked from with the page's values.
      before = { ...(before ?? {}), runReadChat: readChat };
    }

    const requestId = await createRequest(
      q,
      {
        subject: "shared_page",
        action,
        botId: run.botId,
        runId: run.runId,
        conversationId: run.conversationId,
        relayConversationId: null,
        targetId: target?.id ?? null,
        targetVersion: target?.updated_at ?? null,
        before,
        after,
      },
      ctx.config.requestExpiryDays,
      ctx.bus,
    );
    return { items: [{ requestId, state: "proposed" }], note: CARD_SHOWN };
  },
};

export function memoryTools(
  _ctx: Pick<RunsContext, "integrations">,
): ToolDef[] {
  return [memorySearch, memoryRead, memoryWrite, sharedPageRequest];
}
