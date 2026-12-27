// @vitest-environment happy-dom
// The sandbox card's switches: only the tools this deployment's sandboxes
// can run, and one that does nothing here only while the bot holds it.

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiBot } from "../api/phase3";
import { sandboxApi, type SandboxToolGrant } from "../api/sandbox";
import { SandboxCard } from "./SandboxCard";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  vi.restoreAllMocks();
});

async function draw(
  tools: SandboxToolGrant[],
  toolGrants: string[],
): Promise<{ switches: string[]; text: string }> {
  vi.spyOn(sandboxApi, "config").mockResolvedValue({
    enabled: true,
    tools,
    screen: tools.length === 2,
    internalDomain: null,
    idleMinutes: 10,
  });
  vi.spyOn(sandboxApi, "sandbox").mockResolvedValue(null);
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  cleanups.push(() => {
    act(() => root.unmount());
    el.remove();
  });
  const bot = {
    id: "b",
    name: "bot",
    toolGrants,
    grants: [],
  } as unknown as ApiBot;
  await act(async () => {
    root.render(<SandboxCard bot={bot} onSaved={() => {}} />);
  });
  return {
    switches: [
      ...el.querySelectorAll('[aria-label="Sandbox tools"] label'),
    ].map((l) => l.textContent ?? ""),
    text: el.textContent ?? "",
  };
}

const BROWSER = "Browser (web search and web pages)";
const SHELL = "Shell (run commands in the sandbox)";

describe("SandboxCard", () => {
  it("offers both tools where sandboxes run both", async () => {
    const { switches, text } = await draw(["browser", "shell"], []);
    expect(switches).toEqual([BROWSER, SHELL]);
    expect(text).toContain("Grant the browser or the shell");
  });

  it("offers only the browser where sandboxes are browser-only", async () => {
    const { switches, text } = await draw(["browser"], []);
    expect(switches).toEqual([BROWSER]);
    expect(text).toContain("Grant the browser to let this bot search the web");
  });

  it("keeps a held shell in view, says it does nothing here, and still asks for the browser", async () => {
    const { switches, text } = await draw(["browser"], ["shell"]);
    expect(switches).toEqual([BROWSER, `${SHELL}: not available here`]);
    expect(text).toContain("Grant the browser to let this bot search the web");
  });

  it("asks for nothing more once the bot holds a tool that works", async () => {
    const { text } = await draw(["browser"], ["browser"]);
    expect(text).not.toContain("Grant the");
  });
});
