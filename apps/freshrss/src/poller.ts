// Polling FreshRSS (Phase 10 addendum, "Polling"): every pollSeconds, the
// reading list after the saved position (the newest crawl time stored),
// page by page, each item written as an event. The position is saved only
// after the page's events are stored, so a crash never skips an article;
// a repeat is ignored by the events table's unique key. A heartbeat row is
// written each minute while the last poll succeeded within 5 minutes.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IntegrationEvent, HealthState } from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import { GreaderError, type GreaderClient } from "./greader.js";
import { crawlSeconds, itemToEvent } from "./mapping.js";

const log = getLogger("poll");

/** A poll that succeeded this long ago still counts as connected. */
export const FRESH_MS = 5 * 60_000;
export const HEARTBEAT_MS = 60_000;
/** Overlap with the saved position, for articles crawled in the same second. */
const OVERLAP_SECONDS = 60;
/** Pages read in one poll at most (100 articles each). */
const MAX_PAGES = 50;

export interface PollerDeps {
  /** The brokk account (user id) the articles belong to. */
  account: string;
  client: GreaderClient;
  /** The account's own directory (accounts/<id>/). */
  stateDir: string;
  pollSeconds: number;
  firstLookbackHours: number;
  insertEvents(events: IntegrationEvent[]): Promise<void>;
  insertHeartbeat(): Promise<void>;
  now?: () => Date;
  heartbeatMs?: number;
}

interface Position {
  /** Seconds: the newest crawl time of a stored article. */
  newestCrawl: number;
}

export class Poller {
  private readonly now: () => Date;
  private pollTimer: NodeJS.Timeout | undefined;
  private beatTimer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  /** The last poll that succeeded (ms). */
  lastOkAt: number | undefined;
  /** Why the last poll failed, or undefined after a success. */
  lastFailure: GreaderError["failure"] | "internal" | undefined;
  stored = 0;

  constructor(private readonly d: PollerDeps) {
    this.now = d.now ?? (() => new Date());
  }

  private get positionFile(): string {
    return join(this.d.stateDir, "position.json");
  }

  async readPosition(): Promise<Position | undefined> {
    try {
      const p = JSON.parse(await readFile(this.positionFile, "utf8")) as {
        newestCrawl?: unknown;
      };
      return typeof p.newestCrawl === "number"
        ? { newestCrawl: p.newestCrawl }
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async savePosition(p: Position): Promise<void> {
    // The account's directory: made at sign-in, or here for a restored one.
    await mkdir(this.d.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.positionFile}.tmp`;
    await writeFile(tmp, JSON.stringify(p), { mode: 0o600 });
    await rename(tmp, this.positionFile);
  }

  /** Receiving: a poll succeeded within FRESH_MS. */
  connected(): boolean {
    return (
      this.lastOkAt !== undefined &&
      this.now().getTime() - this.lastOkAt <= FRESH_MS
    );
  }

  health(): HealthState {
    if (this.connected()) return "listening";
    if (this.lastFailure === "refused" || this.lastFailure === "no_login")
      return "needs_login";
    return "connecting";
  }

  /** One poll; never throws. Returns how many articles were stored. */
  poll(): Promise<number> {
    const run = (async () => {
      let count = 0;
      if (!this.d.client.signedIn) {
        // Nothing to do until the user signs in on the web.
        this.lastFailure = "no_login";
        this.lastOkAt = undefined;
        return count;
      }
      try {
        const saved = await this.readPosition();
        let newest =
          saved?.newestCrawl ??
          this.now().getTime() / 1000 - this.d.firstLookbackHours * 3600;
        let continuation: string | undefined;
        const from = Math.max(0, newest - OVERLAP_SECONDS);
        for (let page = 0; page < MAX_PAGES; page++) {
          const got = await this.d.client.readingList(from, continuation);
          const events = got.items.flatMap((i) => {
            const e = itemToEvent(i);
            return e ? [{ ...e, account: this.d.account }] : [];
          });
          await this.d.insertEvents(events);
          count += events.length;
          for (const i of got.items) {
            const c = crawlSeconds(i);
            if (c !== undefined && c > newest) newest = c;
          }
          await this.savePosition({ newestCrawl: newest });
          continuation = got.continuation;
          if (!continuation || got.items.length === 0) break;
        }
        if (this.d.client.signedIn) {
          this.lastOkAt = this.now().getTime();
          this.lastFailure = undefined;
        } else {
          // Signed out while this poll ran.
          this.signedOut();
        }
        this.stored += count;
        log.info("freshrss.polled", { count, outcome: "ok" });
      } catch (err) {
        this.lastFailure =
          err instanceof GreaderError ? err.failure : "internal";
        log.warn("freshrss.poll_failed", {
          "error.type":
            err instanceof GreaderError ? err.failure : errorType(err),
        });
      }
      return count;
    })();
    this.running = run.then(() => undefined);
    return run;
  }

  private async beat(): Promise<void> {
    if (!this.connected()) return;
    try {
      await this.d.insertHeartbeat();
    } catch (err) {
      log.warn("freshrss.heartbeat_failed", { "error.type": errorType(err) });
    }
  }

  /**
   * After a sign-in: "connecting" at once (not needs_login), then a poll
   * (after any in progress) and, when it connects, a heartbeat at once
   * rather than at the next minute.
   */
  pollSoon(): Promise<number> {
    if (this.lastFailure === "no_login" || this.lastFailure === "refused")
      this.lastFailure = undefined;
    return (this.running ?? Promise.resolve())
      .then(() => this.poll())
      .then(async (n) => {
        await this.beat();
        return n;
      });
  }

  /** Signed out: forget the last success so the state is needs_login at once. */
  signedOut(): void {
    this.lastOkAt = undefined;
    this.lastFailure = "no_login";
  }

  start(): void {
    void this.poll().then(() => this.beat());
    this.pollTimer = setInterval(() => {
      if (!this.running) void this.poll();
      else void this.running.then(() => this.poll());
    }, this.d.pollSeconds * 1000);
    this.beatTimer = setInterval(
      () => void this.beat(),
      this.d.heartbeatMs ?? HEARTBEAT_MS,
    );
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.pollTimer = undefined;
    this.beatTimer = undefined;
    await this.running;
  }
}
