// Images on the media volume. The event row is stored first with its
// media_ref (finding L10); then the full image is downloaded with
// TalkMessage.getData(), written to a temporary name and renamed. A failed
// download is retried 3 times, 10 seconds apart; after that the row stays and
// fetch_image answers media_missing. Purge deletes day directories before a
// date. The layout and purge are @brokk/integration-api's, shared with the
// fake.

import {
  accountDir,
  listAccounts,
  purgeMediaBefore,
  writeMediaFile,
  type PurgeResponse,
} from "@brokk/integration-api";
import { errorType, getLogger, getTracer, withSpan } from "@brokk/telemetry";
import type { Counter, Histogram } from "@brokk/telemetry";

const log = getLogger("media");

export type DownloadOutcome = "stored" | "too_large" | "failed";

export interface MediaOptions {
  dir: string;
  maxBytes: number;
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  downloads?: Counter;
  bytes?: Histogram;
  purgedFiles?: Counter;
  /** How long a purge call waits before answering and continuing in the background. */
  purgeAnswerMs?: number;
  /**
   * Phase 11: `dir` is the media root, and purge covers every account's
   * directory under it (accounts/<id>/). Such a Media only purges.
   */
  perAccount?: boolean;
}

export class Media {
  readonly #retries: number;
  readonly #retryDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  #purging: Promise<PurgeResponse> | undefined;

  constructor(private readonly options: MediaOptions) {
    this.#retries = options.retries ?? 3;
    this.#retryDelayMs = options.retryDelayMs ?? 10_000;
    this.#sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get dir(): string {
    return this.options.dir;
  }

  /** Downloads one image to its media_ref. Never throws. */
  async download(
    mediaRef: string,
    getData: () => Promise<Blob>,
  ): Promise<DownloadOutcome> {
    const tracer = getTracer("brokk-line");
    const outcome = await withSpan(
      tracer,
      "line.media.download",
      {},
      async (span): Promise<DownloadOutcome> => {
        for (let attempt = 0; attempt <= this.#retries; attempt++) {
          if (attempt > 0) await this.#sleep(this.#retryDelayMs);
          try {
            const blob = await getData();
            if (blob.size > this.options.maxBytes) {
              span.setAttribute("bytes", blob.size);
              return "too_large";
            }
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (bytes.byteLength > this.options.maxBytes) return "too_large";
            await writeMediaFile(this.options.dir, mediaRef, bytes);
            span.setAttribute("bytes", bytes.byteLength);
            this.options.bytes?.record(bytes.byteLength);
            return "stored";
          } catch (err) {
            log.warn("line.media_download_failed", {
              "error.type": errorType(err),
              count: attempt + 1,
            });
          }
        }
        return "failed";
      },
    );
    this.options.downloads?.add(1, { outcome });
    return outcome;
  }

  /**
   * Deletes day directories before `before`. Answers within purgeAnswerMs
   * (25 s, inside the client's 30 s); a longer purge continues in the
   * background, and a repeated call then reports 0 for days already gone.
   */
  async purge(before: string): Promise<PurgeResponse> {
    if (this.#purging) {
      await this.#withinBudget(this.#purging).catch(() => undefined);
    }
    const run = this.#purgeAll(before).then((r) => {
      this.options.purgedFiles?.add(r.deletedFiles);
      return r;
    });
    this.#purging = run;
    void run
      .catch((err: unknown) =>
        log.error("line.purge_failed", { "error.type": errorType(err) }),
      )
      .finally(() => {
        if (this.#purging === run) this.#purging = undefined;
      });
    const result = await this.#withinBudget(run);
    return result ?? { deletedFiles: 0, deletedDays: 0 };
  }

  async #purgeAll(before: string): Promise<PurgeResponse> {
    if (!this.options.perAccount)
      return purgeMediaBefore(this.options.dir, before);
    const total = { deletedFiles: 0, deletedDays: 0 };
    for (const account of await listAccounts(this.options.dir)) {
      const r = await purgeMediaBefore(
        accountDir(this.options.dir, account),
        before,
      );
      total.deletedFiles += r.deletedFiles;
      total.deletedDays += r.deletedDays;
    }
    return total;
  }

  async #withinBudget(
    p: Promise<PurgeResponse>,
  ): Promise<PurgeResponse | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(
        () => resolve(undefined),
        this.options.purgeAnswerMs ?? 25_000,
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
