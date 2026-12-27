import { describe, expect, it } from "vitest";
import {
  markText,
  saveProblem,
  sizeText,
  writerText,
} from "../components/MemoryPageView";
import { openPageId } from "../pages/Memory";
import { ApiError, UnauthorizedError, type Fetch } from "./client";
import { createMemoryApi } from "./memory";

const ID = "22222222-2222-4222-8222-222222222222";

function recorder(status: number, body?: unknown) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const fetchFn: Fetch = async (path, init) => {
    calls.push({ path, ...(init ? { init } : {}) });
    return status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(body ?? {}), {
          status,
          headers: { "content-type": "application/json" },
        });
  };
  return { calls, client: createMemoryApi(fetchFn) };
}

describe("memory api", () => {
  it("lists with only the given query values", async () => {
    const { calls, client } = recorder(200, []);
    await client.memoryPages({ botId: ID, scope: "private", q: "ตลาด นัด" });
    await client.memoryPages({});
    expect(calls[0]?.path).toBe(
      `/api/memory?${new URLSearchParams({ botId: ID, scope: "private", q: "ตลาด นัด" }).toString()}`,
    );
    expect(calls[1]?.path).toBe("/api/memory");
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    });
  });

  it("sends a correction as JSON and reads the page back", async () => {
    const view = { id: ID, version: 4 };
    const { calls, client } = recorder(200, view);
    await expect(
      client.updateMemoryPage(ID, { text: "fixed", version: 3 }),
    ).resolves.toEqual(view);
    expect(calls[0]?.path).toBe(`/api/memory/${ID}`);
    expect(calls[0]?.init?.method).toBe("PATCH");
    expect(calls[0]?.init?.body).toBe('{"text":"fixed","version":3}');
  });

  it("deletes with 204", async () => {
    const { calls, client } = recorder(204);
    await expect(client.deleteMemoryPage(ID)).resolves.toBeUndefined();
    expect(calls[0]?.init?.method).toBe("DELETE");
  });

  it("keeps the error code and field, and 401 as UnauthorizedError", async () => {
    const conflict = recorder(409, { error: "conflict", field: "title" });
    const err = await conflict.client
      .updateMemoryPage(ID, { title: "x", version: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 409,
      code: "conflict",
      field: "title",
    });
    await expect(
      recorder(401, { error: "unauthorized" }).client.memoryPage(ID),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe("memory page text", () => {
  it("reads the open page from the address", () => {
    expect(openPageId(`?page=${ID.toUpperCase()}`)).toBe(ID);
    expect(openPageId("?page=nope")).toBeUndefined();
    expect(openPageId("")).toBeUndefined();
  });

  it("says who wrote a page and why it is marked", () => {
    expect(markText({ runOrigin: "trigger" })).toBe(
      "Written by a trigger run that had read chat messages.",
    );
    const base = {
      id: ID,
      botId: null,
      title: "t",
      chars: 1,
      runOrigin: "owner" as const,
      marked: false,
      updatedAt: "2026-11-18T06:00:00+07:00",
    };
    expect(
      writerText({
        ...base,
        scope: "shared",
        writer: { botId: null, name: null },
        writtenBy: "run",
      }),
    ).toBe("Written by a deleted bot");
    expect(
      writerText({
        ...base,
        scope: "private",
        writer: null,
        writtenBy: "owner",
      }),
    ).toBe("Corrected by you");
    expect(sizeText(1)).toBe("1 character");
    expect(sizeText(12345)).toBe("12 345 characters");
  });

  it("names the problem of a failed save", () => {
    expect(saveProblem(new ApiError(409, "conflict", "title"))).toBe(
      "Another page already has that title.",
    );
    expect(saveProblem(new ApiError(400, "bad_input", "text"))).toMatch(
      /^Check the text/,
    );
    expect(saveProblem(new Error("x"))).toBe("Could not save. Try again.");
  });
});
