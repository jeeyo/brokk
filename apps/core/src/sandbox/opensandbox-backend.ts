// The OpenSandbox backend, against `@alibaba-group/opensandbox` 1.2.1
// (Phase 7 addendum, "The sandbox backend"). Type-checked against the
// client; not run until check C4 has run on the cluster.
//
// Unconfirmed until C4, as the addendum lists: whether `commands.run` waits
// for a 60-second command (every command is wrapped in `timeout` inside the
// sandbox, so it ends), whether `exitCode` is filled (if not, the helper's
// JSON line carries it and the tools read that), whether the gateway passes
// a WebSocket for port 6080.

import {
  ConnectionConfig,
  Sandbox,
  SandboxApiException,
  SandboxManager,
  type SandboxInfo,
} from "@alibaba-group/opensandbox";
import {
  BackendError,
  type BackendStatus,
  type ExecResult,
  type SandboxBackend,
  type SandboxCreate,
} from "./backend.js";

export const BOT_METADATA_KEY = "brokk-bot";
export const SCREEN_PORT = 6080;
export const MOUNT_PATH = "/home/desktop/data";
export const ENTRYPOINT = ["/opt/brokk/entry.sh"];

export interface OpenSandboxOptions {
  /** BROKK_OPENSANDBOX_URL, for example http://opensandbox-server.opensandbox-system.svc.cluster.local */
  url: string;
  apiKey: string;
}

function isNotFound(err: unknown): boolean {
  return err instanceof SandboxApiException && err.statusCode === 404;
}

/** Any client error becomes a BackendError with a code; the client's message is dropped. */
function fail(err: unknown, code: BackendError["code"] = "unavailable"): never {
  if (err instanceof BackendError) throw err;
  if (isNotFound(err)) throw new BackendError("not_found");
  throw new BackendError(code);
}

export function createOpenSandboxBackend(
  opts: OpenSandboxOptions,
): SandboxBackend {
  const url = new URL(opts.url);
  const connectionConfig = new ConnectionConfig({
    domain: url.host,
    protocol: url.protocol === "https:" ? "https" : "http",
    apiKey: opts.apiKey,
    requestTimeoutSeconds: 30,
  });
  const manager = SandboxManager.create({ connectionConfig });

  const connect = (sandboxId: string) =>
    Sandbox.connect({ connectionConfig, sandboxId });

  return {
    async create(input: SandboxCreate) {
      try {
        const sbx = await Sandbox.create({
          connectionConfig,
          image: input.image,
          entrypoint: ENTRYPOINT,
          env: input.env,
          metadata: { [BOT_METADATA_KEY]: input.botId },
          resource: { cpu: input.cpu, memory: input.memory },
          timeoutSeconds: input.timeoutSeconds,
          readyTimeoutSeconds: input.readyTimeoutSeconds,
          // No networkPolicy: the namespace's Kubernetes policy is the network rule.
          volumes: [
            {
              name: "home",
              pvc: { claimName: input.claimName, createIfNotExists: false },
              mountPath: MOUNT_PATH,
            },
          ],
        });
        return { id: sbx.id };
      } catch (err) {
        fail(err, "create_failed");
      }
    },

    async status(id): Promise<BackendStatus> {
      let info: SandboxInfo;
      try {
        info = await manager.getSandboxInfo(id);
      } catch (err) {
        if (isNotFound(err)) return "gone";
        fail(err);
      }
      const state = String(info.status.state).toLowerCase();
      if (state === "running") return "ready";
      if (
        ["terminated", "failed", "deleted", "stopped", "killed"].includes(state)
      )
        return "gone";
      return "starting";
    },

    async kill(id) {
      try {
        await manager.killSandbox(id);
      } catch (err) {
        if (isNotFound(err)) return;
        fail(err);
      }
    },

    async renew(id, seconds) {
      try {
        await manager.renewSandbox(id, seconds);
      } catch (err) {
        fail(err);
      }
    },

    async exec(id, command, timeoutMs): Promise<ExecResult> {
      try {
        const sbx = await connect(id);
        const signal = AbortSignal.timeout(timeoutMs);
        try {
          const ex = await sbx.commands.run(command, {}, undefined, signal);
          const stdout = ex.logs.stdout.map((m) => m.text).join("");
          const stderr = ex.logs.stderr.map((m) => m.text).join("");
          return {
            exitCode: ex.exitCode ?? null,
            stdout,
            stderr,
            timedOut: false,
          };
        } catch (err) {
          if (signal.aborted)
            return { exitCode: null, stdout: "", stderr: "", timedOut: true };
          throw err;
        }
      } catch (err) {
        fail(err);
      }
    },

    async screen(id) {
      try {
        const sbx = await connect(id);
        const ep = await sbx.getEndpoint(SCREEN_PORT);
        return {
          url: `ws://${ep.endpoint}/websockify`,
          headers: ep.headers ?? {},
        };
      } catch (err) {
        fail(err);
      }
    },

    async listOwned() {
      const out: { id: string; botId: string }[] = [];
      try {
        for (let page = 1; page <= 100; page++) {
          const res = await manager.listSandboxInfos({ page, pageSize: 50 });
          for (const s of res.items) {
            const botId = s.metadata?.[BOT_METADATA_KEY];
            if (botId) out.push({ id: s.id, botId });
          }
          if (!res.pagination?.hasNextPage) break;
        }
      } catch (err) {
        fail(err);
      }
      return out;
    },
  };
}
