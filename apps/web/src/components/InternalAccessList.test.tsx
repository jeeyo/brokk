// @vitest-environment happy-dom
// The internal access editor (Phase 11 step 2): an admin's bot types any
// hostname under the internal domain; another user's bot is offered only the
// hostnames the admin opened to its user, and sees no editor without any.

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiInternalAccess } from "../api/sandbox";
import { InternalAccessList } from "./InternalAccessList";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

async function draw(answer: ApiInternalAccess): Promise<HTMLElement> {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  cleanups.push(() => {
    act(() => root.unmount());
    el.remove();
  });
  const client = {
    internalAccess: async () => answer,
    putInternalAccess: async (_id: string, hostnames: string[]) => ({
      ...answer,
      hostnames,
    }),
  };
  await act(async () => {
    root.render(
      <InternalAccessList
        botId="b"
        internalDomain="example.test"
        client={client}
      />,
    );
  });
  return el;
}

describe("InternalAccessList", () => {
  it("lets an admin's bot type any hostname", async () => {
    const el = await draw({ hostnames: [], allowed: null });
    expect(el.querySelector("input")).not.toBeNull();
    expect(el.textContent).toContain("Hostnames under example.test");
  });

  it("offers a user's bot only the hostnames opened to its user", async () => {
    const el = await draw({
      hostnames: ["nas.example.test"],
      allowed: ["nas.example.test", "photos.example.test"],
    });
    expect(el.querySelector("input")).toBeNull();
    const offered = [
      ...el.querySelectorAll('[data-testid="internal-host-offered"]'),
    ].map((li) => li.textContent);
    expect(offered).toEqual(["photos.example.testAdd"]);
    expect(
      el.querySelector('[aria-label="Add photos.example.test"]'),
    ).not.toBeNull();
  });

  it("shows nothing when nothing is open to the bot's user", async () => {
    const el = await draw({ hostnames: [], allowed: [] });
    expect(el.textContent).toBe("");
  });
});
