// The few Kubernetes API calls the pod backend makes (pod-backend.ts): JSON
// requests, and a command run in a pod through the exec call over a
// WebSocket. As claims.ts: no Kubernetes client package; in the cluster the
// address, token and CA come from the service account, and BROKK_SANDBOX_
// KUBE_URL overrides the address (tests). Nothing of a request body, a
// command or its output is logged or put on a span.

import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { WebSocket, type RawData } from "ws";
import type { ExecResult } from "./backend.js";

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

/** The most of a command's stdout or stderr kept (the helper cuts first). */
export const EXEC_OUTPUT_MAX = 4 * 1024 * 1024;

export interface KubeResponse {
  status: number;
  body: unknown;
}

export interface KubeApi {
  request(method: string, path: string, body?: unknown): Promise<KubeResponse>;
  /** Runs `sh -c <command>` in the pod's container. */
  exec(
    namespace: string,
    pod: string,
    container: string,
    command: string,
    timeoutMs: number,
  ): Promise<ExecResult>;
}

export class KubeError extends Error {
  constructor() {
    super("kube_unavailable");
    this.name = "KubeError";
  }
}

export interface KubeOptions {
  /** Override address (tests); undefined in the cluster. */
  url?: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Reads an exec status message (channel 3): 0 for Success, the exit code
 * for NonZeroExitCode, null for anything else.
 */
export function exitCodeOf(status: unknown): number | null {
  if (!status || typeof status !== "object") return null;
  const s = status as {
    status?: unknown;
    reason?: unknown;
    details?: { causes?: { reason?: unknown; message?: unknown }[] };
  };
  if (s.status === "Success") return 0;
  if (s.reason !== "NonZeroExitCode") return null;
  const cause = s.details?.causes?.find((c) => c.reason === "ExitCode");
  const n = Number(cause?.message);
  return Number.isInteger(n) ? n : null;
}

export function createKubeApi(o: KubeOptions = {}): KubeApi {
  const env = o.env ?? process.env;
  const base = new URL(
    o.url ??
      `https://${env["KUBERNETES_SERVICE_HOST"] ?? "kubernetes.default.svc"}:${env["KUBERNETES_SERVICE_PORT"] ?? "443"}`,
  );
  let ca: Buffer | undefined;
  const auth = (): { token?: string; ca?: Buffer } => {
    if (o.url) return {};
    // Read on each call: the kubelet rotates the token file.
    const token = readFileSync(`${SA_DIR}/token`, "utf8").trim();
    ca ??= readFileSync(`${SA_DIR}/ca.crt`);
    return { token, ca };
  };

  function request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<KubeResponse> {
    const { token, ca: c } = auth();
    const data = body === undefined ? undefined : JSON.stringify(body);
    const mod = base.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          method,
          hostname: base.hostname,
          port: base.port || (base.protocol === "https:" ? 443 : 80),
          path,
          headers: {
            accept: "application/json",
            ...(data
              ? {
                  "content-type":
                    method === "PATCH"
                      ? "application/merge-patch+json"
                      : "application/json",
                  "content-length": Buffer.byteLength(data),
                }
              : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          ...(c ? { ca: c } : {}),
          timeout: 15_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (d: Buffer) => chunks.push(d));
          res.on("end", () => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              parsed = null;
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
          res.on("error", () => reject(new KubeError()));
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => reject(new KubeError()));
      if (data) req.write(data);
      req.end();
    });
  }

  function exec(
    namespace: string,
    pod: string,
    container: string,
    command: string,
    timeoutMs: number,
  ): Promise<ExecResult> {
    const { token, ca: c } = auth();
    const q = new URLSearchParams();
    q.set("container", container);
    for (const part of ["sh", "-c", command]) q.append("command", part);
    q.set("stdout", "true");
    q.set("stderr", "true");
    const wsBase = new URL(base);
    wsBase.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    const url = `${wsBase.origin}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/exec?${q.toString()}`;
    return new Promise((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      let exitCode: number | null = null;
      let sawStatus = false;
      let settled = false;
      // v5 only (Kubernetes 1.30). Over v4 a node was seen to deliver just
      // the first piece of the output, at most 32 KiB, and still report
      // success; a cluster without v5 should fail instead.
      const ws = new WebSocket(url, ["v5.channel.k8s.io"], {
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
        ...(c ? { ca: c } : {}),
        handshakeTimeout: 15_000,
      });
      const finish = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? null : exitCode,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          timedOut,
        });
        ws.terminate();
      };
      const timer = setTimeout(() => finish(true), timeoutMs);
      ws.on("message", (raw: RawData) => {
        const buf = Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw as ArrayBuffer);
        if (buf.length === 0) return;
        const channel = buf[0];
        const data = buf.subarray(1);
        if (channel === 1 && outLen < EXEC_OUTPUT_MAX) {
          out.push(data);
          outLen += data.length;
        } else if (channel === 2 && errLen < EXEC_OUTPUT_MAX) {
          err.push(data);
          errLen += data.length;
        } else if (channel === 3) {
          sawStatus = true;
          try {
            exitCode = exitCodeOf(JSON.parse(data.toString("utf8")));
          } catch {
            exitCode = null;
          }
        }
      });
      ws.on("close", () => {
        if (settled) return;
        if (!sawStatus) {
          settled = true;
          clearTimeout(timer);
          reject(new KubeError());
          return;
        }
        finish(false);
      });
      ws.on("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new KubeError());
      });
    });
  }

  return { request, exec };
}
