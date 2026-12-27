// Phase 3 calls: bots, schedules, conversations, runs, feed, alerts and
// requests. The shapes are brokk-core's own (apps/core/src/http/api-types.ts).

import type {
  ApiAlert,
  ApiBot,
  ApiBotSettings,
  ApiBotSummary,
  ApiCard,
  ApiConversation,
  ApiConversationPage,
  ApiFeedPost,
  ApiGrant,
  ApiLineChatChoice,
  ApiQueue,
  ApiRun,
  ApiRunSummary,
  ApiTimer,
  ApiTrigger,
  ApiWatch,
  ApiWrongMark,
  RequestState,
  TimerSchedule,
  TriggerFilter,
  WrongTargetKind,
} from "../../../core/src/http/api-types";

export type * from "../../../core/src/http/api-types";

export type JsonCall = <T>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<T>;

export interface TimerInput {
  label: string;
  schedule: TimerSchedule;
  instruction: string;
  enabled?: boolean;
}

export interface TriggerInput {
  label: string;
  integration: string;
  filter: TriggerFilter;
  instruction: string;
  collectSeconds?: number;
  enabled?: boolean;
}

export interface BotPatch {
  name?: string;
  instructions?: string;
  settings?: Partial<ApiBotSettings>;
  toolGrants?: string[];
  muted?: boolean;
}

export interface ListQuery {
  botId?: string;
  before?: string;
  limit?: number;
}

export interface Phase3Api {
  bots(): Promise<ApiBotSummary[]>;
  createBot(name: string, instructions: string): Promise<ApiBot>;
  bot(id: string): Promise<ApiBot>;
  updateBot(id: string, patch: BotPatch): Promise<ApiBot>;
  deleteBot(id: string): Promise<void>;
  applyDefaultInstructions(id: string): Promise<ApiBot>;
  putGrant(
    botId: string,
    integration: string,
    capabilities: string[],
  ): Promise<ApiGrant>;
  deleteGrant(botId: string, integration: string): Promise<void>;
  /** The LINE chats, and which the bot may send to. */
  lineChats(botId: string): Promise<ApiLineChatChoice[]>;
  putLineChats(
    botId: string,
    chatIds: string[],
    plainChatIds: string[],
  ): Promise<ApiLineChatChoice[]>;

  createTimer(botId: string, input: TimerInput): Promise<ApiTimer>;
  updateTimer(id: string, patch: Partial<TimerInput>): Promise<ApiTimer>;
  deleteTimer(id: string): Promise<void>;
  resumeTimer(id: string): Promise<ApiTimer>;
  createTrigger(botId: string, input: TriggerInput): Promise<ApiTrigger>;
  updateTrigger(id: string, patch: Partial<TriggerInput>): Promise<ApiTrigger>;
  deleteTrigger(id: string): Promise<void>;
  resumeTrigger(id: string): Promise<ApiTrigger>;
  resumeWatch(id: string): Promise<ApiWatch>;

  conversations(botId: string): Promise<ApiConversation[]>;
  createConversation(botId: string): Promise<ApiConversation>;
  conversation(
    id: string,
    beforeSeq?: number,
    limit?: number,
  ): Promise<ApiConversationPage>;
  renameConversation(id: string, title: string): Promise<ApiConversation>;
  deleteConversation(id: string): Promise<void>;
  /** Phase 9: the bot is no longer given the turns so far. */
  startFresh(id: string): Promise<ApiConversation>;
  /** Phase 9: every turn so far is seen. */
  markRead(id: string): Promise<void>;
  sendTurn(
    conversationId: string,
    text: string,
    /** Ids of files attached with this message (sandbox attachments). */
    attachments?: string[],
  ): Promise<{
    turnId: string;
    runId: string;
    /** The message went to the run that is already answering. */
    steered: boolean;
  }>;

  queue(): Promise<ApiQueue>;
  feed(q?: ListQuery): Promise<ApiFeedPost[]>;
  deleteFeedPost(id: string): Promise<void>;
  alerts(q?: ListQuery & { unread?: boolean }): Promise<ApiAlert[]>;
  markAlertRead(id: string): Promise<ApiAlert>;
  deleteAlert(id: string): Promise<void>;

  runs(
    q?: ListQuery & { origin?: string; status?: string },
  ): Promise<ApiRunSummary[]>;
  run(id: string): Promise<ApiRun>;
  /** A queued run, or the chat's running answer (Stop). */
  cancelRun(id: string): Promise<ApiRunSummary>;
  markWrong(
    runId: string,
    targetKind: WrongTargetKind,
    targetId: string,
    note?: string,
  ): Promise<ApiWrongMark>;
  unmarkWrong(markId: string): Promise<void>;

