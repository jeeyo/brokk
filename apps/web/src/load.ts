// Loading state for a page: the answer, a failure, and a way to read again.
// A 401 sends the browser to log in, as the shell does.

import { useCallback, useEffect, useState } from "react";
import { ApiError, UnauthorizedError } from "./api/client";

export type Loaded<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "missing" }
  | { kind: "error" };

export function goToLogin(): void {
  window.location.assign(
    `/auth/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`,
  );
}

export function useLoad<T>(
  load: () => Promise<T>,
  deps: readonly unknown[],
): [Loaded<T>, () => void, (value: T) => void] {
  const [state, setState] = useState<Loaded<T>>({ kind: "loading" });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const set = useCallback((value: T) => setState({ kind: "ready", value }), []);

  useEffect(() => {
    let cancelled = false;
    load().then(
      (value) => {
        if (!cancelled) setState({ kind: "ready", value });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof UnauthorizedError) goToLogin();
        else if (err instanceof ApiError && err.status === 404)
          setState({ kind: "missing" });
        else setState({ kind: "error" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [...deps, tick]);

  return [state, reload, set];
}
