// The approval card's data (Phase 5 addendum, "The approval card"): fixed
// headings and rows, old and new values for a change, the target, the date
// line, the source and the stamp.

import { describe, expect, it } from "vitest";
import { toApprovalCard } from "./approval-card.js";
import type { RequestRow } from "./confirm-card.js";

const TZ = "Asia/Bangkok";

function row(p: Partial<RequestRow>): RequestRow {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "proposal",
    subject: "caldav",
    action: "create_event",
    bot_id: "00000000-0000-4000-8000-0000000000b0",
    run_id: "00000000-0000-4000-8000-0000000000a0",
    conversation_id: null,
    relay_conversation_id: null,
    target_id: null,
    target_version: null,
    state: "proposed",
    before: null,
    after: null,
    result: null,
    failure: null,
    source: {
      kind: "messages",
      messages: [
        {
          eventSeq: 1,
          chatName: "Friends",
          chatKind: "group",
          senderName: "Somchai",
          fromOwner: false,
          sentAt: "2026-11-18T02:58:00.000Z",
          text: "Dinner on Saturday at 7?",
        },
        {
          eventSeq: 2,
          chatName: "Friends",
          chatKind: "group",
          senderName: null,
          fromOwner: true,
          sentAt: "2026-11-18T03:00:00.000Z",
          text: "Yes!",
        },
      ],
    },
    coverage: null,
    attempts: 0,
    expires_at: "2026-11-25T03:00:00.000Z",
    answered_at: null,
    created_at: "2026-11-18T03:01:00.000Z",
    updated_at: "2026-11-18T03:01:00.000Z",
    ...p,
  };
}

const ctx = { timeZone: TZ, chatNames: {} };

describe("approval card", () => {
  it("draws a new event with the date in full, the target and the source", () => {
    const card = toApprovalCard(
      row({
        after: {
          collection: "owner/brokk-events",
          title: "Dinner with friends",
          allDay: false,
          start: "2026-11-21T19:00:00+07:00",
          end: "2026-11-21T21:00:00+07:00",
          location: "Sukhumvit",
        },
      }),
      "digester",
      ctx,
    );
    expect(card.heading).toBe("New event");
    const a = card.approval;
    expect(a).not.toBeNull();
    expect(a?.target).toEqual({
      collection: "owner/brokk-events",
      name: "brokk events",
    });
    expect(a?.when?.text).toBe(
      "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
    );
    expect(a?.when?.thai).toContain("พ.ศ. 2569");
    expect(a?.when?.relative).toBe(
      "3 days after the message (Wednesday 18 November 2026)",
    );
    expect(a?.rows).toEqual([
      { label: "Title", old: null, new: "Dinner with friends" },
      {
        label: "When",
        old: null,
        new: "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
      },
      { label: "Location", old: null, new: "Sukhumvit" },
      { label: "Notes", old: null, new: null },
      { label: "Calendar", old: null, new: "brokk events" },
    ]);
    expect(card.rows).toEqual(a?.rows);
    expect(a?.source.kind).toBe("messages");
    expect(a?.stamp.text).toBe("Read no messages from any integration.");
    expect(a?.result).toBeNull();
  });

  it("shows old and new values for a change, and only old ones for a delete", () => {
    const before = {
      collection: "owner/brokk-events",
      title: "Dinner",
      allDay: false,
      start: "2026-11-21T12:00:00.000Z",
      end: "2026-11-21T14:00:00.000Z",
      location: null,
      notes: null,
    };
    const change = toApprovalCard(
      row({
        action: "change_event",
        before,
        after: {
          start: "2026-11-21T20:00:00+07:00",
          end: "2026-11-21T22:00:00+07:00",
        },
      }),
      "digester",
      ctx,
    );
    expect(change.heading).toBe("Change event");
    const when = change.rows.find((r) => r.label === "When");
    expect(when).toEqual({
      label: "When",
      old: "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
      new: "Saturday 21 November 2026, 20:00 to 22:00 (Asia/Bangkok)",
    });
    expect(change.rows.find((r) => r.label === "Title")).toEqual({
      label: "Title",
      old: "Dinner",
      new: "Dinner",
    });
    expect(change.approval?.when?.text).toContain("20:00 to 22:00");

    const del = toApprovalCard(
      row({ action: "delete_event", before, after: {} }),
      "digester",
      ctx,
    );
    expect(del.heading).toBe("Delete event");
    expect(del.rows.every((r) => r.new === null)).toBe(true);
    expect(del.rows.find((r) => r.label === "Title")?.old).toBe("Dinner");
  });

  it("draws tasks with Due, Done and Task list, and a done card with its outcome", () => {
    const card = toApprovalCard(
      row({
        action: "create_task",
        state: "done",
        after: {
          collection: "owner/brokk-tasks",
          title: "Book the table",
          dueDate: "2026-11-20",
        },
        result: {
          itemId: "00000000-0000-4000-8000-000000000001",
          itemRef:
            "owner/brokk-tasks/brokk-00000000-0000-4000-8000-000000000001.ics",
          outcome: "already_applied",
        },
      }),
      "digester",
      ctx,
    );
    expect(card.heading).toBe("New task");
    expect(card.rows.map((r) => r.label)).toEqual([
      "Title",
      "Due",
      "Notes",
      "Done",
      "Task list",
    ]);
    expect(card.rows.find((r) => r.label === "Due")?.new).toBe(
      "Friday 20 November 2026",
    );
    expect(card.rows.find((r) => r.label === "Task list")?.new).toBe(
      "brokk tasks",
    );
    expect(card.approval?.result).toEqual({
      itemRef:
        "owner/brokk-tasks/brokk-00000000-0000-4000-8000-000000000001.ics",
      outcome: "already_applied",
    });
  });

  it("explains a failure with the proposal's fixed sentence", () => {
    const card = toApprovalCard(
      row({ state: "failed", failure: "changed_since", after: {} }),
      "digester",
      ctx,
    );
    expect(card.failureText).toContain(
      "The item changed after this was proposed; ask for a new proposal",
    );
    const interrupted = toApprovalCard(
      row({ state: "failed", failure: "interrupted", after: {} }),
      "digester",
      ctx,
    );
    expect(interrupted.failureText).toContain("You can retry");
  });

  it("counts from the owner's request for an owner turn", () => {
    const card = toApprovalCard(
      row({
        source: {
          kind: "owner_turn",
          turnId: "t",
          at: "2026-11-18T03:00:00.000Z",
          text: "add dinner on Saturday",
        },
        after: {
          collection: "owner/brokk-events",
          title: "Dinner",
          allDay: true,
          startDate: "2026-11-21",
        },
      }),
      "digester",
      ctx,
    );
    expect(card.approval?.when).toMatchObject({
      text: "Saturday 21 November 2026, all day",
      relative: "3 days after your request",
    });
  });
});
