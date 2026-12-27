// The Integrations page: one collapsed card per switched-on integration with
// its title and description (from its own declaration) and a status badge;
// tapping it opens the details below. Each integration's connection (from
// heartbeat rows), its service state, the last 24 hours of disconnected
// periods, and for LINE the QR login. The calendar server (Phase 5) is not
// an event source: it shows whether it can be reached, the last check, and
// its calendars and task lists with "brokk" and "writable" marks. FreshRSS
// and the calendar server are signed in to here with a user name and a
// password or API key (components/SignIn.tsx).
//
// The QR address and the PIN live only in this component's state while a
// login runs. They are never stored, logged or put in the page as text: the
// QR code is drawn from its matrix.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  api,
  ApiError,
  UnauthorizedError,
  type IntegrationStatus,
  type LoginState,
  type WatchTiming,
} from "../api/client";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { proposalApi, type CollectionView } from "../api/proposals";
import { Empty } from "../components/LoadState";
import { Problem } from "../components/Notice";
import { Pill, type Tone } from "../components/Pill";
import { SignIn } from "../components/SignIn";
import { WatchTimingForm } from "../components/WatchTimingForm";
import { useLoad } from "../load";
import {
  connectionLabels,
  displayName,
  formatDuration,
  formatTime,
  hasSession,
  isServiceOnly,
  lastCheckAt,
  loginErrorLabels,
  loginRunning,
  qrPath,
  serviceLabels,
  statusBadge,
} from "../integrations";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export const LOGIN_POLL_MS = 2_000;

export interface IntegrationsPageProps {
  integrations: readonly IntegrationStatus[] | undefined;
  /** Reads GET /api/integrations again now. */
  refresh: () => void;
}

export function IntegrationsPage({
  integrations,
  refresh,
}: IntegrationsPageProps) {
  // Phase 13: only the admin sets when watches check.
  const [timing, , setTiming] = useLoad(
    async () =>
      (await api.me()).role === "admin" ? await api.watchTiming() : [],
    [],
  );
  const timings = timing.kind === "ready" ? timing.value : [];
  if (integrations === undefined) {
    return (
      <section aria-label="Integrations" aria-busy="true">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-48 w-full" />
      </section>
    );
  }
  if (integrations.length === 0) {
    return (
      <section aria-label="Integrations">
        <Empty>No integration is switched on.</Empty>
      </section>
    );
  }
  return (
    <section className="grid gap-4" aria-label="Integrations">
      {integrations.map((i) => (
        <IntegrationCard
          key={i.name}
          integration={i}
          refresh={refresh}
          timing={timings.find((t) => t.integration === i.name)}
          onTiming={(t) =>
            setTiming(
              timings.map((x) => (x.integration === t.integration ? t : x)),
            )
          }
        />
      ))}
    </section>
  );
}

/**
 * One integration: its title, description and status badge; the rest
 * (connection details, sign-in, calendars) opens on a tap.
 */
function IntegrationCard({
  integration: i,
  refresh,
  timing,
  onTiming,
}: {
  integration: IntegrationStatus;
  refresh: () => void;
  timing: WatchTiming | undefined;
  onTiming: (t: WatchTiming) => void;
}) {
  const name = i.title ?? displayName(i.name);
  const badge = statusBadge(i);
  const [open, setOpen] = useState(false);
  const panel = `integration-${i.name}-details`;
  return (
    <Card
      role="region"
      aria-labelledby={`integration-${i.name}`}
      data-testid={`integration-${i.name}`}
      className="gap-0 py-0"
    >
      <CardHeader className="p-0">
        <button
          type="button"
          className="flex w-full cursor-pointer items-start gap-3 rounded-xl px-4 py-4 text-left hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          aria-expanded={open}
          aria-controls={panel}
          data-testid="integration-toggle"
          onClick={() => setOpen((o) => !o)}
        >
          <span className="grid min-w-0 flex-1 gap-1">
            <span className="flex flex-wrap items-center gap-2">
              <h2
                id={`integration-${i.name}`}
                className="m-0 font-heading text-lg font-semibold"
              >
                {name}
              </h2>
              <Status tone={badge.tone} testId="integration-status">
                {badge.text}
              </Status>
            </span>
            {i.description ? (
              <span
                className="text-sm text-muted-foreground"
                data-testid="integration-description"
              >
                {i.description}
              </span>
            ) : null}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "mt-1 size-5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        </button>
      </CardHeader>
      {open ? (
        <CardContent id={panel} className="grid gap-4 px-4 pb-4">
          <Separator />
          {i.kind === "skill" ? (
            <SkillDetails integration={i} />
          ) : isServiceOnly(i) ? (
            <CalendarServer integration={i} refresh={refresh} />
          ) : (
            <EventSource integration={i} refresh={refresh} />
          )}
          {timing && (
            <>
              <Separator />
              <WatchTimingForm timing={timing} onSaved={onTiming} />
            </>
          )}
        </CardContent>
      ) : null}
    </Card>
  );
}

