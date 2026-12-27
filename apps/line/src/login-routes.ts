// The login routes' handlers: POST, GET /v1/accounts/{account}/login and
// POST /v1/accounts/{account}/login/cancel, served by
// @brokk/integration-api's server. The QR address and PIN go only into the
// response body.

import type { LoginHandlers, LoginStatus } from "@brokk/integration-api";
import type { SessionManager } from "./session.js";

export interface LoginAccounts {
  /** The account's sessions, made (signed out) when it has none yet. */
  sessionsFor(account: string): SessionManager;
  /** The account's sessions, if it has any. */
  find(account: string): SessionManager | undefined;
  now(): Date;
}

export function createLoginHandlers(accounts: LoginAccounts): LoginHandlers {
  const idle = (): LoginStatus => ({
    state: "idle",
    startedAt: accounts.now().toISOString(),
  });
  return {
    start: (account, replace) =>
      accounts.sessionsFor(account).startLogin(replace),
    get: (account) => accounts.find(account)?.getLogin() ?? idle(),
    cancel: (account) => accounts.find(account)?.cancelLogin() ?? idle(),
  };
}
