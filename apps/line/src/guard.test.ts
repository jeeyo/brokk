// The guard on LINEJS 3.6.5's real service classes, built offline (no
// login, no network), as check C1 did.

import { Client, TalkMessage } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import { describe, expect, it } from "vitest";
import {
  GUARDED_SERVICES,
  KEPT_OPEN,
  MESSAGE_WRITE_METHODS,
  WRITE_METHOD,
  WriteBlockedError,
  guardMessage,
  installGuard,
  methodNames,
} from "./guard.js";

function offlineBase(): Record<string, object> {
  // Every guarded service exists on an offline client (first test).
  return new BaseClient({
    device: "ANDROIDSECONDARY",
  } as ConstructorParameters<typeof BaseClient>[0]) as unknown as Record<
    string,
    object
  >;
}

function call(target: object, name: string): unknown {
  const fn = (target as Record<string, unknown>)[name] as (
    ...a: unknown[]
  ) => unknown;
  return fn.call(target, {});
}

/** Every method the addendum says must never be called, by service. */
const MUST_BLOCK: Record<string, string[]> = {
  talk: [
    "sendMessage",
    "sendChatChecked",
    "sendChatRemoved",
    "sendCompactMessage",
    "unsendMessage",
    "react",
    "cancelReaction",
    "createChatRoomAnnouncement",
    "updateChat",
    "updateProfileAttributes",
    "updateSettingsAttributes2",
    "inviteIntoChat",
    "deleteSelfFromChat",
    "deleteOtherFromChat",
    "acceptChatInvitation",
    "rejectChatInvitation",
    "createChat",
    "blockContact",
    "unblockContact",
    "updateContactSetting",
    "setChatHiddenStatus",
    "reportAbuseEx",
  ],
  square: [
    "sendMessage",
    "markAsRead",
    "markChatsAsRead",
    "markThreadsAsRead",
    "unsendMessage",
    "reactToMessage",
    "joinSquareChat",
    "leaveSquareChat",
  ],
  relation: [],
  auth: ["logoutZ"],
  obs: ["uploadObjTalk", "uploadMediaByE2EE"],
};

describe("guard on LINEJS's real service classes", () => {
  it("finds every guarded service on an offline base client", () => {
    const base = offlineBase();
    for (const name of GUARDED_SERVICES) {
      expect(typeof base[name], name).toBe("object");
    }
  });

  it("blocks every write method, including sendChatChecked, and counts each call", () => {
    const base = offlineBase();
    const blocked: string[] = [];
    const count = installGuard(base, (m) => blocked.push(m));
    expect(count).toBeGreaterThan(127);

    let calls = 0;
    for (const service of GUARDED_SERVICES) {
      for (const name of methodNames(base[service] ?? {})) {
        if (!WRITE_METHOD.test(name)) continue;
        calls++;
        expect(
          () => call(base[service] ?? {}, name),
          `${service}.${name}`,
        ).toThrow(WriteBlockedError);
      }
    }
    expect(blocked.length).toBe(calls);
    expect(blocked).toContain("talk.sendChatChecked");
    expect(blocked).toContain("talk.sendMessage");
  });

  it("blocks each method the addendum names", () => {
    const base = offlineBase();
    const blocked: string[] = [];
    installGuard(base, (m) => blocked.push(m));
    for (const [service, names] of Object.entries(MUST_BLOCK)) {
      for (const name of names) {
        expect(
          typeof (base[service] as Record<string, unknown>)[name],
          `${service}.${name} exists in LINEJS`,
        ).toBe("function");
        expect(() => call(base[service] ?? {}, name)).toThrow(
          WriteBlockedError,
        );
        expect(blocked).toContain(`${service}.${name}`);
      }
    }
  });

  it("leaves login, key exchange, decryption and the lookups open", () => {
    const base = offlineBase();
    installGuard(base, () => {});
    for (const name of KEPT_OPEN) {
      expect(WRITE_METHOD.test(name), name).toBe(false);
      const owner = GUARDED_SERVICES.find(
        (s) => typeof (base[s] as Record<string, unknown>)[name] === "function",
      );
      expect(owner, `${name} is on a LINEJS service`).toBeDefined();
      // Not replaced: no own property shadows the class method.
      expect(Object.hasOwn(base[owner ?? ""] ?? {}, name), name).toBe(false);
    }
  });

  it("blocks LINEJS's convenience methods, which go through the services", async () => {
    const base = offlineBase();
    const blocked: string[] = [];
    installGuard(base, (m) => blocked.push(m));
    const client = new Client(base as never);
    expect(() => client.sendCompactMessage("u0", "x")).toThrow(
      WriteBlockedError,
    );
    expect(blocked).toEqual(["talk.sendCompactMessage"]);
  });

  it("refuses a message object's read, reply, send, react, announce and unsend", async () => {
    const base = offlineBase();
    installGuard(base, () => {});
    const client = new Client(base as never);
    const message = new TalkMessage({
      raw: {
        id: "1",
        from: "u1",
        to: "u2",
        toType: "USER",
        contentType: "NONE",
        text: "x",
        contentMetadata: {},
      } as never,
      client,
    });
    const blocked: string[] = [];
    guardMessage(message, (m) => blocked.push(m));
    for (const name of MESSAGE_WRITE_METHODS) {
      expect(() => call(message, name), name).toThrow(WriteBlockedError);
    }
    expect(blocked).toEqual(
      MESSAGE_WRITE_METHODS.map((n) => `TalkMessage.${n}`),
    );
  });

  it("cannot be undone by assigning the method again", () => {
    const base = offlineBase();
    installGuard(base, () => {});
    const talk = base.talk as Record<string, unknown>;
    expect(() => {
      talk.sendChatChecked = () => "sent";
    }).toThrow(TypeError);
  });
});
