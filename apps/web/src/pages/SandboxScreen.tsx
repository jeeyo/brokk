// Remote view of a bot's sandbox (Phase 7), at /bots/:id/screen. Opening
// the page starts the sandbox if needed (POST /api/bots/{id}/sandbox/view)
// and reads its state every 2 seconds while it starts. Once it is ready the
// answer holds this start's VNC password (never stored), and noVNC connects
// over brokk-core's relay (/api/bots/{id}/sandbox/screen, subprotocol
// "binary"). While the screen is open the bot's runs that use the sandbox
// wait; leaving the page or pressing Close disconnects, and the sandbox
// keeps running until the idle stop.
//
// On a phone (usable but hard): touch is mouse input as noVNC gives it, and
// a toolbar of 44-pixel buttons sends what a phone keyboard cannot.

import RFB from "@novnc/novnc";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError, UnauthorizedError } from "../api/client";
import {
  closedText,
  KEYSYM,
  keysymFor,
  noLoginsWarning,
  SANDBOX_POLL_MS,
  sandboxApi,
  sandboxFailureLabels,
  sandboxStatusLabels,
  screenUrl,
  type SandboxStatus,
} from "../api/sandbox";
import type { ApiBot } from "../api/phase3";
import { useNavigate } from "../components/Link";
import { Problem } from "../components/Notice";
import { label } from "../format";
import { goToLogin } from "../load";

type Phase =
  | { kind: "opening" }
  | { kind: "starting"; status: SandboxStatus }
  | { kind: "connecting"; password: string }
  | { kind: "open"; password: string }
  | { kind: "closed"; code: number | undefined }
  | { kind: "failed"; failure: string | null }
  | { kind: "disabled" }
  | { kind: "missing" }
  | { kind: "error" };

const badgeFor = (p: Phase): SandboxStatus | undefined => {
  switch (p.kind) {
    case "starting":
      return p.status === "stopped" ? "starting" : p.status;
    case "opening":
      return "starting";
    case "connecting":
    case "open":
    case "closed":
      return "ready";
    case "failed":
      return "failed";
    default:
      return undefined;
  }
};

