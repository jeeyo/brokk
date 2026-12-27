// Uses the fake's in-process handler, so no network socket is needed.

import { describe, expect, it } from "vitest";
import {
  COMPACTION_HEADINGS,
  TITLE_REPLY,
  createModelFake,
  parseScript,
  type ModelFakeHandler,
} from "./model-fake.ts";

const TOOL = {
  type: "function",
  function: { name: "brokk_feed_post", parameters: { type: "object" } },
};

async function chat(
  fake: ModelFakeHandler,
  body: Record<string, unknown>,
): Promise<Response> {
  return fake.fetch("http://model.example.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "fake-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [TOOL],
      ...body,
    }),
  });
}

describe("model-fake", () => {
  it("replies from the script in order, including tool calls, then fails when exhausted", async () => {
    const fake = createModelFake({
      replies: [
        { tool_calls: [{ name: "feed_post", arguments: { text: "hello" } }] },
        { content: "Done." },
      ],
    });

    const first = (await (await chat(fake, {})).json()) as {
      choices: {
        message: {
          tool_calls: { function: { name: string; arguments: string } }[];
        };
        finish_reason: string;
      }[];
    };
    expect(first.choices[0]?.finish_reason).toBe("tool_calls");
    const call = first.choices[0]?.message.tool_calls[0];
    expect(call?.function.name).toBe("feed_post");
    expect(JSON.parse(call?.function.arguments ?? "{}")).toEqual({
      text: "hello",
    });

    const second = (await (await chat(fake, {})).json()) as {
      choices: { message: { content: string }; finish_reason: string }[];
    };
    expect(second.choices[0]?.message.content).toBe("Done.");
    expect(second.choices[0]?.finish_reason).toBe("stop");

    const third = await chat(fake, {});
    expect(third.status).toBe(500);
    expect(fake.requests).toHaveLength(3);
  });

  it("streams a reply as server-sent events", async () => {
    const fake = createModelFake({ replies: [{ content: "Hi there." }] });
    const res = await chat(fake, { stream: true });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const events = text
      .split("\n\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6));
    expect(events.at(-1)).toBe("[DONE]");
    const content = events
      .slice(0, -1)
      .map(
        (e) =>
          (JSON.parse(e) as { choices: { delta: { content?: string } }[] })
            .choices[0]?.delta.content ?? "",
      )
      .join("");
    expect(content).toBe("Hi there.");
  });

  it("rejects a script reply with neither content nor tool calls", () => {
    expect(() => parseScript(JSON.stringify({ replies: [{}] }))).toThrow(
      /reply 0/,
    );
  });

  it("answers a request offering no tools as a title request, without using the script", async () => {
    const fake = createModelFake({ replies: [{ content: "scripted" }] });
    const title = (await (await chat(fake, { tools: [] })).json()) as {
      choices: { message: { content: string } }[];
    };
    expect(title.choices[0]?.message.content).toBe(TITLE_REPLY);
    const next = (await (await chat(fake, {})).json()) as {
      choices: { message: { content: string } }[];
    };
    expect(next.choices[0]?.message.content).toBe("scripted");
    expect(fake.titleRequests()).toBe(1);
    expect(fake.records.map((r) => [r.title, r.scripted])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  it("refuses OpenCode's compaction ask with 500 and records it", async () => {
    const fake = createModelFake({ replies: [{ content: "x" }] });
    const ask = COMPACTION_HEADINGS.join("\n\n");
    const res = await chat(fake, {
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: `Fill in:\n${ask}` },
      ],
    });
    expect(res.status).toBe(500);
    expect(fake.compactionRequested()).toBe(true);
    expect(fake.records[0]?.compaction).toBe(true);
  });

  it("keys replies by the agent marker in the system text", async () => {
    const fake = createModelFake({
      replies: [{ content: "general" }],
      byAgent: { checkpoint: [{ content: "the summary" }] },
    });
    const sys = (id: string) => [
      { role: "system", content: `You are ... \n[brokk-agent:${id}]` },
      { role: "user", content: "go" },
    ];
    const content = async (r: Response) =>
      ((await r.json()) as { choices: { message: { content: string } }[] })
        .choices[0]?.message.content;
    expect(
      await content(await chat(fake, { messages: sys("checkpoint") })),
    ).toBe("the summary");
    expect(await content(await chat(fake, { messages: sys("timer") }))).toBe(
      "general",
    );
    expect(fake.records.map((r) => r.agent)).toEqual(["checkpoint", "timer"]);
    expect(fake.records[0]?.roles).toEqual(["system", "user"]);
    expect(fake.records[0]?.tools).toEqual(["brokk_feed_post"]);
  });

  it("reports usage as characters / 3", async () => {
    const fake = createModelFake({ replies: [{ content: "abcdef" }] });
    const body = (await (await chat(fake, {})).json()) as {
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(body.usage.completion_tokens).toBe(2);
    expect(body.usage.prompt_tokens).toBeGreaterThan(10);
  });

  it("streams a slow reply a chunk at a time and records a client that stops reading", async () => {
    const fake = createModelFake({
      replies: [{ content: "tick ", repeat: 50, chunkDelayMs: 20 }],
    });
    const res = await chat(fake, { stream: true });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    expect(fake.records[0]?.closedEarly).toBe(true);
  });

  it("replaces the script over HTTP and answers /state and /requests", async () => {
    const fake = createModelFake({ replies: [] });
    const set = await fake.fetch("http://model.example.test/script", {
      method: "POST",
      body: JSON.stringify({ replies: [{ content: "new" }] }),
    });
    expect(set.status).toBe(200);
    await chat(fake, {});
    const state = await (
      await fake.fetch("http://model.example.test/state")
    ).json();
    expect(state).toEqual({
      titleRequests: 0,
      compactionRequested: false,
      requests: 1,
    });
    const reqs = (await (
      await fake.fetch("http://model.example.test/requests")
    ).json()) as { tools: string[]; body: unknown }[];
    expect(reqs[0]?.tools).toEqual(["brokk_feed_post"]);
    expect(reqs[0]?.body).toBeTruthy();
    const bad = await fake.fetch("http://model.example.test/script", {
      method: "POST",
      body: JSON.stringify({ replies: [{}] }),
    });
    expect(bad.status).toBe(400);
  });
});

describe("image parts (Phase 6)", () => {
  it("records the media type of each image_url data part, never the data", async () => {
    const { imageTypes } = await import("./model-fake.ts");
    const types = imageTypes([
      { role: "tool", content: "quoted" },
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
        ],
      },
    ] as never);
    expect(types).toEqual(["image/png"]);
    expect(JSON.stringify(types)).not.toContain("AAAA");
  });
});
