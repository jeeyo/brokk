// The services the Phase 3 route files call (addendum, "Routes"). Lane B
// implements them; lane C's routes depend only on these types, so a route
// test can pass a test double.
//
// Conventions:
// - Every time is an ISO 8601 string with offset; every id a UUID string.
// - A service refuses with `ServiceError(code, field?)`; the route answers
//   with `{ error: code, field? }` and the status from SERVICE_ERROR_STATUS.
// - List calls take `Page` (`before`: an id or ISO time, `limit` default 50,
//   at most 200; the service clamps it).
// - Inputs arrive as the parsed JSON body, unchecked (`unknown`); the
//   service checks them and answers `bad_input` naming the field.

import type { WatchOutcome, WatchSource } from "@brokk/db";
import type { StoredView, ViewSummary } from "@brokk/views";
import type { WebSocket } from "ws";
import type { BotRegistryView, RegistryService } from "./bot-registry/types.js";
import type { OwnedKind } from "./http/ownership.js";
import type { MemoryService } from "./memory/types.js";
import type {
  ApprovalCardView,
  ProposalService,
} from "./requests/proposal-types.js";

export const SERVICE_ERROR_STATUS = {
  bad_input: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  busy: 409,
  not_proposed: 409,
  not_failed: 409,
  conflict: 409,
  internal: 500,
  // Phase 5: the calendar server cannot be reached.
  unavailable: 503,
  // Phase 7: the sandbox feature is off.
  sandbox_disabled: 409,
  // Attaching a file to a bot that does not hold the shell.
  needs_shell: 409,
  // Attaching a file where no bot can run commands, so none could read it.
  files_unavailable: 409,
  // Turning the shell off while the bot holds a skill (field: the skill).
  sandbox_in_use: 409,
  // An attachment over BOT_FILE_MAX_BYTES.
  too_large: 413,
  // Phase 11 step 3: past one of the user's limits (field: which).
  limit_reached: 409,
} as const;

export type ServiceErrorCode = keyof typeof SERVICE_ERROR_STATUS;

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;
  readonly field: string | undefined;
  readonly status: number;
  constructor(code: ServiceErrorCode, field?: string) {
    super(code);
    this.name = "ServiceError";
    this.code = code;
    this.field = field;
    this.status = SERVICE_ERROR_STATUS[code];
  }
}

export function isServiceError(e: unknown): e is ServiceError {
  return e instanceof ServiceError;
}

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;

export interface Page {
  before?: string | undefined;
  limit?: number | undefined;
}

// ---------------------------------------------------------------- shared

export type RunOrigin = "owner" | "timer" | "trigger" | "handed_task" | "watch";
export type RunStatus =
  | "queued"
  | "waiting_sandbox"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "cancelled";
export type RunFailure =
  | "deadline"
  | "harness_unavailable"
  | "workspace_refused"
  | "too_large"
  | "session_failed"
  | "checkpoint_failed"
  | "interrupted_by_restart"
  | "cancelled"
  // Phase 7
  | "sandbox_unavailable"
  // Phase 11 step 3: refused, past the user's runs for today
  | "daily_limit";

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

/** Addendum, "Timer schedule". */
export interface TimerSchedule {
  times: string[];
  days: Weekday[] | null;
}

/** Addendum, "Trigger filter". */
export interface TriggerFilter {
  chatKind: "group" | "direct" | "feed" | null;
  chatIds: string[] | null;
  excludeChatIds: string[] | null;
  fromOwner: boolean | null;
  mentionsOwner: true | null;
  kinds: string[] | null;
}

/** The stored stamp (addendum, "Coverage stamp"); the same shape as `CoverageStampLine` in @brokk/db. */
export interface CoverageLine {
  integration: string;
  from: string;
  to: string;
  messages: number;
  chats: number;
  late: { count: number; sentFrom: string | null; sentTo: string | null };
  leftOut: number;
  disconnected: { from: string; to: string | null; ongoing: boolean }[];
}

export interface Coverage {
  version: 1;
  builtAt: string;
  nothing: boolean;
  lines: CoverageLine[];
}

/** The stamp as the API returns it: the one text the web UI shows, and its lines. */
export interface StampView {
  text: string;
  lines: CoverageLine[];
}

// ---------------------------------------------------------------- bots

