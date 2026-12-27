import { describe, expect, it } from "vitest";
import { routeFor } from "./pages";
import type { ApiCard, ApiConversationPage, ApiTurn } from "./api/phase3";
import {
  accessWords,
  askPath,
  chatQuery,
  elapsed,
  composerAction,
  firstCardOf,
  liveOnCard,
  liveOnStatus,
  mergePage,
  samePage,
  sinceOf,
  startLive,
  stepsLine,
  stepWords,
} from "./chat";
import { activityLine, botNameProblem } from "./pages/Bots";
import { nextTheme } from "./theme";
import { formatMs, formatShortWhen } from "./format";

const BOT = "11111111-1111-4111-8111-111111111111";
const CONV = "22222222-2222-4222-8222-222222222222";

function turn(seq: number, id: string, role: ApiTurn["role"] = "bot"): ApiTurn {
  return {
    id,
    seq,
    role,
    text: `turn ${seq}`,
    requestId: null,
    runId: null,
    viewId: null,
    post: null,
    tookMs: null,
    createdAt: "2026-12-03T00:00:00Z",
  };
}

function cardView(requestId: string): ApiCard {
  return {
    requestId,
    kind: "confirmation",
    subject: "a timer",
    action: "create",
    state: "proposed",
    bot: { id: BOT, name: "Runner" },
    heading: "A timer",
    rows: [],
    expiresAt: "2026-12-03T00:00:00Z",
    createdAt: "2026-12-03T00:00:00Z",
    answeredAt: null,
    failure: null,
    failureText: null,
    runId: null,
    approval: null,
  };
}

function page(
  turns: ApiTurn[],
  cards: ApiConversationPage["cards"] = {},
  activeRun: ApiConversationPage["activeRun"] = null,
): ApiConversationPage {
  return {
    conversation: {
      id: CONV,
      botId: BOT,
      title: null,
      createdAt: "2026-12-03T00:00:00Z",
      lastTurnAt: null,
      waiting: 0,
      offerNew: false,
      botName: "Runner",
      readSeq: 0,
      freshFromSeq: 0,
    },
    turns,
    cards,
    views: {},
    activeRun,
    hasOlder: false,
  };
}

