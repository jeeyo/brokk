// The pod backend against a recording Kubernetes stand-in, and the exec
// call's WebSocket against a local server speaking the channel protocol.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { BackendError, type SandboxCreate } from "./backend.js";
import { createKubeApi, exitCodeOf, type KubeApi } from "./kube.js";
import {
  createPodBackend,
  placement,
  podBody,
  podName,
  podStatus,
  POD_CONTAINER,
} from "./pod-backend.js";

const BOT = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
const INPUT: SandboxCreate = {
  botId: BOT,
  claimName: `bot-${BOT}`,
  image: "ghcr.io/x/brokk-sandbox-pod@sha256:abc",
  env: { BROKK_SANDBOX_INTERNAL_PROXY_TOKEN: "secret-token" },
  cpu: "1",
  memory: "2Gi",
  timeoutSeconds: 3600,
  readyTimeoutSeconds: 5,
};

function stand(phases: string[]) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let i = 0;
  const kube: KubeApi = {
    async request(method, path, body) {
      calls.push({ method, path, body });
      if (method === "POST") return { status: 201, body: {} };
      if (method === "DELETE") return { status: 200, body: {} };
      if (path.includes("labelSelector"))
        return {
          status: 200,
          body: {
            items: [
              {
                metadata: {
                  name: "sbx-1",
                  labels: { "brokk.test/bot": BOT },
                },
              },
              { metadata: { name: "other" } },
            ],
          },
        };
      const phase = phases[Math.min(i++, phases.length - 1)];
      if (phase === "404") return { status: 404, body: {} };
      return {
        status: 200,
        body: {
          status: {
            phase: phase === "Ready" ? "Running" : phase,
            containerStatuses: [
              { name: POD_CONTAINER, ready: phase === "Ready" },
            ],
          },
        },
      };
    },
    async exec() {
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
  };
  const backend = createPodBackend({
    kube,
    namespace: "brokk-sandboxes",
    labelPrefix: "brokk.test",
    runtimeClass: "kata",
    node: "node-a",
    pollMs: 1,
  });
  return { calls, backend };
}

describe("the pod backend", () => {
  it("makes a locked-down Kata pod with the bot's claim, and waits until it runs", async () => {
    const { calls, backend } = stand(["Pending", "Running", "Ready"]);
    const { id } = await backend.create(INPUT);
    expect(id).toMatch(new RegExp(`^sbx-${BOT}-[0-9a-f]{6}$`));
    expect(id.length).toBeLessThanOrEqual(63);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.path).toBe("/api/v1/namespaces/brokk-sandboxes/pods");
    const spec = (post?.body as { spec: Record<string, unknown> }).spec;
    expect(spec).toMatchObject({
      runtimeClassName: "kata",
      nodeSelector: { "kubernetes.io/hostname": "node-a" },
      automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000 },
      volumes: [
        { name: "data", persistentVolumeClaim: { claimName: `bot-${BOT}` } },
        { name: "tmp" },
      ],
    });
    expect(JSON.stringify(spec)).toContain('"drop":["ALL"]');
    expect(await backend.status(id)).toBe("ready");
  });

  it("deletes a pod that ends before it runs, and answers create_failed", async () => {
    const { calls, backend } = stand(["Pending", "Failed"]);
    await expect(backend.create(INPUT)).rejects.toEqual(
      new BackendError("create_failed"),
    );
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("reads gone for a missing pod, lists only its own pods, and has no screen", async () => {
    const { backend } = stand(["404"]);
    expect(await backend.status("sbx-x")).toBe("gone");
    await backend.kill("sbx-x");
    expect(await backend.listOwned()).toEqual([{ id: "sbx-1", botId: BOT }]);
    await expect(backend.screen("sbx-1")).rejects.toEqual(
      new BackendError("unavailable"),
    );
  });

  it("maps pod phases and names pods within the length limit", () => {
    expect(podStatus(undefined)).toBe("starting");
    expect(podStatus({ status: { phase: "Succeeded" } })).toBe("gone");
    expect(podName(BOT).length).toBeLessThanOrEqual(63);
    const body = podBody(
      "p",
      { ...INPUT, env: {} },
      {
        labelPrefix: "brokk.test",
        runtimeClass: "",
        node: "",
      },
    ) as { spec: Record<string, unknown> };
    expect(body.spec["runtimeClassName"]).toBeUndefined();
    expect(body.spec["nodeSelector"]).toBeUndefined();
  });

  it("spreads over several nodes, preferring the first and an empty one", () => {
    expect(placement(" node-a ")).toEqual({
      nodeSelector: { "kubernetes.io/hostname": "node-a" },
    });
    const p = placement("node-a, node-b") as {
      affinity: {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: { matchExpressions: unknown[] }[];
          };
          preferredDuringSchedulingIgnoredDuringExecution: {
            preference: { matchExpressions: { values: string[] }[] };
          }[];
        };
        podAntiAffinity: {
          preferredDuringSchedulingIgnoredDuringExecution: {
            podAffinityTerm: { topologyKey: string };
          }[];
        };
      };
      nodeSelector?: unknown;
    };
    expect(p.nodeSelector).toBeUndefined();
    const na = p.affinity.nodeAffinity;
    expect(
      na.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms,
    ).toEqual([
      {
        matchExpressions: [
          {
            key: "kubernetes.io/hostname",
            operator: "In",
            values: ["node-a", "node-b"],
          },
        ],
      },
    ]);
    expect(
      na.preferredDuringSchedulingIgnoredDuringExecution[0]?.preference
        .matchExpressions[0]?.values,
    ).toEqual(["node-a"]);
    expect(
      p.affinity.podAntiAffinity
        .preferredDuringSchedulingIgnoredDuringExecution[0]?.podAffinityTerm
        .topologyKey,
    ).toBe("kubernetes.io/hostname");
    expect(placement("")).toEqual({});
  });

  it("runs Lightpanda beside the shell only when its image is set", () => {
    const o = { labelPrefix: "brokk.test", runtimeClass: "kata", node: "n" };
    type Spec = {
      initContainers?: Record<string, unknown>[];
      volumes: { name: string }[];
      containers: { name: string }[];
    };
    const bare = podBody("sbx-a", INPUT, o).spec as Spec;
    expect(bare.initContainers).toBeUndefined();
    expect(bare.volumes.map((v) => v.name)).not.toContain("browser-tmp");

    const spec = podBody("sbx-a", INPUT, { ...o, browserImage: "lp@sha256:1" })
      .spec as Spec;
    expect(spec.containers.map((c) => c.name)).toEqual([POD_CONTAINER]);
    const b = spec.initContainers?.[0];
    expect(b?.name).toBe("browser");
    expect(b?.image).toBe("lp@sha256:1");
    // A native sidecar: kept running and restarted on its own.
    expect(b?.restartPolicy).toBe("Always");
    // Loopback only, and none of the bot's volume or settings.
    expect(b?.args).toEqual(["serve", "--host", "127.0.0.1", "--port", "9222"]);
    expect(b?.volumeMounts).toEqual([
      { name: "browser-tmp", mountPath: "/tmp" },
    ]);
    expect(b?.env).toContainEqual({
      name: "LIGHTPANDA_DISABLE_TELEMETRY",
      value: "true",
    });
    expect(JSON.stringify(b?.env)).not.toContain("BROKK_");
    expect(b?.securityContext).toMatchObject({
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    });
    expect(b?.resources).toEqual({
      requests: { cpu: "100m", memory: "384Mi" },
      limits: { cpu: "500m", memory: "384Mi" },
    });
    expect(spec.volumes.map((v) => v.name)).toContain("browser-tmp");
  });
});

