// The screen relay (Phase 7 addendum, "Relay"). Pipes binary frames between
// the owner's browser and the sandbox's websockify (port 6080), unchanged,
// in both directions. Marks the sandbox as in view while both sides are
// open, and clears the mark when the connection closes for any reason
// (in a finally step). One viewer per bot: a second closes the first with
// code 4001. Frames are never read, stored or logged; telemetry has the
// view's duration and byte counts only.

import {
  context,
  errorType,
  getLogger,
  getTracer,
  trace,
  type Span,
} from "@brokk/telemetry";
import { WebSocket, type RawData } from "ws";
import { now } from "../clock.js";
import { iso } from "../runs/sql.js";
import type { SandboxManager } from "./manager.js";
import { sandboxRow } from "./state.js";

const log = getLogger("sandbox");

export const CLOSE_ELSEWHERE = 4001;
export const CLOSE_STOPPED = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_ERROR = 1011;

export interface RelayOptions {
  /** Ping the browser every this many ms. Default 30 000. */
  pingMs?: number;
  /** Close when no pong came for this long. Default 75 000. */
  pongTimeoutMs?: number;
}

interface View {
  close(code: number, reason: string): void;
}

export class ScreenRelay {
  private readonly views = new Map<string, View>();
  private readonly o: Required<RelayOptions>;

  constructor(
    private readonly manager: SandboxManager,
    o: RelayOptions = {},
  ) {
    this.o = {
      pingMs: o.pingMs ?? 30_000,
      pongTimeoutMs: o.pongTimeoutMs ?? 75_000,
    };
    manager.onStopped((botId) =>
      this.closeBot(botId, CLOSE_STOPPED, "sandbox stopped"),
    );
  }

  openCount(): number {
    return this.views.size;
  }

  closeBot(botId: string, code = CLOSE_STOPPED, reason = "closed"): void {
    this.views.get(botId)?.close(code, reason);
  }

  /** brokk-core stopping. */
  closeAll(): void {
    for (const v of [...this.views.values()])
      v.close(CLOSE_GOING_AWAY, "server stopping");
  }

  /** Relays until either side closes. Never throws. */
  async open(botId: string, browser: WebSocket): Promise<void> {
    const sql = this.manager.d.sql;
    let upstream: WebSocket | undefined;
    let opened = false;
    let openedAt = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    let span: Span | undefined;
    let ping: NodeJS.Timeout | undefined;
    let closing = false;
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => (resolveDone = r));

    const me: View = {
      close: (code, reason) => {
        if (closing) return;
        closing = true;
        safeClose(browser, code, reason);
        if (upstream) safeClose(upstream, 1000, "closed");
        finish();
      },
    };
    const previous = this.views.get(botId);
    this.views.set(botId, me);
    previous?.close(CLOSE_ELSEWHERE, "opened elsewhere");

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (ping) clearInterval(ping);
      void (async () => {
        try {
          if (this.views.get(botId) === me) {
            this.views.delete(botId);
            await sql`
              update sandboxes set view_since = null, view_seen_at = null,
                last_used_at = ${iso(now())}::timestamptz
              where bot_id = ${botId}`;
          }
          if (opened) {
            const seconds = (Date.now() - openedAt) / 1000;
            this.manager.d.instruments.viewClosed(seconds);
            span?.setAttribute("bytes", bytesIn + bytesOut);
            span?.setAttribute("duration_ms", Math.round(seconds * 1000));
            span?.end();
            log.info("sandbox.view_closed", {
              "bot.id": botId,
              duration_ms: Math.round(seconds * 1000),
              bytes: bytesIn + bytesOut,
            });
          }
          if (!this.views.has(botId)) await this.manager.available(botId);
        } catch (err) {
          log.warn("sandbox.view_cleanup_failed", {
            "bot.id": botId,
            "error.type": errorType(err),
          });
        } finally {
          resolveDone();
        }
      })();
    };

    try {
      const row = await sandboxRow(sql, botId);
      if (!row || row.status !== "ready" || !row.backend_id) {
        me.close(CLOSE_STOPPED, "not ready");
        return done;
      }
      const target = await this.manager.d.backend.screen(row.backend_id);
      if (closing) return done;
      upstream = new WebSocket(target.url, "binary", {
        headers: target.headers,
      });
      const up = upstream;
      const early: { data: RawData; binary: boolean }[] = [];

      browser.on("message", (data, binary) => {
        bytesOut += size(data);
        if (up.readyState === WebSocket.OPEN) up.send(data, { binary });
        else if (early.length < 64) early.push({ data, binary });
      });
      up.on("message", (data, binary) => {
        bytesIn += size(data);
        if (browser.readyState === WebSocket.OPEN)
          browser.send(data, { binary });
      });
      up.on("open", () => {
        void (async () => {
          if (closing) return;
          const at = iso(now());
          await sql`
            update sandboxes set view_since = ${at}::timestamptz, view_seen_at = ${at}::timestamptz
            where bot_id = ${botId}`;
          opened = true;
          openedAt = Date.now();
          span = getTracer("sandbox").startSpan(
            "sandbox.view",
            { attributes: { "bot.id": botId } },
            // Its own trace: a view is not part of any run.
            trace.deleteSpan(context.active()),
          );
          log.info("sandbox.view_opened", { "bot.id": botId });
          for (const e of early.splice(0))
            up.send(e.data, { binary: e.binary });
        })().catch(() => me.close(CLOSE_ERROR, "relay error"));
      });

      let lastPong = Date.now();
      browser.on("pong", () => (lastPong = Date.now()));
      ping = setInterval(() => {
        if (Date.now() - lastPong > this.o.pongTimeoutMs) {
          browser.terminate();
          me.close(CLOSE_ERROR, "no pong");
          return;
        }
        try {
          browser.ping();
        } catch {
          // The close handler follows.
        }
      }, this.o.pingMs);
      ping.unref();

      browser.on("close", () => me.close(CLOSE_STOPPED, "closed"));
      browser.on("error", () => me.close(CLOSE_ERROR, "relay error"));
      up.on("close", () => me.close(CLOSE_STOPPED, "screen closed"));
      up.on("error", () => me.close(CLOSE_ERROR, "relay error"));
      if (browser.readyState !== WebSocket.OPEN)
        me.close(CLOSE_STOPPED, "closed");
    } catch {
      me.close(CLOSE_ERROR, "relay error");
    }
    return done;
  }
}

function size(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return data.length;
}

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    else if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
  } catch {
    ws.terminate();
  }
}
