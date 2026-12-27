// @brokk/harness: what lane B's harness tests use to start brokk-harness in
// process, and the names brokk-core shares with it.
export {
  BUILTIN_ACTIONS,
  CHECK_RESOURCES,
  OLD_ACTIONS,
  StartCheckError,
  UNKNOWN_ACTION,
  checkAgentRules,
  checkAgents,
  type CheckFailure,
} from "./check.js";
export { ConfigError, loadConfig, type HarnessConfig } from "./config.js";
export {
  CONFIG_EXIT_CODE,
  START_CHECK_EXIT_CODE,
  startHarness,
  type RunningHarness,
  type StartOptions,
} from "./harness.js";
export { evaluate, wildcardMatch, type Effect, type Rule } from "./rules.js";
export {
  AGENT_FOR_ORIGIN,
  AGENT_IDS,
  loadAgentFiles,
  loadOriginTools,
  type AgentFile,
  type AgentId,
  type OriginTools,
} from "./settings-file.js";
export { CONVERSATION_FILE, MAX_BODY_BYTES } from "./workspace.js";
export { run } from "./start.js";
