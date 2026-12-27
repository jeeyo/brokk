// The SandboxService the Phase 7 routes call (phase-7-interfaces.md).

import { internalHostsOf } from "../users/store.js";
import { BOT_FILE_MAX_BYTES, storeFile, uploadName } from "./files.js";
import { getLogger } from "@brokk/telemetry";
import type { SandboxConfig } from "../config.js";
import { isoOrNull, isUuid, type Sql } from "../runs/sql.js";
import {
  ServiceError,
  type InternalAccessView,
  type SandboxService,
  type SandboxView,
  type ScreenSocket,
} from "../services.js";
import { claimName } from "./claims.js";
import { normalizeHostnames } from "./internal-access.js";
import type { SandboxManager } from "./manager.js";
import type { ScreenRelay } from "./screen-relay.js";
import {
  holdsSandboxGrant,
  sandboxRow,
  shellOffered,
  toolsOffered,
} from "./state.js";

const log = getLogger("sandbox");

export interface SandboxServiceDeps {
  sql: Sql;
  /** Undefined when `sandbox` is off. */
  manager?: SandboxManager | undefined;
  relay?: ScreenRelay | undefined;
  config?: SandboxConfig | undefined;
  /** BROKK_SANDBOX_IDLE_MINUTES default, shown when off. */
  idleMinutes?: number;
}

function botId(v: string): string {
  if (!isUuid(v)) throw new ServiceError("not_found");
  return v;
}

export function createSandboxService(d: SandboxServiceDeps): SandboxService {
  const on = d.manager !== undefined && d.config !== undefined;
  const need = () => {
    if (!d.manager || !d.config) throw new ServiceError("sandbox_disabled");
    return { manager: d.manager, config: d.config };
  };

  async function bot(
    id: string,
  ): Promise<{ tool_grants: string[]; home_access: string[] }> {
    const rows = await d.sql<
      { tool_grants: string[]; home_access: string[] }[]
    >`
      select tool_grants, home_access from bots where id = ${botId(id)}`;
    if (!rows[0]) throw new ServiceError("not_found");
    return rows[0];
  }

  /** The bot's user's allowlist; null for an admin's bot. */
  async function allowedFor(id: string): Promise<string[] | null> {
    const [u] = await d.sql<{ user_id: string }[]>`
      select user_id from bots where id = ${botId(id)}`;
    if (!u) throw new ServiceError("not_found");
    return internalHostsOf(d.sql as never, u.user_id);
  }

  async function sandboxBot(id: string): Promise<void> {
    const b = await bot(id);
    if (!holdsSandboxGrant(b.tool_grants)) throw new ServiceError("not_found");
  }

  async function view(id: string): Promise<SandboxView> {
    await sandboxBot(id);
    const row = await sandboxRow(d.sql, id);
    const [w] = await d.sql<{ n: number }[]>`
      select count(*)::int as n from runs where bot_id = ${id} and status = 'waiting_sandbox'`;
    return {
      status: row?.status ?? "stopped",
      inView: row?.view_since != null,
      startedAt: isoOrNull(row?.started_at),
      readyAt: isoOrNull(row?.ready_at),
      lastUsedAt: isoOrNull(row?.last_used_at),
      stopReason: row?.stop_reason ?? null,
      failure: row?.failure ?? null,
      claim: {
        name: row?.claim_name ?? claimName(id),
        state: row?.claim_state ?? "none",
        size: d.config?.volumeSize ?? "2Gi",
      },
      waitingRuns: w?.n ?? 0,
    };
  }

  return {
    config: () => ({
      enabled: on,
      tools: on ? toolsOffered(d.config) : [],
      screen: (d.config?.backend ?? "opensandbox") !== "pod",
      internalDomain: d.config?.internalDomain ?? null,
      idleMinutes: d.config?.idleMinutes ?? d.idleMinutes ?? 10,
    }),
    async attach(id, rawName, bytes) {
      need();
      if (!shellOffered(d.config)) throw new ServiceError("files_unavailable");
      const b = await bot(id);
      if (!b.tool_grants.includes("shell"))
        throw new ServiceError("needs_shell");
      const name = uploadName(rawName);
      if (!name) throw new ServiceError("bad_input", "name");
      if (bytes.length > BOT_FILE_MAX_BYTES)
        throw new ServiceError("too_large");
      return storeFile(d.sql, id, name, bytes);
    },
    get: view,
    async openView(id) {
      const { manager } = need();
      await sandboxBot(id);
      let status = await manager.ensureStarted(id, "view");
      if (status === "ready") {
        const password = manager.vncPassword(id);
        if (password) return { status, vncPassword: password };
        // A ready sandbox whose password this process lost cannot be viewed;
        // it is not expected (a restart stops every sandbox).
        status = "starting";
      }
      return { status };
    },
    async stop(id) {
      const { manager } = need();
      await sandboxBot(id);
      return { status: await manager.stop(id, "owner") };
    },
    async deleteDisk(id) {
      const { manager } = need();
      await sandboxBot(id);
      await manager.stop(id, "owner");
      try {
        await manager.deleteClaim(id, false);
      } catch {
        throw new ServiceError("unavailable");
      }
    },
    async getInternalAccess(id): Promise<InternalAccessView> {
      const b = await bot(id);
      return { hostnames: b.home_access, allowed: await allowedFor(id) };
    },
    async putInternalAccess(id, input): Promise<InternalAccessView> {
      const { config } = need();
      await bot(id);
      const raw =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : undefined;
      if (!raw || Object.keys(raw).some((k) => k !== "hostnames"))
        throw new ServiceError("bad_input", "hostnames");
      const list = normalizeHostnames(raw["hostnames"], config.internalDomain);
      if (!list) throw new ServiceError("bad_input", "hostnames");
      // Phase 11: another user's bot may list only its user's allowlist.
      const allowed = await allowedFor(id);
      if (allowed && list.some((h) => !allowed.includes(h)))
        throw new ServiceError("bad_input", "hostnames");
      const rows = await d.sql<{ home_access: string[] }[]>`
        update bots set home_access = ${list}::text[], updated_at = now()
        where id = ${id} returning home_access`;
      if (!rows[0]) throw new ServiceError("not_found");
      log.info("sandbox.internal_access_changed", {
        "bot.id": id,
        count: list.length,
      });
      return { hostnames: rows[0].home_access, allowed };
    },
    async checkScreen(id) {
      need();
      await sandboxBot(id);
      const row = await sandboxRow(d.sql, id);
      if (!row || row.status !== "ready" || !row.backend_id)
        throw new ServiceError("conflict");
    },
    async openScreen(id, socket: ScreenSocket) {
      if (!d.relay || !isUuid(id)) {
        try {
          socket.close(1011, "unavailable");
        } catch {
          // Nothing more to do.
        }
        return;
      }
      await d.relay.open(id, socket);
    },
  };
}
