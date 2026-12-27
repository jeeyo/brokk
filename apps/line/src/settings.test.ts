import { describe, expect, it } from "vitest";
import { SettingsError, loadSettings } from "./settings.js";

const base = {
  BROKK_LINE_DATABASE_URL:
    "postgresql://postgresql-rw.brokk.svc.cluster.local:5432/brokk",
  BROKK_DB_EVENT_SOURCE_PASSWORD: "ab".repeat(32),
  BROKK_LINE_API_TOKEN: "cd".repeat(32),
};

function failure(env: Record<string, string | undefined>): string {
  try {
    loadSettings(env);
  } catch (err) {
    if (err instanceof SettingsError) return err.setting;
  }
  return "none";
}

describe("settings", () => {
  it("has the addendum's defaults", () => {
    expect(loadSettings(base)).toMatchObject({
      stateDir: "/state",
      mediaDir: "/media",
      device: "ANDROIDSECONDARY",
      appVersion: undefined,
      mediaMaxBytes: 26_214_400,
      recover: "replay",
      port: 8080,
    });
  });

  it("names a missing required setting", () => {
    for (const name of Object.keys(base)) {
      expect(failure({ ...base, [name]: undefined })).toBe(name);
    }
  });

  it("refuses the desktop device types and unknown ones", () => {
    expect(failure({ ...base, BROKK_LINE_DEVICE: "DESKTOPWIN" })).toBe(
      "BROKK_LINE_DEVICE",
    );
    expect(failure({ ...base, BROKK_LINE_DEVICE: "DESKTOPMAC" })).toBe(
      "BROKK_LINE_DEVICE",
    );
    expect(failure({ ...base, BROKK_LINE_DEVICE: "TOASTER" })).toBe(
      "BROKK_LINE_DEVICE",
    );
    expect(loadSettings({ ...base, BROKK_LINE_DEVICE: "IOSIPAD" }).device).toBe(
      "IOSIPAD",
    );
  });

  it("refuses a database address with a password, a short token and a bad mode", () => {
    expect(
      failure({
        ...base,
        BROKK_LINE_DATABASE_URL: "postgresql://u:p@db.example.test/brokk",
      }),
    ).toBe("BROKK_LINE_DATABASE_URL");
    expect(failure({ ...base, BROKK_LINE_API_TOKEN: "ab" })).toBe(
      "BROKK_LINE_API_TOKEN",
    );
    expect(failure({ ...base, BROKK_LINE_RECOVER: "maybe" })).toBe(
      "BROKK_LINE_RECOVER",
    );
    expect(failure({ ...base, BROKK_LINE_MEDIA_MAX_BYTES: "-1" })).toBe(
      "BROKK_LINE_MEDIA_MAX_BYTES",
    );
  });

  it("never puts a value in the error message", () => {
    try {
      loadSettings({ ...base, BROKK_LINE_API_TOKEN: "zz-secret" });
    } catch (err) {
      expect(String(err)).not.toContain("zz-secret");
    }
  });
});
