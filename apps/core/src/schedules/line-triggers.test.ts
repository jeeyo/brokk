// LINE has no triggers by default: brokk-line checks in only when asked, so
// nothing would start one on time (BROKK_LINE_TRIGGERS=on brings them back).

import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../services.js";
import {
  checkTriggerIntegration,
  setLineTriggers,
  triggersOn,
} from "./store.js";

afterEach(() => setLineTriggers(false));

describe("LINE triggers", () => {
  it("are off unless switched on; other integrations keep theirs", async () => {
    expect(triggersOn("line")).toBe(false);
    expect(triggersOn("freshrss")).toBe(true);
    // Refused before the database is asked anything.
    await expect(
      checkTriggerIntegration(undefined as never, "bot", "line"),
    ).rejects.toBeInstanceOf(ServiceError);
    setLineTriggers(true);
    expect(triggersOn("line")).toBe(true);
  });
});
