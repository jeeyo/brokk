// What brokk-freshrss, its fake and brokk-core share about FreshRSS
// (Phase 10 addendum): the declaration and the article limits. FreshRSS is
// read through its Google Reader API; brokk never writes to it.
import {
  INTERFACE_VERSION,
  type CapabilityDeclaration,
  type ReadDescription,
} from "./types.js";

export const FRESHRSS_INTEGRATION = "freshrss";

/** The one read brokk-freshrss answers itself: every feed the owner follows. */
export const SUBSCRIPTIONS = "subscriptions";

export const SUBSCRIPTIONS_READ: ReadDescription = {
  name: SUBSCRIPTIONS,
  input: {},
  output: "json",
};

/** What brokk-freshrss (and its fake) answer on GET /v1/capabilities. */
export const FRESHRSS_DECLARATION: CapabilityDeclaration = {
  integration: FRESHRSS_INTEGRATION,
  title: "FreshRSS",
  description:
    "New articles from the feeds you follow, for digests and alerts. Read only.",
  interfaceVersion: INTERFACE_VERSION,
  capabilities: ["events", "read"],
  reads: [SUBSCRIPTIONS_READ],
  actions: [],
  purge: false,
  login: "password",
};

/** The capabilities written to the `integrations` row by migration 0010. */
export const FRESHRSS_CAPABILITIES = ["events", "read"] as const;

/** The longest article text stored (characters). */
export const ARTICLE_TEXT_MAX = 100_000;

/** One feed of `subscriptions`. */
export interface FreshrssFeed {
  /** The Google Reader stream id, for example `feed/12`: an event's chat id. */
  id: string;
  title: string;
  /** The feed's own address. */
  url: string | null;
  /** The site's address. */
  siteUrl: string | null;
  categories: string[];
}
