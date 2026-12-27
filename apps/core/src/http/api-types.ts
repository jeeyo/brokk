// The JSON bodies of brokk-core's Phase 3 routes, as the browser sees them.
// The routes pass the services' views (../services.ts) through unchanged,
// except where a type below says otherwise. Type-only: the web UI imports
// this file with `import type`, so both sides share one contract.

import type {
  AlertSourceView,
  AlertView,
  BotSettings,
  BotSummary,
  BotView,
  CardView,
  ConversationSummary,
  ConversationView,
  CoverageLine,
  PushSubscriptionView,
  PushTestResult,
  StoredView,
  ViewSummary,
  FeedItemView,
  GrantView,
  InternalAccessView,
  LineChatChoice,
  SandboxConfigView,
  SandboxOpenView,
  SandboxStatus,
  SandboxView,
  QueueView,
  ReadMessageView,
  RequestState,
  RunOrigin,
  RunReadView,
  RunStatus,
  RunSummary,
  RunView,
  StampView,
  TimerSchedule,
  TimerView,
  ToolCallView,
  TriggerFilter,
  TriggerView,
  WatchView,
  TurnRole,
  TurnView,
  Weekday,
  WrongMarkView,
  WrongTargetKind,
} from "../services.js";

export type {
  RequestState,
  RunOrigin,
  RunStatus,
  TimerSchedule,
  TriggerFilter,
  TurnRole,
  Weekday,
  WrongTargetKind,
};

export type ApiBotSummary = BotSummary;
export type ApiLineChatChoice = LineChatChoice;
export type ApiBot = BotView;
export type ApiBotSettings = BotSettings;
export type ApiGrant = GrantView;
export type ApiTimer = TimerView;
export type ApiTrigger = TriggerView;
export type ApiWatch = WatchView;
export type ApiConversation = ConversationSummary;
export type ApiTurn = TurnView;
export type ApiCard = CardView;
export type ApiCardRow = CardView["rows"][number];
export type ApiStamp = StampView;
export type ApiStampLine = CoverageLine;
export type ApiWrongMark = WrongMarkView;
export type ApiFeedPost = FeedItemView;
export type ApiAlert = AlertView;
export type ApiAlertSource = AlertSourceView;
export type ApiRunSummary = RunSummary;
/**
 * GET /api/runs/{id}: the record plus the run page's links (Phase 8), made
 * from BROKK_TRACE_URL_TEMPLATE and BROKK_LOGS_URL_TEMPLATE with `{traceId}`
 * replaced (URL-encoded). Null when the template is unset or the run has no
 * trace id.
 */
export interface ApiRun extends RunView {
  traceUrl: string | null;
  logsUrl: string | null;
}
export type ApiRunRead = RunReadView;
export type ApiRunMessage = ReadMessageView;
export type ApiToolCall = ToolCallView;
export type ApiQueue = QueueView;
// Phase 6
export type ApiView = StoredView;
export type ApiViewSummary = ViewSummary;
export type ApiRunView = RunView["views"][number];
export type ApiPushSubscription = PushSubscriptionView;
// Phase 7
export type { SandboxStatus };
export type ApiSandboxConfig = SandboxConfigView;
export type ApiSandbox = SandboxView;
export type ApiSandboxOpenView = SandboxOpenView;
export type ApiInternalAccess = InternalAccessView;
export type ApiPushTest = PushTestResult;
export interface ApiPushKey {
  publicKey: string;
}

export interface ApiActiveRun {
  runId: string;
  status: RunStatus;
  /** Time since the run was queued (the owner sent the turn), for the clock. */
  elapsedMs: number;
}

/**
 * GET /api/conversations/{id}: the service's view, plus the conversation's
 * queued or running owner run (so a reopened page follows its stream) and
 * whether older turns exist before the first one given.
 */
export interface ApiConversationPage extends ConversationView {
  activeRun: ApiActiveRun | null;
  hasOlder: boolean;
}

/**
 * Events of GET /api/runs/{id}/events, by SSE event name; each event's data
 * is the JSON object shown. `done` carries the last status seen.
 */
export interface RunEventMap {
  /** `elapsedMs` (time since queued) is on the stream's first status only. */
  status: { status: RunStatus; elapsedMs?: number };
  text: { text: string };
  tool: { tool: string; outcome: "ok" | "refused" | "error" };
  card: { requestId: string };
  done: { status: RunStatus | null };
}

export type RunEventName = keyof RunEventMap;

export interface ApiErrorBody {
  error: string;
  field?: string;
}
// Phase 11 step 5: the registry.
export type {
  BotRegistryView as ApiBotRegistry,
  ChangedParts as ApiChangedParts,
  ChatChoice as ApiChatChoice,
  InstallResult as ApiInstallResult,
  PublishPreview as ApiPublishPreview,
  RegistryBotView as ApiRegistryBot,
  RegistryContent as ApiRegistryContent,
  RegistryListItem as ApiRegistryItem,
  RegistryNeeds as ApiRegistryNeeds,
  RegistryStatus as ApiRegistryStatus,
  RegistryVersionView as ApiRegistryVersion,
  UpdatePreview as ApiUpdatePreview,
} from "../bot-registry/types.js";
export type {
  RegistryTimer as ApiRegistryTimer,
  RegistryTrigger as ApiRegistryTrigger,
} from "@brokk/db";
