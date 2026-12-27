// Input checks, LINE ids and media names, purge of day directories.
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LINE_DECLARATION,
  MEDIA_REF_PATTERN,
  checkInput,
  editExternalId,
  isDate,
  isTimestamp,
  mediaPath,
  mediaRefFor,
  purgeMediaBefore,
  readMediaFile,
  sniffContentType,
  unreadableExternalId,
  unsendExternalId,
  checkMentions,
} from "../src/index.js";

describe("checkInput", () => {
  it("accepts optional fields left out and null, and refuses a non-object", () => {
    const specs = { a: { type: "string", required: false } } as const;
    expect(checkInput(specs, {})).toEqual({ ok: true, value: {} });
    expect(checkInput(specs, { a: null })).toEqual({ ok: true, value: {} });
    expect(checkInput(specs, [])).toEqual({ ok: false });
    expect(checkInput(specs, "x")).toEqual({ ok: false });
  });

  it("knows dates and timestamps", () => {
    expect(isDate("2024-02-29")).toBe(true);
    expect(isDate("2026-02-29")).toBe(false);
    expect(isDate("2026-1-01")).toBe(false);
    expect(isTimestamp("2026-11-17T08:00:00Z")).toBe(true);
    expect(isTimestamp("2026-11-17T08:00:00.123+07:00")).toBe(true);
    expect(isTimestamp("2026-11-17T08:00:00")).toBe(false);
    expect(isTimestamp("2026-11-17")).toBe(false);
    expect(isTimestamp("2026-11-31T08:00:00Z")).toBe(false);
  });
});

describe("LINE", () => {
  it("declares the addendum's values", () => {
    expect(LINE_DECLARATION).toEqual({
      integration: "line",
      title: "LINE",
      description: expect.stringContaining("you approve each message"),
      interfaceVersion: 1,
      capabilities: ["events", "read", "action"],
      reads: [
        {
          name: "fetch_image",
          input: { mediaRef: { type: "string", required: true } },
          output: "binary",
        },
        { name: "check_in", input: {}, output: "json" },
      ],
      actions: [
        {
          name: "send_message",
          input: {
            chatId: { type: "string", required: true, max: 200 },
            text: { type: "string", required: true, max: 2000 },
            allowPlain: { type: "boolean", required: false },
            mentions: { type: "string", required: false, max: 4000 },
          },
          output: "json",
        },
      ],
      purge: true,
      login: "qr",
      watch: {
        refresh: "check_in",
        refreshTimeoutMs: 90_000,
        minMinutes: 15,
        hours: { from: "07:00", to: "23:00" },
      },
    });
  });

  it("builds external ids", () => {
    expect(editExternalId("123", 1700000000000)).toBe("123:edit:1700000000000");
    expect(unsendExternalId("123")).toBe("123:unsend");
    expect(unreadableExternalId("123")).toBe("123:unreadable");
  });

  it("names a media file by the UTC day and the SHA-256 of the external id", () => {
    // 02:00 on the 18th at +07:00 is 19:00 on the 17th in UTC.
    const ref = mediaRefFor("123", new Date("2026-11-18T02:00:00+07:00"));
    expect(ref).toBe(
      "2026/11/17/a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3",
    );
    expect(ref).toMatch(MEDIA_REF_PATTERN);
  });

  it("refuses a media ref that does not match the pattern", async () => {
    for (const bad of [
      "../../etc/passwd",
      "2026/11/17/abc",
      `2026/11/17/${"A".repeat(64)}`,
      `2026/11/17/${"a".repeat(64)}/x`,
    ]) {
      expect(() => mediaPath("/media", bad)).toThrow(
        expect.objectContaining({ code: "bad_input", field: "mediaRef" }),
      );
      await expect(readMediaFile("/media", bad)).rejects.toMatchObject({
        code: "bad_input",
      });
    }
  });

  it("finds the content type from the first bytes", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(sniffContentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg",
    );
    expect(sniffContentType(enc("GIF89a...."))).toBe("image/gif");
    expect(sniffContentType(enc("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffContentType(enc("hello"))).toBe("application/octet-stream");
    expect(sniffContentType(new Uint8Array())).toBe("application/octet-stream");
  });
});

describe("purgeMediaBefore", () => {
  let root: string;

  async function file(day: string, name: string) {
    const dir = join(root, ...day.split("-"));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), "x");
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "purge-"));
    await file("2025-12-31", "a");
    await file("2025-12-31", "b");
    await file("2026-01-01", "c");
    await file("2026-01-15", "d");
    await file("2026-02-01", "e");
    await file("2026-02-02", "f");
    await writeFile(join(root, "keep.txt"), "x");
    await mkdir(join(root, "lost+found"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("deletes the day directories before the date, keeps that day and later, and nothing else", async () => {
    expect(await purgeMediaBefore(root, "2026-02-01")).toEqual({
      deletedFiles: 4,
      deletedDays: 3,
    });
    expect((await readdir(root)).sort()).toEqual([
      "2026",
      "keep.txt",
      "lost+found",
    ]);
    expect(await readdir(join(root, "2026"))).toEqual(["02"]);
    expect((await readdir(join(root, "2026", "02"))).sort()).toEqual([
      "01",
      "02",
    ]);
  });

  it("deletes nothing more when repeated with the same date", async () => {
    await purgeMediaBefore(root, "2026-02-01");
    expect(await purgeMediaBefore(root, "2026-02-01")).toEqual({
      deletedFiles: 0,
      deletedDays: 0,
    });
  });

  it("answers zero on a missing directory", async () => {
    expect(await purgeMediaBefore(join(root, "none"), "2026-02-01")).toEqual({
      deletedFiles: 0,
      deletedDays: 0,
    });
  });
});

describe("checkMentions", () => {
  const userId = `u${"1".repeat(32)}`;
  it("keeps mentions that stand on an @ of the text, in order", () => {
    const text = "@Ann and @Bo";
    const ok = [
      { start: 0, end: 4, userId },
      { start: 9, end: 12, userId },
    ];
    expect(checkMentions(text, [{ ...ok[0], name: "Ann" }, ok[1]])).toEqual(ok);
    for (const wrong of [
      "x",
      [null],
      [ok[1], ok[0]],
      [{ start: 1, end: 4, userId }],
      [{ start: 9, end: 13, userId }],
      [{ start: 0, end: 4, userId: "u1" }],
    ])
      expect(checkMentions(text, wrong)).toBeUndefined();
  });
});
