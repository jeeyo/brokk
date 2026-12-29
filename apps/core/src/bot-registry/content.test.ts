// What a published version holds, and the comparisons an update needs.

import { describe, expect, it } from "vitest";
import type { TimerRow, TriggerRow } from "../schedules/store.js";
import { CALDAV_DECLARATION } from "@brokk/integration-api";
import type { WatchRow } from "../watches/store.js";
import {
  changedParts,
  contentOf,
  freeName,
  missingNeeds,
  needsOf,
  newNeeds,
  sameContent,
  sameNeeds,
  slugOf,
} from "./content.js";
import { watchBody } from "./watches.js";

const at = "2026-12-01T00:00:00.000Z";

const timer = (over: Partial<TimerRow> = {}): TimerRow => ({
  id: "t1",
  bot_id: "b1",
  label: "Morning",
  schedule: { times: ["07:00"], days: null },
  instruction: "Sum up the night.",
  enabled: true,
  paused_at: null,
  failure_streak: 0,
  last_due_at: null,
  retry_at: null,
  retry_count: 0,
  created_at: at,
  updated_at: at,
  ...over,
});

const trigger = (over: Partial<TriggerRow> = {}): TriggerRow => ({
  id: "g1",
  bot_id: "b1",
  label: "Badminton",
  integration: "freshrss",
  filter: {
    chatKind: "group",
    chatIds: ["feed/42"],
    excludeChatIds: ["feed/7"],
    fromOwner: false,
    mentionsOwner: null,
    kinds: null,
  },
  instruction: "Post new articles.",
  collect_seconds: 300,
  enabled: true,
  paused_at: null,
  failure_streak: 0,
  scan_seq: 0,
  created_at: at,
  updated_at: at,
  ...over,
});

const bot = {
  instructions: "Be brief.",
  grants: [
    { integration: "freshrss", capabilities: ["read", "events"] },
    { integration: "activity-analysis", capabilities: ["use"] },
  ],
  toolGrants: ["shell"],
  timers: [timer()],
  triggers: [trigger()],
  watches: [] as WatchRow[],
  publisher: {
    ownerName: "Al",
    declaration: (n: string) =>
      n === "caldav" ? CALDAV_DECLARATION : undefined,
  },
};

const watch = (over: Partial<WatchRow> = {}): WatchRow => ({
  id: "w1",
  bot_id: "b1",
  label: "Needs Al",
  source: {
    kind: "events",
    integration: "line",
    filter: {
      chatKind: null,
      chatIds: ["chat-42"],
      excludeChatIds: ["chat-7"],
      fromOwner: null,
      mentionsOwner: null,
      kinds: null,
    },
  },
  choices: ["asks al a question", "also invites Ally", "ถามสมชายเรื่องงาน"],
  owner_names: ["สมชาย"],
  sensitivity: "normal",
  instruction: "Tell the owner.",
  every_minutes: 15,
  hours: { from: "07:00", to: "23:00" },
  max_wakes_per_day: 12,
  enabled: true,
  paused_at: null,
  failure_streak: 0,
  scan_seq: 0,
  last_checked_at: null,
  created_at: at,
  updated_at: at,
  ...over,
});

describe("contentOf", () => {
  it("never carries the publisher's chats; a trigger that listed chats asks for them", () => {
    const c = contentOf(bot);
    expect(c.triggers[0]?.filter.chatIds).toBeNull();
    expect(c.triggers[0]?.filter.excludeChatIds).toBeNull();
    expect(c.triggers[0]?.needsChats).toBe(true);
    expect(JSON.stringify(c)).not.toContain("feed/42");
    expect(JSON.stringify(c)).not.toContain("feed/7");
  });

  it("does not ask for chats when the trigger listed none", () => {
    const c = contentOf({
      ...bot,
      triggers: [
        trigger({
          filter: { ...trigger().filter, chatIds: null, excludeChatIds: null },
        }),
      ],
    });
    expect(c.triggers[0]?.needsChats).toBe(false);
  });

  it("turns grants into sorted needs", () => {
    expect(contentOf(bot).needs).toEqual({
      integrations: {
        "activity-analysis": ["use"],
        freshrss: ["events", "read"],
      },
      tools: ["shell"],
    });
  });
});

