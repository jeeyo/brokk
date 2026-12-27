// The reads brokk-line answers itself: fetch_image (addendum, "Image
// fetch"; brokk-core resolves the event to its media_ref and checks the
// bot's grant first, so brokk-line never reads the events table) and
// check_in (app.ts). Both are the account's own: a mediaRef resolves only
// inside that account's media directory.

import {
  CHECK_IN,
  FETCH_IMAGE,
  type CheckInResult,
  IntegrationError,
  isMediaRef,
  readMediaFile,
  type BinaryResult,
  type Input,
  type ReadHandler,
} from "@brokk/integration-api";

export function createReads(
  mediaDirOf: (account: string) => string,
  checkIn: (account: string) => Promise<CheckInResult>,
): Readonly<Record<string, ReadHandler>> {
  return {
    [CHECK_IN]: (account: string) => checkIn(account),
    [FETCH_IMAGE]: async (
      account: string,
      input: Input,
    ): Promise<BinaryResult> => {
      const ref = input.mediaRef;
      // The pattern is not part of the declared field types.
      if (!isMediaRef(ref)) throw new IntegrationError("bad_input", "mediaRef");
      return readMediaFile(mediaDirOf(account), ref);
    },
  };
}
