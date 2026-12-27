// The event mapping, on LINEJS TalkMessage objects built offline.

import { Client, TalkMessage } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import { mediaRefFor } from "@brokk/integration-api";
import { describe, expect, it } from "vitest";
import { fromTalkMessage } from "./linejs.js";
import type { RawMessage } from "./line-client.js";
import {
  NameCache,
  editEvent,
  messageEvent,
  unreadableEvent,
  unsendEvent,
  type NameLookup,
} from "./mapping.js";
import {
  FRIEND_MID,
  GROUP_MID,
  OTHER_MID,
  OWN_MID,
  ROOM_MID,
  textMessage,
} from "./test-support.js";

const base = new BaseClient({
  device: "ANDROIDSECONDARY",
} as ConstructorParameters<typeof BaseClient>[0]);
(base as unknown as { profile: { mid: string } }).profile = { mid: OWN_MID };
const client = new Client(base);

function talk(raw: RawMessage) {
  return fromTalkMessage(new TalkMessage({ raw: raw as never, client }));
}

const names: NameLookup = {
  chatName: async (id) => (id === GROUP_MID ? "Family" : null),
  contactName: async (mid) =>
    mid === FRIEND_MID ? "Friend" : mid === OWN_MID ? "Owner" : null,
};
const arrivedAt = new Date("2026-11-17T23:30:00Z");
const fallbackTime = new Date("2026-11-17T23:29:00Z");
const ctx = { ownMid: OWN_MID, names, arrivedAt, fallbackTime };

describe("content types", () => {
  const cases: [string | number, string, string | null][] = [
    ["IMAGE", "image", null],
    ["STICKER", "sticker", null],
    ["AUDIO", "audio", null],
    ["VIDEO", "video", null],
    ["FILE", "file", null],
    ...(
      [
        "CONTACT",
        "LINK",
        "FLEX",
        "CALL",
        "POSTNOTIFICATION",
        "CHATEVENT",
        "GIFT",
        "MUSIC",
        "PAYMENT",
        "EXTIMAGE",
        "RICH",
        "APPLINK",
        "HTML",
        "PDF",
        "GROUPBOARD",
        "PRESENCE",
      ] as const
    ).map((t): [string, string, null] => [t, "other", null]),
    [1, "image", null],
    [7, "sticker", null],
  ];

  for (const [contentType, kind, body] of cases) {
    it(`${contentType} -> ${kind}`, async () => {
      const e = await messageEvent(
        talk(
          textMessage("100", {
            contentType,
            text: "should not be stored",
            contentMetadata: { FILE_NAME: "secret.pdf" },
          }),
        ),
        ctx,
      );
      expect(e?.kind).toBe(kind);
      expect(e?.body).toBe(body);
    });
  }

  it("NONE with text -> text with its body", async () => {
    const e = await messageEvent(talk(textMessage("1", { text: "hi" })), ctx);
    expect(e).toMatchObject({ kind: "text", body: "hi", mediaRef: null });
  });

  it("NONE without text -> other", async () => {
    const e = await messageEvent(talk(textMessage("2", { text: "" })), ctx);
    expect(e).toMatchObject({ kind: "other", body: null });
  });

  it("LOCATION -> title and address on two lines, no coordinates", async () => {
    const e = await messageEvent(
      talk(
        textMessage("3", {
          contentType: "LOCATION",
          text: "",
          location: {
            title: "Cafe",
            address: "1 Road, Bangkok",
            latitude: 13.7,
            longitude: 100.5,
          } as never,
        }),
      ),
      ctx,
    );
    expect(e).toMatchObject({
      kind: "location",
      body: "Cafe\n1 Road, Bangkok",
    });
    expect(e?.body).not.toContain("13.7");
  });

  it("IMAGE gets its media_ref from the external id and the day it arrived", async () => {
    const e = await messageEvent(
      talk(textMessage("4", { contentType: "IMAGE" })),
      ctx,
    );
    expect(e?.mediaRef).toBe(mediaRefFor("4", arrivedAt));
    expect(e?.mediaRef).toMatch(/^2026\/11\/17\/[0-9a-f]{64}$/);
  });
});