describe("Phase 9 pages", () => {
  it("opens a bot's chat at /bots/{id} and its setup at /bots/{id}/about", () => {
    expect(routeFor(`/bots/${BOT}`)).toMatchObject({ name: "bot", id: BOT });
    expect(routeFor(`/bots/${BOT}/about`)).toMatchObject({
      name: "about",
      id: BOT,
      section: { path: "/bots" },
    });
  });

  it("reads ask, turn and alert from the chat's query", () => {
    expect(
      chatQuery(new URL(askPath(BOT, "Add a timer that "), "http://x").search),
    ).toEqual({
      ask: "Add a timer that ",
      seq: undefined,
      alertId: undefined,
    });
    expect(chatQuery("?turn=12&alert=abc")).toEqual({
      ask: "",
      seq: 12,
      alertId: "abc",
    });
    expect(chatQuery("?turn=-3").seq).toBeUndefined();
  });

  it("says a grant's capabilities in words", () => {
    expect(accessWords([])).toBe("No access");
    expect(accessWords(["read", "events"])).toBe(
      "Gets its new messages in timer, trigger and watch runs; reads its data when needed",
    );
  });

  it("says finished steps in words, folding repeats", () => {
    expect(stepWords("brokk_read_line_messages_in_window")).toBe("Read LINE");
    expect(stepWords("memory_write")).toBe("Saved a note");
    expect(stepWords("brokk_read_weather_now")).toBe("Checked the weather");
    expect(stepWords("something_new")).toBe("Used a tool");
    expect(
      stepsLine([
        "read_line_chats_active",
        "read_line_messages_in_chat",
        "memory_write",
      ]),
    ).toBe("Read LINE ×2, Saved a note");
    expect(elapsed(0)).toBe("0:00");
    expect(elapsed(187_400)).toBe("3:07");
  });

  it("checks a bot name as it is typed", () => {
    expect(botNameProblem("")).toBeUndefined();
    expect(botNameProblem("Badminton buddy")).toBeUndefined();
    expect(botNameProblem("แบดมินตัน")).toBeUndefined();
    expect(botNameProblem("two  spaces")).toMatch(/single spaces/);
    expect(botNameProblem('"quoted"')).toMatch(/start with a letter/);
    expect(botNameProblem("x".repeat(41))).toBe("At most 40 characters.");
  });

  it("moves the theme button through device, light and dark", () => {
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
  });

  it("gives a list row a short time", () => {
    const now = new Date(2026, 10, 22, 9, 0);
    expect(
      formatShortWhen(new Date(2026, 10, 22, 7, 40).toISOString(), now),
    ).toBe("07:40");
    expect(
      formatShortWhen(new Date(2026, 10, 21, 23, 0).toISOString(), now),
    ).toBe("Sat");
    expect(
      formatShortWhen(new Date(2026, 9, 3, 12, 0).toISOString(), now),
    ).toBe("3 Oct");
    expect(
      formatShortWhen(new Date(2025, 9, 3, 12, 0).toISOString(), now),
    ).toBe("3 Oct 2025");
  });

  it("keeps the older turns the screen already shows", () => {
    const merged = mergePage(
      page([turn(50, "a"), turn(51, "b")]),
      page([turn(98, "c"), turn(99, "d"), turn(100, "e")]),
    );
    expect(merged.turns.map((t) => t.seq)).toEqual([50, 51, 98, 99, 100]);
    expect(merged.hasOlder).toBe(true);
  });

  it("says no older turns when the screen shows the first", () => {
    const merged = mergePage(
      page([turn(1, "a"), turn(2, "b")]),
      page([turn(2, "b"), turn(3, "c")]),
    );
    expect(merged.turns.map((t) => t.seq)).toEqual([1, 2, 3]);
    expect(merged.hasOlder).toBe(false);
  });

  it("lets the fresh page take over the sent turn, with its real seq", () => {
    // The screen guessed the sent turn's seq as 4; a timer turn landed at
    // 4, so the server gave the sent turn 5.
    const merged = mergePage(
      page([turn(1, "a"), turn(2, "b"), turn(4, "sent", "owner")]),
      page([turn(3, "t1"), turn(4, "t2"), turn(5, "sent", "owner")]),
    );
    expect(merged.turns.map((t) => t.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(merged.turns.filter((t) => t.id === "sent")).toHaveLength(1);
  });

  it("unions the cards and takes the fresh page's run", () => {
    const merged = mergePage(
      page([turn(1, "a")], { r1: cardView("r1") }),
      page(
        [turn(1, "a"), turn(2, "b")],
        { r2: cardView("r2") },
        {
          runId: "33333333-3333-4333-8333-333333333333",
          status: "queued",
          elapsedMs: 0,
        },
      ),
    );
    expect(Object.keys(merged.cards).sort()).toEqual(["r1", "r2"]);
    expect(merged.activeRun).toEqual({
      runId: "33333333-3333-4333-8333-333333333333",
      status: "queued",
      elapsedMs: 0,
    });
  });

  it("sees no change when a poll brings back the same page", () => {
    const a = page([turn(1, "a"), turn(2, "b")], { r1: cardView("r1") });
    const b = page([turn(1, "a"), turn(2, "b")], { r1: cardView("r1") });
    expect(samePage(a, b)).toBe(true);
  });

  it("sees no change when only the run's elapsed time moved", () => {
    const run = (elapsedMs: number) => ({
      runId: "33333333-3333-4333-8333-333333333333",
      status: "running" as const,
      elapsedMs,
    });
    expect(
      samePage(
        page([turn(1, "a")], {}, run(1_000)),
        page([turn(1, "a")], {}, run(6_000)),
      ),
    ).toBe(true);
  });

  it("sees a run ending after its post is on screen", () => {
    const ended = { ...turn(1, "a"), tookMs: 4_200 };
    expect(samePage(page([turn(1, "a")]), page([ended]))).toBe(false);
  });

  it("sees a new turn, a card change and a run", () => {
    const a = page([turn(1, "a")], { r1: cardView("r1") });
    expect(
      samePage(a, page([turn(1, "a"), turn(2, "b")], { r1: cardView("r1") })),
    ).toBe(false);
    const answered = cardView("r1");
    answered.state = "done";
    answered.answeredAt = "2026-12-03T00:01:00Z";
    expect(samePage(a, page([turn(1, "a")], { r1: answered }))).toBe(false);
    expect(
      samePage(
        a,
        page(
          [turn(1, "a")],
          {},
          {
            runId: "33333333-3333-4333-8333-333333333333",
            status: "queued",
            elapsedMs: 0,
          },
        ),
      ),
    ).toBe(false);
  });
});

describe("the live reply's clock and attempts", () => {
  const RUN = "33333333-3333-4333-8333-333333333333";
  const NOW = 1_000_000;

  it("counts from when the run was queued, not when the page opened", () => {
    // Opened again 95 seconds after the turn was sent: the clock keeps 1:35.
    const live = startLive(RUN, "running", 95_000, NOW);
    expect(live.since).toBe(NOW - 95_000);
    expect(elapsed(NOW - live.since)).toBe("1:35");
    expect(live).toMatchObject({ text: "", tools: [], waitingFor: undefined });
  });

  it("starts at now without an elapsed time, and never in the future", () => {
    expect(sinceOf(undefined, NOW)).toBe(NOW);
    expect(sinceOf(-5_000, NOW)).toBe(NOW);
  });

  it("sets the clock from the stream's first status", () => {
    const live = startLive(RUN, "queued", 0, NOW);
    const next = liveOnStatus(
      live,
      { status: "running", elapsedMs: 42_000 },
      NOW + 10,
    );
    expect(next.status).toBe("running");
    expect(next.since).toBe(NOW + 10 - 42_000);
    // A later status without it keeps the clock.
    expect(liveOnStatus(next, { status: "running" }, NOW + 5_000).since).toBe(
      next.since,
    );
  });

  it("keeps what was streamed on an ordinary status change", () => {
    const live = {
      ...startLive(RUN, "running", 0, NOW),
      text: "Booking",
      tools: ["brokk_memory_read"],
    };
    expect(liveOnStatus(live, { status: "running" }, NOW)).toMatchObject({
      text: "Booking",
      tools: ["brokk_memory_read"],
    });
  });

  it("drops the attempt's text and steps when the run waits for its sandbox", () => {
    const live = {
      ...startLive(RUN, "running", 0, NOW),
      text: "Let me open the shop's page",
      tools: ["brokk_web_fetch"],
    };
    const waiting = liveOnStatus(live, { status: "waiting_sandbox" }, NOW);
    expect(waiting).toMatchObject({
      status: "waiting_sandbox",
      text: "",
      tools: [],
      since: live.since,
    });
  });
});

describe("a bot at work", () => {
  it("puts the reply above the run's first card, and starts a paragraph after each card", () => {
    const live = startLive("r", "running", undefined, 0);
    expect(liveOnCard(live)).toBe(live);
    const once = liveOnCard({ ...live, text: "Changing it. " });
    expect(once.text).toBe("Changing it.\n\n");
    // A second card with nothing said between them adds nothing.
    expect(liveOnCard(once).text).toBe(once.text);

    const turns = [
      { id: "1", role: "card" as const, runId: "old" },
      { id: "2", role: "owner" as const, runId: null },
      { id: "3", role: "card" as const, runId: "r" },
      { id: "4", role: "card" as const, runId: "r" },
    ];
    expect(firstCardOf(turns, "r")).toBe("3");
    expect(firstCardOf(turns, "new")).toBeUndefined();
    expect(firstCardOf(turns, undefined)).toBeUndefined();
    // Steered after the cards: the reply goes below the new message.
    expect(
      firstCardOf([...turns, { id: "5", role: "owner", runId: null }], "r"),
    ).toBeUndefined();
  });

  it("stops with an empty box while the bot answers, and sends otherwise", () => {
    expect(composerAction(true, " \n", 0)).toBe("stop");
    expect(composerAction(true, "shorter please", 0)).toBe("send");
    expect(composerAction(true, "", 1)).toBe("send");
    expect(composerAction(false, "", 0)).toBe("send");
  });

  it("counts the bots working and queued", () => {
    const bots = (...a: ("working" | "queued" | null)[]) =>
      a.map((activity) => ({ activity }));
    expect(activityLine(bots(null, null))).toBeUndefined();
    expect(activityLine(bots("working", null, "queued", "queued"))).toBe(
      "1 working, 2 queued",
    );
  });
});

describe("formatMs", () => {
  it("never reads 60 seconds after the minutes", () => {
    expect(formatMs(119_600)).toBe("2 min 0 s");
    expect(formatMs(61_200)).toBe("1 min 1 s");
  });
});
