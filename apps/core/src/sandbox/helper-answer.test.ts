// The sandbox helper's answer (sandbox-image/helper/brokk-sandbox.mjs)
// reaches a reader that is slower than the helper whole.

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";

const HELPER = new URL(
  "../../../../sandbox-image/helper/brokk-sandbox.mjs",
  import.meta.url,
).href;

it("prints a long answer whole before it exits", async () => {
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `const { answer } = await import(${JSON.stringify(HELPER)});
     await answer({ text: "ก".repeat(400_000) });`,
  ]);
  const exited = new Promise((r) => child.once("exit", r));
  await sleep(500);
  const parts: Buffer[] = [];
  for await (const part of child.stdout) parts.push(part as Buffer);
  const { text } = JSON.parse(Buffer.concat(parts).toString()) as {
    text: string;
  };
  expect(text).toHaveLength(400_000);
  expect(await exited).toBe(0);
});