export interface BotSummary {
  id: string;
  name: string;
  /** Phase 9: the bot's one conversation. */
  conversationId: string;
  /** Phase 9: the newest turn, as one short line, or null when there is none. */
  lastTurn: { role: TurnRole; line: string; at: string } | null;
  /** Phase 9: turns by the bot (not the owner's) the owner has not seen. */
  unread: number;
  /** Phase 9: the bot's cards still waiting for an answer. */
  waitingCards: number;
  timers: number;
  triggers: number;
  /** Any of its timers or triggers is paused. */
  paused: boolean;
  /** Its messages and alerts send no push. */
  muted: boolean;
  /**
   * `working` while one of its runs is running (or waits for its sandbox),
   * `queued` while one only waits for its turn, else null.
   */
  activity: "working" | "queued" | null;
  lastRunAt: string | null;
  /** Phase 11 step 5: a newer registry version offered (not dismissed), or null. */
  updateAvailable: number | null;
}

export interface GrantView {
  integration: string;
  capabilities: string[];
}

export interface TimerView {
  id: string;
  botId: string;
  label: string;
  schedule: TimerSchedule;
  /** The schedule in words, for example "Every day at 00:00 and 12:00 (Asia/Bangkok)". */
  scheduleText: string;
  instruction: string;
  enabled: boolean;
  pausedAt: string | null;
  failureStreak: number;
  lastDueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Phase 13: a watch, as the owner sees it. */
export interface WatchView {
  id: string;
  botId: string;
  label: string;
  source: WatchSource;
  /** The source in words, with the integration's title and chat names. */
  sourceText: string;
  choices: string[];
  ownerNames: string[];
  sensitivity: "high" | "normal" | "low";
  instruction: string;
  everyMinutes: number;
  hours: { from: string; to: string } | null;
  /** How often and when, in words. */
  timingText: string;
  maxWakesPerDay: number;
  wakesToday: number;
  lastCheckedAt: string | null;
  lastJudged: {
    outcome: WatchOutcome;
    probability: number | null;
    at: string;
  } | null;
  enabled: boolean;
  pausedAt: string | null;
  failureStreak: number;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerView {
  id: string;
  botId: string;
  label: string;
  integration: string;
  filter: TriggerFilter;
  /** The filter in words, with chat names. */
  filterText: string;
  /** Latest stored chat name for each chat id in the filter. */
  chatNames: Record<string, string | null>;
  instruction: string;
  collectSeconds: number;
  enabled: boolean;
  pausedAt: string | null;
  failureStreak: number;
  createdAt: string;
  updatedAt: string;
}

/** The settings a bot has in Phase 3 (`setting_change` names these only). */
export interface BotSettings {
  targetCalendar?: string | null;
  targetTaskList?: string | null;
}

export interface BotView {
  id: string;
  name: string;
  /** Phase 9: the bot's one conversation. */
  conversationId: string;
  instructions: string;
  instructionsEdited: boolean;
  offeredInstructions: { offered: boolean; version: string | null };
  settings: BotSettings;
  grants: GrantView[];
  toolGrants: string[];
  /** Its messages and alerts send no push. */
  muted: boolean;
  timers: TimerView[];
  triggers: TriggerView[];
  /** Phase 13 */
  watches: WatchView[];
  /** Phase 11 step 5: where it came from in the registry, and what it published. */
  registry: BotRegistryView;
  createdAt: string;
  updatedAt: string;
}

export interface BotService {
  /** Phase 11: one user's bots. */
  list(userId: string): Promise<BotSummary[]>;
  /** Body `{ name, instructions }`, for that user. `conflict` field `name` when they have one so named. */
  create(input: unknown, userId: string): Promise<BotView>;
  get(id: string): Promise<BotView>;
  /** Body: any of `name`, `instructions`, `settings`, `toolGrants`. */
  update(id: string, input: unknown): Promise<BotView>;
  remove(id: string): Promise<void>;
  /** `conflict` when nothing is offered. */
  applyDefault(id: string): Promise<BotView>;
  /** Body `{ capabilities }`. Creates timer marks for a new `events` grant. */
  putGrant(
    botId: string,
    integration: string,
    input: unknown,
  ): Promise<GrantView>;
  removeGrant(botId: string, integration: string): Promise<void>;
  /** The user's LINE chats, and whether the bot may send to each. `not_found` with LINE off. */
  lineChats(botId: string): Promise<LineChatChoice[]>;
  /**
   * Body `{ chatIds, plainChatIds? }`: the whole list the bot may send to, and
   * those of them that may get messages without end-to-end encryption.
   */
  putLineChats(botId: string, input: unknown): Promise<LineChatChoice[]>;
}

export interface LineChatChoice {
  id: string;
  name: string | null;
  kind: string;
  allowed: boolean;
  /** May be sent without end-to-end encryption, if the chat takes no other. */
  allowPlain: boolean;
}

// ---------------------------------------------------------------- schedules

export interface ScheduleService {
  listTimers(botId: string): Promise<TimerView[]>;
  /** Body `{ label, schedule, instruction, enabled? }`. */
  createTimer(botId: string, input: unknown): Promise<TimerView>;
  /** Body: any of `label`, `schedule`, `instruction`, `enabled`. */
  updateTimer(id: string, input: unknown): Promise<TimerView>;
  removeTimer(id: string): Promise<void>;
  resumeTimer(id: string): Promise<TimerView>;

