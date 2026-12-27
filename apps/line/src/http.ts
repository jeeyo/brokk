// brokk-line's HTTP interface, built from LINE's declaration with
// @brokk/integration-api's server: health, fetch_image, check_in, purge,
// login, forget and send_message, each read and login per account.

import {
  IntegrationError,
  LINE_DECLARATION,
  SEND_MESSAGE,
  checkMentions,
  type ActionResponse,
  type CheckInResult,
  createIntegrationServer,
  type IntegrationHealth,
  type IntegrationServer,
  type LineMention,
  type LoginHandlers,
  type PurgeResponse,
} from "@brokk/integration-api";
import { createReads } from "./reads.js";

export interface LineServerOptions {
  token: string;
  /** The process's own state. */
  health(): IntegrationHealth;
  accountHealth(account: string): IntegrationHealth;
  mediaDirOf(account: string): string;
  checkIn(account: string): Promise<CheckInResult>;
  sendApproved(
    account: string,
    proposalId: string,
    chatId: string,
    text: string,
    allowPlain: boolean,
    mentions: readonly LineMention[],
  ): Promise<ActionResponse>;
  purge(before: string): Promise<PurgeResponse>;
  login: LoginHandlers;
  /** brokk deleted the user: sign out and remove the account's files. */
  forget(account: string): Promise<void>;
}

function mentionsOf(fields: Record<string, unknown>): LineMention[] {
  let value: unknown = [];
  try {
    if (fields["mentions"] !== undefined)
      value = JSON.parse(String(fields["mentions"]));
  } catch {
    value = undefined;
  }
  const mentions = checkMentions(String(fields["text"]), value);
  if (!mentions) throw new IntegrationError("bad_input", "mentions");
  return mentions;
}

export function createLineServer(
  options: LineServerOptions,
): IntegrationServer {
  return createIntegrationServer({
    declaration: LINE_DECLARATION,
    token: options.token,
    health: options.health,
    accountHealth: options.accountHealth,
    reads: createReads(options.mediaDirOf, options.checkIn),
    actions: {
      [SEND_MESSAGE]: (account, proposalId, fields) =>
        options.sendApproved(
          account,
          proposalId,
          String(fields["chatId"]),
          String(fields["text"]),
          fields["allowPlain"] === true,
          mentionsOf(fields),
        ),
    },
    purge: options.purge,
    login: options.login,
    forget: options.forget,
  });
}
