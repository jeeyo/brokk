import type { CapabilityDeclaration } from "@brokk/integration-api";
import {
  CALDAV_DECLARATION,
  LINE_DECLARATION,
  checkInput,
  readItems,
  watchableReads,
} from "@brokk/integration-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetClock, setClock, TestClock } from "../clock.js";
import { ServiceError } from "../services.js";
import { outcomeOf } from "./checker.js";
import { createDecisionModel } from "./decision.js";
import { hashOf, messageState, withOwnerName } from "./items.js";
import { checkHours, checkSource, inHours, resolveInput } from "./source.js";

const TZ = "Asia/Bangkok";
const at = new Date("2026-11-18T08:30:00+07:00");

/** Not one of brokk's integrations. */
const PARCELS: CapabilityDeclaration = {
  integration: "parcels",
  title: "Parcels",
  description: "Parcels on their way.",
  capabilities: ["read"],
  reads: [
    {
      name: "on_the_way",
      input: { from: { type: "date", required: true } },
      output: "json",
      watch: { list: "parcels", key: ["id"] },
    },
    { name: "depot", input: {}, output: "json" },
    { name: "label", input: {}, output: "binary" },
    { name: "secret", input: {}, output: "json", watch: false },
  ],
  actions: [],
  purge: false,
  login: "none",
} as unknown as CapabilityDeclaration;

const fieldOf = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof ServiceError ? (e.field ?? e.code) : String(e);
  }
  return undefined;
};

describe("watch sources", () => {
  const check = (v: unknown) =>
    checkSource(
      v,
      (n) =>
        n === "parcels" ? PARCELS : n === "line" ? LINE_DECLARATION : undefined,
      at,
      TZ,
    );

  it("takes any integration's JSON reads and events, and nothing else", () => {
    expect(watchableReads(PARCELS).map((r) => r.name)).toEqual([
      "on_the_way",
      "depot",
    ]);
    const read = {
      kind: "read",
      integration: "parcels",
      read: "on_the_way",
      input: { from: "today-1d" },
    };
    expect(check(read)).toEqual(read);
    expect(check({ kind: "events", integration: "line" })).toMatchObject({
      kind: "events",
      filter: { chatKind: null, fromOwner: false },
    });
    expect(fieldOf(() => check({ ...read, input: {} }))).toMatch(
      /^source\.input/,
    );
    expect(fieldOf(() => check({ ...read, input: { from: "soon" } }))).toMatch(
      /^source\.input/,
    );
    expect(fieldOf(() => check({ ...read, read: "secret" }))).toBe(
      "source.read",
    );
    expect(fieldOf(() => check({ ...read, read: "label" }))).toBe(
      "source.read",
    );
    expect(
      fieldOf(() => check({ kind: "events", integration: "parcels" })),
    ).toBe("source.kind");
    expect(fieldOf(() => check({ ...read, integration: "x" }))).toBe(
      "source.integration",
    );
    expect(watchableReads(LINE_DECLARATION).map((r) => r.name)).not.toContain(
      "check_in",
    );
  });

  it("resolves relative dates in the platform's zone, and leaves other text alone", () => {
    const specs = {
      d: { type: "date", required: false },
      t: { type: "timestamp", required: false },
      s: { type: "string", required: false, max: 20 },
    } as const;
    const r = (v: Record<string, unknown>) => resolveInput(specs, v, at, TZ);
    expect(r({ d: "today+13d", s: "today" })).toEqual({
      d: "2026-12-01",
      s: "today",
    });
    expect(r({ t: "now-90m" })).toEqual({ t: "2026-11-18T07:00:00+07:00" });
    expect(r({ t: "today" })).toEqual({ t: "2026-11-18T00:00:00+07:00" });
    expect(checkInput(specs, r({ t: "now-6h" })).ok).toBe(true);
  });

  it("splits a declared list into keyed items and takes anything else whole", () => {
    const events = CALDAV_DECLARATION.reads.find(
      (r) => r.name === "events_between",
    );
    if (!events) throw new Error("no read");
    const items = readItems(events, {
      events: [
        { itemRef: "a", start: "1" },
        { itemRef: "a", start: "2" },
      ],
    });
    expect(new Set(items.map((i) => i.key)).size).toBe(2);
    expect(readItems(events, { other: 1 })).toEqual([
      { key: "", content: { other: 1 } },
    ]);
  });

  it("knows its hours, over midnight too", () => {
    const night = checkHours({ from: "22:00", to: "06:00" });
    const t = (s: string) => new Date(`2026-11-18T${s}:00+07:00`);
    expect(inHours(night, t("23:00"), TZ)).toBe(true);
    expect(inHours(night, t("05:59"), TZ)).toBe(true);
    expect(inHours(night, t("06:00"), TZ)).toBe(false);
    expect(fieldOf(() => checkHours({ from: "7", to: "9" }))).toBe("hours");
  });

  it("grades a probability, and gives the same hash whatever the key order", () => {
    expect(outcomeOf({ sensitivity: "normal" }, 0.49)).toBe("unsure");
    expect(outcomeOf({ sensitivity: "high" }, 0.49)).toBe("yes");
    expect(outcomeOf({ sensitivity: "high" }, 0.2)).toBe("no");
    expect(hashOf({ a: 1, b: { c: 2, d: 3 } })).toBe(
      hashOf({ b: { d: 3, c: 2 }, a: 1 }),
    );
  });
});

