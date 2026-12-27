// Build-time check: no file under apps/line/src calls a LINEJS write method
// (a send, reply, react, unsend, read mark, or anything that changes the
// account), other than guard.ts, which names them in order to refuse them.
// Test files are left out: they call those methods to show they are
// refused. The run-time guard (guard.ts) is the other half.

import { BaseClient } from "@evex-dev/linejs/base";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { writeMethodNames } from "./guard.js";

const SRC = dirname(fileURLToPath(import.meta.url));

function names(): Set<string> {
  return writeMethodNames(
    new BaseClient({
      device: "ANDROIDSECONDARY",
    } as ConstructorParameters<typeof BaseClient>[0]),
  );
}

/** Calls of a write method in one file's text: `.name(`, `?.name(`, `["name"](`. */
export function writeCalls(text: string, writeNames: Set<string>): string[] {
  const found: string[] = [];
  const call =
    /(?:\??\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([A-Za-z_$][\w$]*)["'`]\s*\])\s*(?:<[^>()]*>)?\s*\(/g;
  for (const m of text.matchAll(call)) {
    const name = m[1] ?? m[2];
    if (name && writeNames.has(name)) found.push(name);
  }
  // A method taken off an object to call later: `const { sendMessage } = talk`.
  const destructure = /\{([^{}]*)\}\s*=/g;
  for (const m of text.matchAll(destructure)) {
    for (const part of (m[1] ?? "").split(",")) {
      const name = (part.split(":")[0] ?? "").trim();
      if (writeNames.has(name) && name.length > 6) found.push(name);
    }
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|js|mjs|cjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("source check", () => {
  const writeNames = names();

  it("knows LINEJS's write method names", () => {
    for (const n of [
      "sendMessage",
      "sendChatChecked",
      "unsendMessage",
      "react",
      "markAsRead",
      "read",
      "reply",
    ]) {
      expect(writeNames.has(n), n).toBe(true);
    }
  });

  it("finds a planted call to a send method", () => {
    expect(
      writeCalls('await base.talk.sendMessage({ to, text: "x" });', writeNames),
    ).toEqual(["sendMessage"]);
    expect(writeCalls("talk?.sendChatChecked(a)", writeNames)).toEqual([
      "sendChatChecked",
    ]);
    expect(writeCalls('talk["unsendMessage"](a)', writeNames)).toEqual([
      "unsendMessage",
    ]);
    expect(writeCalls("await message.read();", writeNames)).toEqual(["read"]);
    expect(
      writeCalls("const { sendMessage } = base.talk;", writeNames),
    ).toEqual(["sendMessage"]);
    expect(writeCalls("await talk.getChats({});", writeNames)).toEqual([]);
  });

  it("no file under apps/line/src calls a write method, other than guard.ts", () => {
    const offending: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file);
      if (rel === "guard.ts" || /\.test\.ts$/.test(rel)) continue;
      for (const name of writeCalls(readFileSync(file, "utf8"), writeNames)) {
        offending.push(`${rel}: ${name}`);
      }
    }
    expect(offending).toEqual([]);
  });
});