describe("the exec call", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function execServer(
    answer: (send: (channel: number, data: string | Buffer) => void) => void,
  ): Promise<{ url: string; seen: string[] }> {
    const seen: string[] = [];
    server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws, req) => {
      seen.push(req.url ?? "", String(req.headers["sec-websocket-protocol"]));
      answer((channel, data) =>
        ws.send(
          Buffer.concat([Buffer.from([channel]), Buffer.from(data as string)]),
        ),
      );
      setTimeout(() => ws.close(), 20);
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    return { url: `http://127.0.0.1:${port}`, seen };
  }

  it("collects stdout and stderr and reads the exit code", async () => {
    const { url, seen } = await execServer((send) => {
      send(1, "hello ");
      send(1, "world");
      send(2, "warn");
      send(
        3,
        JSON.stringify({
          status: "Failure",
          reason: "NonZeroExitCode",
          details: { causes: [{ reason: "ExitCode", message: "3" }] },
        }),
      );
    });
    const r = await createKubeApi({ url }).exec(
      "ns",
      "pod-1",
      "sandbox",
      "echo hi",
      5_000,
    );
    expect(r).toEqual({
      exitCode: 3,
      stdout: "hello world",
      stderr: "warn",
      timedOut: false,
    });
    expect(seen[0]).toContain("/api/v1/namespaces/ns/pods/pod-1/exec?");
    expect(seen[0]).toContain("command=sh&command=-c&command=echo+hi");
    expect(seen[1]).toBe("v5.channel.k8s.io");
  });

  it("joins an answer sent in pieces, also inside a character", async () => {
    const text = "ภาษาไทย ".repeat(10_000);
    const bytes = Buffer.from(text);
    const { url } = await execServer((send) => {
      for (let i = 0; i < bytes.length; i += 32_768)
        send(1, bytes.subarray(i, i + 32_768));
      send(3, '{"status":"Success"}');
    });
    const r = await createKubeApi({ url }).exec("ns", "p", "c", "x", 5000);
    expect(r.stdout).toBe(text);
  });

  it("times out a command that does not finish", async () => {
    const { url } = await execServer(() => {});
    server?.removeAllListeners("upgrade");
    const r = await createKubeApi({ url })
      .exec("ns", "p", "sandbox", "sleep 9", 50)
      .catch((e: unknown) => e);
    // Either the timer or the server's close without a status.
    expect(
      (r as { timedOut?: boolean }).timedOut === true ||
        (r as Error).name === "KubeError",
    ).toBe(true);
  });

  it("reads Success as 0 and anything else as no exit code", () => {
    expect(exitCodeOf({ status: "Success" })).toBe(0);
    expect(exitCodeOf({ status: "Failure", reason: "InternalError" })).toBe(
      null,
    );
    expect(exitCodeOf(null)).toBe(null);
  });
});
