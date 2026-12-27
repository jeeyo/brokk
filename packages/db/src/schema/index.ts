import { bots, platformState } from "./bots.js";
import { calendarItems } from "./calendar.js";
import {
  conversationCheckpoints,
  conversations,
  conversationTurns,
} from "./conversations.js";
import { events, heartbeats } from "./events.js";
import { botFiles } from "./files.js";
import {
  botIntegrationGrants,
  botLineSendChats,
  integrations,
  lineSentMessages,
} from "./integrations.js";
import { memoryPages } from "./memory.js";
import { alerts, feedPosts } from "./outputs.js";
import { requests } from "./requests.js";
import { runReads, runs, runToolCalls, wrongMarks } from "./runs.js";
import {
  batchEvents,
  batches,
  timerMarks,
  timers,
  triggers,
  watches,
  watchItems,
} from "./schedules.js";
import { pushMarks, pushSubscriptions } from "./push.js";
import { sandboxes } from "./sandboxes.js";
import { sessions } from "./sessions.js";
import { invites, userHomeHosts, userLogins, users } from "./users.js";
import { sandboxUse, userLimits } from "./limits.js";
import { views } from "./views.js";
import { registryBots, registryVersions } from "./registry.js";

export * from "./bots.js";
export * from "./calendar.js";
export * from "./conversations.js";
export * from "./events.js";
export * from "./files.js";
export * from "./integrations.js";
export * from "./memory.js";
export * from "./outputs.js";
export * from "./requests.js";
export * from "./runs.js";
export * from "./schedules.js";
export * from "./push.js";
export * from "./sandboxes.js";
export * from "./sessions.js";
export * from "./users.js";
export * from "./limits.js";
export * from "./views.js";
export * from "./registry.js";

/** Every table, for `drizzle(client, { schema })`. */
export const schema = {
  events,
  heartbeats,
  bots,
  integrations,
  botIntegrationGrants,
  botLineSendChats,
  lineSentMessages,
  sessions,
  // Phase 3
  platformState,
  timers,
  timerMarks,
  triggers,
  watches,
  watchItems,
  batches,
  batchEvents,
  runs,
  runToolCalls,
  runReads,
  wrongMarks,
  conversations,
  conversationTurns,
  conversationCheckpoints,
  requests,
  feedPosts,
  alerts,
  // Phase 4
  memoryPages,
  // Phase 5
  calendarItems,
  // Phase 6
  views,
  pushSubscriptions,
  pushMarks,
  // Phase 7
  sandboxes,
  // Attaching files (sandbox notes)
  botFiles,
  // Phase 11
  users,
  userLogins,
  invites,
  userHomeHosts,
  userLimits,
  sandboxUse,
  registryBots,
  registryVersions,
};
