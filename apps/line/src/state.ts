// Files on the state volume: the login token, LINEJS's storage, the sync
// position and (for history recovery) the last message id per chat. All are
// mode 600; none holds message text.

import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeSyncData,
  serializeSyncData,
  type SyncData,
} from "./line-client.js";

export class StateFiles {
  readonly tokenPath: string;
  readonly storagePath: string;
  readonly syncPath: string;
  readonly recoverPath: string;
  readonly sendsPath: string;

  constructor(readonly dir: string) {
    this.tokenPath = join(dir, "authtoken");
    this.storagePath = join(dir, "linejs-storage.json");
    this.syncPath = join(dir, "sync.json");
    this.recoverPath = join(dir, "recover.json");
    this.sendsPath = join(dir, "sends.json");
  }

  async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  async #write(path: string, data: string): Promise<void> {
    await this.ensureDir();
    const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, path);
  }

  async #read(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, "utf8");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async readToken(): Promise<string | undefined> {
    const t = (await this.#read(this.tokenPath))?.trim();
    return t ? t : undefined;
  }

  writeToken(token: string): Promise<void> {
    return this.#write(this.tokenPath, token);
  }

  /** Removes the token and LINEJS's storage, for a login that replaces the session. */
  async forgetLogin(): Promise<void> {
    await rm(this.tokenPath, { force: true });
    await rm(this.storagePath, { force: true });
  }

  /** Makes LINEJS's storage file 600 (FileStorage creates it with the default mode). */
  async protectStorage(): Promise<void> {
    if (existsSync(this.storagePath)) await chmod(this.storagePath, 0o600);
  }

  async readSync(): Promise<SyncData | undefined> {
    const text = await this.#read(this.syncPath);
    if (text === undefined) return undefined;
    try {
      return normalizeSyncData(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  writeSync(data: SyncData): Promise<void> {
    return this.#write(this.syncPath, serializeSyncData(data));
  }

  /** The send ledger (sends.ts). Throws when it is there but unreadable. */
  async readSends(): Promise<Map<string, string>> {
    const text = await this.#read(this.sendsPath);
    if (text === undefined) return new Map();
    const v = JSON.parse(text) as unknown;
    if (!Array.isArray(v)) throw new Error("bad send ledger");
    return new Map(v as [string, string][]);
  }

  writeSends(entries: ReadonlyMap<string, string>): Promise<void> {
    return this.#write(this.sendsPath, JSON.stringify([...entries]));
  }

  async readRecover(): Promise<Record<string, string> | undefined> {
    const text = await this.#read(this.recoverPath);
    if (text === undefined) return undefined;
    try {
      const v = JSON.parse(text) as unknown;
      if (!v || typeof v !== "object") return undefined;
      const out: Record<string, string> = {};
      for (const [k, id] of Object.entries(v)) {
        if (typeof id === "string") out[k] = id;
      }
      return out;
    } catch {
      return undefined;
    }
  }

  writeRecover(lastIds: Record<string, string>): Promise<void> {
    return this.#write(this.recoverPath, JSON.stringify(lastIds));
  }
}