describe("the decision model", () => {
  beforeEach(() => setClock(new TestClock(at)));
  afterEach(() => resetClock());

  const model = (answer: (path: string, body: unknown) => Response) =>
    createDecisionModel(
      {
        url: "http://decision.test:8080/",
        timeoutMs: 1000,
      },
      (url, init) =>
        Promise.resolve(
          answer(
            String(url).replace("http://decision.test:8080", ""),
            init?.body ? JSON.parse(String(init.body)) : undefined,
          ),
        ),
    );

  const question = {
    instructions: "What is it?",
    wake: ["asks Sam", "invites Sam"],
    rest: ["just talking"],
  };

  it("asks for one choice, and adds up those that wake", async () => {
    let sent: unknown;
    const m = model((path, body) => {
      sent = { path, body };
      return Response.json({
        answers: {
          item: {
            probabilities: {
              "just talking": 0.25,
              "asks Sam": 0.5,
              "invites Sam": 0.25,
            },
          },
        },
      });
    });
    expect(await m.ask("state", question)).toBe(0.75);
    expect(sent).toEqual({
      path: "/v1/systemone",
      body: {
        state: "state",
        questions: {
          item: {
            type: "choice",
            instructions: "What is it?",
            criteria: {
              "asks Sam": null,
              "invites Sam": null,
              "just talking": null,
            },
          },
        },
      },
    });
  });

  it("tells a request it will never answer from a server that is away", async () => {
    await expect(
      model(() => new Response("", { status: 400 })).ask("s", question),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      model(() => new Response("", { status: 503 })).ask("s", question),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      model(() => Response.json({ answers: {} })).ask("s", question),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("what the decision model reads", () => {
  it("calls the owner by one name, and leaves words that hold a name alone", () => {
    const names = ["Sammy", "นน"];
    expect(withOwnerName("@Sammy, is sam there?", names, "Sam")).toBe(
      "Sam, is Sam there?",
    );
    expect(withOwnerName("the same sample", names, "Sam")).toBe(
      "the same sample",
    );
    expect(withOwnerName("ถามนนดู บนถนน", names, "Sam")).toBe("ถามSamดู บนถนน");
  });

  it("says who writes, and where", () => {
    const m = {
      chatKind: "direct",
      senderName: "Ann",
      text: "free at 7?",
      fromOwner: false,
      byBrokk: false,
      mentionsOwner: false,
    } as unknown as Parameters<typeof messageState>[0];
    const o = { owner: "Sam", names: [] };
    expect(messageState(m, o)).toBe(
      "Private message from Ann to Sam: free at 7?",
    );
    expect(
      messageState({ ...m, chatKind: "group", mentionsOwner: true }, o),
    ).toBe("Group chat. Ann writes: Sam, free at 7?");
  });
});
