// What the run worker, the tool server, the schedules and the services share.

import type { RunsConfig } from "../config.js";
import type { HeartbeatReader } from "../integrations/connection.js";
import type { GrantReader } from "../integrations/grants.js";
import type { LineQueries } from "../integrations/line-queries.js";
import type { RunInstruments } from "../observe/instruments.js";
import type { PushSender } from "../push/send.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { RunEventBus } from "./events.js";
import type { Sql } from "./sql.js";

export interface RunsContext {
  sql: Sql;
  config: RunsConfig;
  heartbeats: HeartbeatReader;
  grants: GrantReader;
  /** LINE's core reads; undefined when LINE is off. */
  line: LineQueries | undefined;
  /** Integrations switched on in this process (from the registry). */
  integrations: () => readonly string[];
  instruments: RunInstruments;
  bus: RunEventBus;
  /** Phase 6: sends pushes; undefined when `push` is off. */
  push?: PushSender | undefined;
  /** Phase 7: the sandbox manager; undefined when `sandbox` is off. */
  sandbox?: SandboxManager | undefined;
}
