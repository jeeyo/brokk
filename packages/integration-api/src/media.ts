// The media volume layout shared by brokk-line and its fake:
// <root>/YYYY/MM/DD/<sha-256 of the external id>, no extension.
import { randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { IntegrationError } from "./errors.js";
import { isMediaRef } from "./line.js";
import type { BinaryResult } from "./server.js";
import type { PurgeResponse } from "./types.js";

/** The content type from a file's first bytes: JPEG, PNG, GIF, WebP, else octet-stream. */
export function sniffContentType(bytes: Uint8Array): string {
  const b = (i: number) => bytes[i] ?? -1;
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (
    b(0) === 0x89 &&
    b(1) === 0x50 &&
    b(2) === 0x4e &&
    b(3) === 0x47 &&
    b(4) === 0x0d &&
    b(5) === 0x0a &&
    b(6) === 0x1a &&
    b(7) === 0x0a
  ) {
    return "image/png";
  }
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return "image/gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return "image/webp";
  }
  return "application/octet-stream";
}

/** The file for a media ref. Throws bad_input (field `mediaRef`) for a ref that does not match the pattern. */
export function mediaPath(root: string, mediaRef: string): string {
  if (!isMediaRef(mediaRef))
    throw new IntegrationError("bad_input", "mediaRef");
  return join(root, ...mediaRef.split("/"));
}

/** Writes to a temporary name in the same directory, then renames. */
export async function writeMediaFile(
  root: string,
  mediaRef: string,
  bytes: Uint8Array,
): Promise<void> {
  const path = mediaPath(root, mediaRef);
  const dir = join(path, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  await writeFile(tmp, bytes, { mode: 0o600 });
  await rename(tmp, path);
}

/** The `fetch_image` answer: the file's bytes, or media_missing. */
export async function readMediaFile(
  root: string,
  mediaRef: string,
): Promise<BinaryResult> {
  const path = mediaPath(root, mediaRef);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(path));
  } catch {
    throw new IntegrationError("media_missing");
  }
  return { bytes, contentType: sniffContentType(bytes) };
}

async function listDirs(path: string, pattern: RegExp): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && pattern.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

async function countFiles(path: string): Promise<number> {
  const entries = await readdir(path, { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile()).length;
}

async function removeIfEmpty(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch {
    // Not empty, or already gone.
  }
}

/**
 * Deletes every <root>/YYYY/MM/DD directory whose date is before `before`
 * (YYYY-MM-DD), then empty month and year directories. Nothing else.
 */
export async function purgeMediaBefore(
  root: string,
  before: string,
): Promise<PurgeResponse> {
  let deletedFiles = 0;
  let deletedDays = 0;
  for (const year of await listDirs(root, /^\d{4}$/)) {
    if (year > before.slice(0, 4)) continue;
    const yearPath = join(root, year);
    for (const month of await listDirs(yearPath, /^\d{2}$/)) {
      if (`${year}-${month}` > before.slice(0, 7)) continue;
      const monthPath = join(yearPath, month);
      for (const day of await listDirs(monthPath, /^\d{2}$/)) {
        if (`${year}-${month}-${day}` >= before) continue;
        const dayPath = join(monthPath, day);
        deletedFiles += await countFiles(dayPath);
        await rm(dayPath, { recursive: true, force: true });
        deletedDays += 1;
      }
      await removeIfEmpty(monthPath);
    }
    await removeIfEmpty(yearPath);
  }
  return { deletedFiles, deletedDays };
}
