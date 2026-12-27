// Uses the fake's in-process handler, so no network socket is needed.

import { describe, expect, it } from "vitest";
import { accounts, createOidcFake, type OidcFakeHandler } from "./oidc-fake.ts";

const issuer = "http://login.example.test";

function authorizeUrl(account?: string): string {
  const url = new URL(`${issuer}/authorize`);
  url.searchParams.set("client_id", "brokk-dev");
  url.searchParams.set("redirect_uri", "http://app.example.test/cb");
  url.searchParams.set("response_type", "code");
  if (account) url.searchParams.set("account", account);
  return url.toString();
}

/** Runs /authorize then /token; returns the id token's subject. */
async function loginSubject(
  fake: OidcFakeHandler,
  account?: string,
): Promise<string> {
  const res = await fake.fetch(authorizeUrl(account));
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("location") ?? "").searchParams.get(
    "code",
  );
  const token = await fake.fetch(`${issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "http://app.example.test/cb",
      client_id: "brokk-dev",
      client_secret: "brokk-dev-secret",
    }).toString(),
  });
  const { id_token } = (await token.json()) as { id_token: string };
  const payload = JSON.parse(
    Buffer.from(id_token.split(".")[1] ?? "", "base64url").toString("utf8"),
  ) as { sub: string };
  return payload.sub;
}

async function lastAccount(fake: OidcFakeHandler): Promise<unknown> {
  const res = await fake.fetch(`${issuer}/control/last-account`);
  return ((await res.json()) as { account: unknown }).account;
}

function setNext(fake: OidcFakeHandler, account: string): Promise<Response> {
  return fake.fetch(`${issuer}/control/next-account`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account }),
  });
}

describe("oidc-fake account choice", () => {
  it("logs in as owner by default", async () => {
    const fake = createOidcFake({ issuer });
    expect(await lastAccount(fake)).toBeNull();
    expect(await loginSubject(fake)).toBe(accounts.owner.sub);
    expect(await lastAccount(fake)).toBe("owner");
  });

  it("takes the account query setting", async () => {
    const fake = createOidcFake({ issuer });
    expect(await loginSubject(fake, "stranger")).toBe(accounts.stranger.sub);
  });

  it("uses the control setting for the next login only", async () => {
    const fake = createOidcFake({ issuer });
    expect((await setNext(fake, "stranger")).status).toBe(204);
    expect(await loginSubject(fake)).toBe(accounts.stranger.sub);
    expect(await lastAccount(fake)).toBe("stranger");
    expect(await loginSubject(fake)).toBe(accounts.owner.sub);
  });

  it("is cleared by reset, and refuses an unknown account", async () => {
    const fake = createOidcFake({ issuer });
    await setNext(fake, "stranger");
    const reset = await fake.fetch(`${issuer}/control/reset`, {
      method: "POST",
    });
    expect(reset.status).toBe(204);
    expect(await lastAccount(fake)).toBeNull();
    expect(await loginSubject(fake)).toBe(accounts.owner.sub);
    expect((await setNext(fake, "admin")).status).toBe(400);
  });
});