export function SandboxScreenPage({ botId }: { botId: string }) {
  const navigate = useNavigate();
  const [bot, setBot] = useState<ApiBot | undefined>();
  const [phase, setPhase] = useState<Phase>({ kind: "opening" });
  const [attempt, setAttempt] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.bot(botId).then(
      (b) => {
        if (!cancelled) setBot(b);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [botId]);

  // Open the view, then poll while the sandbox starts.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const fail = (err: unknown) => {
      if (cancelled) return;
      if (err instanceof UnauthorizedError) return goToLogin();
      if (err instanceof ApiError && err.code === "sandbox_disabled")
        return setPhase({ kind: "disabled" });
      if (err instanceof ApiError && err.status === 404)
        return setPhase({ kind: "missing" });
      setPhase({ kind: "error" });
    };
    const open = async () => {
      try {
        const v = await sandboxApi.openView(botId);
        if (cancelled) return;
        if (v.status === "ready" && v.vncPassword !== undefined) {
          setPhase({ kind: "connecting", password: v.vncPassword });
          return;
        }
        if (v.status === "failed") return void (await poll());
        setPhase({ kind: "starting", status: v.status });
        timer = window.setTimeout(() => void poll(), SANDBOX_POLL_MS);
      } catch (err) {
        fail(err);
      }
    };
    const poll = async () => {
      try {
        const s = await sandboxApi.sandbox(botId);
        if (cancelled) return;
        if (!s) return setPhase({ kind: "missing" });
        if (s.status === "failed")
          return setPhase({ kind: "failed", failure: s.failure });
        if (s.status === "ready" || s.status === "stopped") return void open();
        setPhase({ kind: "starting", status: s.status });
        timer = window.setTimeout(() => void poll(), SANDBOX_POLL_MS);
      } catch (err) {
        fail(err);
      }
    };
    setPhase({ kind: "opening" });
    setSeconds(0);
    void open();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [botId, attempt]);

  // The seconds counted while starting.
  const waiting = phase.kind === "opening" || phase.kind === "starting";
  useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [waiting]);

  // Connect noVNC once the password is known. Our own WebSocket is handed to
  // RFB so the page can read the close code (4001: opened elsewhere).
  // "open" keeps the password too: were it to change on connect, this effect
  // would re-run and its cleanup would close the screen it just opened.
  const password =
    phase.kind === "connecting" || phase.kind === "open"
      ? phase.password
      : undefined;
  useEffect(() => {
    const el = screenRef.current;
    if (password === undefined || !el) return;
    let closeCode: number | undefined;
    const ws = new WebSocket(screenUrl(botId), ["binary"]);
    ws.binaryType = "arraybuffer";
    ws.addEventListener("close", (e) => {
      closeCode = e.code;
    });
    const rfb = new RFB(el, ws, { credentials: { password } });
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.clipViewport = false;
    rfb.focusOnClick = true;
    rfb.background = "transparent";
    rfbRef.current = rfb;
    const onConnect = () => setPhase({ kind: "open", password });
    const onDisconnect = () => {
      rfbRef.current = null;
      // The socket's close event comes first; read the code after it.
      window.setTimeout(() => setPhase({ kind: "closed", code: closeCode }), 0);
    };
    rfb.addEventListener("connect", onConnect);
    rfb.addEventListener("disconnect", onDisconnect);
    return () => {
      rfb.removeEventListener("connect", onConnect);
      rfb.removeEventListener("disconnect", onDisconnect);
      rfbRef.current = null;
      try {
        rfb.disconnect();
      } catch {
        // Already closed.
      }
    };
  }, [botId, password, attempt]);

  const close = () => {
    rfbRef.current?.disconnect();
    navigate(`/bots/${botId}/about`);
  };
  const reconnect = () => setAttempt((a) => a + 1);

  const status = badgeFor(phase);
  const name = bot?.name ?? "This bot";
  const showScreen = phase.kind === "connecting" || phase.kind === "open";

  return (
    <section className="grid gap-3" aria-label="Sandbox screen">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="m-0 min-w-0 font-heading text-xl font-semibold wrap-anywhere">
          {name}
        </h2>
        {status && (
          <Badge
            variant={status === "failed" ? "destructive" : "secondary"}
            data-testid="sandbox-state"
          >
            {label(sandboxStatusLabels, status)}
          </Badge>
        )}
        <Button variant="outline" className="ml-auto" onClick={close}>
          Close
        </Button>
      </header>
      <Alert>
        <AlertDescription>
          While this screen is open, {name}'s runs that use the browser wait.
          {noLoginsWarning(bot) && (
            <strong className="mt-1 block">{noLoginsWarning(bot)}</strong>
          )}
        </AlertDescription>
      </Alert>

      {waiting && (
        <div
          className="grid gap-2"
          aria-busy="true"
          data-testid="sandbox-starting"
        >
          <Skeleton className="aspect-[16/10] w-full" />
          <p className="m-0 text-sm text-muted-foreground" role="status">
            Starting the sandbox. This can take a few minutes the first time.{" "}
            <span className="tabular-nums" data-testid="starting-seconds">
              {seconds} s
            </span>
          </p>
        </div>
      )}

      <div
        ref={screenRef}
        className={
          showScreen
            ? "relative aspect-[16/10] w-full overflow-auto rounded-lg border bg-muted"
            : "hidden"
        }
        data-testid="sandbox-screen"
        // Touches at its left edge are for the remote screen, not Back.
        data-no-swipe-back
        aria-label="Sandbox screen"
      />

      {showScreen && <Toolbar rfbRef={rfbRef} />}

      {phase.kind === "closed" && (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <p className="m-0" data-testid="screen-closed">
            {closedText(phase.code)}
          </p>
          <Button variant="outline" onClick={reconnect}>
            Reconnect
          </Button>
        </div>
      )}
      {phase.kind === "failed" && (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <Problem>
            {phase.failure
              ? label(sandboxFailureLabels, phase.failure)
              : "The sandbox failed to start."}
          </Problem>
          <Button variant="outline" onClick={reconnect}>
            Try again
          </Button>
        </div>
      )}
      {phase.kind === "disabled" && (
        <Problem>Sandboxes are switched off.</Problem>
      )}
      {phase.kind === "missing" && (
        <Problem>
          This bot has no sandbox. Grant it the browser or shell tool first.
        </Problem>
      )}
      {phase.kind === "error" && (
        <div className="flex flex-wrap items-center gap-2">
          <Problem>brokk is not answering.</Problem>
          <Button variant="outline" onClick={reconnect}>
            Try again
          </Button>
        </div>
      )}
    </section>
  );
}

