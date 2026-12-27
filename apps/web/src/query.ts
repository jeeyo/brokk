// A filter or tab kept in the address, so that a view survives a reload,
// Back, and being shared. The address is the only copy: the shell renders
// the page again on every change of address, so tapping the page's own tab
// (which drops the query) clears its filters too.

import { useCallback, useReducer } from "react";

/** The address with one query parameter set, or removed when undefined. */
export function withParam(
  path: string,
  search: string,
  name: string,
  value: string | undefined,
): string {
  const q = new URLSearchParams(search);
  if (value === undefined) q.delete(name);
  else q.set(name, value);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

/** A query parameter and its setter, which adds nothing to Back. */
export function useQueryParam(
  name: string,
): [string | undefined, (value: string | undefined) => void] {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const value =
    new URLSearchParams(window.location.search).get(name) ?? undefined;
  const set = useCallback(
    (next: string | undefined) => {
      const { pathname, search } = window.location;
      // The entry's state is kept: the shell counts its depth there.
      window.history.replaceState(
        window.history.state,
        "",
        withParam(pathname, search, name, next),
      );
      redraw();
    },
    [name],
  );
  return [value, set];
}