describe("chats, senders and the owner", () => {
  it("one-to-one from a friend: the chat is the friend", async () => {
    const e = await messageEvent(talk(textMessage("10")), ctx);
    expect(e).toMatchObject({
      integration: "line",
      externalId: "10",
      chatId: FRIEND_MID,
      chatKind: "direct",
      chatName: "Friend",
      senderId: FRIEND_MID,
      senderName: "Friend",
      fromOwner: false,
      mentionsOwner: false,
      editOf: null,
      sentAt: new Date(1_763_366_400_000),
    });
  });

  it("the owner's own message (any device): from_owner, chat is the other person", async () => {
    const e = await messageEvent(
      talk(textMessage("11", { from: OWN_MID, to: FRIEND_MID })),
      ctx,
    );
    expect(e).toMatchObject({
      chatId: FRIEND_MID,
      chatKind: "direct",
      senderId: OWN_MID,
      fromOwner: true,
    });
  });

  it("group and room -> group, the chat is `to`", async () => {
    const g = await messageEvent(
      talk(textMessage("12", { to: GROUP_MID, toType: "GROUP" })),
      ctx,
    );
    expect(g).toMatchObject({
      chatId: GROUP_MID,
      chatKind: "group",
      chatName: "Family",
    });
    const r = await messageEvent(
      talk(textMessage("13", { to: ROOM_MID, toType: 1 })),
      ctx,
    );
    expect(r).toMatchObject({ chatId: ROOM_MID, chatKind: "group" });
  });

  it("OpenChat and other chat kinds are not read", async () => {
    expect(
      await messageEvent(
        talk(textMessage("14", { toType: "SQUARE_CHAT" })),
        ctx,
      ),
    ).toBeNull();
  });

  it("marks a mention of the owner, or of everyone; not of someone else", async () => {
    const mention = (mids: object[]) =>
      textMessage("15", {
        to: GROUP_MID,
        toType: "GROUP",
        contentMetadata: { MENTION: JSON.stringify({ MENTIONEES: mids }) },
      });
    expect(
      (await messageEvent(talk(mention([{ S: "0", E: "3", M: OWN_MID }])), ctx))
        ?.mentionsOwner,
    ).toBe(true);
    expect(
      (await messageEvent(talk(mention([{ S: "0", E: "3", A: "1" }])), ctx))
        ?.mentionsOwner,
    ).toBe(true);
    expect(
      (
        await messageEvent(
          talk(mention([{ S: "0", E: "3", M: OTHER_MID }])),
          ctx,
        )
      )?.mentionsOwner,
    ).toBe(false);
  });
});

describe("edits, unsends and unreadable messages", () => {
  it("an edit is a separate event naming the original, with the new text", async () => {
    const e = await editEvent(
      talk(
        textMessage("20", {
          text: "new text",
          contentMetadata: { EDITED: "true", UPDATED_TIME: "1763366500000" },
        }),
      ),
      ctx,
    );
    expect(e).toMatchObject({
      externalId: "20:edit:1763366500000",
      editOf: "20",
      kind: "text",
      body: "new text",
      sentAt: new Date(1_763_366_500_000),
      mediaRef: null,
    });
  });

  it("an unsend marker names the message, with no body", () => {
    const e = unsendEvent(
      {
        type: "NOTIFIED_DESTROY_MESSAGE",
        param1: GROUP_MID,
        param2: "21",
        createdTime: 1_763_366_600_000n,
      },
      { ownMid: OWN_MID, fallbackTime },
    );
    expect(e).toMatchObject({
      externalId: "21:unsend",
      editOf: "21",
      kind: "unsend",
      body: null,
      chatId: GROUP_MID,
      chatKind: "group",
      fromOwner: false,
      sentAt: new Date(1_763_366_600_000),
    });
    const own = unsendEvent(
      { type: 64, param1: FRIEND_MID, param2: "22" },
      { ownMid: OWN_MID, fallbackTime },
    );
    expect(own).toMatchObject({
      chatKind: "direct",
      fromOwner: true,
      senderId: OWN_MID,
      sentAt: fallbackTime,
    });
  });

  it("an unreadable message keeps its id, chat and sender, and nothing else", () => {
    const e = unreadableEvent(
      textMessage("23", { to: GROUP_MID, toType: "GROUP", text: "ciphertext" }),
      { ownMid: OWN_MID, fallbackTime },
    );
    expect(e).toMatchObject({
      externalId: "23:unreadable",
      kind: "unreadable",
      body: null,
      chatId: GROUP_MID,
      senderId: FRIEND_MID,
    });
  });
});

describe("NameCache", () => {
  it("looks a name up once per hour", async () => {
    let t = 0;
    let calls = 0;
    const cache = new NameCache(
      {
        chatName: async () => {
          calls++;
          return "Family";
        },
        contactName: async () => null,
      },
      () => t,
    );
    await cache.chatName(GROUP_MID);
    t = 3_599_000;
    await cache.chatName(GROUP_MID);
    expect(calls).toBe(1);
    t = 3_600_001;
    await cache.chatName(GROUP_MID);
    expect(calls).toBe(2);
  });
});