/** The phone toolbar: keys a phone keyboard cannot send, paste, and fit. */
function Toolbar({ rfbRef }: { rfbRef: RefObject<RFB | null> }) {
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [fit, setFit] = useState(true);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const keyboardRef = useRef<HTMLInputElement>(null);

  /** Presses one key, with the latched modifiers around it, then unlatches. */
  const press = useCallback(
    (keysym: number) => {
      const rfb = rfbRef.current;
      if (!rfb) return;
      if (ctrl) rfb.sendKey(KEYSYM.Control_L, "ControlLeft", true);
      if (alt) rfb.sendKey(KEYSYM.Alt_L, "AltLeft", true);
      rfb.sendKey(keysym, null);
      if (alt) rfb.sendKey(KEYSYM.Alt_L, "AltLeft", false);
      if (ctrl) rfb.sendKey(KEYSYM.Control_L, "ControlLeft", false);
      setCtrl(false);
      setAlt(false);
    },
    [rfbRef, ctrl, alt],
  );

  const keys: Record<string, number> = {
    Backspace: KEYSYM.BackSpace,
    Enter: KEYSYM.Return,
    Escape: KEYSYM.Escape,
    Tab: KEYSYM.Tab,
    ArrowLeft: KEYSYM.Left,
    ArrowRight: KEYSYM.Right,
    ArrowUp: KEYSYM.Up,
    ArrowDown: KEYSYM.Down,
  };

  const paste = () => {
    const rfb = rfbRef.current;
    if (rfb && pasteText) {
      rfb.clipboardPasteFrom(pasteText);
      rfb.sendKey(KEYSYM.Control_L, "ControlLeft", true);
      rfb.sendKey(KEYSYM.v, "KeyV");
      rfb.sendKey(KEYSYM.Control_L, "ControlLeft", false);
    }
    setPasteText("");
    setPasteOpen(false);
  };

  const toggleFit = () => {
    const rfb = rfbRef.current;
    const next = !fit;
    if (rfb) rfb.scaleViewport = next;
    setFit(next);
  };

  return (
    <div
      className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-[5] grid gap-2 rounded-lg border bg-background p-2 wide:bottom-0"
      role="toolbar"
      aria-label="Screen keys"
    >
      {/* Focused by Keyboard so the phone's keyboard opens; each typed
          character goes to the screen and the field is emptied again. */}
      <input
        ref={keyboardRef}
        className="absolute size-px opacity-0"
        aria-label="Type on the screen"
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onKeyDown={(e) => {
          const k = keys[e.key];
          if (k !== undefined) {
            e.preventDefault();
            press(k);
          }
        }}
        onChange={(e) => {
          for (const ch of e.target.value) press(keysymFor(ch));
          e.target.value = "";
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => keyboardRef.current?.focus()}>
          Keyboard
        </Button>
        <Button variant="outline" onClick={() => press(KEYSYM.Escape)}>
          Esc
        </Button>
        <Button variant="outline" onClick={() => press(KEYSYM.Tab)}>
          Tab
        </Button>
        <Button
          variant={ctrl ? "default" : "outline"}
          aria-pressed={ctrl}
          onClick={() => setCtrl((c) => !c)}
        >
          Ctrl
        </Button>
        <Button
          variant={alt ? "default" : "outline"}
          aria-pressed={alt}
          onClick={() => setAlt((a) => !a)}
        >
          Alt
        </Button>
        <Button variant="outline" onClick={() => setPasteOpen(true)}>
          Paste text
        </Button>
        <Button variant="outline" onClick={toggleFit} data-testid="fit-toggle">
          {fit ? "100%" : "Fit"}
        </Button>
      </div>
      <p className="m-0 text-xs text-muted-foreground wide:hidden">
        Turn the phone sideways for a larger screen.
      </p>
      <Dialog open={pasteOpen} onOpenChange={setPasteOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Paste text</DialogTitle>
            <DialogDescription>
              The text is put on the sandbox's clipboard and pasted where the
              cursor is.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            aria-label="Text to paste"
            rows={4}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setPasteOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!pasteText} onClick={paste}>
              Paste
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
