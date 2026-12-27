// Helpers shared by brokk-core's unit tests. Not imported by production code.

import type { FastifyInstance } from "fastify";
import type { CustomFetch } from "openid-client";
import { OidcLogin } from "./auth/oidc.js";
import {
  MemorySessionStore,
  SESSION_COOKIE,
  Sessions,
  sign,
} from "./auth/session.js";
import { buildServer } from "./http/server.js";
import type { Registry } from "./integrations/registry.js";

export const testConfig = {
  publicUrl: new URL("https://brokk.example.test"),
  publicOrigin: "https://brokk.example.test",
  sessionKey: Buffer.from("cd".repeat(32), "hex"),
  ownerSubject: "fake-owner-subject",
  oidc: {
    issuer: new URL("http://127.0.0.1:1"),
    clientId: "brokk-dev",
    clientSecret: "brokk-dev-secret",
  },
};

export type TestConfig = typeof testConfig;

export interface TestApp {
  app: FastifyInstance;
  store: MemorySessionStore;
  sessions: Sessions;
  /** Creates a session row directly and returns the Cookie header for it. */
  sessionCookie(subject?: string): Promise<string>;
}

export function buildTestApp(
  config: TestConfig = testConfig,
  loginFetch?: CustomFetch,
  registry?: Registry,
): TestApp {
  const store = new MemorySessionStore();
  const sessions = new Sessions(config.sessionKey, store);
  const login = new OidcLogin({
    config,
    sessions,
    ...(loginFetch ? { fetch: loginFetch } : {}),
  });
  const app = buildServer({
    publicOrigin: config.publicOrigin,
    sessions,
    login,
    checkDatabase: async () => true,
    webDist: "/nonexistent-web-dist",
    ...(registry ? { registry } : {}),
  });
  return {
    app,
    store,
    sessions,
    async sessionCookie(subject = config.ownerSubject) {
      const now = new Date();
      const row = await store.create(
        subject,
        null,
        now,
        new Date(now.getTime() + 60_000),
      );
      return `${SESSION_COOKIE}=${row.id}.${sign(config.sessionKey, row.id)}`;
    },
  };
}

/** Returns `name=value` for a cookie set by a response, or undefined. */
export function setCookie(
  headers: Record<string, unknown>,
  name: string,
): string | undefined {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw)
    ? raw
    : raw === undefined
      ? []
      : [String(raw)];
  for (const c of list as string[]) {
    const first = c.split(";")[0] ?? "";
    if (first.startsWith(`${name}=`)) return first;
  }
  return undefined;
}
