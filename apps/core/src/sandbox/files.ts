// Files the owner attaches in a bot's chat (sandbox notes, "Attaching
// files"). An upload is kept in `bot_files` until the bot's sandbox is
// ready; just before the bot's next sandbox command, brokk-core copies each
// waiting file into files/uploads/<name> with the helper's `put` (pieces
// small enough for one exec argument; compressible pieces gzipped), then
// drops the bytes. A file's name and contents are never logged.

import { gzipSync } from "node:zlib";
import { BOT_FILE_MAX_BYTES } from "@brokk/db";
import { errorType, getLogger } from "@brokk/telemetry";
import type { Sql } from "postgres";
import { ServiceError } from "../services.js";
import { attachmentRoom } from "../users/limits.js";
import { helperCommand, type ExecResult } from "./backend.js";
import { helperResult } from "./tool-call.js";

const log = getLogger("sandbox");

export { BOT_FILE_MAX_BYTES };

/** Raw bytes per piece, before base64 and the helper's own base64: under one exec argument's 128 KiB. */
export const PIECE_RAW_MAX = 48 * 1024;
/** Raw bytes per chunk that is gzipped as one piece when it compresses well enough. */
export const GZIP_CHUNK = 512 * 1024;

/**
 * A name for files/uploads/: the file's own name, one path segment, no
 * leading dot or control characters, at most 200 characters. Undefined when
 * nothing usable is left.
 */
export function uploadName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let name = raw.normalize("NFC");
  // Only the last part of a path a browser may send.
  name = name.split(/[/\\]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  name = name.replace(/^\.+/, "");
  if (name.length > 200) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : "";
    name = name.slice(0, 200 - ext.length) + ext;
  }
  return name.length > 0 ? name : undefined;
}

/** The helper's `put` input for each piece of a file, in order. */
export function filePieces(
  name: string,
  bytes: Buffer,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const push = (data: Buffer, gzip: boolean) =>
    out.push({
      name,
      data: data.toString("base64"),
      ...(gzip ? { gzip: true } : {}),
      ...(out.length > 0 ? { append: true } : {}),
    });
  if (bytes.length === 0) push(bytes, false);
  for (let at = 0; at < bytes.length; at += GZIP_CHUNK) {
    const chunk = bytes.subarray(at, at + GZIP_CHUNK);
    const gz = gzipSync(chunk);
    if (gz.length <= PIECE_RAW_MAX) {
      push(gz, true);
      continue;
    }
    for (let p = 0; p < chunk.length; p += PIECE_RAW_MAX)
      push(chunk.subarray(p, p + PIECE_RAW_MAX), false);
  }
  return out;
}

export interface StoredFile {
  id: string;
  name: string;
  size: number;
  /** Where the bot finds it, from its files directory. */
  path: string;
}

/** Keeps an upload for the bot; a waiting file of the same name is replaced. */
export async function storeFile(
  sql: Sql,
  botId: string,
  name: string,
  bytes: Buffer,
): Promise<StoredFile> {
  const [row] = await sql.begin(async (tx) => {
    await tx`delete from bot_files where bot_id = ${botId} and name = ${name} and status = 'pending'`;
    // Phase 11 step 3: the user's attachment storage.
    if (!(await attachmentRoom(tx as unknown as Sql, botId, bytes.length)))
      throw new ServiceError("limit_reached", "attachments");
    return tx<{ id: string }[]>`
      insert into bot_files (bot_id, name, size, content)
      values (${botId}, ${name}, ${bytes.length}, ${bytes})
      returning id`;
  });
  if (!row) throw new Error("bot_files insert returned nothing");
  return { id: row.id, name, size: bytes.length, path: `uploads/${name}` };
}

export type Exec = (
  backendId: string,
  command: string,
  timeoutMs: number,
) => Promise<ExecResult>;

/**
 * Copies every waiting file of the bot into its ready sandbox. A file that
 * fails stays waiting and is tried again before the next command; the
 * command runs either way.
 */
export async function deliverPending(
  sql: Sql,
  exec: Exec,
  botId: string,
  backendId: string,
): Promise<number> {
  const rows = await sql<{ id: string; name: string; content: Buffer }[]>`
    select id, name, content from bot_files
    where bot_id = ${botId} and status = 'pending' and content is not null
    order by created_at`;
  let delivered = 0;
  for (const f of rows) {
    try {
      let size = 0;
      for (const piece of filePieces(f.name, f.content)) {
        const r = await exec(backendId, helperCommand("put", piece), 30_000);
        if (r.timedOut) throw new Error("timeout");
        size = Number(helperResult(r.stdout)["size"]);
      }
      if (size !== f.content.length) throw new Error("size");
      await sql`
        update bot_files set status = 'delivered', content = null, delivered_at = now()
        where id = ${f.id}`;
      delivered++;
    } catch (err) {
      log.warn("sandbox.file_delivery_failed", {
        "bot.id": botId,
        "error.type": errorType(err),
      });
    }
  }
  if (delivered > 0)
    log.info("sandbox.files_delivered", { "bot.id": botId, count: delivered });
  return delivered;
}
