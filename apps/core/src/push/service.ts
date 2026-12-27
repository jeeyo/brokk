// The push service the routes call (services.ts `PushService`).

import { ServiceError, type PushService } from "../services.js";
import type { Q } from "../runs/sql.js";
import type { PushConfig } from "../config.js";
import { testPush } from "./messages.js";
import type { PushSender } from "./send.js";
import {
  deleteSubscription,
  listSubscriptions,
  parseSubscription,
  upsertSubscription,
} from "./subscriptions.js";

export function createPushService(d: {
  sql: Q;
  config: PushConfig;
  sender: PushSender;
}): PushService {
  return {
    publicKey: () => d.config.publicKey,
    list: (userId) => listSubscriptions(d.sql, userId),
    async subscribe(input, userId) {
      const s = parseSubscription(input);
      return { id: await upsertSubscription(d.sql, s, userId) };
    },
    remove: (id) => deleteSubscription(d.sql, id),
    test: (userId) => d.sender.sendToAll(testPush(), userId),
  };
}

/** `push` is off: no key, and every change answers not_found. */
export const disabledPushService: PushService = {
  publicKey: () => null,
  list: async () => [],
  subscribe: async () => {
    throw new ServiceError("not_found");
  },
  remove: async () => {
    throw new ServiceError("not_found");
  },
  test: async () => {
    throw new ServiceError("not_found");
  },
};
