// @vitest-environment happy-dom
// The home access editor (Phase 11 step 2): an admin's bot types any
// hostname under the home domain; another user's bot is offered only the
// hostnames the admin opened to its user, and sees no editor without any.

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiHomeAccess } from "../api/sandbox";
import { HomeAccessList } from "./HomeAccessList";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

async function draw(answer: ApiHomeAccess): Promise<HTMLElement> {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  cleanups.push(() => {
    act(() => root.unmount());
    el.remove();
  });
  const client = {
    homeAccess: async () => answer,
    putHomeAccess: async (_id: string, hostnames: string[]) => ({
      ...answer,
      hostnames,
    }),
  };
  await act(async () => {
    root.render(
      <HomeAccessList botId="b" homeDomain="example.test" client={client} />,
    );
  });
  return el;
}

describe("HomeAccessList", () => {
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
      ...el.querySelectorAll('[data-testid="home-host-offered"]'),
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
