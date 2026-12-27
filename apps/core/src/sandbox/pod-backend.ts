// The pod backend (BROKK_SANDBOX_BACKEND=pod; sandbox notes, "Plain pod
// sandboxes"): brokk-core starts each bot's sandbox itself as one pod in
// the sandbox namespace, in the Kata runtime, with the bot's volume claim
// mounted at /home/desktop/data, and runs commands in it through the
// Kubernetes exec call. The image is the plain one (sandbox-image/
// pod.Dockerfile): a shell with Python, no browser and no screen.
//
// The service account may create, get, list and delete pods and run exec in
// that namespace only (the deployment's RBAC for it); the
// namespace's admission policy forces the runtime, the image and the rest
// of what is set here.

import { randomBytes } from "node:crypto";
import {
  BackendError,
  type BackendStatus,
  type ExecResult,
  type SandboxBackend,
  type SandboxCreate,
} from "./backend.js";
import { KubeError, type KubeApi } from "./kube.js";

export const POD_CONTAINER = "sandbox";
export const DATA_MOUNT = "/home/desktop/data";

export interface PodBackendOptions {
  kube: KubeApi;
  namespace: string;
  /** BROKK_SANDBOX_LABEL_PREFIX: the bot label is `<prefix>/bot`. */
  labelPrefix: string;
  /** BROKK_SANDBOX_RUNTIME_CLASS; "" runs without one (local clusters). */
  runtimeClass: string;
  /**
   * BROKK_SANDBOX_NODE: the node's hostname label, or several separated by
   * commas in order of preference, or "" for any.
   */
  node: string;
  /**
   * BROKK_SANDBOX_BROWSER_IMAGE: Lightpanda, run as a sidecar beside the
   * shell with its DevTools port on 127.0.0.1:9222. "": no browser.
   */
  browserImage?: string;
  /** How often `create` asks whether the pod runs. Default 1 s. */
  pollMs?: number;
}

const PART_OF = "brokk-sandbox";

/** The browser sidecar's container name, and its fixed sizes. */
export const BROWSER_CONTAINER = "browser";
export const BROWSER_CPU_REQUEST = "100m";
export const BROWSER_CPU_LIMIT = "500m";
export const BROWSER_MEMORY = "384Mi";
const BROWSER_PORT = 9222;

/**
 * Lightpanda as a native sidecar: an init container that keeps running
 * (restartPolicy Always), starts before the shell, and is restarted on its
 * own if it is OOM-killed, while the pod's restartPolicy stays Never.
 * Loopback only, telemetry off, root filesystem read-only (its /tmp is an
 * emptyDir of its own), none of the bot's volume or environment.
 */
export function browserSidecar(image: string): Record<string, unknown> {
  return {
    name: BROWSER_CONTAINER,
    image,
    restartPolicy: "Always",
    command: ["/bin/lightpanda"],
    args: ["serve", "--host", "127.0.0.1", "--port", String(BROWSER_PORT)],
    // No probe: the kubelet can't reach a loopback port, and the helper's
    // `ready` already waits for DevTools before the sandbox counts as ready.
    env: [
      { name: "LIGHTPANDA_DISABLE_TELEMETRY", value: "true" },
      { name: "LIGHTPANDA_DISABLE_CORE_DUMP", value: "1" },
      { name: "HOME", value: "/tmp" },
    ],
    resources: {
      requests: { cpu: BROWSER_CPU_REQUEST, memory: BROWSER_MEMORY },
      limits: { cpu: BROWSER_CPU_LIMIT, memory: BROWSER_MEMORY },
    },
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    },
    volumeMounts: [{ name: "browser-tmp", mountPath: "/tmp" }],
  };
}

/** `sbx-<bot id>-<6 hex>`: under 63 characters, unique per start. */
export function podName(botId: string): string {
  return `sbx-${botId}-${randomBytes(3).toString("hex")}`;
}

const HOSTNAME = "kubernetes.io/hostname";

/**
 * Where a sandbox pod may run. One node: a nodeSelector, as before. Several:
 * it must run on one of them, prefers the first, and prefers a node no other
 * sandbox is on, so two sandboxes spread one per node.
 */
export function placement(node: string): Record<string, unknown> {
  const nodes = node
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  if (nodes.length === 0) return {};
  if (nodes.length === 1) return { nodeSelector: { [HOSTNAME]: nodes[0] } };
  return {
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            {
              matchExpressions: [
                { key: HOSTNAME, operator: "In", values: nodes },
              ],
            },
          ],
        },
        preferredDuringSchedulingIgnoredDuringExecution: [
          {
            weight: 10,
            preference: {
              matchExpressions: [
                { key: HOSTNAME, operator: "In", values: [nodes[0]] },
              ],
            },
          },
        ],
      },
      podAntiAffinity: {
        preferredDuringSchedulingIgnoredDuringExecution: [
          {
            weight: 100,
            podAffinityTerm: {
              topologyKey: HOSTNAME,
              labelSelector: {
                matchLabels: { "app.kubernetes.io/part-of": PART_OF },
              },
            },
          },
        ],
      },
    },
  };
}

