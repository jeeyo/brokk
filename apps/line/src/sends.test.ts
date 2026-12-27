// Each proposal is sent at most once, whatever happens to the answer.

import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { BaseClient } from "@evex-dev/linejs/base";
import { installGuard, textSender, WriteBlockedError } from "./guard.js";
import { SendError } from "./line-client.js";
import { Sender } from "./sends.js";
import { StateFiles } from "./state.js";
import { GROUP_MID, ScriptedSession } from "./test-support.js";

const ID = "00000000-0000-4000-8000-00000000000a";

describe("Sender", () => {
  let state: StateFiles;
  let session: ScriptedSession;
  let sender: Sender;
  const restart = () => new Sender(state, () => session);

  beforeEach(async () => {
    state = new StateFiles(await mkdtemp(join(tmpdir(), "brokk-sends-")));
    session = new ScriptedSession();
    sender = restart();
  });

  it("sends once, and answers a repeat from the ledger, also after a restart", async () => {
    const item = { messageId: "sent-1" };
    expect(await sender.sendApproved(ID, GROUP_MID, "hi")).toEqual({
      outcome: "done",
      item: { ...item, encrypted: true },
    });
    for (const s of [sender, restart()])
      expect(await s.sendApproved(ID, GROUP_MID, "hi")).toEqual({
        outcome: "already_applied",
        item,
      });
    expect(session.sent).toEqual([{ chatId: GROUP_MID, text: "hi" }]);
  });

  it("gives a repeat during the send the same answer", async () => {
    let release = () => {};
    session.sendAnswers = [new Promise<void>((r) => (release = r))];
    const both = [
      sender.sendApproved(ID, GROUP_MID, "hi"),
      sender.sendApproved(ID, GROUP_MID, "hi"),
    ];
    release();
    const [a, b] = await Promise.all(both);
    expect(a).toEqual(b);
    expect(session.sent).toHaveLength(1);
  });

  it("never sends again when the outcome is unknown, also after a restart", async () => {
    session.sendAnswers = ["unknown"];
    for (const s of [sender, sender, restart()])
      await expect(s.sendApproved(ID, GROUP_MID, "hi")).rejects.toMatchObject({
        code: "unconfirmed",
      });
    expect(session.sent).toHaveLength(1);
  });

  it("can send later when LINE certainly did not take it", async () => {
    session.sendAnswers = ["no"];
    await expect(
      sender.sendApproved(ID, GROUP_MID, "hi"),
    ).rejects.toMatchObject({
      code: "upstream_unavailable",
    });
    expect((await sender.sendApproved(ID, GROUP_MID, "hi")).outcome).toBe(
      "done",
    );
  });

  it("says a refusal is one, and sends when asked again", async () => {
    session.sendAnswers = ["refused"];
    await expect(
      sender.sendApproved(ID, GROUP_MID, "hi"),
    ).rejects.toMatchObject({
      code: "refused",
    });
    expect((await sender.sendApproved(ID, GROUP_MID, "hi")).outcome).toBe(
      "done",
    );
  });

  it("says when only plain text would do, and sends it once that is allowed", async () => {
    session.plainOnly = true;
    await expect(
      sender.sendApproved(ID, GROUP_MID, "hi"),
    ).rejects.toMatchObject({ code: "plain_only" });
    expect(session.sent).toEqual([]);
    expect(await sender.sendApproved(ID, GROUP_MID, "hi", true)).toMatchObject({
      outcome: "done",
      item: { encrypted: false },
    });
  });

  it("sends nothing when signed out or when the ledger cannot be read", async () => {
    const out = new Sender(state, () => undefined);
    await expect(out.sendApproved(ID, GROUP_MID, "hi")).rejects.toMatchObject({
      code: "not_logged_in",
    });
    await writeFile(state.sendsPath, "{broken");
    await expect(
      restart().sendApproved(ID, GROUP_MID, "hi"),
    ).rejects.toMatchObject({
      code: "unconfirmed",
    });
    expect(session.sent).toEqual([]);
  });
});

