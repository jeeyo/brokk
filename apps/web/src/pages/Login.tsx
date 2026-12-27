// The password login page (/login), used when brokk-core runs with
// BROKK_LOGIN=password. The only page served without a session; it posts to
// /auth/login and then opens the page that was asked for.

import { useState, type FormEvent } from "react";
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

/** The returnTo query value if it is a local path, else "/". */
export function returnToFrom(search: string): string {
  const v = new URLSearchParams(search).get("returnTo");
  if (!v || !v.startsWith("/") || v.startsWith("//") || /[\\\s]/.test(v))
    return "/";
  if (v.startsWith("/auth/") || v.startsWith("/login")) return "/";
  return v;
}

const problems: Readonly<Record<number, string>> = {
  401: "Wrong username or password.",
  429: "Too many tries. Wait 15 minutes and try again.",
};

export function LoginPage() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(undefined);
    try {
      const res = await fetch("/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username,
          password,
          returnTo: returnToFrom(window.location.search),
        }),
      });
      if (res.ok) {
        const body = (await res.json()) as { returnTo?: string };
        window.location.assign(body.returnTo ?? "/");
        return;
      }
      setProblem(problems[res.status] ?? "Login did not work. Try again.");
    } catch {
      setProblem("brokk is not answering. Try again in a moment.");
    }
    setPassword("");
    setBusy(false);
  };

  return (
    <main className="grid min-h-svh place-items-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="font-heading text-xl">brokk</CardTitle>
          <CardDescription>Log in to continue.</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-4" onSubmit={(e) => void submit(e)}>
            <div className="grid gap-2">
              <Label htmlFor="username">Username</Label>
              <Input
                id="username"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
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
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-11"
              />
            </div>
            {problem && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{problem}</AlertDescription>
              </Alert>
            )}
            <Button type="submit" className="h-11" disabled={busy}>
              {busy ? "Logging in…" : "Log in"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