/** A state: plain text while all is well, a mark when it needs the owner. */
function Status({
  tone,
  children,
  testId,
}: {
  tone: Tone;
  children: ReactNode;
  testId?: string;
}) {
  if (tone === "warn" || tone === "bad")
    return (
      <Pill tone={tone} data-testid={testId}>
        {children}
      </Pill>
    );
  return (
    <span
      className={testId && "text-sm text-muted-foreground"}
      data-testid={testId}
    >
      {children}
    </span>
  );
}

function EventSource({
  integration: i,
  refresh,
}: {
  integration: IntegrationStatus;
  refresh: () => void;
}) {
  return (
    <>
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2">
        <dt className="text-muted-foreground">Connection</dt>
        <dd className="m-0" data-testid="connection">
          <Status tone={i.connection === "connected" ? "ok" : "warn"}>
            {connectionLabels[i.connection]}
          </Status>
          {i.connection === "disconnected" && i.disconnectedSince ? (
            <> since {formatTime(i.disconnectedSince)}</>
          ) : null}
        </dd>
        <dt className="text-muted-foreground">Last heartbeat</dt>
        <dd className="m-0" data-testid="last-heartbeat">
          {i.lastHeartbeatAt ? formatTime(i.lastHeartbeatAt) : "None"}
        </dd>
        <dt className="text-muted-foreground">Service</dt>
        <dd className="m-0" data-testid="service-state">
          {serviceLabels[i.service]}
        </dd>
      </dl>
      <Separator />
      <Periods integration={i} />
      {i.name === "line" ? (
        <>
          <Separator />
          <LineLogin integration={i} refresh={refresh} />
        </>
      ) : null}
      {i.login === "password" ? (
        <>
          <Separator />
          <SignIn integration={i} refresh={refresh} />
        </>
      ) : null}
    </>
  );
}

/** A skill: nothing to connect; how a bot gets it. */
function SkillDetails({ integration: i }: { integration: IntegrationStatus }) {
  return (
    <div className="grid gap-2 text-sm" data-testid="skill-details">
      <p className="m-0">
        Runs in a bot's sandbox. To give it to a bot, turn on the bot's shell
        (its About page, Sandbox), then ask the bot to use {i.title ?? i.name};
        it shows a card to confirm.
      </p>
      <p className="m-0 text-muted-foreground">
        While a bot holds it, its shell stays on.
      </p>
    </div>
  );
}

const kindLabels: Readonly<Record<CollectionView["kind"], string>> = {
  events: "Events",
  tasks: "Tasks",
  both: "Events and tasks",
};

