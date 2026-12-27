// The interface tests for any integration: given a way to call it and its
// token, every route answers 401 without the token, /healthz answers 200,
// the declaration and health have the declared shape, and no error body
// holds anything but `error` and `field`. Used here for a sample
// integration and in test/fakes for the LINE fake; lane B can run it
// against brokk-line's server.
import { expect, it } from "vitest";
import {
  CAPABILITIES,
  HEALTH_STATES,
  INTERFACE_VERSION,
  OPERATION_NAME_PATTERN,
  type CapabilityDeclaration,
} from "../src/index.js";

export type Handle = (request: Request) => Promise<Response>;

/** The account the interface tests use (the first admin's). */
export const TEST_ACCOUNT = "00000000-0000-4000-8000-000000000001";
const A = `/v1/accounts/${TEST_ACCOUNT}`;

const BASE = "http://integration.example.test";

export function request(
  path: string,
  init: RequestInit & { token?: string } = {},
): Request {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
  if (rest.body !== undefined) headers.set("content-type", "application/json");
  return new Request(`${BASE}${path}`, { ...rest, headers });
}

/** Throws unless the body is exactly {error} or {error, field} with string values. */
export async function expectErrorBody(
  response: Response,
  status: number,
  code: string,
  field?: string,
): Promise<void> {
  expect(response.status).toBe(status);
  const body = (await response.json()) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(
    field === undefined ? ["error"] : ["error", "field"],
  );
  expect(body["error"]).toBe(code);
  if (field !== undefined) expect(body["field"]).toBe(field);
}

export function interfaceTests(
  name: string,
  setup: () => { handle: Handle; token: string },
): void {
  const routes = (d: CapabilityDeclaration): [string, string][] => [
    ["GET", "/v1/capabilities"],
    ["GET", "/v1/health"],
    ["GET", `${A}/health`],
    ...d.reads.map((r): [string, string] => ["POST", `${A}/reads/${r.name}`]),
    ...d.actions.map((a): [string, string] => [
      "POST",
      `${A}/actions/${a.name}`,
    ]),
    ["POST", `${A}/reads/no_such_read`],
    ["GET", "/v1/accounts/not-a-uuid/health"],
    ...(d.purge ? [["POST", "/v1/purge"] as [string, string]] : []),
    ...(d.login !== "none"
      ? ([
          ["POST", `${A}/login`],
          ["GET", `${A}/login`],
          ["POST", `${A}/login/cancel`],
        ] as [string, string][])
      : []),
  ];

  async function declaration(): Promise<CapabilityDeclaration> {
    const { handle, token } = setup();
    const res = await handle(request("/v1/capabilities", { token }));
    expect(res.status).toBe(200);
    return (await res.json()) as CapabilityDeclaration;
  }

  it(`${name}: /healthz answers 200 without the token`, async () => {
    const { handle } = setup();
    const res = await handle(request("/healthz"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it(`${name}: every route answers 401 without the token or with a wrong one`, async () => {
    const { handle, token } = setup();
    const d = await declaration();
    const wrong = token.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    for (const [method, path] of routes(d)) {
      for (const t of [undefined, wrong, "", `${token}0`]) {
        const res = await handle(
          request(path, {
            method,
            ...(t === undefined ? {} : { token: t }),
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
        );
        await expectErrorBody(res, 401, "unauthorized");
      }
    }
  });

  it(`${name}: declares the interface's shape`, async () => {
    const d = await declaration();
    expect(d.interfaceVersion).toBe(INTERFACE_VERSION);
    for (const c of d.capabilities) expect(CAPABILITIES).toContain(c);
    for (const op of [...d.reads, ...d.actions]) {
      expect(op.name).toMatch(OPERATION_NAME_PATTERN);
      expect(["json", "binary"]).toContain(op.output);
    }
    expect(typeof d.purge).toBe("boolean");
    expect(["none", "qr", "password"]).toContain(d.login);
  });

  it(`${name}: reports the process's health and an account's`, async () => {
    const { handle, token } = setup();
    for (const path of ["/v1/health", `${A}/health`]) {
      const res = await handle(request(path, { token }));
      expect(res.status).toBe(200);
      const h = (await res.json()) as Record<string, unknown>;
      expect(HEALTH_STATES).toContain(h["state"]);
      expect(typeof h["blockedWrites"]).toBe("number");
      expect(Number.isNaN(Date.parse(String(h["startedAt"])))).toBe(false);
    }
  });

  it(`${name}: an account that is not a uuid is bad_input`, async () => {
    const { handle, token } = setup();
    for (const account of [
      "owner",
      "1234",
      "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
    ]) {
      await expectErrorBody(
        await handle(request(`/v1/accounts/${account}/health`, { token })),
        400,
        "bad_input",
        "account",
      );
    }
  });

  it(`${name}: unknown read and bad input answer coded errors`, async () => {
    const { handle, token } = setup();
    await expectErrorBody(
      await handle(
        request(`${A}/reads/no_such_read`, {
          method: "POST",
          token,
          body: "{}",
        }),
      ),
      404,
      "unknown_read",
    );
    const d = await declaration();
    if (d.purge) {
      await expectErrorBody(
        await handle(
          request("/v1/purge", {
            method: "POST",
            token,
            body: JSON.stringify({ before: "2026-02-30" }),
          }),
        ),
        400,
        "bad_input",
        "before",
      );
    }
  });
}
