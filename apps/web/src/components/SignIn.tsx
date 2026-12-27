// The user name and password (or API key) sign-in of an integration that
// declares login "password" (FreshRSS, the calendar server). The address is
// set by the deployment; the form asks only for the account. The password
// lives in this component's state until it is sent, once, to brokk-core,
// which passes it to the integration (kept on its own volume) and stores
// nothing. It is cleared from the form as soon as it is sent.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  api,
  ApiError,
  UnauthorizedError,
  type IntegrationStatus,
  type LoginState,
} from "../api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { displayName, signInErrorText, signInText } from "../integrations";
import { Problem } from "./Notice";

export function SignIn({
  integration: i,
  refresh,
}: {
  integration: IntegrationStatus;
  refresh: () => void;
}) {
  const name = displayName(i.name);
  const text = signInText[i.name] ?? {
    password: "Password",
    hint: "",
  };
  const id = useId();
  const [login, setLogin] = useState<LoginState | undefined>(undefined);
  // Whether the saved sign-in has been read: until then nothing is shown,
  // so the form never flashes up for an integration already signed in.
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  // Just signed in here: the status shown may be older than the sign-in
  // for a few seconds, so a "needs login" then is not a refusal.
  const [justSignedIn, setJustSignedIn] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const handle = useCallback(
    (err: unknown) => {
      if (!mounted.current) return;
      if (err instanceof UnauthorizedError) {
        window.location.assign(
          `/auth/login?returnTo=${encodeURIComponent(window.location.pathname)}`,
        );
        return;
      }
      setProblem(
        err instanceof ApiError && err.code === "unavailable"
          ? `brokk's ${name} service is not reachable.`
          : "The sign-in could not be sent.",
      );
    },
    [name],
  );

  useEffect(() => {
    api.signInState(i.name).then(
      (s) => {
        if (!mounted.current) return;
        setLogin(s);
        setLoaded(true);
      },
      () => {
        // The service is not reachable: its state already says so.
        if (mounted.current) setLoaded(true);
      },
    );
  }, [i.name]);

  useEffect(() => {
    if (!justSignedIn) return;
    if (i.service === "listening") {
      setJustSignedIn(false);
      return;
    }
    const t = window.setTimeout(() => setJustSignedIn(false), 20_000);
    return () => window.clearTimeout(t);
  }, [justSignedIn, i.service]);

  const signedIn = login?.state === "logged_in";
  // Signed in, but the outside service refuses the saved account now.
  const refusedNow = signedIn && i.service === "needs_login" && !justSignedIn;
  const connecting = signedIn && !refusedNow && i.service !== "listening";
  const showForm = !signedIn || editing || refusedNow;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setProblem(undefined);
    setBusy(true);
    const typed = password;
    setPassword("");
    try {
      const s = await api.signIn(i.name, user.trim(), typed, signedIn);
      if (!mounted.current) return;
      setLogin(s);
      if (s.state === "logged_in") {
        setEditing(false);
        setJustSignedIn(true);
        // The service checks the account and connects within seconds.
        refresh();
        for (const ms of [2_000, 6_000]) window.setTimeout(refresh, ms);
      }
    } catch (err) {
      handle(err);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const signOut = async () => {
    setProblem(undefined);
    try {
      const s = await api.signOut(i.name);
      if (!mounted.current) return;
      setLogin(s);
      setEditing(false);
      refresh();
    } catch (err) {
      handle(err);
    }
  };

  if (!loaded)
    return (
      <div aria-busy="true" data-testid="sign-in-loading">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-11 w-full max-w-sm" />
      </div>
    );

  return (
    <div className="grid gap-3" data-testid="sign-in">
      {signedIn ? (
        <p className="m-0 flex flex-wrap gap-x-3">
          <span data-testid="signed-in-as">
            Signed in as <strong className="wrap-anywhere">{login.user}</strong>
          </span>
          {connecting ? (
            <span
              className="text-muted-foreground"
              data-testid="sign-in-connecting"
            >
              Connecting…
            </span>
          ) : null}
        </p>
      ) : null}
      {refusedNow ? (
        <Problem data-testid="sign-in-refused">
          {name} refused the saved sign-in. Sign in again.
        </Problem>
      ) : null}
      {login?.state === "failed" ? (
        <Problem role="alert" data-testid="sign-in-result">
          {signInErrorText(i.name, login.error)}
        </Problem>
      ) : null}
      {showForm ? (
        <form className="grid max-w-sm gap-3" onSubmit={submit}>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-user`}>User name</Label>
            <Input
              id={`${id}-user`}
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={512}
              value={user}
              onChange={(e) => setUser(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-password`}>{text.password}</Label>
            <Input
              id={`${id}-password`}
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={512}
              value={password}
              aria-describedby={text.hint ? `${id}-hint` : undefined}
              onChange={(e) => setPassword(e.target.value)}
            />
            {text.hint ? (
              <p
                id={`${id}-hint`}
                className="m-0 text-sm text-muted-foreground"
              >
                {text.hint}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !user.trim() || !password}>
              {busy ? "Checking…" : `Sign in to ${name}`}
            </Button>
            {editing ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setEditing(false);
                  setPassword("");
                }}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => {
              setUser(login?.user ?? "");
              setEditing(true);
            }}
          >
            Change sign-in
          </Button>
          <Button variant="outline" onClick={() => void signOut()}>
            Sign out
          </Button>
        </div>
      )}
      {problem ? <Problem role="alert">{problem}</Problem> : null}
    </div>
  );
}
