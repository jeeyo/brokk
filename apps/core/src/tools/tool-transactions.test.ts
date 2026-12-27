// Every tool that calls an integration runs outside a database transaction:
// a held transaction must not wait on the pool — with parallel tool calls it
// would hold every connection while waiting for one of them (see
// tools.db.test.ts). A tool that runs in a transaction uses only its own
// `q`, never the pool.

import { describe, expect, it } from "vitest";
import { allTools } from "./index.js";

const HTTP_TOOLS = [
  "read_line_chats_active",
  "read_line_messages_in_chat",
  "read_line_messages_in_window",
  "read_caldav_list_collections",
  "read_caldav_events_between",
  "read_caldav_busy_on_day",
  "read_caldav_open_tasks",
  "read_caldav_get_item",
  "read_freshrss_subscriptions",
  "view_image",
  "propose_action",
] as const;

describe("tool transactions", () => {
  const byName = new Map(
    allTools({ integrations: () => ["line", "caldav", "freshrss"] }).map(
      (t) => [t.name, t],
    ),
  );

  it("offers every tool", () => {
    for (const name of HTTP_TOOLS) expect(byName.has(name)).toBe(true);
  });

  it("runs every integration-calling tool outside a transaction", () => {
    for (const name of HTTP_TOOLS)
      expect(byName.get(name)?.outsideTransaction).toBe(true);
  });
});
