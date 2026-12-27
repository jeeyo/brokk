// The tool server's token check, tool list and refusals, over real MCP
// (in process), with a stand-in for the database. The database version of
// these cases is in runs.db.test.ts.

import { describe, expect, it } from "vitest";
import type { RunsConfig } from "../config.js";
import { RUNS_DEFAULTS } from "../config.js";
import { memoryGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import type { RunsContext } from "../runs/context.js";
import { RunEventBus } from "../runs/events.js";
import type { Sql } from "../runs/sql.js";
import {
  createToolServer,
  hashToken,
  newToken,
  TOKEN_HEADER,
  WRAP_UP_NOTE,
} from "./tool-server.js";

interface FakeRun {
  id: string;
  bot_id: string;
  origin: string;
  status: string;
  session_id: string | null;
  token: string;
}

/** Phase 6: what the view_image queries see. */
interface ImageWorld {
  seen: number[];
  events: Record<
    string,
    { seq: number; kind: string; media_ref: string | null }
  >;
  given: number;
}

function fakeSql(runs: FakeRun[], calls: unknown[][], world?: ImageWorld): Sql {
  let count = 0;
  const q = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (text.includes("from runs where token_hash")) {
      const hash = (values[0] as Buffer).toString("hex");
      return Promise.resolve(
        runs
          .filter((r) => hashToken(r.token).toString("hex") === hash)
          .map((r) => ({
            ...r,
            conversation_id: null,
            handoff_request_id: null,
            trace_id: null,
          })),
      );
    }
    if (world && text.includes("from run_reads r, unnest"))
      return Promise.resolve(world.seen.map((x) => ({ s: String(x) })));
    if (world && text.includes("select kind, media_ref from events")) {
      const e = world.events[values[2] as string];
      return Promise.resolve(
        e && (values[0] as number[]).includes(e.seq) ? [e] : [],
      );
    }
    if (world && text.includes("from run_tool_calls"))
      return Promise.resolve([{ n: world.given }]);
    if (text.includes("update runs set tool_calls"))
      return Promise.resolve([{ tool_calls: ++count, deadline_at: deadline }]);
    if (text.includes("insert into run_tool_calls")) {
      calls.push(values);
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  }) as unknown as Sql & { begin: unknown };
  (q as unknown as { begin: (fn: (tx: unknown) => unknown) => unknown }).begin =
    (fn) => fn(q);
  return q;
}

const BOT = "11111111-1111-4111-8111-111111111111";

/** The runs' deadline as the fake database answers it. */
let deadline: Date | null = null;

const NO_LINE_BOT = "55555555-5555-4555-8555-555555555555";

function setup(
  runs: FakeRun[],
  world?: ImageWorld,
  fetchImage?: (
    botId: string,
    input: unknown,
  ) => Promise<{ bytes: Uint8Array; contentType: string }>,
) {
  const calls: unknown[][] = [];
  const config: RunsConfig = {
    ...RUNS_DEFAULTS,
    harnessUrl: "",
    harnessPassword: "",
    workspaceUrl: "",
    workspaceToken: "",
    toolServerUrl: "",
    timeZone: "Asia/Bangkok",
  };
  const ctx: RunsContext = {
    sql: fakeSql(runs, calls, world),
    config,
    heartbeats: {
      between: async () => [],
      latestAtOrBefore: async () => undefined,
      latestPerAccount: async () => new Map(),
    },
    grants: memoryGrantReader({
      [BOT]: { line: ["events", "read"] },
      [NO_LINE_BOT]: {},
    }),
    line: fetchImage
      ? ({ fetchImage } as unknown as RunsContext["line"])
      : undefined,
    integrations: () => ["line"],
    instruments: noRunInstruments,
    bus: new RunEventBus(),
  };
  return { server: createToolServer(ctx), calls };
}

