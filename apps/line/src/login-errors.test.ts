// The fixed text logged for a failed LINE login: the step and either the
// error's type or LINE's HTTP status, never LINEJS's message.
import { describe, expect, it } from "vitest";
import {
  classifyLoginError,
  lineHttpStatus,
  loginErrorType,
} from "./linejs.js";

const httpError = (status: number) =>
  new Error(
    `Request internal failed: status=${status} headers=[["x-secret","v"]] body=<3c 68>`,
  );

describe("LINE login errors", () => {
  it("reads only the status from LINEJS's request error", () => {
    expect(lineHttpStatus(httpError(403))).toBe(403);
    expect(lineHttpStatus(new Error("something else"))).toBeUndefined();
    expect(
      lineHttpStatus("Request internal failed: status=403"),
    ).toBeUndefined();
  });

  it("names the step and the status, and no headers or body", () => {
    const t = loginErrorType(httpError(410), "ready");
    expect(t).toBe("ready.http_410");
    expect(t).not.toContain("secret");
  });

  it("names the step and the error type otherwise", () => {
    const e = new Error("x");
    e.name = "NotAuthorized";
    expect(loginErrorType(e, "qr")).toBe("qr.NotAuthorized");
  });

  it("counts an HTTP answer as refused, never retried", () => {
    expect(classifyLoginError(httpError(403), true)).toBe("refused");
    expect(classifyLoginError(httpError(403), false)).toBe("refused");
  });
});
