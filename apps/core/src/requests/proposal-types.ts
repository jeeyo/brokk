// The proposal service's types and the approval card (Phase 5 addendum,
// "The approval card" and "Service"). Written by Step 0; Phase 5 lane B owns
// it after.

import type { CardView, RequestFilter, StampView } from "../services.js";

export type ProposalAction =
  | "create_event"
  | "change_event"
  | "delete_event"
  | "create_task"
  | "change_task"
  | "delete_task";

export interface CollectionView {
  id: string;
  name: string;
  kind: "events" | "tasks" | "both";
  brokk: boolean;
  writable: boolean;
}

/** One copied source message of a proposal. */
export interface ProposalSourceMessage {
  eventSeq: number;
  chatName: string | null;
  chatKind: string;
  senderName: string | null;
  fromOwner: boolean;
  sentAt: string;
  text: string | null;
}

/** `requests.source` of a proposal: a copy, so the card still shows it after the messages are gone. */
export type ProposalSource =
  | { kind: "messages"; messages: ProposalSourceMessage[] }
  | { kind: "owner_turn"; turnId: string; at: string; text: string }
  | { kind: "handed_task"; requestId: string; text: string };

export interface DateLine {
  /** "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)" */
  text: string;
  /** "วันเสาร์ที่ 21 พฤศจิกายน พ.ศ. 2569 เวลา 19:00 ถึง 21:00 น." */
  thai: string;
  /** "3 days after the message (Wednesday 18 November 2026)" */
  relative: string;
  /** The proposed date is before the message (or request): shown in the warning colour. */
  warning: boolean;
}

export interface ApprovalCardView {
  integration: "caldav" | "line";
  action: ProposalAction | "send_message";
  itemKind: "event" | "task" | "message";
  /** "New event", "Change event", "Delete event", "New task", "Change task", "Delete task", "Send LINE message" */
  heading: string;
  /** The calendar or task list; for a message, the chat. */
  target: { collection: string; name: string };
  /** The proposed date; for a change, also in rows. */
  when: DateLine | null;
  rows: { label: string; old: string | null; new: string | null }[];
  /** The stored copy. */
  source: ProposalSource;
  /** Phase 3's stamp text and lines. */
  stamp: StampView;
  attempts: number;
  /** For a message, `itemRef` is LINE's message id. */
  result: {
    itemRef: string;
    outcome: "done" | "already_applied";
    /** A message that went out without end-to-end encryption. */
    plain?: boolean;
  } | null;
  /** A message the owner lets go out without end-to-end encryption, if the chat takes no other. */
  allowPlain?: boolean;
}

export interface ProposalService {
  /** Kind proposal only. */
  list(filter: RequestFilter): Promise<CardView[]>;
  get(id: string): Promise<CardView>;
  /** `not_proposed` unless `proposed`. Returns the card in state `approved`. */
  approve(id: string): Promise<CardView>;
  dismiss(id: string): Promise<CardView>;
  /** `not_failed` unless `failed`. */
  retry(id: string): Promise<CardView>;
  /** `list_collections` through brokk-caldav. */
  /** The account's calendars (Phase 11: a user's own Radicale account). */
  collections(account: string): Promise<CollectionView[]>;
  /** Starts the executor and marks left-over `executing` proposals failed. */
  start(): void;
  stop(): Promise<void>;
}
