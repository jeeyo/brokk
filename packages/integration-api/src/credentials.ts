// The credentials a `login: "password"` integration keeps on its own volume
// (one JSON file, mode 0600, written atomically). brokk-core never stores
// them: it passes them from the web form to the integration once. They are
// never logged and never put on a span.

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LoginCredentials } from "./types.js";

export const CREDENTIALS_FILE = "login.json";

export class CredentialFile {
  private readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, CREDENTIALS_FILE);
  }

  /** The saved credentials, or undefined when none (or the file is unreadable). */
  async read(): Promise<LoginCredentials | undefined> {
    try {
      const c = JSON.parse(await readFile(this.path, "utf8")) as {
        user?: unknown;
        password?: unknown;
      };
      return typeof c.user === "string" &&
        c.user &&
        typeof c.password === "string" &&
        c.password
        ? { user: c.user, password: c.password }
        : undefined;
    } catch {
      return undefined;
    }
  }

  async save(c: LoginCredentials): Promise<void> {
    const tmp = `${this.path}.tmp`;
    await writeFile(
      tmp,
      JSON.stringify({ user: c.user, password: c.password }),
      {
        mode: 0o600,
      },
    );
    await rename(tmp, this.path);
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
}
