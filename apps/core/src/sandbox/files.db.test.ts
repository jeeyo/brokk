// Attaching files (sandbox notes): names, pieces, storing an upload, the
// message note, and delivery into the sandbox through the real helper
// (sandbox-image/helper/brokk-sandbox.mjs, run locally with its files
// directory in a temporary folder), gzipped and plain pieces alike.
//
// The database tests are skipped when BROKK_TEST_DATABASE_URL is not set.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertBot, updateBot } from "../bots/store.js";
import { attachmentNote } from "../runs/create-services.js";
import { createSandboxService } from "./service.js";
import { HELPER, type ExecResult } from "./backend.js";
import {
  deliverPending,
  filePieces,
  GZIP_CHUNK,
  PIECE_RAW_MAX,
  storeFile,
  uploadName,
} from "./files.js";

const run = promisify(execFile);
const HELPER_FILE = resolve(
  import.meta.dirname,
  "../../../../sandbox-image/helper/brokk-sandbox.mjs",
);

/** Runs a helper command as the sandbox would, with files in `dir`. */
function localExec(dir: string) {
  return async (_id: string, command: string): Promise<ExecResult> => {
    const [helper, sub, flag, input] = command.split(" ");
    expect(helper).toBe(HELPER);
    // One exec argument must stay under Linux's 128 KiB.
    expect(command.length).toBeLessThan(128 * 1024);
    const { stdout } = await run(
      process.execPath,
      [HELPER_FILE, sub ?? "", flag ?? "", input ?? ""],
      { env: { ...process.env, BROKK_FILES_DIR: dir } },
    );
    return { exitCode: 0, stdout, stderr: "", timedOut: false };
  };
}

describe("attachment names and pieces", () => {
  it("keeps only a safe last path segment", () => {
    expect(uploadName("ride.gpx")).toBe("ride.gpx");
    expect(uploadName("C:\\Users\\me\\ride.gpx")).toBe("ride.gpx");
    expect(uploadName("../../etc/passwd")).toBe("passwd");
    expect(uploadName(".hidden")).toBe("hidden");
    expect(uploadName("a\u0000b\nc.gpx")).toBe("abc.gpx");
    expect(uploadName("...")).toBeUndefined();
    expect(uploadName(42)).toBeUndefined();
    const long = uploadName(`${"x".repeat(300)}.gpx`) ?? "";
    expect(long.length).toBe(200);
    expect(long.endsWith(".gpx")).toBe(true);
  });

  it("gzips compressible chunks and splits the rest into small plain pieces", () => {
    const text = Buffer.from(
      "<trkpt lat='13.7' lon='100.5'/>\n".repeat(40_000),
    );
    const gz = filePieces("a.gpx", text);
    expect(gz.length).toBe(Math.ceil(text.length / GZIP_CHUNK));
    expect(gz.every((p) => p["gzip"] === true)).toBe(true);
    const noise = randomBytes(PIECE_RAW_MAX * 3);
    const plain = filePieces("b.bin", noise);
    expect(plain.length).toBe(3);
    expect(plain[0]?.["append"]).toBeUndefined();
    expect(plain[1]?.["append"]).toBe(true);
  });

  it("notes the files for the bot", () => {
    const files = [{ name: "photo.jpg", size: 1_258_291 }];
    expect(attachmentNote(files, true)).toBe(
      "\n\n[Attached: uploads/photo.jpg (1.2 MB). In your sandbox's files directory; read them with shell_run.]",
    );
    // Where no bot runs commands it is not told to.
    expect(attachmentNote(files, false)).not.toContain("shell_run");
  });
});

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

describe.skipIf(!adminUrl)("attachments in the database", () => {
  const database = `brokk_coretest_files_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let dir: string;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "brokk-files-"));
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps an upload until delivery, writes it byte for byte, then drops its bytes", async () => {
    const bot = await insertBot(core.sql, {
      name: `f${randomBytes(3).toString("hex")}`,
      instructions: "x",
    });
    const gpx = Buffer.from(
      `<gpx>${"<trkpt lat='13.7' lon='100.5'><ele>2</ele></trkpt>".repeat(30_000)}</gpx>`,
    );
    const noise = randomBytes(150_000);
    const a = await storeFile(core.sql, bot, "ride.gpx", gpx);
    expect(a.path).toBe("uploads/ride.gpx");
    await storeFile(core.sql, bot, "noise.bin", noise);
    // The same name again replaces the waiting one.
    await storeFile(core.sql, bot, "noise.bin", noise);

    const n = await deliverPending(core.sql, localExec(dir), bot, "sbx-1");
    expect(n).toBe(2);
    expect(await readFile(join(dir, "uploads", "ride.gpx"))).toEqual(gpx);
    expect(await readFile(join(dir, "uploads", "noise.bin"))).toEqual(noise);
    const rows = await core.sql<
      { status: string; content: Buffer | null }[]
    >`select status, content from bot_files where bot_id = ${bot}`;
    expect(rows).toHaveLength(2);
    expect(
      rows.every((r) => r.status === "delivered" && r.content === null),
    ).toBe(true);
    // Nothing is waiting any more.
    expect(await deliverPending(core.sql, localExec(dir), bot, "sbx-1")).toBe(
      0,
    );
  });

  it("refuses an upload where sandboxes have no shell, even from a bot that holds it", async () => {
    const bot = await insertBot(core.sql, {
      name: `p${randomBytes(3).toString("hex")}`,
      instructions: "x",
    });
    await updateBot(core.sql, bot, { toolGrants: ["shell"] });
    const attach = (backend: string) =>
      createSandboxService({
        sql: core.sql,
        manager: {} as never,
        config: { backend, browserImage: "lightpanda" } as never,
      }).attach(bot, "photo.jpg", Buffer.from("x"));
    await expect(attach("pod")).rejects.toMatchObject({
      code: "files_unavailable",
    });
    await expect(attach("opensandbox")).resolves.toMatchObject({
      path: "uploads/photo.jpg",
    });
  });

  it("leaves a file waiting when the sandbox fails, to try again", async () => {
    const bot = await insertBot(core.sql, {
      name: `g${randomBytes(3).toString("hex")}`,
      instructions: "x",
    });
    await storeFile(core.sql, bot, "t.csv", Buffer.from("a,b\n1,2\n"));
    const failing = async (): Promise<ExecResult> => ({
      exitCode: 0,
      stdout: '{"error":"sandbox_error"}\n',
      stderr: "",
      timedOut: false,
    });
    expect(await deliverPending(core.sql, failing, bot, "sbx-1")).toBe(0);
    const [row] = await core.sql<{ status: string }[]>`
      select status from bot_files where bot_id = ${bot}`;
    expect(row?.status).toBe("pending");
  });
});