function rpc(
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
) {
  return new Request("http://tools.example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token === null ? {} : { [TOKEN_HEADER]: token }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function json(res: Response): Promise<{
  result?: {
    tools?: { name: string }[];
    isError?: boolean;
    content?: {
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
  };
}> {
  return JSON.parse(await res.text());
}

describe("tool server", () => {
  const timerRun: FakeRun = {
    id: "22222222-2222-4222-8222-222222222222",
    bot_id: BOT,
    origin: "timer",
    status: "running",
    session_id: "ses_timer",
    token: newToken(),
  };
  const ended: FakeRun = {
    ...timerRun,
    id: "33333333-3333-4333-8333-333333333333",
    status: "succeeded",
    token: newToken(),
  };
  const ownerRun: FakeRun = {
    ...timerRun,
    id: "44444444-4444-4444-8444-444444444444",
    origin: "owner",
    token: newToken(),
  };

  it("answers 401 with no body for no token, an unknown token and an ended run's token", async () => {
    const { server } = setup([timerRun, ended]);
    for (const token of [null, newToken(), ended.token, "none"]) {
      const res = await server.handle(rpc(token, "tools/list"));
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
    }
  });

  it("lists only the origin's tools", async () => {
    const { server } = setup([timerRun, ownerRun]);
    const timer = (
      await json(await server.handle(rpc(timerRun.token, "tools/list")))
    ).result?.tools?.map((t) => t.name);
    expect(timer?.sort()).toEqual(
      [
        "alert_raise",
        "feed_post",
        "memory_read",
        "memory_search",
        "memory_write",
        "read_line_chats_active",
        "read_line_messages_in_chat",
        "read_line_messages_in_window",
        "view_render",
        "view_image",
      ].sort(),
    );
    const owner = (
      await json(await server.handle(rpc(ownerRun.token, "tools/list")))
    ).result?.tools?.map((t) => t.name);
    expect(owner).toContain("timer_create");
    expect(owner).toContain("handoff_request");
    expect(owner).toContain("shared_page_request");
  });

  it("refuses timer_create from a timer run with origin_refused and records it", async () => {
    const { server, calls } = setup([timerRun]);
    const res = await server.handle(
      rpc(timerRun.token, "tools/call", {
        name: "timer_create",
        arguments: {
          label: "x",
          schedule: { times: ["07:00"], days: null },
          instruction: "y",
        },
        _meta: { "ai.opencode/sessionID": "ses_timer" },
      }),
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toBe("origin_refused");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("refused");
    expect(calls[0]).toContain("origin_refused");
  });

  it("tells the model to wrap up when under 3 minutes of the run are left", async () => {
    const { server } = setup([timerRun]);
    const call = async () =>
      (
        await json(
          await server.handle(
            rpc(timerRun.token, "tools/call", {
              name: "timer_create",
              arguments: {},
              _meta: { "ai.opencode/sessionID": "ses_timer" },
            }),
          ),
        )
      ).result?.content?.[0]?.text;
    try {
      deadline = new Date(Date.now() + 10 * 60_000);
      expect(await call()).toBe("origin_refused");
      deadline = new Date(Date.now() + 60_000);
      expect(await call()).toBe(`origin_refused\n${WRAP_UP_NOTE}`);
    } finally {
      deadline = null;
    }
  });

  it("refuses a call whose _meta session id is not the run's with token_mismatch", async () => {
    const { server } = setup([timerRun]);
    const body = await json(
      await server.handle(
        rpc(timerRun.token, "tools/call", {
          name: "feed_post",
          arguments: { text: "x" },
          _meta: { "ai.opencode/sessionID": "ses_other" },
        }),
      ),
    );
    expect(body.result?.content?.[0]?.text).toBe("token_mismatch");
  });

  it("gives a checkpoint token no tools and refuses every call", async () => {
    const { server } = setup([]);
    const token = server.addCheckpointToken(ownerRun.id, BOT);
    expect(
      (await json(await server.handle(rpc(token, "tools/list")))).result?.tools,
    ).toEqual([]);
    const body = await json(
      await server.handle(
        rpc(token, "tools/call", {
          name: "feed_post",
          arguments: { text: "x" },
        }),
      ),
    );
    expect(body.result?.content?.[0]?.text).toBe("origin_refused");
    server.removeCheckpointToken(token);
    expect((await server.handle(rpc(token, "tools/list"))).status).toBe(401);
  });
});

// Phase 6: view_image through the tool server.
describe("view_image", () => {
  const PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
  ]);
  const run: FakeRun = {
    id: "66666666-6666-4666-8666-666666666666",
    bot_id: BOT,
    origin: "trigger",
    status: "running",
    session_id: null,
    token: newToken(),
  };
  const world = (): ImageWorld => ({
    seen: [10, 11],
    events: {
      "img-1": { seq: 10, kind: "image", media_ref: "2026/11/19/abc" },
      "txt-1": { seq: 11, kind: "text", media_ref: null },
      "img-unseen": { seq: 99, kind: "image", media_ref: "2026/11/19/def" },
    },
    given: 0,
  });
  const call = (messageId: string) =>
    rpc(run.token, "tools/call", {
      name: "view_image",
      arguments: { messageId },
    });

  it("answers a text part with type and size, then the image as MCP image content", async () => {
    const fetched: unknown[] = [];
    const { server, calls } = setup([run], world(), async (_bot, input) => {
      fetched.push(input);
      return { bytes: PNG, contentType: "image/png" };
    });
    const body = await json(await server.handle(call("img-1")));
    expect(body.result?.isError).toBe(false);
    const content = body.result?.content ?? [];
    expect(content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(content[0]?.text).toContain('"contentType":"image/png"');
    expect(content[0]?.text).toContain(`"bytes":${PNG.length}`);
    expect(content[1]?.mimeType).toBe("image/png");
    expect(content[1]?.data).toBe(Buffer.from(PNG).toString("base64"));
    expect(fetched).toEqual([{ messageId: "img-1" }]);
    // The run record holds the type and size and no image data.
    const recorded = JSON.stringify(calls[0]);
    expect(recorded).toContain("image/png");
    expect(recorded).not.toContain(Buffer.from(PNG).toString("base64"));
    expect(recorded).not.toContain('"images"');
  });

  it("refuses a message the run did not see, a text message, and past the limit", async () => {
    const fetchImage = async () => ({ bytes: PNG, contentType: "image/png" });
    const { server } = setup([run], world(), fetchImage);
    const unseen = await json(await server.handle(call("img-unseen")));
    expect(unseen.result?.content?.[0]?.text).toBe("unknown_source");
    const text = await json(await server.handle(call("txt-1")));
    expect(text.result?.content?.[0]?.text).toBe("not_image");
    const full = world();
    full.given = 8;
    const limited = setup([run], full, fetchImage).server;
    const past = await json(await limited.handle(call("img-1")));
    expect(past.result?.content?.[0]?.text).toBe("image_limit");
  });

  it("refuses a file that is too large or not an image, and a missing file", async () => {
    const big = setup([run], world(), async () => ({
      bytes: new Uint8Array(5_242_881),
      contentType: "image/png",
    })).server;
    expect(
      (await json(await big.handle(call("img-1")))).result?.content?.[0]?.text,
    ).toBe("image_too_large");
    const other = setup([run], world(), async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "application/octet-stream",
    })).server;
    expect(
      (await json(await other.handle(call("img-1")))).result?.content?.[0]
        ?.text,
    ).toBe("not_image");
    const { IntegrationError } = await import("@brokk/integration-api");
    const missing = setup([run], world(), async () => {
      throw new IntegrationError("media_missing");
    }).server;
    expect(
      (await json(await missing.handle(call("img-1")))).result?.content?.[0]
        ?.text,
    ).toBe("not_found");
  });

  it("is not offered to a bot without read on line", async () => {
    const noLine: FakeRun = { ...run, bot_id: NO_LINE_BOT, token: newToken() };
    const { server } = setup([noLine], world());
    const tools = (
      await json(await server.handle(rpc(noLine.token, "tools/list")))
    ).result?.tools?.map((t) => t.name);
    expect(tools).toContain("view_render");
    expect(tools).not.toContain("view_image");
    const body = await json(
      await server.handle(
        rpc(noLine.token, "tools/call", {
          name: "view_image",
          arguments: { messageId: "img-1" },
        }),
      ),
    );
    expect(body.result?.content?.[0]?.text).toBe("not_granted");
  });
});