describe("a published watch", () => {
  const shared = (w: WatchRow) =>
    contentOf({ ...bot, watches: [w] }).watches?.[0];
  const owner = { ownerNames: [], chatIds: null };

  it("carries neither the publisher's names nor their chats", () => {
    const w = shared(watch());
    expect(w).toMatchObject({ label: "Needs {owner}", needsChats: true });
    // Part of another Latin word is not the name; Thai has no spaces.
    expect(w?.choices).toEqual([
      "asks {owner} a question",
      "also invites Ally",
      "ถาม{owner}เรื่องงาน",
    ]);
    const text = JSON.stringify(w);
    for (const own of ["chat-42", "chat-7", "สมชาย"])
      expect(text).not.toContain(own);
  });

  it("keeps a read's dates and drops the publisher's calendar", () => {
    const w = shared(
      watch({
        source: {
          kind: "read",
          integration: "caldav",
          read: "events_between",
          input: { from: "today", to: "today+7d", collection: "al/private" },
        },
      }),
    );
    expect(w?.source).toEqual({
      kind: "read",
      integration: "caldav",
      read: "events_between",
      input: { from: "today", to: "today+7d" },
    });
  });

  it("leaves out a watch that works only with the publisher's own id", () => {
    expect(
      shared(
        watch({
          source: {
            kind: "read",
            integration: "caldav",
            read: "get_item",
            input: { itemRef: "al/private/1.ics" },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("names the installer, and is off until they pick the chats it asks for", () => {
    const w = shared(watch());
    if (!w) throw new Error("not shared");
    // `$&` would be special in a replacement string.
    expect(watchBody(w, { ...owner, ownerName: "Bee $&" })).toMatchObject({
      label: "Needs Bee $&",
      choices: [
        "asks Bee $& a question",
        "also invites Ally",
        "ถามBee $&เรื่องงาน",
      ],
      enabled: false,
    });
    expect(
      watchBody(w, { ...owner, ownerName: "Bee", chatIds: ["mine"] }).enabled,
    ).toBe(true);
    const long = watchBody(w, { ...owner, ownerName: "B".repeat(40) });
    expect(long.choices[0]).toBe("asks the owner a question");
  });

  it("is unchanged under another name, and differs from a version without watches", () => {
    const published = contentOf({ ...bot, watches: [watch()] });
    const installed = contentOf({
      ...bot,
      publisher: { ...bot.publisher, ownerName: "Bee" },
      watches: [
        watch({
          label: "Needs Bee",
          choices: [
            "asks Bee a question",
            "also invites Ally",
            "ถามBeeเรื่องงาน",
          ],
          owner_names: [],
        }),
      ],
    });
    // "Bee" runs into Thai letters, which do not make it another word.
    expect(changedParts(published, installed).watches).toBe(false);
    const { watches: _, ...old } = published;
    expect(sameContent(old, published)).toBe(false);
    expect(sameContent(old, contentOf(bot))).toBe(true);
  });
});

describe("changedParts", () => {
  const installed = contentOf(bot);

  it("finds nothing changed in the bot as installed, chats filled in or not", () => {
    const filled = contentOf({
      ...bot,
      triggers: [
        trigger({ filter: { ...trigger().filter, chatIds: ["mine/1"] } }),
      ],
    });
    expect(changedParts(installed, filled)).toEqual({
      instructions: false,
      timers: false,
      triggers: false,
      watches: false,
    });
  });

  it("names each part the user changed", () => {
    const now = contentOf({
      ...bot,
      instructions: "Be very brief.",
      timers: [timer({ schedule: { times: ["08:00"], days: null } })],
    });
    expect(changedParts(installed, now)).toEqual({
      instructions: true,
      timers: true,
      triggers: false,
      watches: false,
    });
  });

  it("ignores the order of timers", () => {
    const a = contentOf({
      ...bot,
      timers: [timer(), timer({ id: "t2", label: "Evening" })],
    });
    const b = contentOf({
      ...bot,
      timers: [timer({ id: "t2", label: "Evening" }), timer()],
    });
    expect(changedParts(a, b).timers).toBe(false);
  });
});

describe("sameContent", () => {
  it("is true for content read back from jsonb with its keys reordered", () => {
    const c = contentOf(bot);
    const reorder = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reorder)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v as Record<string, unknown>)
                .reverse()
                .map(([k, x]) => [k, reorder(x)]),
            )
          : v;
    const back = reorder(c) as typeof c;
    expect(JSON.stringify(back)).not.toBe(JSON.stringify(c));
    expect(sameContent(c, back)).toBe(true);
    expect(changedParts(c, back)).toEqual({
      instructions: false,
      timers: false,
      triggers: false,
      watches: false,
    });
  });

  it("is true only when nothing at all differs, needs included", () => {
    const c = contentOf(bot);
    expect(sameContent(c, contentOf(bot))).toBe(true);
    expect(sameContent(c, contentOf({ ...bot, toolGrants: [] }))).toBe(false);
    expect(
      sameContent(
        c,
        contentOf({
          ...bot,
          grants: [{ integration: "freshrss", capabilities: ["read"] }],
        }),
      ),
    ).toBe(false);
  });
});

describe("needs", () => {
  const wanted = needsOf(
    [
      { integration: "freshrss", capabilities: ["read", "events"] },
      { integration: "caldav", capabilities: ["read"] },
    ],
    ["shell"],
  );

  it("lists what the bot does not hold yet", () => {
    const held = needsOf(
      [{ integration: "freshrss", capabilities: ["read"] }],
      [],
    );
    expect(missingNeeds(wanted, held)).toEqual({
      integrations: { caldav: ["read"], freshrss: ["events"] },
      tools: ["shell"],
    });
  });

  it("counts as new only what the installed version did not ask for", () => {
    // Installed asking for freshrss read+events; the user granted none of it.
    const installed = needsOf(
      [{ integration: "freshrss", capabilities: ["read", "events"] }],
      [],
    );
    const none = needsOf([], []);
    expect(newNeeds(installed, installed, none)).toEqual(none);
    expect(newNeeds(wanted, installed, none)).toEqual({
      integrations: { caldav: ["read"] },
      tools: ["shell"],
    });
    // Already held: not asked again.
    const shell = needsOf([], ["shell"]);
    expect(newNeeds(wanted, installed, shell)).toEqual({
      integrations: { caldav: ["read"] },
      tools: [],
    });
  });

  it("compares needs exactly", () => {
    expect(sameNeeds(wanted, wanted)).toBe(true);
    expect(
      sameNeeds(wanted, { integrations: wanted.integrations, tools: [] }),
    ).toBe(false);
  });
});

describe("names", () => {
  it("makes a slug, and 'bot' from a name with no ASCII letters", () => {
    expect(slugOf("Badminton buddy")).toBe("badminton-buddy");
    expect(slugOf("Café news!")).toBe("cafe-news");
    expect(slugOf("ข่าวเช้า")).toBe("bot");
  });

  it("numbers a name the user already has, within 40 characters", () => {
    expect(freeName("Butler", new Set())).toBe("Butler");
    expect(freeName("Butler", new Set(["Butler"]))).toBe("Butler 2");
    expect(freeName("Butler", new Set(["Butler", "Butler 2"]))).toBe(
      "Butler 3",
    );
    const long = "x".repeat(40);
    expect(freeName(long, new Set([long]))).toBe(`${"x".repeat(38)} 2`);
  });
});