function CalendarServer({
  integration: i,
  refresh,
}: {
  integration: IntegrationStatus;
  refresh: () => void;
}) {
  const signIn = i.login === "password";
  const reachable = i.service === "listening";
  const checked = lastCheckAt(i);
  const [collections, setCollections] = useState<
    CollectionView[] | "unavailable" | undefined
  >(undefined);
  useEffect(() => {
    let cancelled = false;
    proposalApi.collections().then(
      (c) => {
        if (!cancelled) setCollections(c);
      },
      () => {
        if (!cancelled) setCollections("unavailable");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [reachable]);
  return (
    <>
      <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2">
        <dt className="text-muted-foreground">Server</dt>
        <dd className="m-0" data-testid="caldav-reachable">
          <Status tone={reachable ? "ok" : "warn"}>
            {reachable
              ? "Reachable"
              : i.service === "needs_login"
                ? "Not signed in"
                : "Not reachable"}
          </Status>
        </dd>
        <dt className="text-muted-foreground">Last check</dt>
        <dd className="m-0" data-testid="caldav-last-check">
          {checked ? formatTime(checked) : "Not yet"}
        </dd>
        {signIn ? null : (
          <>
            <dt className="text-muted-foreground">Sign-in</dt>
            <dd className="m-0">None needed</dd>
          </>
        )}
      </dl>
      {signIn ? (
        <>
          <Separator />
          <SignIn integration={i} refresh={refresh} />
        </>
      ) : null}
      <Separator />
      <div className="grid gap-2">
        <h3 className="m-0 text-base font-semibold">
          Calendars and task lists
        </h3>
        {collections === undefined ? (
          <Skeleton className="h-16 w-full" />
        ) : collections === "unavailable" ? (
          <Problem>
            {i.service === "needs_login"
              ? "Sign in to see the calendars."
              : "The calendar server cannot be reached."}
          </Problem>
        ) : collections.length === 0 ? (
          <Empty>No calendars yet.</Empty>
        ) : (
          <ul
            className="m-0 grid list-none gap-2 p-0"
            data-testid="collections"
          >
            {collections.map((c) => (
              <li
                key={c.id}
                className="flex flex-wrap items-center gap-2"
                data-testid="collection"
              >
                <span className="font-medium wrap-anywhere">{c.name}</span>
                <span className="text-sm text-muted-foreground">
                  {kindLabels[c.kind]}
                </span>
                {c.brokk && (
                  <span className="text-sm text-muted-foreground">brokk</span>
                )}
                {c.writable && (
                  <span className="text-sm text-muted-foreground">
                    writable
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function Periods({ integration: i }: { integration: IntegrationStatus }) {
  return (
    <div className="grid gap-2">
      <h3 className="m-0 text-base font-semibold">
        Disconnected in the last 24 hours
      </h3>
      {i.periods.length === 0 ? (
        <Empty>No disconnected periods.</Empty>
      ) : (
        <ul className="m-0 grid gap-1 pl-5" data-testid="periods">
          {i.periods.map((p) => (
            <li key={`${p.from}-${p.to}`}>
              {formatTime(p.from)} to {p.ongoing ? "now" : formatTime(p.to)} (
              {formatDuration(
                new Date(p.to).getTime() - new Date(p.from).getTime(),
              )}
              ){p.ongoing ? ", ongoing" : ""}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function QrCode({ text }: { text: string }) {
  const { size, d } = qrPath(text);
  return (
    <svg
      className="aspect-square h-auto w-[min(280px,80vw)] rounded-lg"
      role="img"
      aria-label="LINE login QR code"
      data-testid="line-qr"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

function errorCode(err: unknown): string | undefined {
  return err instanceof ApiError ? err.code : undefined;
}

function LineLogin({
  integration,
  refresh,
}: {
  integration: IntegrationStatus;
  refresh: () => void;
}) {
  const [login, setLogin] = useState<LoginState | undefined>(undefined);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const handle = useCallback((err: unknown) => {
    if (!mounted.current) return;
    if (err instanceof UnauthorizedError) {
      window.location.assign(
        `/auth/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`,
      );
      return;
    }
    setProblem(
      errorCode(err) === "unavailable"
        ? "brokk-line is not reachable."
        : "The login could not be started.",
    );
  }, []);

  // A login may already be running (the page was reloaded).
  useEffect(() => {
    api.lineLoginState().then(
      (s) => {
        if (mounted.current && loginRunning(s)) setLogin(s);
      },
      () => {
        // brokk-line not reachable: the service state already says so.
      },
    );
  }, []);

  const running = loginRunning(login);
  const loggedIn = login?.state === "logged_in";
  const connected = integration.connection === "connected";

  // Poll the login state every 2 seconds while it runs; after it succeeds,
  // poll the connection until the first heartbeat arrives.
  useEffect(() => {
    if (!running && !(loggedIn && !connected)) return;
    const timer = window.setInterval(() => {
      if (running) {
        api.lineLoginState().then((s) => {
          if (!mounted.current) return;
          setLogin(s);
          if (s.state === "logged_in") refresh();
        }, handle);
      } else {
        refresh();
      }
    }, LOGIN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [running, loggedIn, connected, refresh, handle]);

  const start = async (replace: boolean) => {
    setConfirming(false);
    setProblem(undefined);
    try {
      const s = await api.lineLoginStart(replace);
      if (mounted.current) setLogin(s);
    } catch (err) {
      const code = errorCode(err);
      if (code === "already_logged_in") {
        if (mounted.current) setConfirming(true);
      } else if (code === "login_in_progress") {
        api.lineLoginState().then((s) => {
          if (mounted.current) setLogin(s);
        }, handle);
      } else {
        handle(err);
      }
    }
  };

  const cancel = async () => {
    try {
      const s = await api.lineLoginCancel();
      if (mounted.current) setLogin(s);
    } catch (err) {
      handle(err);
    }
  };

  const session = hasSession(integration);

  return (
    <div className="grid justify-items-start gap-3" data-testid="line-login">
      {running ? (
        <div className="grid justify-items-start gap-3" aria-live="polite">
          {login?.state === "qr" && login.qrUrl ? (
            <>
              <p className="m-0">Scan this code with LINE on your phone.</p>
              <QrCode text={login.qrUrl} />
            </>
          ) : null}
          {login?.state === "pin" && login.pin ? (
            <>
              <p className="m-0">Enter this PIN on your phone.</p>
              <p
                className="m-0 text-5xl font-bold tracking-[0.2em] tabular-nums"
                data-testid="line-pin"
              >
                {login.pin}
              </p>
            </>
          ) : null}
          {login?.state === "starting" ? (
            <p className="m-0">Starting the login…</p>
          ) : null}
          <Button variant="outline" onClick={cancel}>
            Cancel login
          </Button>
        </div>
      ) : (
        <>
          {loggedIn ? (
            <p className="m-0" data-testid="login-result">
              {connected
                ? "Logged in. LINE is connected."
                : "Logged in. Waiting for the first heartbeat…"}
            </p>
          ) : null}
          {login?.state === "failed" ? (
            <Problem data-testid="login-result">
              {loginErrorLabels[login.error ?? "internal"] ??
                loginErrorLabels["internal"]}
            </Problem>
          ) : null}
          <Button
            onClick={() => (session ? setConfirming(true) : void start(false))}
          >
            {session ? "Log in again" : "Log in to LINE"}
          </Button>
        </>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Log in to LINE again?</AlertDialogTitle>
            <AlertDialogDescription>
              Logging in again replaces the current LINE session of brokk. Your
              phone and other devices are not logged out.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep current session</AlertDialogCancel>
            <AlertDialogAction onClick={() => void start(true)}>
              Replace session
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {problem ? <Problem role="alert">{problem}</Problem> : null}
    </div>
  );
}
