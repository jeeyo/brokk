// Volume claims through the Kubernetes API (Phase 7 addendum, "Volumes").
// The OpenSandbox client has no call that creates or deletes a claim on its
// own, so brokk-core does it with a service account whose only right is
// create, get and delete on claims in the sandbox namespace.
//
// In the cluster: https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT
// with the service account's token and CA. BROKK_SANDBOX_CLAIMS_URL
// overrides the address (the sandbox fake); then no token or CA is read.
// No Kubernetes client package is used.

import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { getTracer, SpanKind, withSpan } from "@brokk/telemetry";

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

export interface ClaimsOptions {
  namespace: string;
  storageClass: string;
  size: string;
  labelPrefix: string;
  /** Override address; undefined in the cluster. */
  url?: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  /** Tests: answers a call with its HTTP status, instead of the network. */
  request?: (method: string, path: string, body?: unknown) => Promise<number>;
}

export interface ClaimsClient {
  /** Creates the claim; one that already exists (409) is success. */
  create(name: string, botId: string): Promise<void>;
  exists(name: string): Promise<boolean>;
  /** Deletes the claim; one that is absent (404) is success. */
  remove(name: string): Promise<void>;
}

export class ClaimsError extends Error {
  readonly code = "claims_unavailable";
  constructor(readonly status: number | null) {
    super("claims_unavailable");
    this.name = "ClaimsError";
  }
}

/** The claim for a bot: `bot-<bot id>`. */
export function claimName(botId: string): string {
  return `bot-${botId}`;
}

export function claimBody(
  name: string,
  botId: string,
  o: Pick<ClaimsOptions, "storageClass" | "size" | "labelPrefix">,
): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: {
      name,
      labels: {
        "app.kubernetes.io/part-of": "brokk-sandbox",
        [`${o.labelPrefix}/bot`]: botId,
      },
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: o.storageClass,
      resources: { requests: { storage: o.size } },
    },
  };
}

export function createClaimsClient(o: ClaimsOptions): ClaimsClient {
  const env = o.env ?? process.env;
  let base: URL;
  let token: string | undefined;
  let ca: Buffer | undefined;
  if (o.url) {
    base = new URL(o.url);
  } else {
    base = new URL(
      `https://${env["KUBERNETES_SERVICE_HOST"] ?? "kubernetes.default.svc"}:${env["KUBERNETES_SERVICE_PORT"] ?? "443"}`,
    );
  }
  const auth = () => {
    if (o.url) return {};
    // Read on each call: the kubelet rotates the token file.
    token = readFileSync(`${SA_DIR}/token`, "utf8").trim();
    ca ??= readFileSync(`${SA_DIR}/ca.crt`);
    return { token, ca };
  };
  const path = (name?: string) =>
    `/api/v1/namespaces/${encodeURIComponent(o.namespace)}/persistentvolumeclaims${name ? `/${encodeURIComponent(name)}` : ""}`;

  function request(method: string, p: string, body?: unknown): Promise<number> {
    if (o.request) return o.request(method, p, body);
    const { token: t, ca: c } = auth();
    const data = body === undefined ? undefined : JSON.stringify(body);
    const mod = base.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          method,
          hostname: base.hostname,
          port: base.port || (base.protocol === "https:" ? 443 : 80),
          path: p,
          headers: {
            accept: "application/json",
            ...(data
              ? {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(data),
                }
              : {}),
            ...(t ? { authorization: `Bearer ${t}` } : {}),
          },
          ...(c ? { ca: c } : {}),
          timeout: 15_000,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
          res.on("error", () => reject(new ClaimsError(null)));
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => reject(new ClaimsError(null)));
      if (data) req.write(data);
      req.end();
    });
  }

  const traced = <T>(fn: () => Promise<T>) =>
    withSpan(getTracer("sandbox"), "claims.call", {}, fn, SpanKind.CLIENT);

  return {
    create: (name, botId) =>
      traced(async () => {
        const s = await request("POST", path(), claimBody(name, botId, o));
        if (s === 201 || s === 200 || s === 202 || s === 409) return;
        throw new ClaimsError(s);
      }),
    exists: (name) =>
      traced(async () => {
        const s = await request("GET", path(name));
        if (s === 200) return true;
        if (s === 404) return false;
        throw new ClaimsError(s);
      }),
    remove: (name) =>
      traced(async () => {
        const s = await request("DELETE", path(name));
        if (s === 200 || s === 202 || s === 404) return;
        throw new ClaimsError(s);
      }),
  };
}
