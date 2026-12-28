// Phase 11 step 5: the registry of published bots. The shapes are
// brokk-core's own (apps/core/src/bot-registry/types.ts, re-exported from
// api-types.ts).

import type {
  ApiChatChoice,
  ApiInstallResult,
  ApiPublishPreview,
  ApiRegistryBot,
  ApiRegistryItem,
  ApiRegistryNeeds,
  ApiRegistryVersion,
  ApiUpdatePreview,
} from "../../../core/src/http/api-types";
import { query, type JsonCall } from "./phase3";

export interface PublishInput {
  /** Only on the first publish; the bot's name when left out. */
  name?: string;
  description?: string;
  notes?: string;
}

export interface RegistryApi {
  registry(all?: boolean): Promise<ApiRegistryItem[]>;
  registryBot(id: string): Promise<ApiRegistryBot>;
  /** The user's recent chats of one integration, to fill a trigger's or watch's chats. */
  registryChats(integration: string): Promise<ApiChatChoice[]>;
  install(
    versionId: string,
    grants: ApiRegistryNeeds,
    chats: (string[] | null)[],
    watchChats: (string[] | null)[],
  ): Promise<ApiInstallResult>;
  publishPreview(botId: string): Promise<ApiPublishPreview>;
  publish(botId: string, input: PublishInput): Promise<ApiRegistryBot>;
  updatePreview(botId: string): Promise<ApiUpdatePreview>;
  /** Whole or nothing: `grants` must be every new need. */
  update(
    botId: string,
    version: number,
    grants: ApiRegistryNeeds,
    chats: (string[] | null)[],
    watchChats: (string[] | null)[],
  ): Promise<ApiInstallResult>;
  dismissUpdate(botId: string, version: number): Promise<void>;
  setDeprecated(
    versionId: string,
    deprecated: boolean,
  ): Promise<ApiRegistryVersion>;
  unpublish(registryBotId: string): Promise<void>;
  removeRegistryBot(registryBotId: string): Promise<void>;
  removeRegistryVersion(versionId: string): Promise<void>;
}

const id = (v: string) => encodeURIComponent(v);

export function registryApi(json: JsonCall): RegistryApi {
  return {
    registry: (all) =>
      json("GET", `/api/registry${query({ all: all ? true : undefined })}`),
    registryBot: (r) => json("GET", `/api/registry/bots/${id(r)}`),
    registryChats: (integration) =>
      json("GET", `/api/registry/chats${query({ integration })}`),
    install: (v, grants, chats, watchChats) =>
      json("POST", `/api/registry/versions/${id(v)}/install`, {
        grants,
        chats,
        watchChats,
      }),
    publishPreview: (b) => json("GET", `/api/bots/${id(b)}/publish`),
    publish: (b, input) => json("POST", `/api/bots/${id(b)}/publish`, input),
    updatePreview: (b) => json("GET", `/api/bots/${id(b)}/update`),
    update: (b, version, grants, chats, watchChats) =>
      json("POST", `/api/bots/${id(b)}/update`, {
        version,
        grants,
        chats,
        watchChats,
      }),
    dismissUpdate: (b, version) =>
      json("POST", `/api/bots/${id(b)}/update/dismiss`, { version }),
    setDeprecated: (v, deprecated) =>
      json("PATCH", `/api/registry/versions/${id(v)}`, { deprecated }),
    unpublish: (r) => json("POST", `/api/registry/bots/${id(r)}/unpublish`),
    removeRegistryBot: (r) => json("DELETE", `/api/registry/bots/${id(r)}`),
    removeRegistryVersion: (v) =>
      json("DELETE", `/api/registry/versions/${id(v)}`),
  };
}

/** Needs as lines a person reads: "FreshRSS: events, read". */
export function needLines(
  needs: ApiRegistryNeeds,
  titles: Record<string, string> = {},
): string[] {
  const lines = Object.entries(needs.integrations).map(
    ([name, caps]) => `${titles[name] ?? name}: ${caps.join(", ")}`,
  );
  for (const t of needs.tools)
    lines.push(
      t === "shell"
        ? "Shell (sandbox)"
        : t === "browser"
          ? "Browser (sandbox)"
          : t,
    );
  return lines;
}

/** No needs at all. */
export function noNeeds(n: ApiRegistryNeeds): boolean {
  return Object.keys(n.integrations).length === 0 && n.tools.length === 0;
}

/** One tickable need: an integration capability or a tool. */
export interface NeedItem {
  key: string;
  integration?: string;
  capability?: string;
  tool?: string;
}

export function needItems(needs: ApiRegistryNeeds): NeedItem[] {
  const out: NeedItem[] = [];
  for (const [integration, caps] of Object.entries(needs.integrations))
    for (const capability of caps)
      out.push({
        key: `i:${integration}:${capability}`,
        integration,
        capability,
      });
  for (const tool of needs.tools) out.push({ key: `t:${tool}`, tool });
  return out;
}

/** The needs whose items are ticked. */
export function tickedNeeds(
  items: readonly NeedItem[],
  ticked: ReadonlySet<string>,
): ApiRegistryNeeds {
  const integrations: Record<string, string[]> = {};
  const tools: string[] = [];
  for (const it of items) {
    if (!ticked.has(it.key)) continue;
    if (it.tool) tools.push(it.tool);
    else if (it.integration && it.capability)
      (integrations[it.integration] ??= []).push(it.capability);
  }
  return { integrations, tools };
}
