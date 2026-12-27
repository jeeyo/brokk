// Phase 7, the internal access editor on a bot's page: it refuses a wildcard, a
// port, a hostname outside example.test and a 21st entry, saves a valid
// hostname lower-cased, and removes one; brokk-core refuses the same list
// (400 bad_input, field hostnames). The internal proxy refuses a CONNECT without
// a valid token (407); a saved change reaching the next CONNECT is tested
// in apps/sandbox-internal-proxy against a TLS upstream.

import { connect } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { baseURL, internalProxyPort } from "../env.ts";
import { api, atBothWidths, prepare, uniqueName } from "./phase3.ts";

interface Bot {
  id: string;
}

async function browserBot(page: Page): Promise<Bot> {
  const bot = await api<Bot>(page, "POST", "/api/bots", {
    name: uniqueName(),
    instructions: "Check the owner's websites when asked.",
  });
  await api(page, "PATCH", `/api/bots/${bot.id}`, { toolGrants: ["browser"] });
  return bot;
}

atBothWidths(
  "the internal access editor refuses bad hostnames and a 21st entry",
  async ({ page, request }) => {
    await prepare(page, request);
    const bot = await browserBot(page);
    await page.goto(`/bots/${bot.id}/about`);
    const card = page.getByRole("region", { name: "Sandbox" });
    const input = card.getByLabel("Hostname to add");
    const add = card.getByRole("button", { name: "Add", exact: true });
    const problem = card.getByRole("alert");

    await expect(card.getByText("No internal hostnames.")).toBeVisible();
    await expect(
      card.getByText(/Hostnames under example\.test this bot's sandbox/),
    ).toBeVisible();

    for (const [value, says] of [
      ["*.example.test", "Wildcards are not allowed."],
      [
        "home.example.test:443",
        "Give the hostname only, without a scheme or port.",
      ],
      ["home.other.test", "Use a hostname under example.test."],
    ] as const) {
      await input.fill(value);
      await add.click();
      await expect(problem).toHaveText(says);
      await expect(card.getByTestId("internal-host")).toHaveCount(0);
    }

    // A valid one is saved lower-cased and trimmed.
    await input.fill("  Home.Example.TEST ");
    await add.click();
    await expect(card.getByTestId("internal-host")).toHaveText([
      "home.example.test",
    ]);
    expect(
      await api<{ hostnames: string[] }>(
        page,
        "GET",
        `/api/bots/${bot.id}/internal-access`,
      ),
    ).toEqual({ hostnames: ["home.example.test"], allowed: null });

    // Twenty, then a 21st is refused by the page and by brokk-core.
    const twenty = Array.from({ length: 20 }, (_, i) => `h${i}.example.test`);
    await api(page, "PUT", `/api/bots/${bot.id}/internal-access`, {
      hostnames: twenty,
    });
    await page.reload();
    await expect(card.getByTestId("internal-host")).toHaveCount(20);
    await input.fill("h20.example.test");
    await add.click();
    await expect(problem).toHaveText("At most 20 hostnames.");
    const over = await page.request.fetch(
      `/api/bots/${bot.id}/internal-access`,
      {
        method: "PUT",
        headers: { origin: new URL(baseURL).origin },
        data: { hostnames: [...twenty, "h20.example.test"] },
      },
    );
    expect(over.status()).toBe(400);
    expect(await over.json()).toEqual({
      error: "bad_input",
      field: "hostnames",
    });
    for (const bad of [
      "*.example.test",
      "home.example.test:443",
      "home.other.test",
    ]) {
      const res = await page.request.fetch(
        `/api/bots/${bot.id}/internal-access`,
        {
          method: "PUT",
          headers: { origin: new URL(baseURL).origin },
          data: { hostnames: [bad] },
        },
      );
      expect(res.status(), bad).toBe(400);
    }

    // Remove one.
    await card.getByRole("button", { name: "Remove h0.example.test" }).click();
    await expect(card.getByTestId("internal-host")).toHaveCount(19);
    const left = await api<{ hostnames: string[] }>(
      page,
      "GET",
      `/api/bots/${bot.id}/internal-access`,
    );
    expect(left.hostnames).not.toContain("h0.example.test");
  },
);

/** The status line of a CONNECT through the internal proxy. */
function connectStatus(target: string, auth?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = connect(internalProxyPort, "127.0.0.1", () => {
      s.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
          (auth
            ? `Proxy-Authorization: Basic ${Buffer.from(auth).toString("base64")}\r\n`
            : "") +
          "\r\n",
      );
    });
    let head = "";
    s.setTimeout(10_000, () => {
      s.destroy();
      reject(new Error("timeout"));
    });
    s.on("data", (chunk) => {
      head += chunk.toString("latin1");
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      if (m) {
        s.destroy();
        resolve(Number(m[1]));
      }
    });
    s.on("error", reject);
  });
}

test("the internal proxy refuses a CONNECT without a valid token", async () => {
  expect(await connectStatus("home.example.test:443")).toBe(407);
  expect(
    await connectStatus("home.example.test:443", `sandbox:${"ab".repeat(32)}`),
  ).toBe(407);
  expect(
    await connectStatus("home.example.test:80", `sandbox:${"ab".repeat(32)}`),
  ).toBe(403);
});
