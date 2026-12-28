// The registry's views and service (Phase 11 step 5), as the routes and the
// web UI see them.

// Types only, and nothing from ./content.js: the web app's type check reads
// this file, and content.js leads into the rest of brokk-core.
import type { RegistryContent, RegistryNeeds, RegistryStatus } from "@brokk/db";
import type { BotView } from "../services.js";

export type { RegistryContent, RegistryNeeds, RegistryStatus };

/** Which parts of a bot differ from the version installed. */
export interface ChangedParts {
  instructions: boolean;
  timers: boolean;
  triggers: boolean;
  watches: boolean;
}

/** One version of a published bot. */
export interface RegistryVersionView {
  id: string;
  number: number;
  notes: string;
  publishedAt: string;
  deprecated: boolean;
  /** Only the admin sees removed versions. */
  removed: boolean;
  content: RegistryContent;
}

/** A row of the registry list. */
export interface RegistryListItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  /** The publisher's display name; null once their account is gone. */
  publisher: string | null;
  /** The signed-in user published it. */
  mine: boolean;
  status: RegistryStatus;
  /** The newest version not removed. */
  newest: {
    id: string;
    number: number;
    publishedAt: string;
    deprecated: boolean;
    needs: RegistryNeeds;
  };
  /** How many bots were installed from it (any user's). */
  installs: number;
}

export interface RegistryBotView extends RegistryListItem {
  /** Newest first. */
  versions: RegistryVersionView[];
}

/** One of the user's recent chats of an integration, to fill a trigger's "which chats?". */
export interface ChatChoice {
  id: string;
  name: string | null;
  kind: string;
}

/** What "Publish" would share, before the publisher confirms. */
export interface PublishPreview {
  /** Null before the first publish. */
  registryBotId: string | null;
  status: RegistryStatus | null;
  /** The number publishing now would make. */
  number: number;
  name: string;
  description: string;
  content: RegistryContent;
  /** Watches (labels) that work only with the publisher's own ids: not shared. */
  watchesLeftOut: string[];
  /** The content is the same as the newest version's: nothing to publish. */
  unchanged: boolean;
}

/** The answer to an install or an update. */
export interface InstallResult {
  bot: BotView;
  /** Triggers and watches that could not be made (labels), e.g. LINE's while LINE triggers are off. */
  leftOut: string[];
}

/** What an update would do, for the update screen. */
export interface UpdatePreview {
  from: number;
  to: RegistryVersionView;
  /** The bot's parts now, as they would be published (no chats). */
  current: RegistryContent;
  /** Parts the user changed since installing: an update replaces them. */
  changed: ChangedParts;
  /** Needs of the new version the bot does not hold: every one must be ticked. */
  newNeeds: RegistryNeeds;
  /** For each trigger of the new version: the chats of the bot's trigger of the same label, or null. */
  chats: (string[] | null)[];
  /** The same for each watch of the new version. */
  watchChats: (string[] | null)[];
}

/** Body of an install: what the installer granted, and each trigger's and watch's chats. */
export interface InstallInput {
  grants: RegistryNeeds;
  /** One entry per trigger of the version, in order; null for none. */
  chats?: (string[] | null)[];
  /** One entry per watch of the version, in order; null for none. */
  watchChats?: (string[] | null)[];
}

/** Body of an update: the version, every new need, and each trigger's chats. */
export interface UpdateInput extends InstallInput {
  version: number;
}

export interface PublishInput {
  /** The listing's name; the bot's name when left out. Only on the first publish. */
  name?: string;
  description?: string;
  /** "What changed"; may be empty for version 1. */
  notes?: string;
}

/** Who is asking: the registry is shared, so some answers depend on it. */
export interface Viewer {
  id: string;
  role: "admin" | "user";
}

export interface RegistryService {
  list(viewer: Viewer, all?: boolean): Promise<RegistryListItem[]>;
  get(viewer: Viewer, registryBotId: string): Promise<RegistryBotView>;
  /** The user's recent chats of one integration (their own account). */
  chats(userId: string, integration: string): Promise<ChatChoice[]>;
  /** A version into the user's own new bot. */
  install(
    viewer: Viewer,
    versionId: string,
    input: unknown,
  ): Promise<InstallResult>;

  publishPreview(botId: string): Promise<PublishPreview>;
  publish(
    viewer: Viewer,
    botId: string,
    input: unknown,
  ): Promise<RegistryBotView>;
  updatePreview(botId: string): Promise<UpdatePreview>;
  /** Takes the version whole, with every new need; anything less is refused. */
  update(botId: string, input: unknown): Promise<InstallResult>;
  dismissUpdate(botId: string, input: unknown): Promise<void>;

  /** Publisher or admin. */
  setDeprecated(
    viewer: Viewer,
    versionId: string,
    input: unknown,
  ): Promise<RegistryVersionView>;
  /** Publisher or admin: gone from the list; installed copies keep working. */
  unpublish(viewer: Viewer, registryBotId: string): Promise<void>;
  /** Admin only. */
  removeBot(viewer: Viewer, registryBotId: string): Promise<void>;
  removeVersion(viewer: Viewer, versionId: string): Promise<void>;
}

/** On a bot's view: where it came from in the registry, and what it published. */
export interface BotRegistryView {
  installedFrom: {
    registryBotId: string;
    name: string;
    version: number;
    /** A newer listed version not dismissed, or null. */
    updateAvailable: number | null;
  } | null;
  publishedAs: {
    registryBotId: string;
    slug: string;
    newest: number;
    status: RegistryStatus;
  } | null;
}