  requests(
    q?: ListQuery & { state?: RequestState; kind?: string },
  ): Promise<ApiCard[]>;
  request(id: string): Promise<ApiCard>;
  /** Sends only the id: the body is empty. */
  confirmRequest(id: string): Promise<ApiCard>;
  dismissRequest(id: string): Promise<ApiCard>;
  retryRequest(id: string): Promise<ApiCard>;
}

/** `?a=1&b=2` from the defined values, or "". */
export function query(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

const id = (v: string) => encodeURIComponent(v);

export function phase3Api(json: JsonCall): Phase3Api {
  return {
    bots: () => json("GET", "/api/bots"),
    createBot: (name, instructions) =>
      json("POST", "/api/bots", { name, instructions }),
    bot: (b) => json("GET", `/api/bots/${id(b)}`),
    updateBot: (b, patch) => json("PATCH", `/api/bots/${id(b)}`, patch),
    deleteBot: (b) => json("DELETE", `/api/bots/${id(b)}`),
    applyDefaultInstructions: (b) =>
      json("POST", `/api/bots/${id(b)}/instructions/apply-default`),
    putGrant: (b, integration, capabilities) =>
      json("PUT", `/api/bots/${id(b)}/grants/${id(integration)}`, {
        capabilities,
      }),
    deleteGrant: (b, integration) =>
      json("DELETE", `/api/bots/${id(b)}/grants/${id(integration)}`),
    lineChats: (b) => json("GET", `/api/bots/${id(b)}/line-chats`),
    putLineChats: (b, chatIds, plainChatIds) =>
      json("PUT", `/api/bots/${id(b)}/line-chats`, { chatIds, plainChatIds }),

    createTimer: (b, input) => json("POST", `/api/bots/${id(b)}/timers`, input),
    updateTimer: (t, patch) => json("PATCH", `/api/timers/${id(t)}`, patch),
    deleteTimer: (t) => json("DELETE", `/api/timers/${id(t)}`),
    resumeTimer: (t) => json("POST", `/api/timers/${id(t)}/resume`),
    createTrigger: (b, input) =>
      json("POST", `/api/bots/${id(b)}/triggers`, input),
    updateTrigger: (t, patch) => json("PATCH", `/api/triggers/${id(t)}`, patch),
    resumeWatch: (w) => json("POST", `/api/watches/${id(w)}/resume`),
    deleteTrigger: (t) => json("DELETE", `/api/triggers/${id(t)}`),
    resumeTrigger: (t) => json("POST", `/api/triggers/${id(t)}/resume`),

    conversations: (b) => json("GET", `/api/bots/${id(b)}/conversations`),
    createConversation: (b) =>
      json("POST", `/api/bots/${id(b)}/conversations`, {}),
    conversation: (c, beforeSeq, limit) =>
      json("GET", `/api/conversations/${id(c)}${query({ beforeSeq, limit })}`),
    renameConversation: (c, title) =>
      json("PATCH", `/api/conversations/${id(c)}`, { title }),
    deleteConversation: (c) => json("DELETE", `/api/conversations/${id(c)}`),
    startFresh: (c) => json("POST", `/api/conversations/${id(c)}/fresh`, {}),
    markRead: (c) => json("POST", `/api/conversations/${id(c)}/read`, {}),
    sendTurn: (c, text, attachments) =>
      json("POST", `/api/conversations/${id(c)}/turns`, {
        text,
        ...(attachments?.length ? { attachments } : {}),
      }),

    queue: () => json("GET", "/api/queue"),
    feed: (q = {}) => json("GET", `/api/feed${query({ ...q })}`),
    deleteFeedPost: (p) => json("DELETE", `/api/feed/${id(p)}`),
    alerts: (q = {}) => json("GET", `/api/alerts${query({ ...q })}`),
    markAlertRead: (a) => json("POST", `/api/alerts/${id(a)}/read`),
    deleteAlert: (a) => json("DELETE", `/api/alerts/${id(a)}`),

    runs: (q = {}) => json("GET", `/api/runs${query({ ...q })}`),
    run: (r) => json("GET", `/api/runs/${id(r)}`),
    cancelRun: (r) => json("POST", `/api/runs/${id(r)}/cancel`),
    markWrong: (r, targetKind, targetId, note) =>
      json("POST", `/api/runs/${id(r)}/wrong`, {
        targetKind,
        targetId,
        ...(note ? { note } : {}),
      }),
    unmarkWrong: (m) => json("DELETE", `/api/wrong/${id(m)}`),

    requests: (q = {}) => json("GET", `/api/requests${query({ ...q })}`),
    request: (r) => json("GET", `/api/requests/${id(r)}`),
    confirmRequest: (r) => json("POST", `/api/requests/${id(r)}/confirm`),
    dismissRequest: (r) => json("POST", `/api/requests/${id(r)}/dismiss`),
    retryRequest: (r) => json("POST", `/api/requests/${id(r)}/retry`),
  };
}