  listTriggers(botId: string): Promise<TriggerView[]>;
  /** Body `{ label, integration, filter, instruction, collectSeconds?, enabled? }`. */
  createTrigger(botId: string, input: unknown): Promise<TriggerView>;
  /** Body: any of `label`, `filter`, `instruction`, `collectSeconds`, `enabled`. */
  updateTrigger(id: string, input: unknown): Promise<TriggerView>;
  removeTrigger(id: string): Promise<void>;
  resumeTrigger(id: string): Promise<TriggerView>;

  // Phase 13
  listWatches(botId: string): Promise<WatchView[]>;
  /** Body: `label`, `source`, `choices`, `instruction`; the rest has defaults. */
  createWatch(botId: string, input: unknown): Promise<WatchView>;
  /** Body: any field of a watch. */
  updateWatch(id: string, input: unknown): Promise<WatchView>;
  removeWatch(id: string): Promise<void>;
  resumeWatch(id: string): Promise<WatchView>;
}

// ---------------------------------------------------------------- requests

export type RequestKind = "confirmation" | "proposal";
export type RequestState =
  | "proposed"
  | "approved"
  | "executing"
  | "done"
  | "failed"
  | "dismissed"
  | "expired";
export type RequestFailure =
  | "changed_since"
  | "target_missing"
  | "invalid_now"
  | "internal"
  // Phase 5
  | "unavailable"
  | "interrupted"
  // Phase 9
  | "needs_access"
  // A LINE message
  | "not_allowed"
  | "unconfirmed"
  | "refused"
  | "plain_only";

/** Card data (addendum, "Confirmation card flow"). */
export interface CardView {
  requestId: string;
  kind: RequestKind;
  subject: string;
  action: string;
  state: RequestState;
  bot: { id: string; name: string };
  heading: string;
  rows: { label: string; old: string | null; new: string | null }[];
  expiresAt: string;
  createdAt: string;
  answeredAt: string | null;
  failure: RequestFailure | null;
  /** The fixed sentence for `failure`, or null. */
  failureText: string | null;
  runId: string | null;
  /** Phase 5: the approval card of a proposal; null for a confirmation. */
  approval: ApprovalCardView | null;
}

export interface RequestFilter extends Page {
  /** Phase 11: only this user's bots (set by the routes from the session). */
  userId?: string | undefined;
  state?: RequestState | undefined;
  botId?: string | undefined;
  kind?: RequestKind | undefined;
}

export interface RequestService {
  list(filter: RequestFilter): Promise<CardView[]>;
  get(id: string): Promise<CardView>;
  /** `not_proposed` unless the request is `proposed`. */
  confirm(id: string): Promise<CardView>;
  /** `not_proposed` unless the request is `proposed`. */
  dismiss(id: string): Promise<CardView>;
  /** `not_failed` unless the request is `failed`. */
  retry(id: string): Promise<CardView>;
}

// ---------------------------------------------------------------- conversations

export interface ConversationSummary {
  id: string;
  botId: string;
  title: string | null;
  createdAt: string;
  lastTurnAt: string | null;
}

export type TurnRole = "owner" | "bot" | "card" | "note" | "view" | "mark";

/** Phase 9: the feed post or alert a timer or trigger run's `bot` turn shows. */
export interface TurnPost {
  kind: "feed" | "alert";
  id: string;
  /** An alert's title. */
  title: string | null;
  stamp: StampView;
  /** An alert's draft reply. */
  draftReply: string | null;
  /** How the run started. */
  origin: RunOrigin | null;
}

export interface TurnView {
  id: string;
  seq: number;
  role: TurnRole;
  text: string | null;
  requestId: string | null;
  runId: string | null;
  /** Phase 6: the view of a `view` turn; null once the owner deleted it. */
  viewId: string | null;
  /** Phase 9: the post or alert this turn shows, or null. */
  post: TurnPost | null;
  /**
   * For a `bot` turn: how long its run took, from queued to ended. Null while
   * the run goes on, and for every other turn.
   */
  tookMs: number | null;
  createdAt: string;
}

export interface ConversationView {
  conversation: ConversationSummary & {
    /** Queued or running owner runs of this conversation (0 or 1). */
    waiting: number;
    /** The latest owner run failed with `checkpoint_failed`: offer to start fresh. */
    offerNew: boolean;
    /** Phase 9: the bot's name. */
    botName: string;
    /** Phase 9: the newest turn the owner had seen before this read. */
    readSeq: number;
    /** Phase 9: the turn the bot's history starts after (0: from the start). */
    freshFromSeq: number;
  };
  /** Oldest first. */
  turns: TurnView[];
  /** The card data for each `card` turn on this page, by request id. */
  cards: Record<string, CardView>;
  /** Phase 6: the stored view for each `view` turn on this page, by view id. */
  views: Record<string, StoredView>;
}

export interface ConversationService {
  list(botId: string, page: Page): Promise<ConversationSummary[]>;
  /** Phase 9: the bot's one conversation (there is never a second). */
  create(botId: string): Promise<ConversationSummary>;
  /** Turns with `seq` below `beforeSeq` (newest page when absent), up to `limit` (default 100). */
  get(
    id: string,
    page: { beforeSeq?: number | undefined; limit?: number | undefined },
  ): Promise<ConversationView>;
  /** Body `{ title }`. */
  rename(id: string, input: unknown): Promise<ConversationSummary>;
  /** Removes turns and checkpoints and empties its runs' content; the bot gets an empty conversation. */
  remove(id: string): Promise<void>;
  /** Phase 9: the bot is no longer given the turns so far as history. */
  startFresh(id: string): Promise<ConversationSummary>;
  /** Phase 9: the owner has seen every turn so far. */
  markRead(id: string): Promise<void>;
  /**
   * Body `{ text }`, 1 to 20 000 characters. While an owner run is queued or
   * running the message goes to that run (`steered`); `busy` while it is
   * being stopped.
   */
  addTurn(
    id: string,
    input: unknown,
  ): Promise<{ turnId: string; runId: string; steered: boolean }>;
}

// ---------------------------------------------------------------- runs

/** One server-sent event of GET /api/runs/{id}/events. */
export type RunEvent =
  | {
      type: "status";
      status: RunStatus;
      /** Only on the stream's first event: time since the run was queued. */
      elapsedMs?: number;
    }
  | { type: "text"; text: string }
  | { type: "tool"; tool: string; outcome: "ok" | "refused" | "error" }
  | { type: "card"; requestId: string }
  | { type: "done" };

export interface RunSummary {
  id: string;
  botId: string;
  botName: string;
  origin: RunOrigin;
  status: RunStatus;
  failure: RunFailure | null;
  timerId: string | null;
  triggerId: string | null;
  /** Phase 13 */
  watchId: string | null;
  conversationId: string | null;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  messageCount: number;
  toolCalls: number;
  /** Phase 7: first move to `waiting_sandbox`, and how often it waited. */
  waitingSince: string | null;
  sandboxWaits: number;
}

export interface ReadMessageView {
  id: string;
  chatId: string;
  chatName: string | null;
  chatKind: string;
  senderName: string | null;
  fromOwner: boolean;
  kind: string;
  text: string | null;
  sentAt: string;
  storedAt: string;
  late: boolean;
}

export interface RunReadView {
  integration: string;
  source: "batch" | "read";
  readName: string | null;
  windowFrom: string;
  windowTo: string;
  leftOut: number;
  /** Read from `events` while they exist; null after retention emptied the run. */
  messages: ReadMessageView[] | null;
  messageCount: number;
  chatCount: number;
  lateCount: number;
}

export interface ToolCallView {
  id: number;
  tool: string;
  startedAt: string;
  durationMs: number;
  outcome: "ok" | "refused" | "error";
  errorCode: string | null;
  arguments: unknown;
  result: unknown;
}

export type WrongTargetKind = "feed_post" | "alert" | "request" | "run";

export interface WrongMarkView {
  id: string;
  runId: string;
  targetKind: WrongTargetKind;
  targetId: string;
  note: string | null;
  createdAt: string;
}

export interface RunView extends RunSummary {
  instruction: string | null;
  prompt: string | null;
  output: string | null;
  startBy: string | null;
  deadlineAt: string | null;
  durations: {
    queueWaitMs: number | null;
    sessionMs: number | null;
    modelMs: number | null;
    toolMs: number | null;
  };
  tokens: { in: number | null; out: number | null; reasoning: number | null };
  reads: RunReadView[];
  toolCalls: number;
  toolCallList: ToolCallView[];
  stamp: StampView;
  wrong: WrongMarkView[];
  traceId: string | null;
  contentEmptied: boolean;
  /** Feed posts, alerts and requests this run wrote, for the run page. */
  outputs: { feedPostIds: string[]; alertIds: string[]; requestIds: string[] };
  /** Phase 6: the views this run stored; the page reads each by id. */
  views: { id: string; title: string; createdAt: string }[];
}

export interface RunFilter extends Page {
  /** Phase 11: only this user's bots (set by the routes from the session). */
  userId?: string | undefined;
  botId?: string | undefined;
  origin?: RunOrigin | undefined;
  status?: RunStatus | undefined;
}

export interface QueueView {
  running: {
    /** Empty for another user's run (Phase 11: the queue is shared, the run is not). */
    runId: string;
    botId: string;
    origin: RunOrigin;
    /** False when the run is another user's. */
    mine: boolean;
    startedAt: string;
  } | null;
  queued: {
    runId: string;
    botId: string;
    origin: RunOrigin;
    queuedAt: string;
  }[];
}

export interface RunService {
  list(filter: RunFilter): Promise<RunSummary[]>;
  get(id: string): Promise<RunView>;
  queue(userId?: string): Promise<QueueView>;
  /**
   * Queued runs, and owner runs that wait or run; `conflict` otherwise. A
   * running one is still `running` in the answer: its event stream says when
   * it has stopped.
   */
  cancel(id: string): Promise<RunSummary>;
  /**
   * The run's events, starting with its current status. Ends after `done`
   * (immediately for a run already ended). `signal` stops it early.
   */
  events(id: string, signal: AbortSignal): AsyncIterable<RunEvent>;
  /** Body `{ targetKind, targetId, note? }`. The target must belong to the run; `conflict` when already marked. */
  markWrong(runId: string, input: unknown): Promise<WrongMarkView>;
  removeWrong(id: string): Promise<void>;
}

// ---------------------------------------------------------------- outputs

export interface FeedItemView {
  id: string;
  botId: string;
  botName: string;
  runId: string | null;
  text: string;
  stamp: StampView;
  /** The wrong mark on this item, if any. */
  wrong: WrongMarkView | null;
  handoffRequestId: string | null;
  /** Phase 9: the turn showing this item in the bot's conversation, or null. */
  turnSeq: number | null;
  createdAt: string;
}

export interface AlertSourceView {
  chatName: string | null;
  senderName: string | null;
  sentAt: string;
  text: string | null;
}

export interface AlertView extends Omit<FeedItemView, "handoffRequestId"> {
  /** Phase 6: the alert's short title, or null. */
  title: string | null;
  draftReply: string | null;
  sources: AlertSourceView[];
  readAt: string | null;
}

export interface FeedFilter extends Page {
  /** Phase 11: only this user's bots (set by the routes from the session). */
  userId?: string | undefined;
  botId?: string | undefined;
}

export interface AlertFilter extends FeedFilter {
  unread?: boolean | undefined;
}

export interface OutputService {
  feed(filter: FeedFilter): Promise<FeedItemView[]>;
  removeFeedPost(id: string): Promise<void>;
  alerts(filter: AlertFilter): Promise<AlertView[]>;
  markAlertRead(id: string): Promise<AlertView>;
  removeAlert(id: string): Promise<void>;
}

// ---------------------------------------------------------------- views (Phase 6)

export type { StoredView, ViewSummary };

export interface ViewService {
  /** `not_found` for an unknown id or a non-UUID. */
  get(id: string): Promise<StoredView>;
  /** Newest first. `bad_input` field `botId` for a non-UUID. */
  listForBot(botId: string, page: Page): Promise<ViewSummary[]>;
  /** `not_found` when absent. */
  remove(id: string): Promise<void>;
}

// ---------------------------------------------------------------- push (Phase 6)

export interface PushSubscriptionView {
  id: string;
  label: string | null;
  createdAt: string;
  lastSuccessAt: string | null;
  /** `failure_count > 0` or disabled. */
  failing: boolean;
}

export interface PushTestResult {
  sent: number;
  gone: number;
  failed: number;
}

export interface PushService {
  /** The VAPID public key, or null when `push` is off. */
  publicKey(): string | null;
  list(userId: string): Promise<PushSubscriptionView[]>;
  /** Body `{ endpoint, keys: { p256dh, auth }, label? }`; the same endpoint again answers its id. */
  subscribe(input: unknown, userId: string): Promise<{ id: string }>;
  remove(id: string): Promise<void>;
  test(userId: string): Promise<PushTestResult>;
}

// ---------------------------------------------------------------- sandboxes (Phase 7)

export type SandboxStatus =
  "stopped" | "starting" | "ready" | "stopping" | "failed";
export type SandboxStopReason =
  "idle" | "owner" | "bot_deleted" | "slot" | "expired" | "restart" | "failed";
export type SandboxFailure = "start_timeout" | "create_failed" | "not_ready";
export type ClaimState = "none" | "present" | "deleting";

export interface SandboxConfigView {
  enabled: boolean;
  /** The tool grants that do something here; none with sandboxes off. */
  tools: ("browser" | "shell")[];
  /** False for plain pod sandboxes: they have no screen to open. */
  screen: boolean;
  internalDomain: string | null;
  idleMinutes: number;
}

export interface SandboxView {
  status: SandboxStatus;
  inView: boolean;
  startedAt: string | null;
  readyAt: string | null;
  lastUsedAt: string | null;
  stopReason: SandboxStopReason | null;
  failure: SandboxFailure | null;
  claim: { name: string; state: ClaimState; size: string };
  waitingRuns: number;
}

export interface SandboxOpenView {
  status: SandboxStatus;
  /** Only when `status` is `ready`. Never stored. */
  vncPassword?: string;
}

export interface InternalAccessView {
  hostnames: string[];
  /**
   * Phase 11 step 2: the hostnames this bot may list (its user's
   * allowlist), or null for an admin's bot (any under the internal domain).
   */
  allowed: string[] | null;
}

/** A browser's WebSocket as `ws` gives it after the upgrade. */
export type ScreenSocket = WebSocket;

export interface SandboxService {
  config(): SandboxConfigView;
  get(botId: string): Promise<SandboxView>;
  openView(botId: string): Promise<SandboxOpenView>;
  stop(botId: string): Promise<{ status: SandboxStatus }>;
  deleteDisk(botId: string): Promise<void>;
  getInternalAccess(botId: string): Promise<InternalAccessView>;
  putInternalAccess(botId: string, input: unknown): Promise<InternalAccessView>;
  /** Before the upgrade: not_found, sandbox_disabled, or conflict when not ready. */
  checkScreen(botId: string): Promise<void>;
  /** After the upgrade. Never throws; resolves when both sides are closed. */
  openScreen(botId: string, socket: ScreenSocket): Promise<void>;
  /**
   * A file the owner attaches in the chat, kept until the bot's sandbox is
   * ready (sandbox/files.ts). needs_shell unless the bot holds the shell;
   * files_unavailable where sandboxes have no shell.
   */
  attach(botId: string, name: unknown, bytes: Buffer): Promise<AttachedFile>;
}

export interface AttachedFile {
  id: string;
  name: string;
  size: number;
  /** From the bot's files directory: "uploads/<name>". */
  path: string;
}

// ---------------------------------------------------------------- all

/** Phase 11: whose thing an id names (http/ownership.ts). */
export interface OwnerService {
  of(kind: OwnedKind, id: string): Promise<string | undefined>;
}

/** What `buildServer` receives when the `runs` feature is on. */
export interface Services {
  owners: OwnerService;
  bots: BotService;
  schedules: ScheduleService;
  conversations: ConversationService;
  runs: RunService;
  requests: RequestService;
  outputs: OutputService;
  /** Phase 4 */
  memory: MemoryService;
  /** Phase 5 */
  proposals: ProposalService;
  /** Phase 6 */
  views: ViewService;
  push: PushService;
  /** Phase 7 */
  sandbox: SandboxService;
  /** Phase 11 step 5: the registry of published bots; its routes exist only when given. */
  registry?: RegistryService;
}
