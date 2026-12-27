import { describe, expect, it } from "vitest";
import {
  cardRows,
  heading,
  toCard,
  type RequestRow,
} from "../requests/confirm-card.js";
import { cutText, isDue } from "../runs/checkpoint.js";
import type { Coverage } from "../services.js";
import { combineReads, stampText } from "./coverage-stamp.js";

const TZ = "Asia/Bangkok";

function cov(over: Partial<Coverage["lines"][number]> = {}): Coverage {
  return {
    version: 1,
    builtAt: "2026-11-18T06:04:12+07:00",
    nothing: false,
    lines: [
      {
        integration: "line",
        from: "2026-11-18T00:00:00+07:00",
        to: "2026-11-18T06:00:00+07:00",
        messages: 212,
        chats: 9,
        late: { count: 0, sentFrom: null, sentTo: null },
        leftOut: 0,
        disconnected: [],
        ...over,
      },
    ],
  };
}

const today = new Date("2026-11-18T03:00:00Z");

describe("stamp text", () => {
  it("writes the addendum's forms", () => {
    expect(stampText(cov(), TZ, 300, today)).toBe(
      "LINE, 00:00 to 06:00, 212 messages in 9 chats",
    );
    expect(
      stampText(
        cov({
          disconnected: [
            {
              from: "2026-11-18T02:10:00+07:00",
              to: "2026-11-18T02:25:00+07:00",
              ongoing: false,
            },
          ],
        }),
        TZ,
        300,
        today,
      ),
    ).toBe(
      "LINE, 00:00 to 06:00, 212 messages in 9 chats, disconnected 02:10 to 02:25",
    );
    expect(
      stampText(
        cov({
          late: {
            count: 3,
            sentFrom: "2026-11-18T01:10:00+07:00",
            sentTo: "2026-11-18T01:40:00+07:00",
          },
          leftOut: 120,
        }),
        TZ,
        300,
        today,
      ),
    ).toBe(
      "LINE, 00:00 to 06:00, 212 messages in 9 chats; 3 late arrivals sent 01:10 to 01:40; 120 older messages left out (limit 300)",
    );
    expect(
      stampText(
        cov({
          disconnected: [
            {
              from: "2026-11-18T05:40:00+07:00",
              to: "2026-11-18T06:00:00+07:00",
              ongoing: true,
            },
          ],
        }),
        TZ,
        300,
        today,
      ),
    ).toContain("disconnected since 05:40");
    expect(
      stampText({ ...cov(), nothing: true, lines: [] }, TZ, 300, today),
    ).toBe("Read no messages from any integration.");
  });

  it("adds dates when the window spans days or is not today", () => {
    const c = cov({
      from: "2026-11-17T18:00:00+07:00",
      to: "2026-11-18T00:00:00+07:00",
    });
    expect(stampText(c, TZ, 300, today)).toBe(
      "LINE, 17 Nov 18:00 to 18 Nov 00:00, 212 messages in 9 chats",
    );
  });

  it("combines read rows per integration with distinct messages and chats", () => {
    const lines = combineReads([
      {
        integration: "line",
        window_from: "2026-11-17T17:00:00Z",
        window_to: "2026-11-17T23:00:00Z",
        event_seqs: [1, 2, 3],
        chat_ids: ["a", "b"],
        late_seqs: [3],
        left_out: 50,
      },
      {
        integration: "line",
        window_from: "2026-11-17T16:00:00Z",
        window_to: "2026-11-17T20:00:00Z",
        event_seqs: ["3", "4"],
        chat_ids: ["b", "c"],
        late_seqs: [],
        left_out: 0,
      },
    ]);
    expect(lines).toEqual([
      {
        integration: "line",
        from: "2026-11-17T16:00:00.000Z",
        to: "2026-11-17T23:00:00.000Z",
        messages: 4,
        chats: 3,
        leftOut: 50,
        lateSeqs: [3],
      },
    ]);
  });
});

describe("confirmation cards", () => {
  const ctx = { timeZone: TZ, chatNames: { c1: "Family" } };

  it("draws fixed rows with schedules in words", () => {
    expect(heading("timer", "edit")).toBe("Change timer");
    const rows = cardRows(
      "timer",
      {
        label: "A",
        schedule: { times: ["06:00"], days: null },
        instruction: "x",
        enabled: true,
      },
      { schedule: { times: ["07:00"], days: null } },
      ctx,
    );
    expect(rows.map((r) => r.label)).toEqual([
      "Label",
      "Schedule",
      "Instruction",
      "Enabled",
    ]);
    expect(rows[1]).toEqual({
      label: "Schedule",
      old: "Every day at 06:00 (Asia/Bangkok)",
      new: "Every day at 07:00 (Asia/Bangkok)",
    });
    expect(rows[0]).toEqual({ label: "Label", old: "A", new: "A" });
  });

  it("has null old values for a create and null new values for a delete", () => {
    const base: RequestRow = {
      id: "r",
      kind: "confirmation",
      subject: "trigger",
      action: "delete",
      bot_id: "b",
      run_id: null,
      conversation_id: null,
      relay_conversation_id: null,
      target_id: null,
      target_version: null,
      state: "proposed",
      before: {
        label: "Q",
        integration: "line",
        filter: {
          chatKind: "group",
          chatIds: ["c1"],
          excludeChatIds: null,
          fromOwner: false,
          mentionsOwner: null,
          kinds: null,
        },
        instruction: "i",
        collectSeconds: 300,
        enabled: true,
      },
      after: null,
      result: null,
      failure: null,
      attempts: 0,
      expires_at: "2026-11-25T00:00:00Z",
      answered_at: null,
      created_at: "2026-11-18T00:00:00Z",
      updated_at: "2026-11-18T00:00:00Z",
    };
    const c = toCard(base, "digester", ctx);
    expect(c.heading).toBe("Delete trigger");
    expect(c.rows.every((r) => r.new === null)).toBe(true);
    expect(c.rows.find((r) => r.label === "Chats")?.old).toBe(
      "Group chats; only Family; not your own messages",
    );
    expect(c.rows.find((r) => r.label === "Collection period")?.old).toBe(
      "5 minutes",
    );
  });
});

describe("checkpoint rules", () => {
  it("is due past 40 turns or 60 000 characters", () => {
    const cfg = { checkpointTurns: 40, checkpointChars: 60_000 };
    const turns = (n: number) => Array.from({ length: n }) as never[];
    expect(
      isDue(
        { checkpointText: null, throughSeq: 0, turns: turns(40), chars: 100 },
        cfg,
      ),
    ).toBe(false);
    expect(
      isDue(
        { checkpointText: null, throughSeq: 0, turns: turns(41), chars: 100 },
        cfg,
      ),
    ).toBe(true);
    expect(
      isDue(
        { checkpointText: null, throughSeq: 0, turns: turns(2), chars: 60_001 },
        cfg,
      ),
    ).toBe(true);
    expect(
      isDue(
        { checkpointText: null, throughSeq: 0, turns: turns(81), chars: 1 },
        cfg,
        2,
      ),
    ).toBe(true);
  });

  it("cuts a long summary at a line break and marks it", () => {
    const text = Array.from(
      { length: 100 },
      (_, i) => `line ${i} ${"x".repeat(90)}`,
    ).join("\n");
    const cut = cutText(text, 8000);
    expect(cut.length).toBeLessThanOrEqual(8000);
    expect(cut).toMatch(/\n\[cut: the summary was longer than allowed\]$/);
    expect(cutText("short", 8000)).toBe("short");
  });
});