export function podBody(
  name: string,
  input: SandboxCreate,
  o: Pick<
    PodBackendOptions,
    "labelPrefix" | "runtimeClass" | "node" | "browserImage"
  >,
): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name,
      labels: {
        "app.kubernetes.io/part-of": PART_OF,
        [`${o.labelPrefix}/bot`]: input.botId,
      },
    },
    spec: {
      ...(o.runtimeClass ? { runtimeClassName: o.runtimeClass } : {}),
      ...placement(o.node),
      restartPolicy: "Never",
      ...(o.browserImage
        ? { initContainers: [browserSidecar(o.browserImage)] }
        : {}),
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      terminationGracePeriodSeconds: 5,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: POD_CONTAINER,
          image: input.image,
          env: Object.entries(input.env).map(([n, value]) => ({
            name: n,
            value,
          })),
          resources: {
            requests: { cpu: input.cpu, memory: input.memory },
            limits: { cpu: input.cpu, memory: input.memory },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          volumeMounts: [
            { name: "data", mountPath: DATA_MOUNT },
            { name: "tmp", mountPath: "/tmp" },
          ],
        },
      ],
      volumes: [
        {
          name: "data",
          persistentVolumeClaim: { claimName: input.claimName },
        },
        { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
        ...(o.browserImage
          ? [{ name: "browser-tmp", emptyDir: { sizeLimit: "256Mi" } }]
          : []),
      ],
    },
  };
}

interface PodView {
  metadata?: { name?: string; labels?: Record<string, string> };
  status?: {
    phase?: string;
    containerStatuses?: { name?: string; ready?: boolean }[];
  };
}

/** A pod's state as the manager sees it. */
export function podStatus(pod: PodView | undefined): BackendStatus {
  const phase = pod?.status?.phase;
  if (phase === "Running") {
    const c = pod?.status?.containerStatuses?.find(
      (s) => s.name === POD_CONTAINER,
    );
    return c?.ready ? "ready" : "starting";
  }
  if (phase === "Pending" || phase === undefined) return "starting";
  return "gone";
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new BackendError("create_failed"));
      },
      { once: true },
    );
  });

export function createPodBackend(o: PodBackendOptions): SandboxBackend {
  const pollMs = o.pollMs ?? 1000;
  const pods = (name?: string) =>
    `/api/v1/namespaces/${encodeURIComponent(o.namespace)}/pods${name ? `/${encodeURIComponent(name)}` : ""}`;

  const call = async (method: string, path: string, body?: unknown) => {
    try {
      return await o.kube.request(method, path, body);
    } catch (err) {
      if (err instanceof KubeError) throw new BackendError("unavailable");
      throw err;
    }
  };

  async function get(name: string): Promise<PodView | undefined> {
    const r = await call("GET", pods(name));
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new BackendError("unavailable");
    return r.body as PodView;
  }

  async function kill(name: string): Promise<void> {
    const r = await call("DELETE", pods(name), { gracePeriodSeconds: 5 });
    if (r.status !== 200 && r.status !== 202 && r.status !== 404)
      throw new BackendError("unavailable");
  }

  return {
    async create(input, signal) {
      const name = podName(input.botId);
      const r = await call("POST", pods(), podBody(name, input, o));
      if (r.status !== 201 && r.status !== 200)
        throw new BackendError("create_failed", r.status);
      // Until the container runs (image pulled, volume attached, Kata VM
      // up); the manager then waits for the helper's `ready`.
      const deadline = Date.now() + input.readyTimeoutSeconds * 1000;
      try {
        for (;;) {
          const s = podStatus(await get(name));
          if (s === "ready") return { id: name };
          if (s === "gone") throw new BackendError("create_failed");
          if (Date.now() > deadline) throw new BackendError("create_failed");
          await sleep(pollMs, signal);
        }
      } catch (err) {
        await kill(name).catch(() => {});
        throw err instanceof BackendError
          ? err
          : new BackendError("create_failed");
      }
    },
    async status(id) {
      // A missing pod is gone (in create, right after the POST, it may not
      // be visible yet, so there it counts as starting).
      const pod = await get(id);
      return pod ? podStatus(pod) : "gone";
    },
    kill,
    // A pod has no expiry of its own: the manager's idle stop ends it.
    async renew() {},
    async exec(id, command, timeoutMs): Promise<ExecResult> {
      try {
        return await o.kube.exec(
          o.namespace,
          id,
          POD_CONTAINER,
          command,
          timeoutMs,
        );
      } catch (err) {
        if (err instanceof KubeError) {
          const pod = await get(id).catch(() => undefined);
          throw new BackendError(pod ? "unavailable" : "not_found");
        }
        throw err;
      }
    },
    async screen() {
      // No screen in the plain pod: the remote view is not offered.
      throw new BackendError("unavailable");
    },
    async listOwned() {
      const r = await call(
        "GET",
        `${pods()}?labelSelector=${encodeURIComponent(`app.kubernetes.io/part-of=${PART_OF}`)}`,
      );
      if (r.status !== 200) throw new BackendError("unavailable");
      const items = (r.body as { items?: PodView[] } | null)?.items ?? [];
      return items.flatMap((p) => {
        const id = p.metadata?.name;
        const botId = p.metadata?.labels?.[`${o.labelPrefix}/bot`];
        return id && botId ? [{ id, botId }] : [];
      });
    },
  };
}
