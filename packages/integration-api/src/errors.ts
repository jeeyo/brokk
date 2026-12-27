// The one error type of the interface. A server handler throws it to answer
// with that code; the client throws it for every failed call.
import { ERROR_STATUS, type ClientErrorCode, type ErrorCode } from "./types.js";

export class IntegrationError extends Error {
  override readonly name = "IntegrationError";
  readonly code: ClientErrorCode;
  /** The input field that failed its check. */
  readonly field: string | undefined;
  /** The HTTP status, or undefined for `unavailable`. */
  readonly status: number | undefined;

  constructor(code: ClientErrorCode, field?: string) {
    // The message is the code only: it may end up in a log line.
    super(code);
    this.code = code;
    this.field = field;
    this.status = code === "unavailable" ? undefined : ERROR_STATUS[code];
  }
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(ERROR_STATUS, value);
}
