// Phase 11: the invite page (/invite/<token>), served without a session like
// /login. With the password login, the new user picks a user name, the name
// bots call them and a password, and is signed in. With an identity
// provider, they go on to sign in there; brokk keeps the invite in a short
// signed cookie until they come back.

import { useEffect, useState, type FormEvent } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** The token in /invite/<token>, or undefined. */
export function inviteToken(pathname: string): string | undefined {
  const m = /^\/invite\/([A-Za-z0-9_-]{20,100})\/?$/.exec(pathname);
  return m?.[1];
}

type State =
  | { kind: "loading" }
  | { kind: "open"; login: "password" | "oidc" }
  | { kind: "closed" }
  | { kind: "error" };

const post = (path: string, body: unknown) =>
  fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function Shell({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <main className="grid min-h-svh place-items-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="font-heading text-xl">{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        {children && <CardContent>{children}</CardContent>}
      </Card>
    </main>
  );
}

export function InvitePage({ token }: { token: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/invites/${token}`, { credentials: "same-origin" }).then(
      async (res) => {
        if (cancelled) return;
        if (res.status === 404) return setState({ kind: "closed" });
        if (!res.ok) return setState({ kind: "error" });
        const body = (await res.json()) as { login?: string };
        setState({
          kind: "open",
          login: body.login === "oidc" ? "oidc" : "password",
        });
      },
      () => !cancelled && setState({ kind: "error" }),
    );
    return () => {
      cancelled = true;
    };
  }, [token]);

  const accept = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(undefined);
    try {
      const res = await post(`/api/invites/${token}/accept`, {
        username: username.trim().toLowerCase(),
        displayName: displayName.trim(),
        password,
      });
      if (res.ok) {
        const body = (await res.json()) as { returnTo?: string };
        window.location.assign(body.returnTo ?? "/");
        return;
      }
      const err = (await res.json().catch(() => ({}))) as {
        error?: string;
        field?: string;
      };
      if (res.status === 404) setState({ kind: "closed" });
      else if (err.error === "conflict")
        setProblem("That user name is taken. Pick another.");
      else if (err.field === "username")
        setProblem(
          "A user name is 2 to 32 lower-case letters, digits, dots, dashes or underscores.",
        );
      else if (err.field === "password")
        setProblem("The password needs at least 10 characters.");
      else if (err.field === "displayName")
        setProblem("Give a name of up to 60 characters.");
      else setProblem("That did not work. Try again.");
    } catch {
      setProblem("brokk is not answering. Try again in a moment.");
    }
    setBusy(false);
  };

  const viaProvider = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const res = await post(`/api/invites/${token}/oidc`, {});
      if (res.ok) {
        const body = (await res.json()) as { next?: string };
        window.location.assign(body.next ?? "/auth/login");
        return;
      }
      if (res.status === 404) setState({ kind: "closed" });
      else setProblem("That did not work. Try again.");
    } catch {
      setProblem("brokk is not answering. Try again in a moment.");
    }
    setBusy(false);
  };

  if (state.kind === "loading")
    return <Shell title="brokk" description="Opening your invite…" />;
  if (state.kind === "closed")
    return (
      <Shell
        title="This invite has ended"
        description="It was used, taken back, or is older than 7 days. Ask for a new one."
      />
    );
  if (state.kind === "error")
    return (
      <Shell
        title="brokk"
        description="brokk is not answering. Try again in a moment."
      />
    );

  const alert = problem && (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{problem}</AlertDescription>
    </Alert>
  );

  if (state.login === "oidc")
    return (
      <Shell
        title="You are invited to brokk"
        description="Sign in with your account to join. Your bots and chats are yours alone."
      >
        <div className="grid gap-4">
          {alert}
          <Button
            className="h-11"
            disabled={busy}
            onClick={() => void viaProvider()}
          >
            {busy ? "Opening…" : "Sign in to join"}
          </Button>
        </div>
      </Shell>
    );

  return (
    <Shell
      title="You are invited to brokk"
      description="Make your account. Your bots and chats are yours alone."
    >
      <form className="grid gap-4" onSubmit={(e) => void accept(e)}>
        <div className="grid gap-2">
          <Label htmlFor="displayName">Your name</Label>
          <Input
            id="displayName"
            name="name"
            autoComplete="name"
            required
            maxLength={60}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="h-11"
          />
          <p className="m-0 text-sm text-muted-foreground">
            What your bots call you.
          </p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="username">User name</Label>
          <Input
            id="username"
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
            minLength={2}
            maxLength={32}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="h-11"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={10}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-11"
          />
        </div>
        {alert}
        <Button type="submit" className="h-11" disabled={busy}>
          {busy ? "Making your account…" : "Join brokk"}
        </Button>
      </form>
    </Shell>
  );
}
