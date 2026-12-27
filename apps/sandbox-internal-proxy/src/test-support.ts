// Helpers for the internal proxy's tests. Not part of the build.

import { duplexPair, type Duplex } from "node:stream";
import { hashToken, type Access, type AccessLookup } from "./access.js";

export const TOKEN = "ab".repeat(32);
export const OTHER_TOKEN = "cd".repeat(32);
export const BOT = "11111111-1111-4111-8111-111111111111";

export function basic(token: string, user = "sandbox"): string {
  return `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
}

/** An in-memory view: token hash (hex) to access. */
export function memoryLookup(
  rows: Record<string, Access>,
): AccessLookup & { rows: Record<string, Access> } {
  const f = (async (hash: Buffer) => {
    for (const [token, a] of Object.entries(f.rows))
      if (hashToken(token).equals(hash)) return a;
    return undefined;
  }) as AccessLookup & { rows: Record<string, Access> };
  f.rows = rows;
  return f;
}

/** Reads from a stream until `until` matches or it ends. */
export function readUntil(
  s: Duplex,
  until: RegExp,
  ms = 2000,
): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const done = () => {
      clearTimeout(t);
      s.off("data", onData);
      resolve(text);
    };
    const onData = (c: Buffer) => {
      text += c.toString("latin1");
      if (until.test(text)) done();
    };
    const t = setTimeout(done, ms);
    s.on("data", onData);
    s.once("end", done);
  });
}

/** A dialer whose upstream is an in-memory echo that prefixes "up:". */
export function echoDial(): {
  dial: (host: string, port: number) => Duplex;
  dialed: { host: string; port: number }[];
} {
  const dialed: { host: string; port: number }[] = [];
  return {
    dialed,
    dial(host, port) {
      dialed.push({ host, port });
      const [near, far] = duplexPair();
      far.on("data", (c: Buffer) =>
        far.write(Buffer.concat([Buffer.from("up:"), c])),
      );
      setImmediate(() => near.emit("connect"));
      return near;
    },
  };
}

export function failingDial(): (host: string, port: number) => Duplex {
  return () => {
    const [near] = duplexPair();
    setImmediate(() => near.emit("error", new Error("refused")));
    return near;
  };
}