describe("textSender on LINEJS's real send and encryption, with the network replaced", () => {
  const ME = `u${"1".repeat(32)}`;
  const FRIEND = `u${"2".repeat(32)}`;

  function keyPair() {
    const jwk = generateKeyPairSync("x25519").privateKey.export({
      format: "jwk",
    });
    const b64 = (v: string | undefined) =>
      Buffer.from(v ?? "", "base64url").toString("base64");
    return { privKey: b64(jwk.d), pubKey: b64(jwk.x) };
  }
  const mine = { keyId: 11, ...keyPair() };
  const friends = { keyId: 22, ...keyPair() };
  const group = { keyId: 33, privKey: keyPair().privKey };

  interface Sent {
    to: string;
    chunks: Buffer[];
    contentMetadata: Record<string, string>;
  }
  interface Internals {
    profile: { mid: string };
    storage: { set(k: string, v: string): Promise<void> };
    talk: { sendMessage(o: unknown): unknown };
    e2ee: {
      decryptE2EEMessage(m: unknown): Promise<{ text: string }>;
    };
    request: { request: unknown };
  }

  /** A LINEJS client of `mid`; `answers` by LINE method. */
  async function client(
    mid: string,
    self: { keyId: number; privKey: string; pubKey: string },
    answers: Record<string, () => unknown> = {},
    groupKey = true,
  ) {
    const base = new BaseClient({
      device: "ANDROIDSECONDARY",
    } as ConstructorParameters<typeof BaseClient>[0]);
    const b = base as unknown as Internals;
    b.profile = { mid };
    await b.storage.set(`e2eeKeys:${mid}`, JSON.stringify(self));
    await b.storage.set(`e2eeKeys:${self.keyId}`, JSON.stringify(self));
    if (groupKey)
      for (const k of [`${GROUP_MID}:${group.keyId}`, GROUP_MID])
        await b.storage.set(`e2eeGroupKeys:${k}`, JSON.stringify(group));
    const requests: string[] = [];
    b.request.request = async (_v: unknown, method: string) => {
      requests.push(method);
      const answer = answers[method];
      if (!answer) throw new Error(`unexpected ${method}`);
      return answer();
    };
    const messages: Sent[] = [];
    const real = b.talk.sendMessage.bind(b.talk);
    b.talk.sendMessage = (o: unknown) => {
      messages.push(o as Sent);
      return real(o);
    };
    const send = textSender(base);
    installGuard(base, () => {});
    return { b, send, requests, messages };
  }

  const ok = { sendMessage: () => ({ id: "77" }) };
  /** As LINEJS throws an error LINE answered with. */
  const lineError = (method: string, code: string) => () => {
    throw Object.assign(
      new Error(
        `Request internal failed, ${method}(/S4) -> {"code":"${code}","reason":"private"}`,
      ),
      { name: "RequestError", data: { code } },
    );
  };
  const received = (m: Sent | undefined, toType: string) => ({
    from: ME,
    to: m?.to,
    toType,
    contentType: "NONE",
    contentMetadata: { ...m?.contentMetadata },
    chunks: m?.chunks,
  });

  it("sends to a group with the kept key and one request, and members can read it", async () => {
    const me = await client(ME, mine, ok);
    expect(await me.send(GROUP_MID, "สวัสดี 🤖", true, [])).toEqual({
      messageId: "77",
      encrypted: true,
    });
    // It never asks for a key, and never registers one for the group.
    expect(me.requests).toEqual(["sendMessage"]);
    expect(() => me.b.talk.sendMessage({})).toThrow(WriteBlockedError);

    const friend = await client(FRIEND, friends);
    await friend.b.storage.set(
      `e2eePublicKeys:${ME}:${mine.keyId}`,
      mine.pubKey,
    );
    for (const reader of [me, friend]) {
      const m = received(me.messages[0], "GROUP");
      expect((await reader.b.e2ee.decryptE2EEMessage(m)).text).toBe("สวัสดี 🤖");
    }
  });

  it("tags people in a group, inside the encryption, or in plain text beside it", async () => {
    const text = "🤖 @Friend hi";
    const mention = [{ start: 3, end: 10, userId: FRIEND }];
    const data = JSON.stringify({
      MENTIONEES: [{ S: "3", E: "10", M: FRIEND }],
    });
    const me = await client(ME, mine, ok);
    await me.send(GROUP_MID, text, false, mention);
    // What LINE sees names nobody; members read it with the text.
    expect(me.messages[0]?.contentMetadata).not.toHaveProperty("MENTION");
    const read = await me.b.e2ee.decryptE2EEMessage(
      received(me.messages[0], "GROUP"),
    );
    expect(read).toMatchObject({ text, contentMetadata: { MENTION: data } });

    let calls = 0;
    const plain = await client(ME, mine, {
      sendMessage: () =>
        calls++ === 0
          ? lineError("sendMessage", "E2EE_RETRY_PLAIN")()
          : { id: "78" },
    });
    await plain.send(GROUP_MID, text, true, mention);
    expect(plain.messages[1]).toMatchObject({
      text,
      contentMetadata: { MENTION: data },
    });
  });

  it("sends to a person, who can read it", async () => {
    const me = await client(ME, mine, {
      ...ok,
      negotiateE2EEPublicKey: () => ({
        specVersion: 2,
        publicKey: {
          keyId: friends.keyId,
          keyData: Buffer.from(friends.pubKey, "base64"),
        },
      }),
    });
    expect(await me.send(FRIEND, "hi", true, [])).toEqual({
      messageId: "77",
      encrypted: true,
    });
    const friend = await client(FRIEND, friends);
    await friend.b.storage.set(
      `e2eePublicKeys:${ME}:${mine.keyId}`,
      mine.pubKey,
    );
    const m = received(me.messages[0], "USER");
    expect((await friend.b.e2ee.decryptE2EEMessage(m)).text).toBe("hi");
  });

  it("without a kept key asks LINE, and never registers a new one for the group", async () => {
    const me = await client(
      ME,
      mine,
      {
        ...ok,
        getLastE2EEGroupSharedKey: lineError(
          "getLastE2EEGroupSharedKey",
          "NOT_FOUND",
        ),
      },
      false,
    );
    await expect(me.send(GROUP_MID, "hi", false, [])).rejects.toMatchObject({
      sent: "plain_only",
      causeType: "encrypt.getLastE2EEGroupSharedKey.NOT_FOUND",
    });
    expect(me.requests).toEqual(["getLastE2EEGroupSharedKey"]);
  });

  it("tells a refusal by LINE from a lost answer, and never repeats", async () => {
    const refused = await client(ME, mine, {
      sendMessage: lineError("sendMessage", "E2EE_RETRY_ENCRYPT"),
    });
    await expect(refused.send(GROUP_MID, "hi", true, [])).rejects.toMatchObject(
      {
        sent: "refused",
        causeType: "send.sendMessage.E2EE_RETRY_ENCRYPT",
      },
    );
    const lost = await client(ME, mine, {
      sendMessage: () => {
        throw new DOMException("x", "TimeoutError");
      },
    });
    await expect(lost.send(GROUP_MID, "hi", true, [])).rejects.toMatchObject({
      sent: "unknown",
      causeType: "send.TimeoutError",
    });
    expect([...refused.requests, ...lost.requests]).toHaveLength(2);
  });

  it("sends plain text only where allowed, after LINE refused the encrypted one", async () => {
    const plainOnly = () => {
      let calls = 0;
      return () => {
        if (calls++ === 0) lineError("sendMessage", "E2EE_RETRY_PLAIN")();
        return { id: "78" };
      };
    };
    const no = await client(ME, mine, { sendMessage: plainOnly() });
    await expect(no.send(GROUP_MID, "hi", false, [])).rejects.toMatchObject({
      sent: "plain_only",
      causeType: "send.sendMessage.E2EE_RETRY_PLAIN",
    });
    expect(no.requests).toEqual(["sendMessage"]);

    const yes = await client(ME, mine, { sendMessage: plainOnly() });
    expect(await yes.send(GROUP_MID, "hi", true, [])).toEqual({
      messageId: "78",
      encrypted: false,
    });
    expect(yes.requests).toEqual(["sendMessage", "sendMessage"]);
    expect(yes.messages[0]).not.toHaveProperty("text");
    expect(yes.messages[1]).toMatchObject({ to: GROUP_MID, text: "hi" });
    expect(yes.messages[1]).not.toHaveProperty("chunks");
  });

  it("sends the plain text once, whatever LINE answers to it", async () => {
    for (const [second, sent] of [
      [lineError("sendMessage", "E2EE_RETRY_ENCRYPT"), "refused"],
      [
        () => {
          throw new DOMException("x", "TimeoutError");
        },
        "unknown",
      ],
    ] as const) {
      let calls = 0;
      const me = await client(ME, mine, {
        sendMessage: () =>
          calls++ === 0
            ? lineError("sendMessage", "E2EE_RETRY_PLAIN")()
            : second(),
      });
      await expect(me.send(GROUP_MID, "hi", true, [])).rejects.toMatchObject({
        sent,
      });
      expect(me.requests).toHaveLength(2);
    }
  });

  it("refuses OpenChat, and a person without encryption unless allowed", async () => {
    const me = await client(ME, mine, {
      ...ok,
      negotiateE2EEPublicKey: () => ({ specVersion: -1 }),
    });
    await expect(me.send(`m${"0".repeat(32)}`, "hi", true, [])).rejects.toThrow(
      SendError,
    );
    await expect(me.send(FRIEND, "hi", false, [])).rejects.toMatchObject({
      sent: "plain_only",
    });
    expect(me.requests).toEqual(["negotiateE2EEPublicKey"]);
    expect(await me.send(FRIEND, "hi", true, [])).toMatchObject({
      encrypted: false,
    });
  });
});
