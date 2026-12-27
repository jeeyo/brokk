import { describe, expect, it } from "vitest";
import { imageResultLine, formatBytes } from "../format";
import { createViewApi } from "./views";

const ID = "44444444-4444-4444-8444-444444444444";

describe("view api", () => {
  it("reads one view, a bot's views with paging, and deletes", async () => {
    const seen: [string | undefined, string][] = [];
    const api = createViewApi(async (url, init) => {
      seen.push([init?.method, url]);
      return init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : new Response("[]", { status: 200 });
    });
    await api.view(ID);
    await api.botViews(ID, { before: ID, limit: 20 });
    await api.deleteView(ID);
    expect(seen).toEqual([
      ["GET", `/api/views/${ID}`],
      ["GET", `/api/bots/${ID}/views?before=${ID}&limit=20`],
      ["DELETE", `/api/views/${ID}`],
    ]);
  });
});

describe("view_image result line", () => {
  it("shows the type and size only", () => {
    expect(
      imageResultLine({ messageId: "m", contentType: "image/png", bytes: 68 }),
    ).toBe("image/png, 68 bytes");
    expect(formatBytes(1)).toBe("1 byte");
    expect(formatBytes(12_345)).toBe("12.3 kB");
    expect(formatBytes(4_800_000)).toBe("4.8 MB");
    expect(imageResultLine({ error: "not_image" })).toBeUndefined();
    expect(imageResultLine(null)).toBeUndefined();
  });
});
